/**
 * Add records: a manager fills the CRM from the free population sources on
 * demand, without a signup research session. Two ways in, each one tray job
 * on the population pipeline (populateActions.ts):
 *
 *   target accounts  companies the user names: held as accounts, with (unless
 *                    they ask for the companies alone) the people at them who
 *                    match the persona.
 *   market search    a market the user describes: every company and buyer
 *                    the sources find in it, previewed first.
 *
 * Every call is free ($0 ceiling), as in signup population. Adding a single
 * record by hand goes through records.upsert instead. `lookup` reads what the
 * CRM and the free sources already know about what the user typed, and
 * `marketSizes` how big a market is, before anything starts.
 */
import { requireWritableAgent } from "./agentIdentityData";
import { integrationEnabled } from "./lib/integrationsAvailable.ts";

import { can } from "./lib/capabilities";
import { ConvexError, v } from "convex/values";
import { action, internalQuery, query, type ActionCtx, type MutationCtx, type QueryCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { getCurrentUser, memberInOrg } from "./lib";
import { startPopulation, type PopulateTask } from "./populateActions";
import type { Icp } from "../engine/src/icp";
import { companyMatches, companyName, peoplePage, tregKey } from "./lib/providers/treg";
import { emptySpec, MAX_ICPS, specFromIcp } from "./lib/icps";
import { icpMarketFilter } from "./lib/icpGap";
import { may, mayUpsertPeople, seesEveryRecord } from "./lib/access";
import { companyRow, previewScore } from "./lib/prospectResearch";
import type { RecordClient } from "./lib/recordClient";
import type { SharedCompanyDetail } from "./lib/recordContract";
import { marketView, sharedProspectIndexConfigured } from "./marketSize";
import { accessFor } from "./permissions";
import { admitCaller, callerClient, callerOf, clientFor, requireCaller } from "./records";
import { icpGeosToCountries } from "./lib/researchPipeline";
import { normDomain } from "./lib/peopleSources";
import { TregRefusal } from "./lib/treg";
import {
  accountQueries, MAX_TARGET_ACCOUNTS, marketIsNarrow, marketQueries, nameStartsWithAny, parseAccountList, type Persona,
} from "./lib/addRecords";
import { icpExcludeValidator, type IcpSpec, type IcpExclude } from "../modules/kernel/icpSpec";
import { readIcps, readIcpNodes } from "./lib/icpsInterface";
import { fillStatus } from "./lib/fillRecovery";
import { isFillJob } from "./lib/runs";
import { FILTERS_MAX, IN_VALUES_MAX } from "./lib/objects/listSpec";
import { allValuesOf } from "./lib/objects/registry";
import type { ImportPeopleArgs } from "../modules/kernel/automation";
import { listOf, parseQuery } from "../modules/kernel/icpQuery";

/** Fills one workspace may have running at once. */
const MAX_RUNNING = 3;

const personaValidator = v.object({ levels: v.array(v.string()), departments: v.array(v.string()), titles: v.array(v.string()), countries: v.optional(v.array(v.string())) });
const marketValidator = v.object({ industries: v.array(v.string()), employeeBands: v.array(v.string()), countries: v.array(v.string()) });

/** Whether a member (with the capabilities of a workspace role, lib.ts withRole) holds imports.run. */
const isManager = (who: { role: string; capabilities?: readonly string[] }) => can(who, "imports.run");

/**
 * Who may run a fill or add a person, the workspace's saved ICPs to start the form from, and
 * its starting values: the first active ICP (the default leads), else, with no ICPs, the claimed session's.
 */
export const context = query({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user) return null;
    const access = await accessFor(ctx, user);
    const icps = (await readIcps(ctx, user.orgId)).map((i) => ({ key: i.key, name: i.name, active: i.active, isDefault: i.isDefault, spec: i.spec }));
    const first = icps.find((i) => i.active);
    let start: { icpId: string | null; spec: IcpSpec } = first ? { icpId: first.key, spec: first.spec } : { icpId: null, spec: emptySpec() };
    if (!icps.length) {
      const session = await ctx.db
        .query("researchSessions")
        .withIndex("by_claimedByOrgId", (q) => q.eq("claimedByOrgId", user.orgId))
        .order("desc")
        .first();
      start = { icpId: null, spec: specFromIcp(session?.icp as Icp | undefined) };
    }
    return { canRun: isManager(user) && !access.preview, canAddPerson: mayUpsertPeople(access), configured: integrationEnabled("treg"), icps, start };
  },
});

async function runningFills(ctx: QueryCtx, orgId: Id<"organizations">): Promise<number> {
  const since = Date.now() - 24 * 60 * 60 * 1000;
  const jobs = await ctx.db.query("backgroundJobs")
    .withIndex("by_orgId_and_kind_and_status_and_startedAt", (q) =>
      q.eq("orgId", orgId).eq("kind", "contact_sweep").eq("status", "processing").gte("startedAt", since))
    .take(MAX_RUNNING);
  return jobs.length;
}

/** Whether the workspace already runs as many fills as it may: an auto-import waits for a free one instead of failing. */
export async function fillsFull(ctx: QueryCtx, orgId: Id<"organizations">): Promise<boolean> {
  return (await runningFills(ctx, orgId)) >= MAX_RUNNING;
}

function checkFillAvailability(running: number) {
  if (!tregKey("people.search")) throw new ConvexError("Data sources are not configured on this deployment (TREG_TOKEN is missing).");
  if (running >= MAX_RUNNING) throw new ConvexError(`${running} fills are already running. Wait for one to finish, then try again.`);
}

function marketRoot(market: IcpSpec["market"], persona: Persona, exclude?: IcpExclude): PopulateTask {
  return { kind: "people", source: "quickenrich", query: marketQueries(market, persona, exclude).quickenrich };
}

/** Resolve the approved member and current ICP in the transaction that starts the fill. */
export async function importIcpPeople(
  ctx: MutationCtx, orgId: Id<"organizations">, actsAs: Id<"users">, icpKey: string, args: ImportPeopleArgs, ruleId?: Id<"automationRules">,
): Promise<Id<"backgroundJobs">> {
  const member = await memberInOrg(ctx, actsAs, orgId);
  if (!member || !isManager(member)) throw new ConvexError("The member this rule acts as may no longer import records.");
  const icp = (await readIcps(ctx, orgId)).find((row) => row.key === icpKey && row.active);
  if (!icp) throw new ConvexError("The ICP is no longer active.");
  const { market, persona, exclude } = icp.spec;
  if (!marketIsNarrow(market)) throw new ConvexError("Pick at least one industry, company size or country on the ICP.");
  checkFillAvailability(await runningFills(ctx, orgId));

  const roots = args.includeBuyer ? [marketRoot(market, persona, exclude)] : [];
  const nodes = args.personas.length ? await readIcpNodes(ctx, orgId) : [];
  for (const key of args.personas) {
    const node = nodes.find((row) => row.key === key && row.kind === "persona");
    // A persona deleted since the rule was saved, or one under another ICP, is skipped; the rest still import.
    if (!node || node.icp !== icp.key) continue;
    const { query, errors } = parseQuery(node.query, "persona");
    if (errors.length) throw new ConvexError(`Fix the query for persona "${node.name}" before importing people.`);
    const clauses = query.clauses;
    roots.push(marketRoot(market, {
      levels: listOf(clauses, "level"), departments: listOf(clauses, "dept"), titles: listOf(clauses, "title"), countries: listOf(clauses, "location"),
    }, { ...exclude, titles: [...exclude.titles, ...listOf(clauses, "title", true)] }));
  }
  if (!roots.length) throw new ConvexError("None of this step's personas is under this ICP any more. Choose the buyer or a persona in the rule.");
  return startPopulation(ctx, undefined, orgId, roots, {
    title: `Auto-import: ${icp.name}`, detail: `Searching the market for ${icp.name}…`,
  }, { stage: args.review === "hold", icpKey, ruleId, actsAs });
}

export const scope = internalQuery({
  args: {},
  handler: async (ctx) => {
    // A fill writes, so a "view as" preview is refused here for every one of them, the paid runs too.
    const caller = admitCaller(await callerOf(ctx));
    if (!isManager(caller)) throw new ConvexError("Only admins and managers can add records from data sources.");
    const orgId = caller.orgId as Id<"organizations">;
    return { orgId, starter: caller.userId as Id<"users">, running: await runningFills(ctx, orgId) };
  },
});

async function requireFill(ctx: ActionCtx): Promise<{ orgId: Id<"organizations">; starter: Id<"users"> }> {
  const { orgId, starter, running } = await ctx.runQuery(internal.addRecords.scope, {});
  checkFillAvailability(running);
  return { orgId, starter };
}

/** About how many people one source finds for the market, with a few of them. Free; nothing is written. */
export const previewMarket = action({
  args: { market: marketValidator, persona: personaValidator, exclude: v.optional(icpExcludeValidator) },
  handler: async (ctx, args): Promise<{ total: number | null; sample: Array<{ name: string; title: string | null; company: string }> }> => {
    // Counting starts nothing, so fills that are already running don't block it.
    const { orgId } = await ctx.runQuery(internal.addRecords.scope, {});
    checkFillAvailability(0);
    if (!marketIsNarrow(args.market)) throw new ConvexError("Pick at least one industry, company size or country.");
    const { quickenrich } = marketQueries(args.market, args.persona, args.exclude);
    try {
      const countryName = (iso: string) => icpGeosToCountries([iso.toLowerCase()])[0];
      const page = await peoplePage(ctx, { query: quickenrich, meta: { customer: orgId, feature: "add_records_preview" }, countryName, baseUrl: process.env.TREG_BASE_URL });
      return {
        total: page.total,
        sample: page.people.slice(0, 5).map((p) => ({ name: p.fullName, title: p.title ?? null, company: p.company.name ?? p.company.domain })),
      };
    } catch (error) {
      if (error instanceof TregRefusal && error.temporary) throw new ConvexError("The free search is busy right now. Try the preview again in a few minutes.");
      throw error;
    }
  },
});

/** Companies one lookup finds by name: each is a call to a source shared with other customers. */
const NAME_LOOKUPS = 25;
/** Domains one lookup names when neither the CRM nor the shared index knows them: a short entry, not a pasted list. */
const DOMAIN_NAME_LOOKUPS = 3;
const NAME_MATCHES = 5;
const REGISTER_BATCH = 100;

type KnownCompany = { domain: string; id?: string; name?: string; industry?: string; country?: string; size?: string; icp?: string };
/** `emails` holds every address the person has: a match may be on one that isn't their main one. */
type KnownPerson = { id: string; fullName: string; email?: string; emails: string[]; linkedinUrl?: string };
export type EntryLookup = {
  /** The companies the CRM or the shared index knows; `id` on the CRM's, `icp` the key of an active ICP whose market it is in. */
  companies: KnownCompany[];
  names: Array<{ name: string; matches: Array<{ domain: string; name: string; id?: string }> }>;
  people: KnownPerson[];
  /** False when the caller's role hides records: one with no id may still exist. */
  seesAll: boolean;
};

const batches = <T>(values: readonly T[], size: number) => Array.from({ length: Math.ceil(values.length / size) }, (_, i) => values.slice(i * size, (i + 1) * size));
const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);

async function registerRows(client: RecordClient, orgId: string, object: "account" | "contact", field: string, values: readonly string[], size = REGISTER_BATCH) {
  const pages = await Promise.all(batches([...new Set(values)], size).map((value) =>
    client.listRegister(orgId, object, { filter: [{ field, op: "in", value: [...value] }], limit: 200 })));
  return pages.flatMap((page) => page.rows);
}

/** The ways a source writes one profile's address. The register compares them as written, so the slug goes in both cases it may have. */
const profileUrls = (url: string) => {
  const slug = /linkedin\.com\/in\/([^/?#\s]+)/i.exec(url)?.[1];
  return slug ? ["https://www.", "https://", "http://www.", "http://", ""].flatMap((prefix) =>
    [...new Set([slug, slug.toLowerCase()])].flatMap((s) => [`${prefix}linkedin.com/in/${s}`, `${prefix}linkedin.com/in/${s}/`])) : [];
};

/** What the CRM, the shared index and (for a name) CompanyEnrich already know about what the user typed. Nothing is written. */
export const lookup = action({
  args: { domains: v.array(v.string()), names: v.array(v.string()), emails: v.array(v.string()), linkedinUrls: v.array(v.string()) },
  handler: async (ctx, args): Promise<EntryLookup> => {
    const caller = await requireCaller(ctx, { read: true });
    if (Math.max(args.domains.length, args.emails.length, args.linkedinUrls.length) > MAX_TARGET_ACCOUNTS) throw new ConvexError(`Look up at most ${MAX_TARGET_ACCOUNTS.toLocaleString("en-US")} records at a time.`);
    if (!may(caller.access, "account", "create") && !may(caller.access, "contact", "create")) throw new ConvexError("Your role can't add records.");
    const client = callerClient(ctx, caller);
    const nameMeta = { customer: caller.orgId, feature: "add_records_name" };

    const asked = [...new Set(args.names.map((name) => name.trim()).filter((name) => name && name.length <= 120))].slice(0, NAME_LOOKUPS);
    const [named, sourced] = await Promise.all([
      Promise.all(batches(asked, FILTERS_MAX).map((batch) => client.listRegister(caller.orgId, "account", {
        filter: nameStartsWithAny(batch), limit: 200,
      }))).then((pages) => pages.flatMap((page) => page.rows)),
      Promise.all(asked.map(async (name) => tregKey("company.enrich")
        // A busy source leaves the name to the CRM's own companies, or to the website the user gives.
        ? companyMatches({ name, meta: nameMeta, baseUrl: process.env.TREG_BASE_URL, timeoutMs: 8_000 }).catch(() => [])
        : [])),
    ]);
    const names = asked.map((name, i) => {
      const own = named.filter((row) => row.title.toLowerCase().startsWith(name.toLowerCase()))
        .flatMap((row) => { const domain = text(row.values.domain); return domain ? [{ domain: normDomain(domain), name: row.title }] : []; });
      return { name, matches: [...new Map([...sourced[i], ...own].map((m) => [m.domain, m])).values()]
        .sort((a, b) => Number(own.some((o) => o.domain === b.domain)) - Number(own.some((o) => o.domain === a.domain))).slice(0, NAME_MATCHES) };
    });

    const domains = [...new Set([...args.domains, ...names.flatMap((n) => n.matches.map((m) => m.domain))].map(normDomain))];
    const [accounts, byEmail, byProfile, shared, icps] = await Promise.all([
      registerRows(client, caller.orgId, "account", "domain", domains),
      registerRows(client, caller.orgId, "contact", "email", args.emails.map((e) => e.toLowerCase())),
      registerRows(client, caller.orgId, "contact", "linkedinUrl", args.linkedinUrls.flatMap(profileUrls), IN_VALUES_MAX),
      // The index is optional: without it the companies are only the CRM's.
      sharedProspectIndexConfigured() && args.domains.length ? clientFor(ctx).lookupShared(args.domains.map(normDomain)).catch((): SharedCompanyDetail[] => []) : [],
      ctx.runQuery(internal.prospectResearch.context, {}),
    ]);

    const companies = new Map<string, KnownCompany>();
    for (const row of shared) {
      const score = previewScore(companyRow({ domain: row.domain, industry: row.industry, country: row.country, employees: row.employeesMin }), icps.gates);
      companies.set(normDomain(row.domain), {
        domain: normDomain(row.domain), name: row.name,
        ...(row.industry ? { industry: row.industry } : {}), ...(row.country ? { country: row.country } : {}), ...(row.sizeBand ? { size: row.sizeBand } : {}),
        ...(score.icpIds[0] ? { icp: score.icpIds[0] } : {}),
      });
    }
    const idOf = new Map<string, string>();
    for (const row of accounts) {
      const domain = normDomain(String(row.values.domain ?? ""));
      idOf.set(domain, row.id);
      companies.set(domain, { ...companies.get(domain), domain, id: row.id, name: row.title });
    }
    const unnamed = [...new Set(args.domains.map(normDomain))].filter((domain) => !companies.has(domain));
    if (unnamed.length <= DOMAIN_NAME_LOOKUPS && tregKey("company.enrich")) {
      await Promise.all(unnamed.map(async (domain) => {
        const name = await companyName({ domain, meta: nameMeta, baseUrl: process.env.TREG_BASE_URL, timeoutMs: 8_000 }).catch(() => null);
        if (name) companies.set(domain, { domain, name });
      }));
    }
    const people = new Map([...byEmail, ...byProfile].map((row): [string, KnownPerson] => {
      const email = text(row.values.email)?.toLowerCase();
      const linkedinUrl = text(row.values.linkedinUrl);
      const emails = allValuesOf(row.values.email, row.values.additionalEmails).map((e) => e.toLowerCase());
      return [row.id, { id: row.id, fullName: row.title, emails, ...(email ? { email } : {}), ...(linkedinUrl ? { linkedinUrl } : {}) }];
    }));
    return {
      companies: [...companies.values()],
      names: names.map((n) => ({ name: n.name, matches: n.matches.map((m) => { const id = idOf.get(m.domain); return id ? { ...m, id } : m; }) })),
      people: [...people.values()],
      seesAll: seesEveryRecord(caller.access, "account") && seesEveryRecord(caller.access, "contact"),
    };
  },
});

export type MarketSize = {
  /** Companies that exist for the market's industries, places and sizes, and how many of them the caller has; null where it can't be known. */
  market: number | null; have: number | null;
};

/** How big each market is, from the counts the ICPs page shows (marketSize.ts). */
export const marketSizes = action({
  args: { markets: v.array(marketValidator) },
  handler: async (ctx, args): Promise<MarketSize[]> => {
    if (args.markets.length > MAX_ICPS) throw new ConvexError(`Size at most ${MAX_ICPS} markets at a time.`);
    const caller = await requireCaller(ctx, { read: true });
    const client = callerClient(ctx, caller);
    return Promise.all(args.markets.map(async (market) => {
      const filter = icpMarketFilter({ ...emptySpec(), market });
      if (!filter) return { market: null, have: null };
      const [total, have] = await Promise.all([
        sharedProspectIndexConfigured() ? marketView(ctx, filter, "sizeBand").then((m) => m.total, () => null) : null,
        client.countSegment(caller.orgId, filter).then((r) => r.total, () => null),
      ]);
      return { market: total, have };
    }));
  },
});

/** Fill the workspace from a described market: every company and buyer the free source (QuickEnrich) finds. */
export const startMarket = action({
  args: { market: marketValidator, persona: personaValidator, exclude: v.optional(icpExcludeValidator) },
  handler: async (ctx, args): Promise<{ jobId: Id<"backgroundJobs"> }> => {
    await requireWritableAgent(ctx);
    const { orgId, starter } = await requireFill(ctx);
    if (!marketIsNarrow(args.market)) throw new ConvexError("Pick at least one industry, company size or country.");
    const what = [args.market.industries.slice(0, 2).join(", "), args.market.countries.map((c) => c.toUpperCase()).join(", ")].filter(Boolean).join(" · ");
    const jobId = await startPopulation(ctx, undefined, orgId, [
      marketRoot(args.market, args.persona, args.exclude),
    ], { title: "Add a market", detail: `Searching ${what || "your market"}…` }, { stage: true, starter });
    return { jobId };
  },
});

/** Hold the named companies as accounts and, unless `buyers` is false, the people at them who match the persona. */
export const startAccounts = action({
  args: { text: v.string(), persona: personaValidator, exclude: v.optional(icpExcludeValidator), buyers: v.optional(v.boolean()) },
  handler: async (ctx, args): Promise<{ jobId: Id<"backgroundJobs">; accounts: number; invalid: string[] }> => {
    await requireWritableAgent(ctx);
    const { orgId, starter } = await requireFill(ctx);
    const { accounts, invalid } = parseAccountList(args.text);
    if (!accounts.length) throw new ConvexError(invalid.length ? `No company domains found (for example "${invalid[0]}" is not a domain).` : "Paste at least one company domain.");
    if (accounts.length > MAX_TARGET_ACCOUNTS) throw new ConvexError(`Add at most ${MAX_TARGET_ACCOUNTS.toLocaleString("en-US")} companies at a time (this list has ${accounts.length.toLocaleString("en-US")}).`);
    const domains = accounts.map((a) => normDomain(a.domain));
    const roots: PopulateTask[] = [{ kind: "accounts", accounts }];
    const buyers = args.buyers !== false;
    for (const q of buyers ? accountQueries(domains, args.persona, args.exclude) : []) {
      roots.push({ kind: "people", source: "quickenrich", query: q.quickenrich });
    }
    const jobId = await startPopulation(ctx, undefined, orgId, roots, {
      title: `Add ${accounts.length.toLocaleString("en-US")} ${accounts.length === 1 ? "account" : "accounts"}`,
      detail: buyers ? "Finding your accounts' buyers…" : "Checking your accounts…",
    }, { stage: true, starter });
    return { jobId, accounts: accounts.length, invalid: invalid.slice(0, 20) };
  },
});

export const recentFills = query({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user || !isManager(user)) return [];
    const runs = await ctx.db.query("stagedRuns").withIndex("by_orgId_and_createdAt", q => q.eq("orgId", user.orgId)).order("desc").take(20);
    return Promise.all(runs.map(async ({ jobId, title, state, createdAt }) => {
      const job = await ctx.db.get(jobId);
      const result = job?.orgId === user.orgId ? fillStatus(job) : { status: null, detail: null };
      return { jobId, title, state, createdAt, ...result };
    }));
  },
});

/** Progress for a direct fill linked from an automation run. */
export const directFill = query({
  args: { jobId: v.id("backgroundJobs") },
  handler: async (ctx, { jobId }) => {
    const user = await getCurrentUser(ctx);
    if (!user) return null;
    const job = await ctx.db.get(jobId);
    if (!job || job.orgId !== user.orgId || !isFillJob(job) || job.href !== "/dashboard/contacts") return null;
    return { title: job.title, phases: job.phases, ...fillStatus(job) };
  },
});

/**
 * The workspace's latest fill, coarsely: the Accounts and Contacts pages reload
 * when it changes. The count moves in steps so a busy fill doesn't reload them
 * on every page of results.
 */
export const fillTick = query({
  args: {},
  handler: async (ctx): Promise<string | null> => {
    const user = await getCurrentUser(ctx);
    if (!user) return null;
    // Reading an inbox is a job too, but fills nothing.
    const job = (await ctx.db.query("backgroundJobs").withIndex("by_orgId_and_startedAt", (q) => q.eq("orgId", user.orgId)).order("desc").take(20)).find(isFillJob);
    if (!job) return null;
    // A fill held for review writes nothing to the lists until it is approved (its approval is a job of its own).
    const staged = await ctx.db.query("stagedRuns").withIndex("by_jobId", (q) => q.eq("jobId", job._id)).unique();
    if (staged) return `${job._id}:staged`;
    return `${job._id}:${job.status}:${Math.floor((job.phases[0]?.count ?? 0) / 250)}`;
  },
});
