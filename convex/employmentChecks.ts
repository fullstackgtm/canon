import { ConvexError, v, type Infer } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { internal } from "./_generated/api";
import { action, internalMutation, internalQuery, type ActionCtx, type QueryCtx } from "./_generated/server";
import { companyDomain } from "./lib/workspaceDomain";
import { PARENT_DEPTH_MAX } from "./lib/objects/associations";
import { currentParent, displayedCompanies, registerCompanyId, rowsById } from "./associations";
import { mergedAwayEntity } from "./lib/mergedAway";
import { STANDARD_OBJECTS, resolveObjectDef } from "./lib/objects/registry";
import { uniqueClaimProvider } from "./lib/objects/write";
import { canSeeRecord, hiddenFields, mayUpsertPeople, mayWriteField, type Access } from "./lib/access";
import { active, blocked } from "./nightlyEmails";
import { domainLabel, employerDomain, personProfile, sourceDomain, type EmploymentResult } from "./lib/employment";
import { splitFullName } from "./lib/emailFinder";
import { callerClient, callerOf, clientFor, handedOverFor, requireCaller, waitForProjector, type ActionCaller } from "./records";
import { registerIdOf, transferJobProfileIn } from "./objects";
import { requireUser, agentClientOf } from "./lib";
import { requireWriteAccess } from "./permissions";
import { saveDeparture } from "./lib/researchEnrich";
import { registerRead } from "./lib/objects/validators";

type OrgId = Id<"organizations">;
export type Check = Doc<"employmentChecks">;
export const checkOf = (ctx: QueryCtx, orgId: OrgId, id: string) => ctx.db.query("employmentChecks")
  .withIndex("by_orgId_contactId", q => q.eq("orgId", orgId).eq("contactId", id)).unique();

const optional = v.optional(v.string());
export const register = v.object({
  contactId: v.string(), accountId: v.string(), linked: optional, contactStream: optional, accountStream: optional,
  profile: v.string(), domain: v.string(), fullName: v.string(), company: v.string(), emails: v.array(v.string()), phones: v.array(v.string()),
  contactOwner: optional, accountOwner: optional, gone: v.boolean(),
  secondary: v.array(v.object({ id: v.string(), stream: optional, domain: optional })),
});
type Register = Infer<typeof register>;
const strings = (...values: unknown[]) => values.flat().filter((s): s is string => typeof s === "string" && !!s);

type Links = Awaited<ReturnType<typeof displayedCompanies>>;
function primaryOf(links: Links) {
  const primary = links.filter(link => link.primary);
  return primary.length === 1 ? primary[0].id : null;
}

export async function snapshot(ctx: ActionCtx, caller: ActionCaller, contactId: string): Promise<Register | null> {
  const orgId = caller.orgId as OrgId;
  const client = callerClient(ctx, caller);
  const [person] = (await client.listRegister(orgId, "contact", {
    filter: [{ field: "id", op: "eq", value: contactId }], limit: 1, skipCount: true,
  })).rows;
  if (!person || person.id !== contactId || person.status !== "active") return null;
  const linked = registerCompanyId(person);
  const links: Links = await ctx.runQuery(internal.associations.contactCompanies, { orgId, contactId, linked, requireComplete: true });
  const accountId = primaryOf(links);
  const company = accountId && (await client.get(orgId, accountId))?.account;
  if (!accountId || !company || company.id !== accountId) return null;
  const others = links.filter(l => !l.primary).map(l => l.id);
  const accounts = await rowsById(client, orgId, "account", others);
  const secondary = [...accounts.values()].map(a => ({
    id: a.id, stream: a.stream ?? undefined, domain: typeof a.values.domain === "string" ? a.values.domain : undefined,
  }));
  const p = person.values;
  return {
    gone: /^Left /i.test(String(p["custom.job_change"] ?? "")) || p["custom.still_at_company"] === false,
    contactId, accountId, linked, secondary, contactStream: person.stream ?? undefined, accountStream: company.stream,
    profile: String(p.linkedinUrl ?? ""), fullName: person.title, domain: company.domain, company: company.name,
    contactOwner: typeof p.ownerId === "string" ? p.ownerId : undefined, accountOwner: company.ownerId,
    emails: strings(p.email, p.additionalEmails), phones: strings(p.phone, p.additionalPhones),
  };
}

export async function eligible(ctx: QueryCtx, orgId: OrgId, r: Register, access: Access, answer?: EmploymentResult) {
  const { contactId, accountId } = r;
  const links = await displayedCompanies(ctx, orgId, contactId, r.linked, true);
  if (r.gone || primaryOf(links) !== accountId ||
      await mergedAwayEntity(ctx, orgId, "contact", contactId) || await mergedAwayEntity(ctx, orgId, "account", accountId)) return null;
  const person = await active(ctx, orgId, "contact", contactId, r.contactStream, true);
  const account = await active(ctx, orgId, "account", accountId, r.accountStream, true);
  if (!person || !account || !canSeeRecord(access, "contact", true, person.ownerId ?? r.contactOwner ?? null) ||
      !canSeeRecord(access, "account", true, account.ownerId ?? r.accountOwner ?? null) ||
      hiddenFields(access, "contact").some(f => ["linkedinUrl", "fullName", "title", "accountId"].includes(f)) ||
      hiddenFields(access, "account").some(f => ["domain", "name"].includes(f))) return null;
  const profile = String(person.linkedinUrl ?? r.profile), fullName = String(person.fullName ?? r.fullName);
  const domain = employerDomain(account.domain ?? r.domain), company = String(account.name ?? r.company);
  if (!personProfile(profile) || personProfile(profile) !== personProfile(r.profile) || !domain || domain !== employerDomain(r.domain) ||
      !company.trim() || !splitFullName(fullName) || fullName !== r.fullName) return null;
  const emails = new Set(strings(r.emails, person.email, person.additionalEmails));
  const phones = strings(r.phones, person.phone, person.additionalPhones);
  const host = companyDomain(String(account.domain ?? r.domain));
  if (!host || emails.size > 10) return null;
  for (const email of emails.size ? emails : [undefined]) {
    if (await blocked(ctx, orgId, contactId, { domain: host, fullName, linkedinUrl: profile, phones }, email)) return null;
  }
  let result = answer;
  if (answer?.kind === "moved") {
    for (const link of links) {
      if (link.primary) continue;
      const saved = r.secondary.find(a => a.id === link.id);
      const current = saved && await active(ctx, orgId, "account", link.id, saved.stream, true);
      const other = current && employerDomain(current.domain ?? saved?.domain);
      if (!other || domainLabel(other) === domainLabel(answer.domain)) { result = { kind: "unclear" }; break; }
    }
  }
  return { contactId, accountId, profile, domain, fullName, company, result };
}

export function sameTarget(row: Check, target: NonNullable<Awaited<ReturnType<typeof eligible>>>) {
  return row.accountId === target.accountId && row.domain === target.domain && row.fullName === target.fullName &&
    row.company === target.company && personProfile(row.profile) === personProfile(target.profile);
}

export function moveKey(row: Check, result: Extract<EmploymentResult, { kind: "moved" }>) {
  return JSON.stringify([personProfile(row.profile), row.domain, result.domain]);
}

function canDecide(access: Access) {
  return !access.preview && mayUpsertPeople(access) && ["linkedinUrl", "custom.job_change", "fullName", "title", "accountId"].every(f => mayWriteField(access, "contact", f));
}

const lookup = v.union(v.null(), v.object({
  domain: v.string(),
  match: v.union(v.literal("new"), v.literal("ambiguous"), v.object({
    id: v.string(), name: v.string(), stream: optional, owner: optional, source: optional,
  })),
}));
type Lookup = Infer<typeof lookup>;

// Count across the workspace first. A scoped miss cannot distinguish a hidden company from a new one.
async function destinationAt(ctx: ActionCtx, caller: ActionCaller, domain: string): Promise<Lookup> {
  const { orgId } = caller;
  const client = clientFor(ctx);
  const filter = [{ field: "domain", op: "eq" as const, value: domain }];
  const { rows } = await client.listRegister(orgId, "account", { filter, limit: 2, skipCount: true });
  if (rows.length > 1) return { domain, match: "ambiguous" };
  if (!rows.length) {
    const archived = await client.listRegister(orgId, "account", { filter, deleted: true, limit: 1, skipCount: true });
    return archived.rows.length ? null : { domain, match: "new" };
  }
  const account = (await callerClient(ctx, caller).get(orgId, rows[0].id))?.account;
  if (!account || account.id !== rows[0].id || account.domain !== domain || !account.name) return null;
  return { domain, match: { id: account.id, name: account.name, stream: account.stream, owner: account.ownerId, source: account.source } };
}

async function topCompany(ctx: QueryCtx, orgId: OrgId, id: string) {
  for (let depth = 0; depth < PARENT_DEPTH_MAX; depth++) {
    const parent = await currentParent(ctx, orgId, id, true);
    if (!parent) return id;
    id = parent;
  }
  return null;
}

const DOMAIN_CLAIM = uniqueClaimProvider(resolveObjectDef(STANDARD_OBJECTS.account), "domain");

/** Whether a company in Canon has claimed this address where the register lists none: it was merged into another, or its
 * sync is still under way. A claim ends when the company's website changes. */
async function addressTaken(ctx: QueryCtx, orgId: OrgId, domain: string) {
  return await ctx.db.query("canonExternalIds").withIndex("by_orgId_provider_externalId", q =>
    q.eq("orgId", orgId).eq("provider", DOMAIN_CLAIM).eq("externalId", domain)).first() !== null;
}

async function review(ctx: QueryCtx, orgId: OrgId, row: Register, access: Access, check: Check, found: Lookup) {
  const target = await eligible(ctx, orgId, row, access, check.result);
  if (!target?.result || !sameTarget(check, target)) return null;
  const result = target.result;
  if (result.kind !== "moved") return { ...target, result, destinationId: null };
  if (!found || found.domain !== result.domain) return null;
  const dest = found.match;
  const unclear = { ...target, result: { kind: "unclear" as const }, destinationId: null };
  if (dest === "ambiguous") return unclear;
  if (dest === "new") return await addressTaken(ctx, orgId, result.domain) ? null : { ...target, result, destinationId: null };
  const account = await active(ctx, orgId, "account", dest.id, dest.stream, true);
  if (!account || !canSeeRecord(access, "account", true, account.ownerId ?? dest.owner ?? null) ||
      sourceDomain(account.domain ?? found.domain) !== result.domain || await mergedAwayEntity(ctx, orgId, "account", dest.id)) return null;
  const company = String(account.name ?? dest.name);
  if (!company.trim()) return null;
  const [from, to] = await Promise.all([topCompany(ctx, orgId, target.accountId), topCompany(ctx, orgId, dest.id)]);
  if (!from || !to || from === to) return unclear;
  return { ...target, result: { ...result, company }, destinationId: dest.id };
}

type Answer = Pick<Check, "contactId" | "accountId" | "fullName" | "company" | "at" | "decision"> & {
  result: EmploymentResult; canDecide: boolean; destinationId: string | null;
};

export const visible = internalQuery({
  args: { row: register, found: lookup },
  handler: async (ctx, { row, found }): Promise<Answer | null> => {
    const caller = await callerOf(ctx);
    if (!caller) return null;
    const orgId = caller.orgId as OrgId;
    const check = await checkOf(ctx, orgId, row.contactId);
    if (!check?.result) return null;
    const target = await review(ctx, orgId, row, caller.access, check, found);
    if (!target) return null;
    return { contactId: row.contactId, accountId: row.accountId, fullName: target.fullName, company: target.company, at: check.at,
      result: target.result, destinationId: target.destinationId, decision: check.decision, canDecide: canDecide(caller.access) };
  },
});

export const checkedDomain = internalQuery({
  args: { orgId: v.id("organizations"), contactId: v.string() },
  handler: async (ctx, { orgId, contactId }) => {
    const result = (await checkOf(ctx, orgId, contactId))?.result;
    return result ? { domain: result.kind === "moved" ? result.domain : null } : null;
  },
});

async function reviewRows(ctx: ActionCtx, caller: ActionCaller, contactId: string) {
  const check: { domain: string | null } | null = await ctx.runQuery(internal.employmentChecks.checkedDomain, { orgId: caller.orgId as OrgId, contactId });
  if (!check) return null;
  const row = await snapshot(ctx, caller, contactId);
  return row && { row, found: check.domain ? await destinationAt(ctx, caller, check.domain) : null };
}

export async function employmentOf(ctx: ActionCtx, caller: ActionCaller, contactId: string): Promise<Answer | null> {
  const rows = await reviewRows(ctx, caller, contactId);
  return rows && ctx.runQuery(internal.employmentChecks.visible, rows);
}

export const forPerson = action({
  args: { contactId: v.string() },
  handler: async (ctx, { contactId }) => employmentOf(ctx, await requireCaller(ctx, { read: true }), contactId),
});

export const pending = internalQuery({
  args: { orgId: v.id("organizations"), cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, { orgId, cursor }) => {
    const page = await ctx.db.query("employmentChecks").withIndex("by_orgId_result_decision_at", q =>
      q.eq("orgId", orgId).eq("result.kind", "moved").eq("decision", undefined)).order("desc").paginate({ cursor, numItems: 10 });
    return { ids: page.page.map(r => r.contactId), cursor: page.isDone ? null : page.continueCursor };
  },
});

export const suggestions = action({
  args: { cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, { cursor }): Promise<{ rows: Answer[]; cursor: string | null }> => {
    const caller = await requireCaller(ctx, { read: true });
    for (let i = 0; i < 5; i++) {
      const page = await ctx.runQuery(internal.employmentChecks.pending, { orgId: caller.orgId as OrgId, cursor });
      const checks = await Promise.all(page.ids.map(id => employmentOf(ctx, caller, id).catch(() => null)));
      const rows = checks.filter((r): r is Answer => r?.result.kind === "moved" && !r.decision);
      cursor = page.cursor;
      if (rows.length || !cursor) return { rows, cursor };
    }
    return { rows: [], cursor };
  },
});

export const registerId = internalQuery({
  args: { streamId: v.string() },
  handler: async (ctx, { streamId }) => {
    const id = ctx.db.normalizeId("canonEntities", streamId);
    const entity = id && await ctx.db.get(id);
    return entity?.entityType === "contact" ? registerIdOf(ctx, entity, "contact") : null;
  },
});

const stale = () => new ConvexError("This job change is no longer available. Refresh the page.");
const shown = { destinationId: v.union(v.string(), v.null()), destinationName: v.string() };
const request = { contactId: v.string(), at: v.number(), key: v.string() };
export const decide = internalMutation({
  args: { ...request, ...shown, row: register, found: lookup, op: v.union(v.literal("accept"), v.literal("dismiss"), v.object({
    destination: register, receipt: v.object({ id: v.string(), created: v.number(), redirected: v.boolean() }), oldRow: registerRead, newRow: registerRead, note: v.string(), arrival: v.string(), handedOver: v.optional(v.boolean()),
  })) },
  handler: async (ctx, { contactId, at, key, row, found, destinationId, destinationName, op }) => {
    const user = await requireUser(ctx), orgId = user.orgId;
    const access = await requireWriteAccess(ctx, user);
    if (!canDecide(access)) throw new ConvexError("You need permission to add and edit people.");
    const check = await checkOf(ctx, orgId, contactId);
    if (!check || check.at !== at || row.contactId !== contactId || check.result?.kind !== "moved") throw stale();
    if (check.decision) {
      if (check.decision === (op === "dismiss" ? "dismissed" : "accepted")) return null;
      throw stale();
    }
    const target = await review(ctx, orgId, row, access, check, found);
    const ref = `job-move:${check._id}:${at}`;
    const retry = op === "accept" && destinationId === null && typeof found?.match === "object" && found.match.source === ref;
    if (target?.result.kind !== "moved" || (!retry && target.destinationId !== destinationId) || target.result.company !== destinationName) throw stale();
    if (typeof op === "string") {
      if (check.claim && check.claim.until > Date.now()) throw new ConvexError("Someone is already accepting this job change.");
      if (op === "dismiss") {
        await ctx.db.patch(check._id, { decision: "dismissed", dismissed: [...check.dismissed, moveKey(check, check.result)], claim: undefined });
        return null;
      }
      await ctx.db.patch(check._id, { claim: { key, until: Date.now() + 600_000 } });
      return { ...target, result: target.result, ref };
    }
    if (check.claim?.key !== key || op.receipt.id !== op.destination.contactId || op.receipt.created !== 1 || op.receipt.redirected) throw stale();
    const dest = op.destination;
    const person = await active(ctx, orgId, "contact", dest.contactId, dest.contactStream, true);
    if (!person || dest.gone || dest.accountId === row.accountId || dest.contactId === contactId ||
        dest.accountId !== target.destinationId || dest.domain !== target.result.domain || dest.company !== target.result.company ||
        primaryOf(await displayedCompanies(ctx, orgId, dest.contactId, dest.linked, true)) !== dest.accountId ||
        (person.fullName ?? dest.fullName) !== target.fullName ||
        [dest.profile, person.linkedinUrl].some(p => p && personProfile(p) !== personProfile(target.profile))) throw stale();
    const who = { orgId, userId: user._id, access, personal: !await agentClientOf(ctx) };
    await transferJobProfileIn(ctx, who, {
      ref, from: contactId, to: dest.contactId,
      oldRow: op.oldRow, newRow: op.newRow, profile: target.profile, note: op.arrival, departure: op.note, handedOver: op.handedOver,
    });
    await ctx.db.patch(check._id, { decision: "accepted", claim: undefined });
    return null;
  },
});

export const release = internalMutation({
  args: request,
  handler: async (ctx, { contactId, at, key }) => {
    const user = await requireUser(ctx);
    const check = await checkOf(ctx, user.orgId, contactId);
    if (check?.at === at && check.claim?.key === key) await ctx.db.patch(check._id, { claim: undefined });
  },
});

export const respond = action({
  args: { contactId: v.string(), at: v.number(), ...shown, decision: v.union(v.literal("accept"), v.literal("dismiss")) },
  handler: async (ctx, { contactId, at, destinationId, destinationName, decision }): Promise<void> => {
    const caller = await requireCaller(ctx);
    const rows = await reviewRows(ctx, caller, contactId);
    if (!rows) throw stale();
    const args = { contactId, at, key: crypto.randomUUID() };
    const check = await ctx.runMutation(internal.employmentChecks.decide, { ...args, ...rows, destinationId, destinationName, op: decision });
    if (!check) return;
    try {
      const { company, title, domain, month } = check.result;
      const since = new Date(Date.UTC(Number(month.slice(3)), Number(month.slice(0, 2)) - 1))
        .toLocaleDateString("en-US", { month: "short", year: "numeric", timeZone: "UTC" });
      const client = callerClient(ctx, caller);
      const saved = await saveDeparture(ctx, caller, client, { id: contactId, fullName: check.fullName, linkedinUrl: check.profile, company: check.company },
        { changed: true, company, title, since, seniority: null, summary: null }, check.ref, {
          domain, destinationId,
          confirm: async companyId => {
            const now = await employmentOf(ctx, caller, contactId);
            if (now?.at !== at || !now.canDecide || now.decision || now.result.kind !== "moved" ||
                now.destinationId !== companyId || now.result.company !== company || now.result.domain !== domain) throw stale();
          },
          commit: async (receipt, companyId, note, arrival, oldRow, newRow) => {
            const [fresh, destination, handedOver] = await Promise.all([
              reviewRows(ctx, caller, contactId), snapshot(ctx, caller, receipt.id), handedOverFor(client, "contact", ["linkedinUrl"]),
            ]);
            if (!fresh || !destination || destination.accountId !== companyId) throw stale();
            await ctx.runMutation(internal.employmentChecks.decide, { ...args, ...fresh, destinationId: companyId, destinationName, op: {
              destination, receipt, note, arrival, handedOver, oldRow, newRow,
            } });
          },
        });
      if (!saved.movedTo) throw stale();
      await waitForProjector(ctx, client, caller.orgId);
    } finally {
      await ctx.runMutation(internal.employmentChecks.release, args);
    }
  },
});
