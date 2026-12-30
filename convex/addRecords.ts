/**
 * Add records: a manager fills the CRM from the free population sources on
 * demand, without a signup research session. Two ways in, each one tray job
 * on the population pipeline (populateActions.ts):
 *
 *   target accounts  companies the user names: held as accounts, with (unless
 *                    they ask for the companies alone) the people at them who
 *                    match the persona.
 *   chosen accounts  accounts picked in the CRM: the people at them who match
 *                    the persona, checked first for the ones it can't search.
 *   market search    a market the user describes: every company and buyer
 *                    the sources find in it, previewed first.
 *
 * Every call is free ($0 ceiling), as in signup population. Adding a single
 * record by hand goes through records.upsert instead. `lookup` reads what the
 * CRM and the free sources already know about what the user typed, and
 * `marketSizes` how big a market is, before anything starts.
 */
import { requireWritableAgent } from "./agentIdentityData";

import { can } from "./lib/capabilities";
import { crmConnection } from "./lib/crmHistory";
import { ConvexError, v } from "convex/values";
import { action, internalQuery, query, type ActionCtx, type MutationCtx, type QueryCtx } from "./_generated/server";
import { rehearseArg, trialCtx } from "./lib/rehearsal";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { getCurrentUser, isDevAuthBypassEnabled } from "./lib";
import { startPopulation, type PopulateTask } from "./populateActions";
import type { Icp } from "../engine/src/icp";
import { companyMatches, companyName, peoplePage } from "./lib/providers/treg";
import { emptySpec, MAX_ICPS, specFromIcp } from "./lib/icps";
import { icpMarketFilter } from "./lib/icpGap";
import { hiddenFields, may, mayUpsertPeople, mayWriteField, narrowsReads, refuseNarrowed, seesEveryRecord } from "./lib/access";
import { companyRow, previewScore } from "./lib/prospectResearch";
import { accountNamesFor, type RecordClient } from "./lib/recordClient";
import { phoneEndings, phoneSpellings, samePhone } from "./lib/dialer/telnyx";
import type { SharedCompanyDetail } from "./lib/recordContract";
import { marketView, sharedProspectIndexConfigured } from "./marketSize";
import { accessFor } from "./permissions";
import { admitCaller, callerClient, callerOf, clientFor, requireCaller } from "./records";
import { icpGeosToCountries } from "./lib/researchPipeline";
import { normDomain } from "./lib/peopleSources";
import { TregRefusal } from "./lib/treg";
import {
  accountQueries, DOMAIN_RE, MAX_CHOSEN_ACCOUNTS, MAX_PLAN_COMPANIES, MAX_TARGET_ACCOUNTS, marketIsNarrow, marketQueries, nameStartsWithAny, parseAccountList, type NamedAccount, type Persona,
} from "./lib/addRecords";
import { icpExcludeValidator, type IcpSpec, type IcpExclude } from "../modules/kernel/icpSpec";
import { readIcps, readIcpNodes } from "./lib/icpsInterface";
import { fakeModel } from "./lib/modules/ai";
import { fillStatus, MAX_RUNNING, runningFills } from "./lib/fillRecovery";
import { isFillJob } from "./lib/jobPhases";
import { knowsExisting } from "./staging";
import { FILTERS_MAX, IN_VALUES_MAX, type ListFilter } from "./lib/objects/listSpec";
import { nameKey } from "./lib/objects/duplicates";
import { allValuesOf } from "./lib/objects/registry";
import type { Asked } from "./lib/stagingValidators";
import type { ImportPeopleArgs } from "../modules/kernel/automation";
import { listOf, parseQuery } from "../modules/kernel/icpQuery";
import { maySaveKey, searchOff, tregSet } from "./lib/providers/key";
import { integrationEnabled } from "./lib/integrationsAvailable";
import { namedLeads } from "./lib/research/webProspects";
import { chatgptConnected } from "./chatgptAuth";

const personaValidator = v.object({ levels: v.array(v.string()), departments: v.array(v.string()), titles: v.array(v.string()), countries: v.optional(v.array(v.string())) });
const marketValidator = v.object({ industries: v.array(v.string()), employeeBands: v.array(v.string()), countries: v.array(v.string()) });

/** Whether a member (with the capabilities of a workspace role, lib.ts withRole) holds imports.run. */
const isManager = (who: { role: string; capabilities?: readonly string[] }) => can(who, "imports.run");

/** Whether to offer connecting HubSpot or Salesforce: this person can, a key can be saved here, and neither is connected yet. */
async function mayConnectCrm(ctx: QueryCtx, user: NonNullable<Awaited<ReturnType<typeof getCurrentUser>>>) {
  if (!can(user, "integrations.manage") || !process.env.TOKEN_ENCRYPTION_KEY?.trim()) return false;
  const connected = await Promise.all((["hubspot", "salesforce"] as const).map((provider) => crmConnection(ctx, user.orgId, provider)));
  return !connected.some((connection) => connection?.isActive);
}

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
    const canRun = isManager(user) && !access.preview;
    // Choosing what a search found takes seeing every record (staging.ts reviewedRun).
    const configured = await tregSet(ctx, user.orgId);
    // Without a data source, a person's own ChatGPT plan searches the web, a few companies at a time (webProspectActions.ts).
    const plan = configured || !integrationEnabled("chatgpt") ? null : { connected: await chatgptConnected(ctx, user._id) };
    return { canRun, canChoose: canRun && !narrowsReads(access), canAddPerson: mayUpsertPeople(access), mayPhone: mayWriteField(access, "contact", "phone"), mayCompany: may(access, "account", "create"), configured, plan, mayTurnOn: maySaveKey(user) && !access.preview, mayConnectCrm: !access.preview && await mayConnectCrm(ctx, user), icps, start };
  },
});

/** Whether the workspace already runs as many fills as it may: an auto-import waits for a free one instead of failing. */
export async function fillsFull(ctx: QueryCtx, orgId: Id<"organizations">): Promise<boolean> {
  return (await runningFills(ctx, orgId)) >= MAX_RUNNING;
}

async function checkFillAvailability(ctx: Parameters<typeof tregSet>[0], orgId: string, running: number) {
  if (!(await tregSet(ctx, orgId))) throw new ConvexError(searchOff());
  checkRunning(running);
}

function checkRunning(running: number) {
  if (running >= MAX_RUNNING) throw new ConvexError(`${running} fills are already running. Wait for one to finish, then try again.`);
}

function marketRoot(market: IcpSpec["market"], persona: Persona, exclude?: IcpExclude): Extract<PopulateTask, { source: "quickenrich" }> {
  return { kind: "people", source: "quickenrich", query: marketQueries(market, persona, exclude).quickenrich };
}

/** The executor checks the approved member in this transaction. */
export async function importIcpPeople(
  ctx: MutationCtx, orgId: Id<"organizations">, actsAs: Id<"users">, icpKey: string, args: ImportPeopleArgs, ruleId?: Id<"automationRules">,
): Promise<Id<"backgroundJobs">> {
  const icp = (await readIcps(ctx, orgId)).find((row) => row.key === icpKey && row.active);
  if (!icp) throw new ConvexError("The ICP is no longer active.");
  const { market, persona, exclude } = icp.spec;
  if (!marketIsNarrow(market)) throw new ConvexError("Pick at least one industry, company size or country on the ICP.");
  const fake = args.review === "hold" && isDevAuthBypassEnabled() && fakeModel();
  if (!fake) await checkFillAvailability(ctx, orgId, await runningFills(ctx, orgId));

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
  if (fake) for (const root of roots) root.transport = "fake";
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
    return { orgId, starter: caller.userId as Id<"users">, running: await runningFills(ctx, orgId, true), plan: await chatgptConnected(ctx, caller.userId as Id<"users">) };
  },
});

/** Who starts a search, and what it runs on: the workspace's data source, else (`onPlan`) the starter's own ChatGPT plan. */
async function requireFill(ctx: ActionCtx): Promise<{ orgId: Id<"organizations">; starter: Id<"users">; onPlan: boolean }> {
  const { orgId, starter, running, plan } = await ctx.runQuery(internal.addRecords.scope, {});
  const onPlan = !(await tregSet(ctx, orgId));
  if (onPlan && !plan) throw new ConvexError(integrationEnabled("chatgpt") ? CONNECT_PLAN : searchOff());
  checkRunning(running);
  return { orgId, starter, onPlan };
}

const CONNECT_PLAN = `Connect your ChatGPT plan in Integrations and Canon can search the web for up to ${MAX_PLAN_COMPANIES} companies at a time. For larger lists an admin can add a data source key in Settings → Data providers.`;
const checkPlanCompanies = (n: number) => {
  if (n > MAX_PLAN_COMPANIES) throw new ConvexError(`On a ChatGPT plan Canon looks at ${MAX_PLAN_COMPANIES} companies at a time (this is ${n.toLocaleString("en-US")}). Choose fewer.`);
};

/** About how many people one source finds for the market, with a few of them. Free; nothing is written. */
export const previewMarket = action({
  args: { market: marketValidator, persona: personaValidator, exclude: v.optional(icpExcludeValidator) },
  handler: async (ctx, args): Promise<{ total: number | null; sample: Array<{ name: string; title: string | null; company: string }> }> => {
    // Counting starts nothing, so fills that are already running don't block it.
    const { orgId, plan } = await ctx.runQuery(internal.addRecords.scope, {});
    if (plan && !(await tregSet(ctx, orgId))) throw new ConvexError(`A search on a ChatGPT plan has no preview. Start it: it finds up to about ${MAX_PLAN_COMPANIES} companies and holds them for review.`);
    await checkFillAvailability(ctx, orgId, 0);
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
/** People one lookup finds by name or number: a form's one person, not a list's. */
const PERSON_LOOKUPS = 3;
const REGISTER_BATCH = 100;

type KnownCompany = { domain: string; id?: string; name?: string; industry?: string; country?: string; size?: string; icp?: string };
/** `emails` holds every address the person has: a match may be on one that isn't their main one. */
type KnownPerson = {
  id: string; fullName: string; email?: string; emails: string[]; linkedinUrl?: string;
  /** What tells two people of one name apart, where the caller may see it. */
  title?: string; company?: string; accountId?: string; phones?: string[];
};
export type EntryLookup = {
  /** The companies the CRM or the shared index knows; `id` on the CRM's, `icp` the key of an active ICP whose market it is in. */
  companies: KnownCompany[];
  names: Array<{ name: string; failed: boolean; matches: Array<{ domain: string; name: string; id?: string }>;
    /** The CRM's companies of that name with no website. */
    unsited?: Array<{ id: string; name: string }> }>;
  people: KnownPerson[];
  /** False when the caller's role hides records: one with no id may still exist. */
  seesAll: boolean;
};

const batches = <T>(values: readonly T[], size: number) => Array.from({ length: Math.ceil(values.length / size) }, (_, i) => values.slice(i * size, (i + 1) * size));
const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);

export async function registerRows(client: RecordClient, orgId: string, object: "account" | "contact", field: string, values: readonly string[], size = REGISTER_BATCH) {
  const pages = await Promise.all(batches([...new Set(values)], size).map((value) =>
    client.listRegister(orgId, object, { filter: [{ field, op: "in", value: [...value] }], limit: 200 })));
  return pages.flatMap((page) => page.rows);
}

/** The ways a source writes one profile's address. The register compares them as written, so the slug goes in both cases it may have. */
export const profileUrls = (url: string) => {
  const slug = /linkedin\.com\/in\/([^/?#\s]+)/i.exec(url)?.[1];
  return slug ? ["https://www.", "https://", "http://www.", "http://", ""].flatMap((prefix) =>
    [...new Set([slug, slug.toLowerCase()])].flatMap((s) => [`${prefix}linkedin.com/in/${s}`, `${prefix}linkedin.com/in/${s}/`])) : [];
};

/** Everyone with that number. Their first is found however it is written, a further one in the usual spellings (phoneSpellings). */
export async function peopleAt(client: RecordClient, orgId: string, phone: string, seesMore: boolean) {
  const endings = phoneEndings(phone);
  if (!endings.length) return [];
  const filter: ListFilter[] = [...endings.map((value) => ({ field: "phone", op: "contains" as const, value })), ...(seesMore ? [{ field: "additionalPhones", op: "hasAny" as const, value: phoneSpellings(phone) }] : [])].map((f, i) => ({ ...f, orGroup: i + 1 }));
  const { rows } = await client.listRegister(orgId, "contact", { filter, limit: 200 });
  return rows.filter((row) => allValuesOf(row.values.phone, row.values.additionalPhones).some((known) => samePhone(known, phone)));
}

/** Everyone one of these names starts, or who has one of these numbers. A role that can't see numbers finds nobody by one. */
async function namesakes(client: RecordClient, orgId: string, names: readonly string[], phones: readonly string[], hidden: readonly string[]) {
  const find = (filter: ListFilter[]) => client.listRegister(orgId, "contact", { filter, limit: 200 }).then((page) => page.rows);
  const [named, reached] = await Promise.all([
    Promise.all(names.slice(0, PERSON_LOOKUPS).map((name) => find([{ field: "fullName", op: "startsWith", value: name }]).then((rows) => rows.slice(0, NAME_MATCHES)))),
    Promise.all(hidden.includes("phone") ? [] : phones.slice(0, PERSON_LOOKUPS).map((phone) => peopleAt(client, orgId, phone, !hidden.includes("additionalPhones")))),
  ]);
  return [...named, ...reached].flat();
}

/** What the CRM, the shared index and (for a name) CompanyEnrich already know about what the user typed. Nothing is written. */
export const lookup = action({
  args: { domains: v.array(v.string()), names: v.array(v.string()), emails: v.array(v.string()), linkedinUrls: v.array(v.string()),
    /** One person's name and number as typed, to find them by. */
    people: v.optional(v.array(v.string())), phones: v.optional(v.array(v.string())) },
  handler: async (ctx, args): Promise<EntryLookup> => {
    const caller = await requireCaller(ctx, { read: true });
    if (Math.max(args.domains.length, args.emails.length, args.linkedinUrls.length) > MAX_TARGET_ACCOUNTS) throw new ConvexError(`Look up at most ${MAX_TARGET_ACCOUNTS.toLocaleString("en-US")} records at a time.`);
    // Someone who may add nothing can still find who is here, to write down what they said.
    const adds = may(caller.access, "account", "create") || may(caller.access, "contact", "create");
    if (!adds && ![args.people, args.phones, args.emails, args.linkedinUrls].some((asked) => asked?.length)) throw new ConvexError("Your role can't add records.");
    const client = callerClient(ctx, caller);
    const nameMeta = { customer: caller.orgId, feature: "add_records_name" };
    const searchable = adds && await tregSet(ctx, caller.orgId);
    const hidden = hiddenFields(caller.access, "contact");

    const asked = [...new Set(args.names.map((name) => name.trim()).filter((name) => name && name.length <= 120))].slice(0, NAME_LOOKUPS);
    // "Acme Ltd" finds the "Acme" the CRM has too.
    const called = (row: { title: string }, name: string) => row.title.toLowerCase().startsWith(name.toLowerCase()) || nameKey(row.title) === nameKey(name);
    const starts = [...new Set(asked.flatMap((name) => [name, nameKey(name)].filter(Boolean)))];
    const [named, sourced] = await Promise.all([
      Promise.all(batches(starts, FILTERS_MAX).map((batch) => client.listRegister(caller.orgId, "account", {
        filter: nameStartsWithAny(batch), limit: 200,
      }))).then((pages) => pages.flatMap((page) => page.rows)),
      Promise.all(asked.map(async (name) => searchable
        // A busy source leaves the name to the CRM's own companies, or to the website the user gives.
        ? companyMatches(ctx, { name, meta: nameMeta, baseUrl: process.env.TREG_BASE_URL, timeoutMs: 8_000 }).catch(() => null)
        : null)),
    ]);
    const names = asked.map((name, i) => {
      const own = named.filter((row) => called(row, name))
        .flatMap((row) => { const domain = text(row.values.domain); return domain ? [{ domain: normDomain(domain), name: row.title }] : []; });
      const unsited = named.filter((row) => !text(row.values.domain) && called(row, name)).slice(0, NAME_MATCHES).map((row) => ({ id: row.id, name: row.title }));
      return { name, failed: sourced[i] === null, ...(unsited.length ? { unsited } : {}), matches: [...new Map([...(sourced[i] ?? []), ...own].map((m) => [m.domain, m])).values()]
        .sort((a, b) => Number(own.some((o) => o.domain === b.domain)) - Number(own.some((o) => o.domain === a.domain))).slice(0, NAME_MATCHES) };
    });

    const domains = [...new Set([...args.domains, ...names.flatMap((n) => n.matches.map((m) => m.domain))].map(normDomain))];
    const [accounts, byEmail, byProfile, byPerson, shared, icps] = await Promise.all([
      registerRows(client, caller.orgId, "account", "domain", domains),
      registerRows(client, caller.orgId, "contact", "email", args.emails.map((e) => e.toLowerCase())),
      registerRows(client, caller.orgId, "contact", "linkedinUrl", args.linkedinUrls.flatMap(profileUrls), IN_VALUES_MAX),
      namesakes(client, caller.orgId, (args.people ?? []).map((n) => n.trim()).filter((n) => n.length > 1 && n.length <= 120), args.phones ?? [], hidden),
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
    if (unnamed.length <= DOMAIN_NAME_LOOKUPS && searchable) {
      await Promise.all(unnamed.map(async (domain) => {
        const name = await companyName(ctx, { domain, meta: nameMeta, baseUrl: process.env.TREG_BASE_URL, timeoutMs: 8_000 }).catch(() => null);
        if (name) companies.set(domain, { domain, name });
      }));
    }
    // Where each works is for the one person being added; a list only asks who is there.
    const placed = args.people || args.phones ? [...byEmail, ...byProfile, ...byPerson] : [];
    const at = placed.length ? await accountNamesFor(client, caller.orgId, placed.map((row) => row.accountId ?? "")) : {};
    const people = new Map([...byEmail, ...byProfile, ...byPerson].map((row): [string, KnownPerson] => {
      const email = text(row.values.email)?.toLowerCase();
      const linkedinUrl = text(row.values.linkedinUrl);
      const emails = allValuesOf(row.values.email, row.values.additionalEmails).map((e) => e.toLowerCase());
      return [row.id, { id: row.id, fullName: row.title, emails, ...(email ? { email } : {}), ...(linkedinUrl ? { linkedinUrl } : {}),
        ...(text(row.values.title) ? { title: text(row.values.title) } : {}), ...(row.accountId && at[row.accountId] ? { company: at[row.accountId], accountId: row.accountId } : {}),
        ...(!hidden.includes("phone") ? { phones: allValuesOf(row.values.phone, row.values.additionalPhones) } : {}) }];
    }));
    return {
      companies: [...companies.values()],
      names: names.map((n) => ({ ...n, matches: n.matches.map((m) => { const id = idOf.get(m.domain); return id ? { ...m, id } : m; }) })),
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

const askedOf = ({ market, persona, icpKey }: Asked): Asked => ({ market, persona, ...(icpKey ? { icpKey } : {}) });

/** Fill the workspace from a described market: every company and buyer the free source (QuickEnrich) finds. */
export const startMarket = action({
  args: {
    market: marketValidator, persona: personaValidator, exclude: v.optional(icpExcludeValidator),
    /** The saved ICP the search starts from: people left out of its review are passed on for that ICP's daily imports. */
    icpKey: v.optional(v.string()),
    ...rehearseArg,
  },
  handler: async (real, { rehearse, ...args }): Promise<{ jobId: Id<"backgroundJobs"> }> => {
    const ctx = trialCtx(real, rehearse);
    await requireWritableAgent(ctx);
    const { orgId, starter, onPlan } = await requireFill(ctx);
    if (!marketIsNarrow(args.market)) throw new ConvexError("Pick at least one industry, company size or country.");
    const what = [args.market.industries.slice(0, 2).join(", "), args.market.countries.map((c) => c.toUpperCase()).join(", ")].filter(Boolean).join(" · ");
    const { market, persona, exclude } = args;
    const jobId = await startPopulation(ctx, undefined, orgId, [
      onPlan ? { kind: "web", ask: { market, persona, exclude } } : marketRoot(market, persona, exclude),
    ], { title: "Add a market", detail: `Searching ${what || "your market"}…` }, { stage: true, starter, asked: askedOf(args) });
    return { jobId };
  },
});

/** Hold the named companies as accounts and, unless `buyers` is false, the people at them who match the persona. */
export const startAccounts = action({
  args: { text: v.string(), persona: personaValidator, exclude: v.optional(icpExcludeValidator), buyers: v.optional(v.boolean()), ...rehearseArg },
  handler: async (real, { rehearse, ...args }): Promise<{ jobId: Id<"backgroundJobs">; accounts: number; invalid: string[] }> => {
    const ctx = trialCtx(real, rehearse);
    await requireWritableAgent(ctx);
    const { orgId, starter, onPlan } = await requireFill(ctx);
    const { accounts, invalid } = parseAccountList(args.text);
    if (!accounts.length) throw new ConvexError(invalid.length ? `No company domains found (for example "${invalid[0]}" is not a domain).` : "Paste at least one company domain.");
    if (accounts.length > MAX_TARGET_ACCOUNTS) throw new ConvexError(`Add at most ${MAX_TARGET_ACCOUNTS.toLocaleString("en-US")} companies at a time (this list has ${accounts.length.toLocaleString("en-US")}).`);
    const buyers = args.buyers !== false;
    if (onPlan && !buyers) throw new ConvexError("Adding companies alone needs no search. Add them as a list, or ask for their buyers too.");
    const jobId = await startPopulation(ctx, undefined, orgId, accountRoots(accounts, buyers ? args : null, onPlan), {
      title: `Add ${accounts.length.toLocaleString("en-US")} ${accounts.length === 1 ? "account" : "accounts"}`,
      detail: buyers ? "Finding your accounts' buyers…" : "Checking your accounts…",
    }, { stage: true, starter });
    return { jobId, accounts: accounts.length, invalid: invalid.slice(0, 20) };
  },
});

/** The companies named, and the people at them who match the persona: what every search at named companies starts. */
function accountRoots(accounts: NamedAccount[], buyers: { persona: Persona; exclude?: IcpExclude } | null, onPlan: boolean): PopulateTask[] {
  if (onPlan && buyers) {
    checkPlanCompanies(accounts.length);
    const ask = { market: emptySpec().market, persona: buyers.persona, exclude: buyers.exclude };
    // One after the other in two lanes: a plan refuses many calls at once.
    return [0, 1].map((lane) => namedLeads(accounts).filter((_, i) => i % 2 === lane)).filter((leads) => leads.length).map((leads) => ({ kind: "web", ask, leads, named: true }));
  }
  return [
    { kind: "accounts", accounts },
    ...(buyers ? accountQueries(accounts.map((a) => normDomain(a.domain)), buyers.persona, buyers.exclude) : [])
      .map((q): PopulateTask => ({ kind: "people", source: "quickenrich", query: q.quickenrich })),
  ];
}

export type ChosenAccount = { id: string; name: string; domain: string | null; /** People the CRM already has there. */ people: number; /** They buy from us already (lib/customers.ts): searched only when asked for. */ customer: boolean; skip: null | "no_website" | "do_not_contact" };
/** `gone`: how many of the ids are archived, deleted or not the caller's to see. */
export type ChosenAccounts = { accounts: ChosenAccount[]; gone: number };
/** Reads of people per company in flight at once. */
const PEOPLE_READS = 20;

/** The accounts a person picked, each with the people already there and why it can't be searched, if it can't. */
async function readChosen(ctx: ActionCtx, accountIds: readonly string[]): Promise<ChosenAccounts> {
  const ids = [...new Set(accountIds.map((id) => id.trim()).filter(Boolean))];
  if (!ids.length || ids.length > MAX_CHOSEN_ACCOUNTS) throw new ConvexError(`Choose between 1 and ${MAX_CHOSEN_ACCOUNTS} accounts at a time.`);
  const caller = await requireCaller(ctx);
  // The review adds through a role that sees every record: without one, the search would find people its starter can't add.
  if (!isManager(caller)) throw new ConvexError("Only admins and managers can add records from data sources.");
  refuseNarrowed(caller.access, "finding buyers at several accounts");
  // Adding a person also writes their company, as the review does (staging.ts checkSelection).
  if (!mayUpsertPeople(caller.access) || !may(caller.access, "account", "create") || !may(caller.access, "account", "edit")) throw new ConvexError("Your role can't add people and their companies, so it can't search for them. Ask an admin or manager.");
  const orgId = caller.orgId as Id<"organizations">;
  const client = callerClient(ctx, caller);
  const { rows } = await client.listRegister(orgId, "account", { filter: [{ field: "id", op: "in", value: ids }], limit: MAX_CHOSEN_ACCOUNTS });
  const found = new Map(rows.map((row) => [row.id, row]));
  const named = ids.flatMap((id) => {
    const row = found.get(id);
    const domain = normDomain(text(row?.values.domain) ?? "");
    return row ? [{ id, name: row.title, domain: DOMAIN_RE.test(domain) ? domain : null, customer: row.values.isCustomer === true }] : [];
  });
  const reachable = named.filter((a) => a.domain !== null);
  // A blocked domain blocks every address there. One nobody has asks about the domain alone, not a blocked person.
  const verdicts = reachable.length ? await ctx.runQuery(internal.suppressions.checkIdentifiers, { orgId, purpose: "manual_action", identifiers: reachable.map((a) => ({ email: `canon-asks-about-the-domain@${a.domain}` })) }) : [];
  const blocked = new Set(reachable.filter((_, i) => verdicts[i].email.blocked).map((a) => a.id));
  const people = new Map<string, number>();
  for (const some of batches(named, PEOPLE_READS)) {
    const pages = await Promise.all(some.map((a) => client.listContacts(orgId, { filter: { accountIds: [a.id] }, limit: 1 })));
    some.forEach((a, i) => people.set(a.id, pages[i].total));
  }
  return {
    accounts: named.map((a) => ({ ...a, people: people.get(a.id) ?? 0, skip: a.domain === null ? "no_website" : blocked.has(a.id) ? "do_not_contact" : null })),
    gone: ids.length - named.length,
  };
}

/** What a search for buyers at these accounts would cover, before it starts. Nothing is written or spent. */
export const chosenAccounts = action({
  args: { accountIds: v.array(v.string()) },
  handler: async (ctx, { accountIds }): Promise<ChosenAccounts> => readChosen(ctx, accountIds),
});

/** Find the people who match the persona at accounts picked in the CRM, and hold them for review. Free sources only. */
export const startBuyers = action({
  args: {
    accountIds: v.array(v.string()),
    /** Who to find; left out, the buyers of `icpKey`, or of the workspace's first active ICP. */
    persona: v.optional(personaValidator), exclude: v.optional(icpExcludeValidator), icpKey: v.optional(v.string()),
  },
  handler: async (ctx, args): Promise<{ jobId: Id<"backgroundJobs">; searched: number; skipped: ChosenAccount[]; gone: number }> => {
    await requireWritableAgent(ctx);
    const { orgId, starter, onPlan } = await requireFill(ctx);
    const { accounts, gone } = await readChosen(ctx, args.accountIds);
    const companies = accounts.flatMap(({ id, name, domain, skip }) => (domain !== null && !skip ? [{ id, name, domain }] : []));
    if (!companies.length) throw new ConvexError("None of these accounts can be searched. Each needs a website, and can't be archived or on your do-not-contact list.");
    let buyers: { persona: Persona; exclude?: IcpExclude };
    if (args.persona) buyers = { persona: args.persona, exclude: args.exclude };
    else {
      const setup = await ctx.runQuery(api.addRecords.context, {});
      const spec = setup?.icps.find((icp) => (args.icpKey ? icp.key === args.icpKey : icp.active))?.spec;
      if (!spec) throw new ConvexError(args.icpKey ? "That ICP is gone. Name one of the ICPs this workspace has, or the roles to find." : "This workspace has no active ICP. Name the roles to find.");
      buyers = spec;
    }
    const { levels, departments, titles, countries } = buyers.persona;
    const jobId = await startPopulation(ctx, undefined, orgId, accountRoots(companies.map(({ domain, name }) => ({ domain, name })), buyers, onPlan), {
      // Lists of jobs show it to members who may not see the account, so it names none.
      title: `Buyers at ${companies.length} ${companies.length === 1 ? "account" : "accounts"}`, detail: "Finding your accounts' buyers…",
    }, {
      stage: true, starter, companies,
      asked: { market: emptySpec().market, persona: { levels, departments, titles, ...(countries ? { countries } : {}) } },
    });
    return { jobId, searched: companies.length, skipped: accounts.filter((a) => a.skip), gone };
  },
});

export const recentFills = query({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user || !isManager(user)) return [];
    const runs = ctx.db.query("stagedRuns");
    const knows = knowsExisting(await accessFor(ctx, user));
    const permitted = knows
      ? runs.withIndex("by_orgId_and_createdAt", q => q.eq("orgId", user.orgId))
      : runs.withIndex("by_orgId_and_newRows_and_createdAt", q => q.eq("orgId", user.orgId).eq("newRows", undefined));
    const visible = (await permitted.order("desc").take(knows ? 20 : 100)).filter((run) => knows || !run.companies).slice(0, 20);
    return Promise.all(visible.map(async ({ jobId, title, state, createdAt }) => {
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

/** Read where every page loads it, under api.shell; here for the callers of this path. */
export { fillTick } from "./shell";
