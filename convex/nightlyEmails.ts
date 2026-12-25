import { ConvexError, v } from "convex/values";
import { parse } from "tldts";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { internalAction, internalMutation, internalQuery, mutation, type MutationCtx, type QueryCtx } from "./_generated/server";
import { agentClientOf, getCurrentUser, memberInOrg } from "./lib";
import { accessAs } from "./permissions";
import { edgesOf } from "./associations";
import { hiddenFields, mayWriteField, permissionOf } from "./lib/access";
import { can } from "./lib/capabilities";
import { backgroundCredits, notifyCreditAdmins } from "./credits";
import { CREDIT_RATES, creditMonth } from "./lib/creditPacks";
import { DAY_MS, reserveBackgroundStep, type PaidLookupReservationId } from "./lib/spendLimits";
import { paidCallsAllowed } from "./lib/treg";
import { readIcps } from "./lib/icpsInterface";
import { specBuyer } from "./lib/icps";
import { isBuyer } from "./lib/icpGates";
import { modelSettings, orgRecipe } from "./lib/recipes";
import { companyDomain } from "./lib/workspaceDomain";
import { splitFullName } from "./lib/emailFinder";
import { webPersonNameKey } from "./lib/tam/webPeople";
import { suppressionFor } from "./lib/suppressions/store";
import { callerClient, EMAIL_LOOKUP_CREDIT_CAP, findEmailAs, type ActionCaller } from "./records";
import { GET_FOLD_CAP, view } from "./objects";
import { ID } from "./lib/canon/identity";

type Org = Doc<"organizations">;
type Run = NonNullable<Org["nightlyEmailRun"]>;
const runArgs = { orgId: v.id("organizations"), startedAt: v.number() };
const day = (at: number) => Math.floor(at / DAY_MS);
const MAX_DURATION = 60 * 60_000;
const cost = CREDIT_RATES.verifiedEmail;
const limit = (run: Run) => (run.failures ?? 0) >= 3 ? "Three searches failed in a row." : run.found >= 10 ? "Found 10 emails." : run.lookups >= 20 ? "Reached 20 lookups." : undefined;

export const visit = mutation({
  args: {},
  handler: async ctx => {
    if (await agentClientOf(ctx)) return;
    const user = await getCurrentUser(ctx);
    const org = user && await ctx.db.get(user.orgId);
    if (org && (org.nightlyEmailOwner || org.nightlyPeopleOwner) && Date.now() - (org.memberVisitAt ?? 0) >= 3600_000) {
      await ctx.db.patch(org._id, { memberVisitAt: Date.now() });
    }
  },
});

export const sweep = internalMutation({
  args: { cursor: v.optional(v.string()) },
  handler: async (ctx, { cursor }) => {
    if (!paidCallsAllowed()) return;
    const page = await ctx.db.query("organizations").withIndex("by_nightlyEmailOwner", q => q.gt("nightlyEmailOwner", undefined))
      .paginate({ cursor: cursor ?? null, numItems: 50 });
    for (const org of page.page) {
      await ctx.scheduler.runAfter(Math.floor(Math.random() * 6 * 3600_000), internal.nightlyEmails.start, { orgId: org._id });
    }
    if (!page.isDone) await ctx.scheduler.runAfter(0, internal.nightlyEmails.sweep, { cursor: page.continueCursor });
  },
});

async function stop(ctx: MutationCtx, orgId: Org["_id"], run: Run, reason: string) {
  await ctx.db.patch(orgId, { nightlyEmailRun: { ...run, reason } });
  return null;
}

async function owner(ctx: MutationCtx, org: Org, run: Run): Promise<ActionCaller | null> {
  if (!org.nightlyEmailOwner) return null;
  const caller = await nightlyCaller(ctx, org, org.nightlyEmailOwner);
  if (caller) return caller;
  const reason = "The member who turned this on lost billing or contact access.";
  await ctx.db.patch(org._id, { nightlyEmailOwner: undefined });
  await notifyCreditAdmins(ctx, org._id, "Nightly email search turned off", reason + " An admin can turn it back on.");
  return stop(ctx, org._id, run, reason);
}

export async function nightlyCaller(ctx: QueryCtx, org: Org, id: Doc<"users">["_id"]): Promise<ActionCaller | null> {
  const user = await memberInOrg(ctx, id, org._id);
  const access = user && await accessAs(ctx, org._id, user._id, user.role);
  const readable = access && ["account", "contact"].every(object => {
    const permission = permissionOf(access, object);
    return permission.read && permission.visibility === "all" && !hiddenFields(access, object).length;
  });
  if (user && can(user, "billing.manage") && access && readable &&
      ["email", "emailStatus"].every(f => mayWriteField(access, "contact", f))) {
    return { orgId: org._id, userId: user._id, role: user.role, name: user.name, access };
  }
  return null;
}

export async function buyers(ctx: QueryCtx, orgId: Org["_id"]) {
  const active = (await readIcps(ctx, orgId)).filter(i => i.active);
  if (!active.length) return null;
  const fit = await modelSettings(ctx, orgId, "scoring.fit");
  return active.flatMap(({ key, spec }) => {
    const { levels, departments, titles } = spec.persona;
    if (![...levels, ...departments, ...titles].some(s => s.trim())) return [];
    const buyer = specBuyer(spec, fit.buyerLevels);
    if (!buyer.levels.length && !buyer.titles.length) buyer.titles = titles.map(t => t.trim().toLowerCase()).filter(Boolean);
    return buyer.levels.length || buyer.titles.length ? [{ key, buyer }] : [];
  });
}

/**
 * One night's search. `first` runs it when a workspace's first people arrive instead of at the next midnight.
 * That night then carries on from the first search's lookups, emails and failures in a row, so starting early buys no more.
 */
export const start = internalMutation({
  args: { orgId: v.id("organizations"), first: v.optional(v.boolean()) },
  handler: async (ctx, { orgId, first }) => {
    const org = await ctx.db.get(orgId);
    const startedAt = Date.now();
    if (!org?.nightlyEmailOwner || org.clerkDeletedAt || !paidCallsAllowed()) return;
    const prior = org.nightlyEmailRun;
    // On a month's last day the night's search would use the next month's allowance, so an early one would add to it.
    if (first && (prior || creditMonth(startedAt) !== creditMonth(startedAt + DAY_MS))) return;
    if (prior && !prior.early && (day(prior.startedAt) === day(startedAt) || startedAt - prior.startedAt < MAX_DURATION)) return;
    let run: Run = first ? { startedAt, lookups: 0, found: 0, early: true } : { startedAt, lookups: 0, found: 0 };
    if (prior?.early) {
      // An hour, stopped or not, as between any two runs; a minute more lets `finish` settle the first one.
      const left = prior.startedAt + MAX_DURATION + 60_000 - startedAt;
      if (left > 0) return void await ctx.scheduler.runAfter(left, internal.nightlyEmails.start, { orgId });
      run = { startedAt, lookups: prior.lookups, found: prior.found, failures: prior.failures };
    }
    const transfer = await ctx.db.query("workspaceImports").withIndex("by_orgId", q => q.eq("orgId", orgId)).order("desc").first();
    if (transfer?.status === "running") return stop(ctx, orgId, run, "Workspace import in progress.");
    if (!await owner(ctx, org, run)) return;
    if (startedAt - (org.memberVisitAt ?? 0) > 14 * DAY_MS) return stop(ctx, orgId, run, "No workspace visits in the last 14 days.");
    const spent = limit(run);
    if (spent) return stop(ctx, orgId, run, spent);
    // Each new night gives new arrivals priority, without losing our place among retries.
    const scan = org.nightlyEmailScan;
    await ctx.db.patch(orgId, { nightlyEmailRun: run, nightlyEmailScan: scan?.retry ?
      { retry: false, resumeRetries: { cursor: scan.cursor, after: scan.after } } : scan });
    await ctx.scheduler.runAfter(0, internal.nightlyEmails.scan, { orgId, startedAt, wrap: !scan?.retry && !!(scan?.cursor || scan?.after) });
    await ctx.scheduler.runAfter(MAX_DURATION, internal.nightlyEmails.finish, { orgId, startedAt, reason: "The run timed out." });
  },
});

function current(org: Org, startedAt: number) {
  const run = org.nightlyEmailRun;
  return org.nightlyEmailOwner && !org.clerkDeletedAt && run && run.startedAt === startedAt && !run.reason ? run : null;
}

export const finish = internalMutation({
  args: { ...runArgs, reason: v.string(), reset: v.optional(v.boolean()) },
  handler: async (ctx, { orgId, startedAt, reason, reset }) => {
    const org = await ctx.db.get(orgId);
    const run = org && current(org, startedAt);
    if (org && run && await owner(ctx, org, run)) {
      if (reset) await ctx.db.patch(orgId, { nightlyEmailScan: undefined });
      await stop(ctx, orgId, run, limit(run) ?? reason);
    }
  },
});

export const inputs = internalMutation({
  args: runArgs,
  handler: async (ctx, { orgId, startedAt }) => {
    const org = await ctx.db.get(orgId);
    const run = org && current(org, startedAt);
    if (!org || !run) return null;
    const caller = await owner(ctx, org, run);
    if (!caller) return null;
    const reason = limit(run);
    if (reason) return stop(ctx, orgId, run, reason);
    const rules = await buyers(ctx, orgId);
    if (!rules?.length) return stop(ctx, orgId, run, rules ? "Add buyer titles to an active ICP." : "No active ICP.");
    return { caller, rules, scan: org.nightlyEmailScan ?? { retry: false } };
  },
});

export function nightlyTarget() {
  return v.object({
    startedAt: v.number(), accountId: v.string(), fullName: v.string(), title: v.string(), domain: v.string(), icpIds: v.array(v.string()),
    linkedinUrl: v.optional(v.string()), phones: v.array(v.string()), contactStream: v.optional(v.string()), accountStream: v.optional(v.string()),
  });
}
export type Target = ReturnType<typeof nightlyTarget>["type"];

export async function blocked(ctx: QueryCtx, orgId: Org["_id"], id: string, a: Pick<Target, "domain" | "fullName" | "phones" | "linkedinUrl">, email?: string) {
  if (await ctx.db.query("suppressions").withIndex("by_orgId_and_contactId_and_state", q =>
    q.eq("orgId", orgId).eq("contactId", id).eq("state", "active")).first()) return true;
  const domains = [a.domain, email?.split("@")[1]].filter((d): d is string => !!d);
  for (const host of new Set(domains.flatMap(d => [d, parse(d).domain, parse(d, { allowPrivateDomains: true }).domain]))) {
    if (!host) continue;
    if (await ctx.db.query("webPeopleSuppressions").withIndex("by_domain_and_nameKey", q =>
      q.eq("domain", host).eq("nameKey", webPersonNameKey(a.fullName))).first()) return true;
    const rows = await ctx.db.query("suppressions").withIndex("by_orgId_and_kind_and_value_and_source", q =>
      q.eq("orgId", orgId).eq("kind", "domain").eq("value", host)).take(6);
    if (rows.length > 5 || rows.some(r => r.state === "active")) return true;
  }
  const { linkedinUrl, phones } = a;
  if (new Set(phones).size > 50 || Object.values(await suppressionFor(ctx, orgId, { email, linkedinUrl, contactId: id }, "automated_outreach")).some(v => v.blocked)) return true;
  for (const phone of new Set(phones)) if ((await suppressionFor(ctx, orgId, { phone }, "automated_outreach")).voice.blocked) return true;
  return false;
}

// Read the named row itself. Following a merge to its survivor could spend on the wrong person.
export async function active(ctx: QueryCtx, orgId: Org["_id"], object: "contact" | "account", id: string, stream?: string, employment = false): Promise<Record<string, unknown> | null> {
  const key = stream ? ctx.db.normalizeId("canonEntities", stream) :
    (await ctx.db.query("canonEntities").withIndex("by_orgId_projectionId", q => q.eq("orgId", orgId).eq("projectionId", id)).first())?._id ??
    (await ctx.db.query("canonExternalIds").withIndex("by_orgId_provider_externalId", q =>
      q.eq("orgId", orgId).eq("provider", object === "contact" ? ID.recordContact : ID.recordAccount).eq("externalId", id)).first())?.entityId;
  if (!key) return stream ? null : {};
  const entity = await ctx.db.get(key);
  if (!entity || entity.orgId !== orgId || entity.entityType !== object || entity.mergedInto) return null;
  const row = await view(ctx, orgId, key, GET_FOLD_CAP, new Map(), true);
  if (row && !row.complete) throw new ConvexError("Incomplete history.");
  if (row && row.lifecycle.status !== "active") return null;
  // A research anchor has no stream yet. A winning clear overrides the register.
  const values: Record<string, unknown> = row?.values ?? {};
  if (employment && row) {
    for (const field of ["domain", "name", "linkedinUrl", "fullName", "ownerId"]) {
      if (row.meta[field]?.factId && values[field] == null) values[field] = "";
    }
  }
  if (object === "account") return employment ? values : row?.meta.domain?.factId ? { domain: companyDomain(String(values.domain ?? "")) } : {};
  if ((row?.meta.fullName?.factId && !values.fullName) || (!employment && row?.meta.title?.factId && !values.title)) return null;
  if (/^Left /i.test(String(values["custom.job_change"] ?? ""))) return null;
  const slug = (await orgRecipe(ctx, orgId)).plays?.people.slugs.employed ?? "still_at_company";
  const facts = await ctx.db.query("facts").withIndex("by_entity_attribute_observedAt", q =>
    q.eq("entityId", key).eq("attribute", `custom.${slug}`)).order("desc").take(10);
  const answer = facts.find(f => f.status === "accepted") ?? facts.find(f => f.status === "proposed");
  if (!answer && facts.length === 10) return null;
  return values[`custom.${slug}`] === false || answer?.value === false ? null : values;
}

const attempt = (ctx: QueryCtx, orgId: Org["_id"], id: string) => ctx.db.query("nightlyEmailAttempts")
  .withIndex("by_orgId_contactId", q => q.eq("orgId", orgId).eq("contactId", id)).unique();
const due = (row: Doc<"nightlyEmailAttempts">) => Date.now() - row.at >= (row.outcome === "failed" ? 7 : 90) * DAY_MS;
const strings = (values: unknown[]) => values.filter((s): s is string => typeof s === "string" && !!s);
const phonesOf = (v: Record<string, unknown>) => strings([v.phone, ...Array.isArray(v.additionalPhones) ? v.additionalPhones : []]);

const words = (s: unknown) => String(s ?? "").trim().replace(/\s+/g, " ").toLowerCase();

// Every outbound call and the write run this check in their own transaction.
async function admit(ctx: MutationCtx, org: Org, id: string, a: Target, { email, charge, first }: {
  email?: string; charge?: string; first?: boolean;
}) {
  const run = current(org, a.startedAt);
  if (!run || !paidCallsAllowed() || !await owner(ctx, org, run)) return null;
  if (Date.now() - (org.memberVisitAt ?? 0) > 14 * DAY_MS) return stop(ctx, org._id, run, "No recent visit.");
  const reason = first ? limit(run) : undefined;
  if (reason) return stop(ctx, org._id, run, reason);
  const domain = a.domain;
  if (!realDomain(domain) || !splitFullName(a.fullName)) return "skip";
  // edgesOf resolves the original primary through displayedCompanyEdge after a company merge.
  const links = await edgesOf(ctx, org._id, "contact_account", "from", id);
  if (links.worked && links.active.find(edge => edge.primary)?.toId !== a.accountId) return "skip";
  const person = await active(ctx, org._id, "contact", id, a.contactStream);
  const company = await active(ctx, org._id, "account", a.accountId, a.accountStream);
  if (!person || !company || ("domain" in company && company.domain !== domain) || (person.fullName && words(person.fullName) !== words(a.fullName)) || person.email || person.emailStatus ||
      (Array.isArray(person.additionalEmails) && person.additionalEmails.length)) return "skip";
  if (!(await buyers(ctx, org._id))?.some(r => a.icpIds.includes(r.key) && isBuyer(words(person.title ?? a.title), r.buyer))) return "skip";
  if (await blocked(ctx, org._id, id, { ...a, phones: [...a.phones, ...phonesOf(person)] }, email)) return "skip";
  if (person.linkedinUrl && (await suppressionFor(ctx, org._id, { linkedinUrl: String(person.linkedinUrl) }, "automated_outreach")).linkedin.blocked) return "skip";
  const why = await backgroundCredits(ctx, org._id, "email", cost, charge ? { ref: charge, note: "Verified email for an ICP buyer" } : undefined);
  return why ? stop(ctx, org._id, run, why) : run;
}

export async function commitNightlyEmail(ctx: MutationCtx, orgId: Org["_id"], userId: string, id: string, a: Target, email: string, ref: string) {
  const org = await ctx.db.get(orgId);
  const row = await attempt(ctx, orgId, id);
  const run = org?.nightlyEmailOwner === userId && await admit(ctx, org, id, a, { email, charge: ref });
  if (!run || run === "skip" || run.found >= 10 || !row || row.at < a.startedAt || row.outcome !== "failed") throw new ConvexError("Lookup no longer eligible.");
  await ctx.db.patch(row._id, { outcome: "saved" });
  await ctx.db.patch(orgId, { nightlyEmailRun: { ...run, found: run.found + 1, failures: 0 } });
}

export const reserve = internalMutation({
  args: { orgId: v.id("organizations"), id: v.string(), target: nightlyTarget(), first: v.boolean(),
    step: v.union(v.literal("free"), v.literal("paid"), v.literal("verify")), email: v.optional(v.string()), checked: v.boolean() },
  handler: async (ctx, { orgId, id, target, first, step, email, checked }): Promise<{ reservationId?: PaidLookupReservationId } | "skip" | "spent" | null> => {
    const org = await ctx.db.get(orgId);
    const prior = await attempt(ctx, orgId, id);
    if (org?.nightlyEmailRun?.startedAt !== target.startedAt) return null;
    if (first ? prior && !due(prior) : !prior || prior.at < target.startedAt || prior.outcome !== "failed") return "skip";
    const run = await admit(ctx, org, id, target, { email, first });
    if (!run || run === "skip") return run;
    const slot = await reserveBackgroundStep(ctx, orgId, step, first, checked);
    if ("limit" in slot) {
      const refused = slot.limit;
      // The cheaper steps had their turn, so this ends one person's lookup and not the night.
      if (!first && (refused === "monthly" || refused === "monthly_free")) return "spent";
      if (!first && prior) await ctx.db.delete(prior._id);
      return stop(ctx, orgId, run, refused === "shared" ? "Reserved half the shared daily budget for manual lookups."
        : refused === "daily" ? "Reserved half the daily lookups for your team." : "Reserved half the monthly paid lookups for your team.");
    }
    if (first) {
      const values = { orgId, contactId: id, at: Date.now(), outcome: "failed" as const };
      if (prior) await ctx.db.patch(prior._id, values);
      else await ctx.db.insert("nightlyEmailAttempts", values);
      await ctx.db.patch(orgId, { nightlyEmailRun: { ...run, lookups: run.lookups + 1 } });
    }
    // Only a receipt proving no charge can return this hit. A dead worker may already have spent it.
    if (slot.reservationId) await ctx.scheduler.runAfter(90_000, internal.records.settlePaidLookup, { reservationId: slot.reservationId, hit: true });
    return slot;
  },
});

type Scan = NonNullable<Org["nightlyEmailScan"]>;
const PAGE_SIZE = 100;
function realDomain(domain: string) {
  const host = parse(domain);
  return host.domain && host.isIcann && companyDomain(domain) === domain;
}

export const candidates = internalQuery({
  args: { orgId: v.id("organizations"), retry: v.boolean(), people: v.array(v.object({
    id: v.string(), domain: v.string(), fullName: v.string(), phones: v.array(v.string()), linkedinUrl: v.optional(v.string()),
  })) },
  handler: async (ctx, { orgId, people, retry }) => {
    if (people.length > 25) throw new ConvexError("Too many people.");
    const ids = await Promise.all(people.map(async p => {
      const prior = await attempt(ctx, orgId, p.id);
      if (prior ? !retry || !due(prior) : retry) return null;
      return realDomain(p.domain) && !await blocked(ctx, orgId, p.id, p) ? p.id : null;
    }));
    return strings(ids);
  },
});

export const advance = internalMutation({
  args: { ...runArgs, wrap: v.boolean(), cursor: v.optional(v.string()), retry: v.boolean(), after: v.optional(v.object({ id: v.string(), fit: v.number() })),
    outcome: v.optional(v.union(v.literal("failed"), v.literal("miss"), v.literal("undecided"))), more: v.optional(v.boolean()) },
  handler: async (ctx, { orgId, startedAt, outcome, more, wrap, ...scan }) => {
    const org = await ctx.db.get(orgId);
    let run = org && current(org, startedAt);
    if (!org || !run) return false;
    if (outcome && scan.after) {
      const prior = await attempt(ctx, orgId, scan.after.id);
      if (!prior || prior.at < startedAt || prior.outcome !== "failed") return false;
      // The checker answered but hasn't decided yet: worth another try in a week, and no sign of an outage.
      await ctx.db.patch(prior._id, { outcome: outcome === "undecided" ? "failed" : outcome, at: Date.now() });
      run = { ...run, failures: outcome === "failed" ? (run.failures ?? 0) + 1 : 0 };
      if (!await owner(ctx, org, run)) return false;
    }
    const reason = limit(run) ?? (more === false ? "No more eligible people." : undefined);
    const saved = org.nightlyEmailScan?.resumeRetries;
    const position = scan.retry ? { ...scan, ...saved } : { ...scan, resumeRetries: saved };
    await ctx.db.patch(orgId, { nightlyEmailRun: { ...run, reason }, nightlyEmailScan: position });
    if (more && !reason) await ctx.scheduler.runAfter(0, internal.nightlyEmails.scan, { orgId, startedAt, wrap });
    return !reason;
  },
});

type Inputs = { caller: ActionCaller; rules: NonNullable<Awaited<ReturnType<typeof buyers>>>; scan: Scan };
export const scan = internalAction({
  args: { ...runArgs, wrap: v.boolean() },
  handler: async (ctx, { wrap, ...run }): Promise<void> => {
    const { orgId, startedAt } = run;
    try {
      const input: Inputs | null = await ctx.runMutation(internal.nightlyEmails.inputs, run);
      if (!input) return;
      const { caller, rules, scan } = input;
      const { cursor, after, retry } = scan;
      const client = callerClient(ctx, caller);
      const page = await client.listRegister(orgId, "contact", {
        filter: [{ field: "accountIcpIds", op: "hasAny", value: rules.map(r => r.key) },
          { field: "email", op: "empty" }, { field: "emailStatus", op: "empty" }, { field: "additionalEmails", op: "empty" }],
        sort: { field: "accountFit", dir: "desc" }, limit: PAGE_SIZE, cursor,
      });
      const rows = page.rows.filter(row => {
        const ids = row.values.accountIcpIds, fit = Number(row.values.accountFit);
        if (after && (fit > after.fit || (fit === after.fit && row.id <= after.id))) return false;
        if (/^Left /i.test(String(row.values["custom.job_change"] ?? "")) || row.values["custom.still_at_company"] === false) return false;
        return row.accountId && splitFullName(row.title) && Array.isArray(ids) && rules.some(r => ids.includes(r.key) && isBuyer(words(row.values.title), r.buyer));
      });
      const companies = strings([...new Set(rows.map(r => r.accountId))]);
      const accounts = companies.length ? await client.listRegister(orgId, "account", {
        fields: ["domain"], filter: [{ field: "id", op: "in", value: companies }], limit: PAGE_SIZE, skipCount: true,
      }) : null;
      const domains = new Map(accounts?.rows.map(r => [r.id, String(r.values.domain ?? "")]));
      const people = rows.map(r => ({ id: r.id, domain: domains.get(r.accountId ?? "") ?? "", fullName: r.title,
        phones: phonesOf(r.values), linkedinUrl: typeof r.values.linkedinUrl === "string" ? r.values.linkedinUrl : undefined }));
      const ready = new Set<string>();
      for (let i = 0; i < people.length; i += 25) {
        const ids = await ctx.runQuery(internal.nightlyEmails.candidates, { orgId, retry, people: people.slice(i, i + 25) });
        for (const id of ids) ready.add(id);
      }
      const deadline = Date.now() + 4 * 60_000;
      for (const row of rows) {
        if (!ready.has(row.id) || !row.accountId) continue;
        let outcome: "miss" | "failed" | "undecided" | undefined, called = false, checked = false, done = false;
        try {
          const result = await findEmailAs(ctx, caller, { accountId: row.accountId, contactId: row.id }, {
            maxCredits: EMAIL_LOOKUP_CREDIT_CAP, mark: { ruleId: "nightly-email", depth: 1 },
            nightly: { startedAt, phones: phonesOf(row.values), reserve: async (target, step, email) => {
              const allowed = await ctx.runMutation(internal.nightlyEmails.reserve, { orgId, id: row.id, target, step, email, first: !called, checked });
              done = allowed === null;
              called = !!allowed && allowed !== "skip";
              if (!allowed || allowed === "skip") throw new ConvexError("Ineligible lookup.");
              if (allowed === "spent") return allowed;
              if (step === "verify") checked = true;
              return allowed.reservationId ?? null;
            } },
          });
          if (result.status === "not_found") outcome = result.emailStatus === "not_checked" ? "undecided" : "miss";
          if (result.status === "limit_reached") {
            await ctx.runMutation(internal.nightlyEmails.finish, { ...run, reason: result.message });
            return;
          }
        } catch {
          if (done) return;
          if (called) outcome = "failed";
        }
        const more = Date.now() >= deadline;
        const next = await ctx.runMutation(internal.nightlyEmails.advance, { ...run, wrap, cursor, retry, after: { id: row.id, fit: Number(row.values.accountFit) }, outcome, more: more || undefined });
        if (!next || more) return;
      }
      await ctx.runMutation(internal.nightlyEmails.advance, { ...run, cursor: page.nextCursor ?? undefined,
        wrap: !!page.nextCursor && wrap, retry: page.nextCursor ? retry : !retry && !wrap, more: !!page.nextCursor || !retry });
    } catch {
      console.error("Nightly email scan failed", { orgId, startedAt });
      await ctx.runMutation(internal.nightlyEmails.finish, { ...run, reset: true, reason: "The email search failed. Canon will try again tomorrow." });
    }
  },
});
