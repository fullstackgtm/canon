/**
 * Staged fills (lib/staging.ts): a Market or Companies fill collects its
 * accounts and contacts here instead of writing them to the CRM. When the
 * fill finishes the run is ready for review; a manager explores it on the
 * review page and approves a selection, which an approval job writes through
 * the record service (fill-only, like every population write). Unapproved
 * runs are dropped after STAGED_TTL_MS.
 */
import { callState } from "./lib/providers/treg";
import { MAX_JOB_MS, FILL_GRACE_MS, canProgress, cancelRetry, fillStatus } from "./lib/fillRecovery";
import { unionSources, type CandidateSource } from "./lib/tam/dedupe";
import { can } from "./lib/capabilities";
import { ConvexError, v, type Infer } from "convex/values";
import { action, internalAction, internalMutation, internalQuery, mutation, query, type ActionCtx, type MutationCtx, type QueryCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { getCurrentUser, memberInOrg, requireUser } from "./lib";
import { notifyMembers } from "./lib/notifications";
import { accessAs, accessFor } from "./permissions";
import { lockedFields, mayUpsertPeople, narrowsReads, scopeFor, seesEveryRecord, type Access } from "./lib/access";
import { importWriteError, requireImportAccess } from "./lib/csvImportAccess";
import { clientFor } from "./records";
import { markOnboardingStep } from "./onboarding";
import { REVIEW_WAITS } from "./lib/overnight";
import type { RecordClient } from "./lib/recordClient";
import type { AccountInput, ContactInput } from "./lib/recordContract";
import { linkedinKey } from "./lib/objects/duplicates";
import { companyRootDomain } from "./lib/tam/siteExtract";
import { workspaceDomainOf } from "./lib/workspaceDomain";
import { batchKey, normDomain } from "./lib/peopleSources";
import {
  LANDED_MAX, NONE, accountDims, cellFromKey, cellKey, choiceFor, choiceKeeps, contactDims, contactKey, hasKeywords, keywordsPass, needsCount, selectionOf, selects, seniorityOf, totalsOf,
  type Cell, type Choice, type Dims, type Selection, type StagedKind,
} from "./lib/staging";
import { selectionValidator, stagedAccount, stagedContact, type Asked, type SearchedCompanies } from "./lib/stagingValidators";
import { fitChecker, whyBuyer } from "./lib/stagedFit";
import { LEVELS } from "../modules/kernel/icpVocabulary";
import { readIcps } from "./lib/icpsInterface";

/** How long an unapproved run is kept. */
export const STAGED_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const REVIEW_TTL_MS = 90 * 86_400_000;
/** Records one approval step reads (and writes, at most). */
const PROMOTE_PAGE = 500;
/** Records one discard step deletes. */
const PURGE_PAGE = 1000;
/** Cells a run's review reads; a run past this many combinations shows a partial breakdown. */
const CELLS_MAX = 8000;
/** Bound the extra admission read for approvers with field locks. */
const FIELD_CHECK_MAX = 8000;
/** Companies that check looks up one by one, within what one mutation may read. */
const COMPANY_CHECK_MAX = 2000;
/** Records one keyword-count step reads. */
const KEYWORD_PAGE = 4000;
/** Records one page of the review's list shows, and how many it may read past to find them. */
const ROWS_MAX = 100;
const ROWS_SCAN = 2000;
/** Companies one page of a review by company shows, the people it reads at each, and how many of those it lists. */
const COMPANIES_PAGE = 20;
const COMPANY_PEOPLE_READ = 200;
const COMPANY_PEOPLE_MAX = 50;
/** Records one click may tick, a company's people included. */
const CHOOSE_MAX = 4000;
/** Longer than one page can take: an approval that noted nothing for this long lost its action (an action runs once, and may die with its machine). */
const APPROVAL_QUIET_MS = 12 * 60_000;
/** Lookups per record-service call when marking records already in the CRM. */
const LOOKUP_BATCH = 100;

/** Whether a member (with the capabilities of a workspace role, lib.ts withRole) holds imports.run. */
const isManager = (who: { role: string; capabilities?: readonly string[] }) => can(who, "imports.run");

const dimsOf = (r: Doc<"stagedRecords">): Dims => ({
  region: r.region, industry: r.industry, sizeBand: r.sizeBand, existing: r.existing,
  ...(r.seniority !== undefined ? { seniority: r.seniority } : {}),
  ...(r.department !== undefined ? { department: r.department } : {}),
});

type CellChange = { count?: number; out?: number; in?: number };
async function changeCell(ctx: MutationCtx, jobId: Id<"backgroundJobs">, cell: string, by: CellChange) {
  const row = await ctx.db.query("stagedCells").withIndex("by_jobId_and_cell", (q) => q.eq("jobId", jobId).eq("cell", cell)).unique();
  const next = {
    count: (row?.count ?? 0) + (by.count ?? 0),
    ...(by.out ? { out: (row?.out ?? 0) + by.out } : {}), ...(by.in ? { in: (row?.in ?? 0) + by.in } : {}),
  };
  if (row) await ctx.db.patch(row._id, next);
  else if (next.count > 0) await ctx.db.insert("stagedCells", { jobId, cell, ...next });
}
/** Count one record in (or, with -1, out of) a cell, with the tick it carries. */
const bumpCell = (ctx: MutationCtx, jobId: Id<"backgroundJobs">, cell: string, by: 1 | -1, choice?: Choice) =>
  changeCell(ctx, jobId, cell, { count: by, ...(choice ? { [choice]: by } : {}) });

async function readCells(ctx: QueryCtx | MutationCtx, jobId: Id<"backgroundJobs">, knows = true) {
  const rows = await ctx.db.query("stagedCells").withIndex("by_jobId_and_cell", (q) => q.eq("jobId", jobId)).take(CELLS_MAX + 1);
  const cells = rows.slice(0, CELLS_MAX).map((r) => cellFromKey(r.cell, r.count, r));
  return { cells: knows ? cells : blindCells(cells), truncated: rows.length > CELLS_MAX };
}

/**
 * Whether the viewer may see which staged records the CRM already has (CP14).
 * A record is marked `existing` against the whole register, so it tells that
 * a company or person exists: only a viewer who sees all of them is told.
 * Other viewers see ordinary runs without that flag and cannot read new-only runs or searches at picked accounts.
 */
export function knowsExisting(access: Access): boolean {
  return seesEveryRecord(access, "account") && seesEveryRecord(access, "contact");
}

/** Cells as a viewer who is not told what the CRM has sees them: none existing. */
function blindCells(cells: Cell[]): Cell[] {
  const merged = new Map<string, Cell>();
  for (const c of cells) {
    const dims = { ...c.dims, existing: false };
    const key = cellKey(c.kind, dims);
    const prior = merged.get(key);
    merged.set(key, { ...c, dims, count: (prior?.count ?? 0) + c.count, out: (prior?.out ?? 0) + (c.out ?? 0), in: (prior?.in ?? 0) + (c.in ?? 0) });
  }
  return [...merged.values()];
}

/** A selection as such a viewer may make it: "new only" or "only those" would split on what they are not told. */
const blindSelection = <S extends { existing?: "new" | "existing" }>(s: S, knows: boolean): S => (knows ? s : { ...s, existing: undefined });

// ───────────────────────────── Collecting ─────────────────────────────

/** Hold a new fill for review: its run, and the tray job's link to the review page. */
export const create = internalMutation({
  args: { jobId: v.id("backgroundJobs"), orgId: v.id("organizations"), title: v.string() },
  handler: createStagedRun,
});

export async function heldImportBlock(ctx: MutationCtx, orgId: Id<"organizations">, icpKey: string) {
  const now = Date.now();
  const open = (state: "collecting" | "ready" | "approving") => ctx.db.query("stagedRuns")
    .withIndex("by_orgId_and_icpKey_and_state", q => {
      const key = q.eq("orgId", orgId).eq("icpKey", icpKey).eq("state", state);
      return state === "ready" ? key.gt("expiresAt", now) : key;
    });
  for (const run of await open("approving").order("desc").take(5)) {
    const job = run.approval && await ctx.db.get(run.approval.jobId);
    if (job?.orgId === orgId && canProgress(job, now)) return { jobId: run.jobId, reason: "An import for this ICP is being approved." };
  }
  // A paused investigation stays collecting alongside a fill. Settle lost tasks before checking for partial results.
  for (const run of await open("collecting").order("desc").take(5)) {
    const job = await ctx.db.get(run.jobId);
    if (!job || job.orgId !== orgId) continue;
    if (canProgress(job, now)) return { jobId: run.jobId, reason: "An import for this ICP is still running." };
    if (job.status === "processing" && job.fillOrigin) await ctx.runMutation(internal.populateActions.finishJob, { jobId: run.jobId });
  }
  const ready = await open("ready").take(5);
  for (const run of ready) {
    const job = await ctx.db.get(run.jobId);
    if (!job?.fillPlan?.retryAt) return { jobId: run.jobId, reason: REVIEW_WAITS };
    if (canProgress(job, now)) return { jobId: run.jobId, reason: "An import for this ICP is waiting to retry." };
    if (job.orgId === orgId) await ctx.runMutation(internal.populateActions.finishJob, { jobId: run.jobId });
  }
  if (ready.length > 4) return { reason: "Earlier imports are still being checked." };
  const signup = await ctx.db.query("backgroundJobs").withIndex("by_orgId_and_staged_and_strategy_and_sessionId", q =>
    q.eq("orgId", orgId).eq("fillPlan.staged", false).eq("fillPlan.strategy", undefined).gt("fillPlan.sessionId", undefined)).first();
  return signup && canProgress(signup, now) ? { jobId: signup._id, reason: "The signup import is still in progress." } : null;
}

export async function createStagedRun(ctx: MutationCtx, a: {
  jobId: Id<"backgroundJobs">; orgId: Id<"organizations">; title: string; icpKey?: string; asked?: Asked; companies?: SearchedCompanies; newRows?: { accounts: number; contacts: number }; web?: true;
}) {
  const now = Date.now();
  await ctx.db.insert("stagedRuns", { ...a, icpKey: a.icpKey ?? null, state: "collecting", createdAt: now, expiresAt: now + STAGED_TTL_MS });
  await ctx.db.patch(a.jobId, { href: `/dashboard/imports/${a.jobId}` });
  return null;
}

export const runFor = internalQuery({
  args: { jobId: v.id("backgroundJobs") },
  handler: async (ctx, a) => ctx.db.query("stagedRuns").withIndex("by_jobId", (q) => q.eq("jobId", a.jobId)).unique(),
});

/** The workspace's own company, which no search offers. */
export async function ownDomain(ctx: QueryCtx, job: Doc<"backgroundJobs">): Promise<string | undefined> {
  const org = await ctx.db.get(job.orgId);
  const user = job.fillStarter && await ctx.db.get(job.fillStarter);
  return (await workspaceDomainOf(ctx, job.orgId, org, user ? user.email : undefined))?.domain;
}

/** Why a web search would not offer a company, or some of the people named there: ours, in this run already, or left out of a review before. */
export const webScreen = internalQuery({
  args: { jobId: v.id("backgroundJobs"), domain: v.string(), people: v.array(v.object({ fullName: v.string(), email: v.optional(v.string()) })) },
  handler: async (ctx, a): Promise<{ company: "own" | "staged" | "left_out" | null; people: boolean[] }> => {
    const job = await ctx.db.get(a.jobId);
    const run = await ctx.db.query("stagedRuns").withIndex("by_jobId", (q) => q.eq("jobId", a.jobId)).unique();
    if (!job || !run) return { company: null, people: a.people.map(() => false) };
    const passed = async (key: string) => (await Promise.all(rememberedFor(run).map((icpKey) => reviewed(ctx, run.orgId, icpKey, key)))).some((row) => (row?.until ?? 0) > Date.now());
    const company = await ownDomain(ctx, job) === a.domain ? "own" : await stagedCompany(ctx, a.jobId, a.domain) ? "staged" : await passed(companyKey(a.domain)) ? "left_out" : null;
    return { company, people: await Promise.all(a.people.map(async (person) => {
      // By name too: the web gives an address one day and not the next.
      const keys = [...reviewKeys({ ...person, accountDomain: a.domain }), ...reviewKeys({ fullName: person.fullName, accountDomain: a.domain })];
      return (await Promise.all(keys.map(passed))).some(Boolean);
    })) };
  },
});

type StageAccount = AccountInput & { nameGuessed?: boolean; discoverySources?: CandidateSource[] };

/**
 * Which of these records the CRM already has: accounts by domain, contacts by email or LinkedIn. `byName` also takes
 * someone of the same name at the same company, whom a CRM often holds without either.
 */
async function existingRecords(client: RecordClient, ws: string, accounts: StageAccount[], contacts: ContactInput[], byName: boolean) {
  const found = new Set<string>();
  /** Two accounts can share a domain, so this goes from the account to it. */
  const domainOf = new Map<string, string>();
  const look = async (object: "account" | "contact", field: string, values: string[], keyOf: (v: string) => string) => {
    for (let i = 0; i < values.length; i += LOOKUP_BATCH) {
      const page = await client.listRegister(ws, object, { filter: [{ field, op: "in", value: values.slice(i, i + LOOKUP_BATCH) }], limit: 200 });
      for (const r of page.rows) if (typeof r.values[field] === "string") {
        found.add(keyOf(r.values[field] as string));
        if (object === "account") domainOf.set(r.id, normDomain(r.values[field] as string));
      }
    }
  };
  const uniq = (xs: Array<string | undefined>) => [...new Set(xs.filter((x): x is string => Boolean(x)))];
  await look("account", "domain", uniq(accounts.map((a) => normDomain(a.domain))), (d) => `a:${normDomain(d)}`);
  await look("contact", "email", uniq(contacts.map((c) => c.email?.toLowerCase())), (e) => contactKey({ fullName: "", email: e }));
  await look("contact", "linkedinUrl", uniq(contacts.map((c) => c.linkedinUrl)), (l) => contactKey({ fullName: "", linkedinUrl: l }));
  const nameKey = (domain: string | undefined, name: string) =>
    `p:${domain}:${name.normalize("NFKD").replace(/\p{M}/gu, "").trim().replace(/\s+/g, " ").toLowerCase()}`;
  // Everyone at the companies of those not found yet, rather than a lookup of the names: a list matches a name only as it is spelled.
  const unfound = new Set(byName ? contacts.filter((c) => !found.has(contactKey(c))).map((c) => normDomain(c.accountDomain ?? "")) : []);
  const companyIds = [...domainOf].flatMap(([id, domain]) => (unfound.has(domain) ? [id] : []));
  for (let i = 0; i < companyIds.length; i += LOOKUP_BATCH) {
    let cursor: string | undefined;
    do {
      const page = await client.listContacts(ws, { filter: { accountIds: companyIds.slice(i, i + LOOKUP_BATCH) }, limit: 200, ...(cursor ? { cursor } : {}) });
      for (const c of page.rows) found.add(nameKey(c.accountId ? domainOf.get(c.accountId) : undefined, c.fullName));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
  }
  return {
    hasAccount: (domain: string) => found.has(`a:${domain}`),
    hasContact: (c: ContactInput) => found.has(contactKey(c)) || (byName && found.has(nameKey(normDomain(c.accountDomain ?? ""), c.fullName))),
  };
}

export async function preparePaidPage(ctx: ActionCtx, ws: string, accounts: StageAccount[], contacts: ContactInput[]) {
  const client = clientFor(ctx);
  const candidates = new Map<string, ContactInput>();
  for (const c of contacts) {
    const key = linkedinKey(c.linkedinUrl, "contact");
    if (key && !candidates.has(key)) candidates.set(key, { ...c, linkedinUrl: "https://www." + key });
  }
  const companies = !accounts.length ? { rows: [] } : await client.listRegister(ws, "account", {
    fields: ["domain"], filter: [{ field: "domain", op: "in", value: accounts.map(a => a.domain) }], limit: 200,
  });
  const ids = new Map(companies.rows.map(r => [String(r.values.domain), r.id]));
  const profiles = [...candidates].map(([key, c]) => ({ key, fullName: c.fullName, accountId: ids.get(c.accountDomain ?? "") }));
  if (profiles.length) for (const key of await client.existingProfiles(ws, profiles)) candidates.delete(key);
  return {
    accounts: accounts.map(a => ({ ...a, existing: ids.has(a.domain) })),
    contacts: [...candidates.values()].map(c => ({ ...c, existing: false })),
  };
}

export async function unstagedContacts(ctx: MutationCtx, jobId: Id<"backgroundJobs">, contacts: typeof stagedContact.type[]) {
  const fresh = [];
  for (const c of contacts) {
    const key = contactKey(c);
    const prior = await ctx.db.query("stagedRecords").withIndex("by_jobId_and_kind_and_key",
      q => q.eq("jobId", jobId).eq("kind", "contact").eq("key", key)).first();
    // A replay after a lost reply finds its own rows, still unbilled.
    if ((!prior || prior.unbilled) && !c.existing) fresh.push(c);
  }
  return fresh;
}

export function unbilledRows(ctx: MutationCtx, jobId: Id<"backgroundJobs">) {
  return ctx.db.query("stagedRecords").withIndex("by_jobId_and_unbilled", q => q.eq("jobId", jobId).eq("unbilled", true)).take(PROMOTE_PAGE);
}

async function removeStaged(ctx: MutationCtx, row: Row) {
  await ctx.db.delete(row._id);
  await bumpCell(ctx, row.jobId, cellKey(row.kind, dimsOf(row)), -1, row.choice);
}

/** Take a paid page's unbilled contacts out of review, with any company left without people. */
export async function dropUnbilled(ctx: MutationCtx, jobId: Id<"backgroundJobs">) {
  const rows = await unbilledRows(ctx, jobId);
  for (const row of rows) await removeStaged(ctx, row);
  for (const domain of new Set(rows.map(r => r.accountDomain!))) {
    if (await ctx.db.query("stagedRecords").withIndex("by_jobId_and_accountDomain", q => q.eq("jobId", jobId).eq("accountDomain", domain)).first()) continue;
    const company = await stagedCompany(ctx, jobId, domain);
    if (company) await removeStaged(ctx, company);
  }
}

function stagedCompany(ctx: QueryCtx, jobId: Id<"backgroundJobs">, domain: string) {
  return ctx.db.query("stagedRecords").withIndex("by_jobId_and_kind_and_key", q => q.eq("jobId", jobId).eq("kind", "account").eq("key", domain)).unique();
}

/**
 * Reconcile a paid page with a CRM lookup made after it was staged. Contacts still new stay and are counted for billing.
 * Anyone the CRM gained meanwhile leaves the review.
 */
export async function keepBilled(ctx: MutationCtx, a: { jobId: Id<"backgroundJobs">; accounts: typeof stagedAccount.type[]; contacts: typeof stagedContact.type[] }) {
  const fresh = new Set(a.contacts.map(contactKey));
  const kept = (await unbilledRows(ctx, a.jobId)).filter(r => fresh.has(r.key));
  for (const row of kept) await ctx.db.patch(row._id, { unbilled: undefined });
  await dropUnbilled(ctx, a.jobId);
  for (const { domain } of a.accounts.filter(acc => acc.existing)) {
    const company = await stagedCompany(ctx, a.jobId, domain);
    if (!company || company.existing) continue;
    const before = cellKey("account", dimsOf(company));
    const cell = cellKey("account", { ...dimsOf(company), existing: true });
    await ctx.db.patch(company._id, { existing: true, cell });
    await bumpCell(ctx, a.jobId, before, -1, company.choice);
    await bumpCell(ctx, a.jobId, cell, 1, company.choice);
  }
}

/**
 * Stage one page of a fill: mark what the CRM already has, then add the page
 * to the run. Accounts first, as contacts take their company's dimensions.
 */
export async function stagePage(ctx: ActionCtx, ws: string, jobId: Id<"backgroundJobs">, source: string, accounts: StageAccount[], contacts: Array<ContactInput & { discoverySources?: CandidateSource[] }>, fillAttempt?: number, { newOnly = false, byName = false } = {}) {
  const found = await existingRecords(clientFor(ctx), ws, accounts, contacts, byName);
  const rows = {
    accounts: accounts.map((a) => ({ ...a, domain: normDomain(a.domain), existing: found.hasAccount(normDomain(a.domain)) })),
    contacts: contacts.map((c) => ({ ...c, existing: found.hasContact(c) })),
  };
  const kept = new Set<string>();
  // Keep each daily slice with its parents so the mutation can drop a company with its last person.
  const parents = new Set(rows.contacts.map(c => normDomain(c.accountDomain ?? "")));
  const standalone = newOnly ? rows.accounts.filter(a => !parents.has(a.domain)) : rows.accounts;
  for (let i = 0; i < Math.max(standalone.length, rows.contacts.length); i += 200) {
    const contacts = rows.contacts.slice(i, i + 200);
    const accounts = standalone.slice(i, i + 200);
    if (newOnly) {
      const domains = new Set(contacts.map(c => normDomain(c.accountDomain ?? "")));
      accounts.push(...rows.accounts.filter(a => domains.has(a.domain)));
    }
    const domains = await withRetry(() => ctx.runMutation(internal.staging.addBatch, { jobId, fillAttempt, source, accounts, contacts }));
    for (const domain of domains ?? []) kept.add(domain);
  }
  return rows.accounts.filter(a => kept.has(a.domain));
}

/** Every page of a fill touches the same cells, so concurrent tasks conflict; a mutation that failed never committed. */
async function withRetry<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (attempt >= 6) throw error;
      await new Promise((r) => setTimeout(r, 250 * 2 ** attempt + Math.random() * 500));
    }
  }
}

function reviewKeys(c: Pick<Row, "email" | "linkedinUrl" | "accountDomain" | "fullName">) {
  const keys = [];
  if (c.email?.trim()) keys.push(contactKey({ email: c.email, fullName: "" }));
  if (c.linkedinUrl?.trim()) keys.push(contactKey({ linkedinUrl: linkedinKey(c.linkedinUrl, "contact") || c.linkedinUrl, fullName: "" }));
  // Sources space the same name differently from one day to the next.
  if (!keys.length) keys.push(contactKey({ accountDomain: c.accountDomain, fullName: (c.fullName ?? "").replace(/\s+/g, " ") }));
  return keys;
}

function reviewed(ctx: QueryCtx, orgId: Id<"organizations">, icpKey: string, key: string) {
  return ctx.db.query("reviewedPeople").withIndex("by_orgId_and_icpKey_and_key", q =>
    q.eq("orgId", orgId).eq("icpKey", icpKey).eq("key", key)).unique();
}

async function newMatches(ctx: MutationCtx, run: Doc<"stagedRuns">, batch: { accounts: typeof stagedAccount.type[]; contacts: typeof stagedContact.type[] }) {
  const contacts = [];
  const parents = new Set<string>();
  const skippedByReview = new Set<string>();
  let passedOver = 0;
  for (const c of batch.contacts) {
    const domain = normDomain(c.accountDomain ?? "");
    if (c.existing) continue;
    const hits = [];
    if (run.icpKey) for (const key of reviewKeys(c)) {
      const hit = await reviewed(ctx, run.orgId, run.icpKey, key);
      if (hit && hit.until > Date.now()) hits.push(hit);
    }
    if (hits.length) {
      skippedByReview.add(domain);
      // A retry or another buyer search can return the same person on another page.
      if (!hits.some(h => h.countedIn === run._creationTime)) passedOver++;
      for (const hit of hits) if (hit.countedIn !== run._creationTime) await ctx.db.patch(hit._id, { countedIn: run._creationTime });
      continue;
    }
    contacts.push(c);
    parents.add(domain);
  }
  if (passedOver) await ctx.db.patch(run._id, { passedOver: (run.passedOver ?? 0) + passedOver });
  return { accounts: batch.accounts.filter(a => parents.has(a.domain) || (!a.existing && !skippedByReview.has(a.domain))), contacts };
}

/**
 * Add records to a run. A record the run already holds counts once: an
 * account gains only the fields it lacked (moving to its new cell if that
 * changes a dimension), and a repeated contact is ignored.
 */
export const addBatch = internalMutation({
  args: { jobId: v.id("backgroundJobs"), source: v.string(), fillAttempt: v.optional(v.number()), accounts: v.array(stagedAccount), contacts: v.array(stagedContact) },
  handler: async (ctx, a) => (await addStagedBatch(ctx, a))?.domains ?? null,
});

export async function addStagedBatch(ctx: MutationCtx, a: { jobId: Id<"backgroundJobs">; source: string; fillAttempt?: number; unbilled?: boolean; accounts: typeof stagedAccount.type[]; contacts: typeof stagedContact.type[] }) {
  // A run that was discarded (or approved) takes no more pages from tasks still in flight.
  const run = await ctx.db.query("stagedRuns").withIndex("by_jobId", (q) => q.eq("jobId", a.jobId)).unique();
  if (run?.state !== "collecting") return null;
  if (!await currentAttempt(ctx, a)) return null;
  const batch = run.newRows ? await newMatches(ctx, run, a) : a;
  let accounts = 0, contacts = 0;
  for (const acc of batch.accounts) {
    const prior = await ctx.db.query("stagedRecords").withIndex("by_jobId_and_kind_and_key", (q) => q.eq("jobId", a.jobId).eq("kind", "account").eq("key", acc.domain)).unique();
    const fields = {
      name: prior && !(prior.nameGuessed && !acc.nameGuessed) ? prior.name! : acc.name,
      nameGuessed: prior ? Boolean(prior.nameGuessed && acc.nameGuessed) : Boolean(acc.nameGuessed),
      industry: prior && prior.industry !== NONE ? prior.industry : acc.industry,
      employees: prior?.employees ?? acc.employees,
      country: prior?.country ?? acc.country,
      linkedinUrl: prior?.linkedinUrl ?? acc.linkedinUrl,
      segmentIds: prior?.segmentIds ?? acc.segmentIds,
      discoverySources: prior?.discoverySources || acc.discoverySources ? unionSources([...(prior?.discoverySources ?? []), ...(acc.discoverySources ?? [])]) : undefined,
    };
    const dims = accountDims(fields, prior?.existing ?? acc.existing);
    const record = { ...defined(fields), ...dims };
    if (!prior) {
      if (!acc.existing) accounts++;
      await ctx.db.insert("stagedRecords", { jobId: a.jobId, kind: "account", key: acc.domain, source: a.source, domain: acc.domain, ...record, cell: cellKey("account", dims) });
      await bumpCell(ctx, a.jobId, cellKey("account", dims), 1);
      continue;
    }
    await ctx.db.patch(prior._id, { ...record, cell: cellKey("account", dims) });
    const before = cellKey("account", dimsOf(prior));
    const after = cellKey("account", dims);
    if (before !== after) {
      await bumpCell(ctx, a.jobId, before, -1, prior.choice);
      await bumpCell(ctx, a.jobId, after, 1, prior.choice);
      // Its staged contacts carry the company's dimensions: they move with it, so a selection keeps a contact only with its company.
      for await (const c of ctx.db.query("stagedRecords").withIndex("by_jobId_and_accountDomain", (q) => q.eq("jobId", a.jobId).eq("accountDomain", acc.domain))) {
        const from = dimsOf(c);
        const to = { ...from, region: dims.region, industry: dims.industry, sizeBand: dims.sizeBand };
        await ctx.db.patch(c._id, { region: to.region, industry: to.industry, sizeBand: to.sizeBand, cell: cellKey("contact", to) });
        await bumpCell(ctx, a.jobId, cellKey("contact", from), -1, c.choice);
        await bumpCell(ctx, a.jobId, cellKey("contact", to), 1, c.choice);
      }
    }
  }
  for (const c of batch.contacts) {
    const key = contactKey(c);
    const prior = await ctx.db.query("stagedRecords").withIndex("by_jobId_and_kind_and_key", (q) => q.eq("jobId", a.jobId).eq("kind", "contact").eq("key", key)).unique();
    if (prior) continue;
    const domain = c.accountDomain ? normDomain(c.accountDomain) : "";
    const company = await ctx.db.query("stagedRecords").withIndex("by_jobId_and_kind_and_key", (q) => q.eq("jobId", a.jobId).eq("kind", "account").eq("key", domain)).unique();
    // A contact needs its company in the run: the CRM attaches it by domain.
    if (!company) continue;
    const dims = contactDims(dimsOf(company), c, c.existing);
    if (!c.existing) contacts++;
    // Someone found later at a company a person already left out stays out with it.
    const choice = company.choice === "out" ? "out" as const : undefined;
    await ctx.db.insert("stagedRecords", {
      jobId: a.jobId, kind: "contact", key, source: a.source, ...dims,
      accountDomain: domain, fullName: c.fullName, ...defined({ title: c.title, email: c.email, linkedinUrl: c.linkedinUrl, discoverySources: c.discoverySources, unbilled: a.unbilled, choice }),
      cell: cellKey("contact", dims),
    });
    await bumpCell(ctx, a.jobId, cellKey("contact", dims), 1, choice);
  }
  // Count only inserts. Replayed pages and a truncated cell breakdown cannot change the answer.
  if (run.newRows && (accounts || contacts)) {
    await ctx.db.patch(run._id, { newRows: { accounts: run.newRows.accounts + accounts, contacts: run.newRows.contacts + contacts } });
  }
  return { domains: batch.accounts.map(a => a.domain) };
}

/** The object without its undefined fields (Convex rejects explicit undefined in a document). */
function defined<T extends Record<string, unknown>>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, value]) => value !== undefined)) as Partial<T>;
}

async function currentAttempt(ctx: MutationCtx, a: { jobId: Id<"backgroundJobs">; fillAttempt?: number }) {
  if (a.fillAttempt === undefined) return true; // Other staging sources have no retry cycle.
  return await callState(ctx, { jobId: a.jobId, fillAttempt: a.fillAttempt, saving: true }) === "ok";
}

/** The name worker's answers for a staged run: replace guessed names (a named account keeps its own). */
export const renameAccounts = internalMutation({
  args: { jobId: v.id("backgroundJobs"), fillAttempt: v.optional(v.number()), names: v.array(v.object({ domain: v.string(), name: v.string(), linkedinUrl: v.optional(v.string()) })) },
  handler: async (ctx, a) => {
    if (!await currentAttempt(ctx, a)) return null;
    for (const n of a.names) {
      const row = await ctx.db.query("stagedRecords").withIndex("by_jobId_and_kind_and_key", (q) => q.eq("jobId", a.jobId).eq("kind", "account").eq("key", normDomain(n.domain))).unique();
      if (!row) continue;
      const patch: Partial<Doc<"stagedRecords">> = {};
      if (row.nameGuessed) Object.assign(patch, { name: n.name, nameGuessed: false });
      if (!row.linkedinUrl && n.linkedinUrl) patch.linkedinUrl = n.linkedinUrl;
      if (Object.keys(patch).length) await ctx.db.patch(row._id, patch);
    }
    return null;
  },
});

/**
 * The fill finished: a run still collecting is ready for review. Returns the
 * run's totals for the job's note, or null when the job was not staged.
 */
export async function readyRun(ctx: MutationCtx, jobId: Id<"backgroundJobs">) {
  const run = await ctx.db.query("stagedRuns").withIndex("by_jobId", (q) => q.eq("jobId", jobId)).unique();
  if (!run) return null;
  // Numbers read while the search ran don't cover what it found after them.
  if (run.state === "collecting") await ctx.db.patch(run._id, { state: "ready", choices: (run.choices ?? 0) + 1 });
  const totals = totalsOf((await readCells(ctx, jobId)).cells);
  const { accounts, contacts } = run.newRows ?? totals;
  const needsReview = (run.state === "collecting" || run.state === "ready") && accounts + contacts > 0;
  return { ...totals, run, needsReview };
}

export async function finishIcpReview(ctx: MutationCtx, staged: NonNullable<Awaited<ReturnType<typeof readyRun>>>, complete: boolean, detail: string, actsAs?: Id<"users">) {
  const { run } = staged;
  if (!run.icpKey || (run.state !== "collecting" && run.state !== "ready")) return;
  const empty = !staged.needsReview;
  let summary;
  if (run.newRows) {
    summary = complete ? detail : "Search incomplete. " + detail;
  }
  if (!empty && actsAs && !run.summary) {
    const [subject, message] = run.newRows
      ? ["Your daily import has new matches to review", complete ? "Review the matches before adding them to your CRM." : "The search was incomplete. Review the matches it found."]
      : ["Your market map is ready to review", "Review the companies before adding them to your CRM. New imports for this ICP wait until you finish."];
    await reviewNotice(ctx, run, actsAs, subject, message);
    await ctx.scheduler.runAfter(STAGED_TTL_MS / 2, internal.staging.remind, { id: run._id, actsAs });
  }
  await ctx.db.patch(run._id, { summary, ...(empty ? { state: "discarding" as const } : {}) });
  if (empty) await ctx.scheduler.runAfter(0, internal.staging.purge, { jobId: run.jobId });
}

async function reviewNotice(ctx: MutationCtx, run: Doc<"stagedRuns">, id: Id<"users">, subject: string, message: string) {
  const user = await memberInOrg(ctx, id, run.orgId);
  if (!user || !knowsExisting(await accessAs(ctx, run.orgId, id, user.role))) return;
  await notifyMembers(ctx, run.orgId, [id], {
    source: { kind: "fill", jobId: run.jobId }, subject, message, link: "/dashboard/imports/" + run.jobId,
  });
}

// The completion transaction schedules one mutation per review. No scan of the expiry queue.
export const remind = internalMutation({
  args: { id: v.id("stagedRuns"), actsAs: v.id("users") },
  handler: async (ctx, { id, actsAs }) => {
    const run = await ctx.db.get(id);
    if (run?.state === "ready" && run.expiresAt > Date.now()) {
      await reviewNotice(ctx, run, actsAs, "Your import is waiting for review", "New imports for this ICP wait until you finish this review. It is deleted 14 days after the import starts.");
    }
  },
});

// ───────────────────────────── Review ─────────────────────────────

async function viewerRun(ctx: QueryCtx, jobId: Id<"backgroundJobs">) {
  const user = await getCurrentUser(ctx);
  if (!user) return null;
  const run = await ctx.db.query("stagedRuns").withIndex("by_jobId", q => q.eq("jobId", jobId)).unique();
  if (!run || run.orgId !== user.orgId || (run.icpKey && run.state === "ready" && run.expiresAt <= Date.now())) return null;
  const access = await accessFor(ctx, user);
  const knows = knowsExisting(access);
  // A search at picked accounts names those accounts, so it too is only for someone who sees every record.
  return (run.newRows || run.companies) && !knows ? null : { run, user, knows, access };
}

/** A staged run for its review page: state, the fill's progress, and every cell. */
export const run = query({
  args: { jobId: v.id("backgroundJobs") },
  handler: async (ctx, a) => {
    const viewer = await viewerRun(ctx, a.jobId);
    if (!viewer) return null;
    const { run, user, knows, access } = viewer;
    const job = await ctx.db.get(a.jobId);
    const approvalJob = run.approval ? await ctx.db.get(run.approval.jobId) : null;
    const { cells, truncated } = await readCells(ctx, a.jobId, knows);
    const icp = await icpOf(ctx, run);
    const added = approvalJob?.counters?.added ?? approvalJob?.phases[0]?.done ?? 0;
    const refused = approvalJob?.counters?.refused ?? 0;
    const detail = run.newRows && approvalJob
      ? approvalDetail({ added, refused }, approvalJob.status, approvalJob.error)
      : approvalJob?.detail ?? null;
    return {
      title: run.title,
      state: run.state,
      /** Some were picked and added, and the rest can still be. */
      open: staysOpen(run),
      createdAt: run.createdAt,
      expiresAt: run.expiresAt,
      canDiscard: isManager(user) && !access.preview && (!(run.newRows || run.companies) || !narrowsReads(access)),
      canApprove: isManager(user) && !access.preview && !narrowsReads(access),
      knowsExisting: knows,
      newOnly: knows && !!run.newRows,
      /** Found on the public web: its summary says what was tried. */
      web: run.web === true,
      passedOver: run.passedOver,
      emptySummary: knows && run.newRows && !run.newRows.accounts && !run.newRows.contacts ? run.summary : undefined,
      /** Why some of a search at picked accounts never ran, or null: a company with nobody listed may then still have someone. */
      unfinished: run.companies ? Object.values(job?.fillErrors ?? {})[0]?.message ?? null : null,
      fill: job ? { ...fillStatus(job), detail: run.summary ?? job.detail ?? null, phases: job.phases } : null,
      approval: run.approval
        // A page opened before a release reads accounts and contacts here, not in `planned`.
        ? { jobId: run.approval.jobId, added, refused, accounts: run.approval.accounts, contacts: run.approval.contacts, planned: { accounts: run.approval.accounts, contacts: run.approval.contacts }, status: approvalJob?.status ?? null, detail, phases: approvalJob?.phases ?? [] }
        : null,
      cells,
      truncated,
      selection: run.selection || run.companies ? blindSelection(selectionOf(run, (run.selection ?? {}) as Selection), knows) : null,
      choices: run.choices ?? 0,
      icp: icp ? { key: icp.key, name: icp.name } : null,
      /** The accounts it searched, when a person picked them (byCompany lists what was found at each). */
      companies: run.companies ?? null,
      // A daily import, and a map of an ICP's market, search for the ICP itself.
      asked: run.asked ? { market: run.asked.market, persona: run.asked.persona } : icp ? { market: icp.spec.market, persona: icp.spec.persona } : null,
    };
  },
});

async function listedRows(ctx: QueryCtx, a: { jobId: Id<"backgroundJobs">; kind: StagedKind; selection: Infer<typeof selectionValidator>; show?: "out" | "in"; cursor?: Id<"stagedRecords">; limit?: number }) {
  const viewer = await viewerRun(ctx, a.jobId);
  if (!viewer) return null;
  const { knows } = viewer;
  const limit = Math.max(1, Math.min(Math.floor(a.limit ?? 50), ROWS_MAX));
  const selection = blindSelection(selectionOf(viewer.run, a.selection as Selection), knows);
  const last = a.cursor && await ctx.db.get(a.cursor);
  if (a.cursor && last?.jobId !== a.jobId) return null;
  const fromCell = last ? last.cell : undefined;
  const companies = new Map<string, Row | null>();
  const companyOf = async (domain: string) => {
    const known = companies.get(domain);
    if (known !== undefined) return known;
    const row = await ctx.db.query("stagedRecords").withIndex("by_jobId_and_kind_and_key", (q) => q.eq("jobId", a.jobId).eq("kind", "account").eq("key", domain)).unique();
    companies.set(domain, row);
    return row;
  };
  const seen = (r: Row): Dims => ({ ...dimsOf(r), existing: knows && r.existing });
  const passes = (r: Row, company: Row | null) => selects(r.kind, seen(r), selection) && keywordsPass(r.kind, r, company ?? undefined, selection.keywords);
  const out: Array<{ r: Row; company: Row | null; kept: boolean }> = [];
  let scanned = 0;
  // Read through the cells the selection keeps, so a rare selection still finds its records.
  const cells = await ctx.db.query("stagedCells").withIndex("by_jobId_and_cell", (q) =>
    fromCell === undefined ? q.eq("jobId", a.jobId) : q.eq("jobId", a.jobId).gte("cell", fromCell)).take(CELLS_MAX);
  for (const c of cells) {
    const cell = cellFromKey(c.cell, c.count, c);
    if (cell.kind !== a.kind || c.count <= 0 || (a.show && !cell[a.show])) continue;
    if (!selects(a.kind, { ...cell.dims, existing: knows && cell.dims.existing }, selection)) continue;
    const start = last && c.cell === fromCell ? last._creationTime : undefined;
    const inCell = ctx.db.query("stagedRecords").withIndex("by_jobId_and_cell", (q) => {
      const key = q.eq("jobId", a.jobId).eq("cell", c.cell);
      return start === undefined ? key : key.gt("_creationTime", start);
    });
    for await (const r of inCell) {
      scanned++;
      const company = r.kind === "account" ? r : await companyOf(r.accountDomain!);
      let kept = choiceKeeps(r.choice, selection);
      let listed = (!a.show || r.choice === a.show) && passes(r, company);
      if (listed && r.kind === "account" && selection.accountsWithContacts && selection.only !== "picked") {
        let named = false, keptPerson = false;
        for await (const p of ctx.db.query("stagedRecords").withIndex("by_jobId_and_accountDomain", (q) => q.eq("jobId", a.jobId).eq("accountDomain", r.domain!))) {
          scanned++;
          if (!passes(p, r)) continue;
          named = true;
          if ((keptPerson = p.choice !== "out")) break;
        }
        listed = named;
        kept &&= keptPerson;
      }
      if (listed) out.push({ r, company, kept });
      if (out.length >= limit || scanned >= ROWS_SCAN) return { rows: out, next: r._id, knows };
    }
  }
  return { rows: out, next: null, knows };
}

/**
 * One page of the records a review lists: those its groups and keywords let through, ticked or not, so a person
 * can bring back what they left out. `show: "out"` lists only what they left out, and `"in"` only what they picked.
 */
export const rows = query({
  args: {
    jobId: v.id("backgroundJobs"), kind: v.union(v.literal("account"), v.literal("contact")), selection: selectionValidator,
    show: v.optional(v.union(v.literal("out"), v.literal("in"))),
    /** `next` from the page before: the last record it read. */
    cursor: v.optional(v.id("stagedRecords")),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, a) => {
    const page = await listedRows(ctx, a);
    return { rows: (page?.rows ?? []).map(({ r, company, kept }) => ({ ...reviewRow(r, company, page!.knows), kept })), next: page?.next ?? null };
  },
});

/** The sample an import's review showed until #2214. No page calls it now, but one opened before a release does. */
export const sample = query({
  args: { jobId: v.id("backgroundJobs"), kind: v.union(v.literal("account"), v.literal("contact")), selection: selectionValidator, limit: v.optional(v.number()) },
  handler: async (ctx, a) => {
    const page = await listedRows(ctx, a);
    return (page?.rows ?? []).filter((row) => row.kept).map(({ r }) => ({
      id: r._id, discoverySources: r.discoverySources ?? [], existing: page!.knows && r.existing, region: r.region, industry: r.industry, sizeBand: r.sizeBand, seniority: r.seniority ?? null, department: r.department ?? null,
      name: r.name ?? null, domain: r.domain ?? null, fullName: r.fullName ?? null, title: r.title ?? null, accountDomain: r.accountDomain ?? null, linkedinUrl: r.linkedinUrl ?? null,
    }));
  },
});

/** One page of a search at picked accounts, company by company: who was found at each, the ones who fit best first, also where nobody was. */
export const byCompany = query({
  args: { jobId: v.id("backgroundJobs"), selection: selectionValidator, from: v.optional(v.number()) },
  handler: async (ctx, a) => {
    const viewer = await viewerRun(ctx, a.jobId);
    if (!viewer?.run.companies) return null;
    const { run, knows } = viewer;
    const selection = blindSelection(selectionOf(run, a.selection as Selection), knows);
    const fit = fitChecker(run.asked ?? null);
    const from = Math.max(0, Math.floor(a.from ?? 0));
    const companies = await Promise.all(run.companies!.slice(from, from + COMPANIES_PAGE).map(async ({ id, domain, name }) => {
      const company = await stagedCompany(ctx, a.jobId, normDomain(domain));
      const found = await ctx.db.query("stagedRecords").withIndex("by_jobId_and_accountDomain", (q) => q.eq("jobId", a.jobId).eq("accountDomain", normDomain(domain))).take(COMPANY_PEOPLE_READ);
      const people = found.map((r) => {
        const passes = selects("contact", { ...dimsOf(r), existing: knows && r.existing }, selection) && keywordsPass("contact", r, company ?? undefined, selection.keywords);
        const row = reviewRow(r, company, knows);
        return { ...row, passes, fits: fit(row).title === "match", kept: passes && choiceKeeps(r.choice, selection), why: run.asked ? whyBuyer(row.title, run.asked.persona) : null };
      // The groups hide who they rule out, but not who is already here: that says why they are not offered.
      }).filter((p) => p.passes || p.existing)
        .sort((x, y) => Number(x.existing) - Number(y.existing) || Number(y.fits) - Number(x.fits) || rankOf(x.title) - rankOf(y.title));
      return { id, domain, name, found: found.length, people: people.slice(0, COMPANY_PEOPLE_MAX), more: people.length > COMPANY_PEOPLE_MAX || found.length === COMPANY_PEOPLE_READ };
    }));
    return { companies, next: from + COMPANIES_PAGE < run.companies!.length ? from + COMPANIES_PAGE : null };
  },
});

const LEVEL_ORDER = LEVELS.map((l) => l.value);
/** Most senior first; a title that names no level last. */
const rankOf = (title: string | null) => { const at = LEVEL_ORDER.indexOf(seniorityOf(title ?? undefined)); return at < 0 ? LEVEL_ORDER.length : at; };

/** A staged record as the review lists it, with its company's facts; `knows`: whether the viewer is told it is already in the CRM (knowsExisting). */
const reviewRow = (r: Row, company: Row | null, knows: boolean) => ({
  id: r._id, existing: knows && r.existing, fullName: r.fullName ?? null, title: r.title ?? null, linkedinUrl: r.linkedinUrl ?? null,
  company: company?.name ?? r.accountDomain ?? r.domain ?? null, domain: r.domain ?? r.accountDomain ?? null,
  industry: company && company.industry !== NONE ? company.industry : null, employees: company?.employees ?? null, country: company?.country ?? null,
  discoverySources: r.discoverySources ?? [],
});

export const keywordPage = internalQuery({
  args: { jobId: v.id("backgroundJobs"), kind: v.union(v.literal("account"), v.literal("contact")), cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, a) => {
    const viewer = await viewerRun(ctx, a.jobId);
    if (!viewer) return null;
    const { knows } = viewer;
    const page = await ctx.db.query("stagedRecords")
      .withIndex("by_jobId_and_kind_and_key", (q) => q.eq("jobId", a.jobId).eq("kind", a.kind))
      .paginate({ numItems: KEYWORD_PAGE, cursor: a.cursor });
    const rows = page.page.map((r) => ({
      title: r.title, name: r.name, domain: r.domain, accountDomain: r.accountDomain, choice: r.choice,
      cell: cellKey(a.kind, { ...dimsOf(r), existing: knows && r.existing }),
    }));
    return { rows, next: page.isDone ? null : page.continueCursor };
  },
});

type CountRow = { title?: string; name?: string; domain?: string; accountDomain?: string; choice?: Choice; cell: string };

/**
 * What the cells can't count: the run's cells over the records that pass the
 * keyword filters and, with accountsWithContacts, only the companies of the
 * contacts the whole selection keeps. The review page's totals and breakdowns
 * (totalsOf, facetOf) run on these cells. Contacts are counted by keywords
 * only, so their facets still show every key.
 */
export const countSelection = action({
  args: { jobId: v.id("backgroundJobs"), selection: selectionValidator },
  // `sample` is always empty: a page opened before a release filters it, and would fail without it.
  handler: async (ctx, a): Promise<{ cells: Cell[]; sample?: never[] }> => {
    const s = a.selection as Selection;
    const k = hasKeywords(s.keywords) ? s.keywords : undefined;
    const counts = new Map<string, { count: number; out: number; in: number }>();
    const add = (r: CountRow) => {
      const n = counts.get(r.cell) ?? { count: 0, out: 0, in: 0 };
      n.count++;
      if (r.choice) n[r.choice]++;
      counts.set(r.cell, n);
    };
    const companies = new Map<string, CountRow>();
    // Companies wait until a contact the selection keeps names them.
    const held = s.accountsWithContacts ? new Map<string, CountRow>() : null;
    const named = new Set<string>();
    for (const kind of ["account", "contact"] as const) {
      let cursor: string | null = null;
      do {
        const page: { rows: CountRow[]; next: string | null } | null = await ctx.runQuery(internal.staging.keywordPage, { jobId: a.jobId, kind, cursor });
        if (!page) return { cells: [] };
        for (const r of page.rows) {
          if (kind === "account" && r.domain) companies.set(r.domain, r);
          if (!keywordsPass(kind, r, kind === "account" ? r : companies.get(r.accountDomain ?? ""), k)) continue;
          if (held && kind === "account" && r.domain) {
            held.set(r.domain, r);
            continue;
          }
          if (held && kind === "contact" && r.accountDomain && choiceKeeps(r.choice, s) && selects("contact", cellFromKey(r.cell, 1).dims, s)) named.add(r.accountDomain);
          add(r);
        }
        cursor = page.next;
      } while (cursor);
    }
    for (const domain of named) {
      const r = held?.get(domain);
      if (r) add(r);
    }
    return { cells: [...counts].map(([key, n]) => cellFromKey(key, n.count, n)), sample: [] };
  },
});

async function managedRun(ctx: MutationCtx, jobId: Id<"backgroundJobs">) {
  const user = await requireUser(ctx);
  if (!isManager(user)) throw new ConvexError("Only admins and managers can add or discard staged records.");
  const run = await ctx.db.query("stagedRuns").withIndex("by_jobId", (q) => q.eq("jobId", jobId)).unique();
  if (!run || run.orgId !== user.orgId) throw new ConvexError("This run is gone.");
  return { user, run };
}

/** After "Add only the ones I tick" the rest of the run stays to pick from, until it expires. */
const staysOpen = (run: Doc<"stagedRuns">) => run.state === "approved" && run.open === true && run.expiresAt > Date.now();

/** A run whose review the caller may change: the one check ticks, groups and approval share. */
async function reviewedRun(ctx: MutationCtx, jobId: Id<"backgroundJobs">) {
  const { user, run } = await managedRun(ctx, jobId);
  // Upserts also match by LinkedIn and name. Checking just the staged domain and email cannot protect hidden matches.
  const { access } = await requireImportAccess(ctx, { orgId: run.orgId, userId: user._id }, "a staged import");
  if (run.state !== "ready" && !staysOpen(run)) throw new ConvexError(run.state === "collecting" ? "The search is still running. Choose once it finishes." : "These results were already added or discarded.");
  if (run.expiresAt <= Date.now()) throw new ConvexError("Run not found");
  return { user, run, access };
}

/** Remember the groups and keywords the review is narrowed to, so it opens on them again. */
export const saveSelection = mutation({
  args: { jobId: v.id("backgroundJobs"), selection: selectionValidator },
  handler: async (ctx, a) => {
    const { run } = await reviewedRun(ctx, a.jobId);
    await ctx.db.patch(run._id, { selection: a.selection });
    return null;
  },
});

/**
 * Keep or leave out single records. A company takes its people with it: leaving it out leaves them all out, and
 * keeping it keeps the ones the review's groups let through. Keeping a person keeps their company, which they need.
 */
export const choose = mutation({
  args: { jobId: v.id("backgroundJobs"), ids: v.array(v.id("stagedRecords")), keep: v.boolean(), selection: selectionValidator },
  handler: async (ctx, a): Promise<{ choices: number }> => {
    if (!a.ids.length || a.ids.length > ROWS_MAX) throw new ConvexError(`Choose between 1 and ${ROWS_MAX} records at a time.`);
    const { run } = await reviewedRun(ctx, a.jobId);
    const selection = selectionOf(run, a.selection as Selection);
    const choice = choiceFor(a.keep, selection);
    const done = new Set<string>();
    const cells = new Map<string, Required<Pick<CellChange, "out" | "in">>>();
    const tick = async (r: Row) => {
      if (done.has(r._id)) return;
      if (done.size >= CHOOSE_MAX) throw new ConvexError("These companies have too many people to change at once. Choose fewer, or narrow by group.");
      done.add(r._id);
      if (choiceKeeps(r.choice, selection) === a.keep) return;
      const cell = cellKey(r.kind, dimsOf(r));
      const by = cells.get(cell) ?? { out: 0, in: 0 };
      if (r.choice) by[r.choice]--;
      if (choice) by[choice]++;
      cells.set(cell, by);
      await ctx.db.patch(r._id, { choice });
    };
    for (const id of new Set(a.ids)) {
      const r = await ctx.db.get(id);
      if (!r || r.jobId !== a.jobId) throw new ConvexError("One of these records has left the results. Look at the list again.");
      if (run.companies && r.existing && r.kind === "contact") continue;
      await tick(r);
      if (r.kind === "contact") {
        const company = a.keep ? await stagedCompany(ctx, a.jobId, r.accountDomain!) : null;
        // Where only ticked records are added, a company the CRM already has carries its people without being one of them.
        if (company?.existing && selection.only === "picked") continue;
        if (company) await tick(company);
        continue;
      }
      for await (const p of ctx.db.query("stagedRecords").withIndex("by_jobId_and_accountDomain", (q) => q.eq("jobId", a.jobId).eq("accountDomain", r.domain))) {
        if (!a.keep || (selects("contact", dimsOf(p), selection) && keywordsPass("contact", p, r, selection.keywords))) await tick(p);
      }
    }
    for (const [cell, by] of cells) await changeCell(ctx, a.jobId, cell, by);
    const choices = (run.choices ?? 0) + 1;
    await ctx.db.patch(run._id, { choices });
    return { choices };
  },
});

/** Add what the selection keeps to the CRM, as its own tray job. */
export const approve = mutation({
  args: {
    jobId: v.id("backgroundJobs"),
    selection: selectionValidator,
    /** What the page counted for keywords or accountsWithContacts (countSelection), which cells can't: the job's label and progress total. */
    counted: v.optional(v.object({ accounts: v.number(), contacts: v.number() })),
    /** The run's `choices` when the caller read its numbers: a tick or more search results since then refuse, so what is added is what was shown. */
    choices: v.optional(v.number()),
  },
  handler: async (ctx, a): Promise<{ approvalJobId: Id<"backgroundJobs"> }> => {
    const { user, run, access } = await reviewedRun(ctx, a.jobId);
    if (a.choices === undefined && run.choices) throw new ConvexError("Say which numbers you read: pass the choices that fill_status answers, read before counting.");
    if ((a.choices ?? 0) !== (run.choices ?? 0)) throw new ConvexError("The search or a person changed which records are kept. Check the new numbers, then add them.");
    const selection = selectionOf(run, a.selection as Selection);
    const { cells, truncated } = await readCells(ctx, a.jobId);
    const totals = totalsOf(cells, selection as Selection);
    await checkSelection(ctx, access, a.jobId, selection, truncated || totals.contacts > 0);
    // Keywords and accountsWithContacts only narrow the selection: the page's count, never more than the cells allow.
    if (needsCount(selection as Selection) && a.counted) {
      totals.accounts = Math.min(totals.accounts, a.counted.accounts);
      totals.contacts = Math.min(totals.contacts, a.counted.contacts);
    }
    if (!totals.accounts && !totals.contacts) throw new ConvexError("Nothing is chosen. Keep at least one company or person.");
    const now = Date.now();
    const approvalJobId = await ctx.db.insert("backgroundJobs", {
      orgId: run.orgId, kind: "contact_sweep", title: run.newRows ? "Add approved matches" : `Add ${run.companies ? "" : `${plural(totals.accounts, "company", "companies")} and `}${plural(totals.contacts, "person", "people")}`,
      detail: "Adding the records you approved…", href: landingHref(a.jobId, totals), status: "processing", startedAt: now, updatedAt: now,
      phases: [{ key: "add", label: "Adding records", status: "processing", ...(!run.newRows && { count: 0, done: 0, total: totals.accounts + totals.contacts }) }],
    });
    // Adding more is an add of its own. Adding again after one that stopped continues it: what it wrote replays, whatever changed in the CRM since.
    const last = run.approval && await ctx.db.get(run.approval.jobId);
    const more = run.state === "approved" && last?.status !== "failed";
    // The list of what was added shows the latest add, so an earlier one opens the search instead.
    if (last) await ctx.db.patch(last._id, { href: `/dashboard/imports/${a.jobId}` });
    await ctx.db.patch(run._id, {
      state: "approving", selection,
      approval: { jobId: approvalJobId, selection, accounts: totals.accounts, contacts: totals.contacts, byUserId: user._id, named: true, peopleFirst: true, batch: more ? approvalJobId : run.approval?.batch },
    });
    await ctx.scheduler.runAfter(0, internal.staging.promote, { jobId: a.jobId, approvalJobId, kind: "contact", cursor: null, added: 0 });
    await ctx.scheduler.runAfter(APPROVAL_QUIET_MS, internal.staging.checkApproval, { jobId: a.jobId, approvalJobId });
    return { approvalJobId };
  },
});

/** Drop a run without adding anything. */
export const discard = mutation({
  args: { jobId: v.id("backgroundJobs") },
  handler: async (ctx, a) => {
    const { user, run } = await managedRun(ctx, a.jobId);
    if (run.newRows || run.companies) await requireImportAccess(ctx, { orgId: run.orgId, userId: user._id }, "a staged import");
    if (run.state !== "ready" && run.state !== "collecting") throw new ConvexError("This run was already approved or discarded.");
    // A fill still running stops; its tasks see the stop and settle.
    const job = await ctx.db.get(a.jobId);
    if (run.state === "collecting") {
      if (job?.status === "processing") await ctx.db.patch(a.jobId, { counters: { ...(job.counters ?? {}), stopped: 1, stoppedByUser: 1 } });
    }
    // Discarding a daily review passes on its people. Discarding a search a person ran only says the search was wrong.
    const saving = run.newRows ? await rememberReview(ctx, run) : false;
    await ctx.db.patch(run._id, { state: saving ? "discarded" : "discarding" });
    if (job?.fillKey || job?.fillPlan) await cancelRetry(ctx, job);
    // The last page purges immediately. Keep the original deletion deadline if a page is lost.
    if (saving) await ctx.scheduler.runAt(run.expiresAt, internal.staging.purge, { jobId: a.jobId });
    else await ctx.scheduler.runAfter(0, internal.staging.purge, { jobId: a.jobId });
    return null;
  },
});

/** The ICP whose daily imports skip the people a finished review passed on: the import's own, or the one a person's search started from. */
const passedOnFor = (run: Doc<"stagedRuns">) => run.icpKey ?? run.asked?.icpKey;
/** What a finished review's people are remembered under. A web search offers so few that every later one skips them, whichever ICP it is for. */
const rememberedFor = (run: Doc<"stagedRuns">): string[] => [passedOnFor(run), run.web && "web"].filter((key): key is string => Boolean(key));
/** How a company left out of a web search's review is remembered, beside the people's keys. */
const companyKey = (domain: string) => `company:${normDomain(domain)}`;

/** That ICP as it is now: undefined once deleted, or while a module that owns ICPs can't answer, which a review doesn't need. */
async function icpOf(ctx: QueryCtx, run: Doc<"stagedRuns">) {
  const key = passedOnFor(run);
  if (!key) return undefined;
  try {
    return (await readIcps(ctx, run.orgId)).find((icp) => icp.key === key);
  } catch (error) {
    if (error instanceof ConvexError) return undefined;
    throw error;
  }
}

/** `leftOut`: only those a person left out one by one. Where only the ticked are added, nobody turned the others down. */
async function rememberReview(ctx: MutationCtx, run: Doc<"stagedRuns">, leftOut?: true) {
  if (!rememberedFor(run).length || run.expiresAt <= Date.now()) return false;
  await ctx.scheduler.runAfter(0, internal.staging.rememberPage, { id: run._id, cursor: null, until: Date.now() + REVIEW_TTL_MS, ...(leftOut && { leftOut }) });
  return true;
}

export const rememberPage = internalMutation({
  args: { id: v.id("stagedRuns"), cursor: v.union(v.string(), v.null()), until: v.number(), kind: v.optional(v.literal("account")), leftOut: v.optional(v.literal(true)) },
  handler: async (ctx, { id, cursor, until, kind, leftOut }) => {
    const run = await ctx.db.get(id);
    if (!run || !rememberedFor(run).length) return;
    const { orgId } = run;
    const org = await ctx.db.get(orgId);
    if (org && !org.clerkDeletedAt) {
      const page = await (leftOut
        ? ctx.db.query("stagedRecords").withIndex("by_jobId_and_choice_and_kind", q => q.eq("jobId", run.jobId).eq("choice", "out").eq("kind", kind ?? "contact"))
        : ctx.db.query("stagedRecords").withIndex("by_jobId_and_kind_and_key", q => q.eq("jobId", run.jobId).eq("kind", kind ?? "contact"))
      ).paginate({ numItems: 200, cursor });
      const remember = async (key: string, domain: string) => {
        for (const icpKey of rememberedFor(run)) {
          const prior = await reviewed(ctx, orgId, icpKey, key);
          if (!prior) await ctx.db.insert("reviewedPeople", { orgId, icpKey, key, until, domain });
          else if (prior.until < until) await ctx.db.patch(prior._id, { until, domain });
        }
      };
      for (const c of page.page) {
        if (c.kind === "account") {
          // One the CRM has, or a person picked to find buyers at, was not left out.
          if (!c.landedIn && !c.existing && !run.companies) await remember(companyKey(c.domain!), c.domain!);
          continue;
        }
        // Kept, and not in the CRM: nobody passed on them, unless a person left them out after that.
        if (c.refused && c.choice !== "out") continue;
        const domain = companyRootDomain(c.accountDomain!) ?? c.accountDomain!;
        if (await ctx.db.query("webPeopleSuppressions").withIndex("by_domain_and_nameKey", q => q.eq("domain", domain)).first()) continue;
        for (const key of reviewKeys(c)) await remember(key, domain);
        // The web names someone with an address one day and without it the next.
        if (run.web) for (const key of reviewKeys({ fullName: c.fullName, accountDomain: c.accountDomain })) await remember(key, domain);
      }
      if (!page.isDone) {
        await ctx.scheduler.runAfter(0, internal.staging.rememberPage, { id, cursor: page.continueCursor, until, kind, leftOut });
        return;
      }
      if (run.web && !kind) {
        await ctx.scheduler.runAfter(0, internal.staging.rememberPage, { id, cursor: null, until, kind: "account", leftOut });
        return;
      }
    }
    if (run.state === "discarded") await ctx.scheduler.runAfter(0, internal.staging.purge, { jobId: run.jobId });
  },
});

const fmt = (n: number) => n.toLocaleString("en-US");
const plural = (n: number, one: string, many: string) => `${fmt(n)} ${n === 1 ? one : many}`;
/** Where an approval leaves the person: the list of just what it added, people first. */
const landingHref = (jobId: Id<"backgroundJobs">, added: { contacts: number }) => `/dashboard/${added.contacts ? "contacts" : "accounts"}?import=${jobId}`;

// ───────────────────────────── Approval ─────────────────────────────

/** The staged accounts of these domains. */
export const stagedAccounts = internalQuery({
  args: { jobId: v.id("backgroundJobs"), domains: v.array(v.string()) },
  handler: async (ctx, a) => {
    const out: Doc<"stagedRecords">[] = [];
    for (const domain of a.domains) {
      const row = await ctx.db.query("stagedRecords").withIndex("by_jobId_and_kind_and_key", (q) => q.eq("jobId", a.jobId).eq("kind", "account").eq("key", domain)).unique();
      if (row) out.push(row);
    }
    return out;
  },
});

/** Searches whose companies are looked through for one someone adds another way, newest first. */
const KNOWN_RUNS = 10;

/**
 * What the workspace's searches still held say about these companies, for one added past the review (records.ts upsertAs):
 * by domain, the newest search that knows a value. Only searches the caller may look through count.
 */
export const knownCompanies = internalQuery({
  args: { domains: v.array(v.string()) },
  handler: async (ctx, a): Promise<Record<string, KnownCompany>> => {
    const user = await getCurrentUser(ctx);
    if (!user) return {};
    const knows = knowsExisting(await accessFor(ctx, user));
    const recent = await ctx.db.query("stagedRuns").withIndex("by_orgId_and_createdAt", (q) => q.eq("orgId", user.orgId)).order("desc").take(KNOWN_RUNS);
    const runs = recent.filter((run) => run.state !== "discarding" && run.state !== "discarded" && run.expiresAt > Date.now() && (knows || !(run.newRows || run.companies)));
    const known: Record<string, KnownCompany> = {};
    for (const run of runs) for (const domain of a.domains) {
      const row = await stagedCompany(ctx, run.jobId, domain);
      if (!row) continue;
      const { industry, employees, country, linkedinUrl } = accountInput(row);
      known[domain] = { ...defined({ industry, employees, country, linkedinUrl }), ...known[domain] };
    }
    return known;
  },
});

export const promotePage = internalQuery({
  args: { jobId: v.id("backgroundJobs"), kind: v.union(v.literal("account"), v.literal("contact")), cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, a) => {
    const run = await ctx.db.query("stagedRuns").withIndex("by_jobId", (q) => q.eq("jobId", a.jobId)).unique();
    const rows = ctx.db.query("stagedRecords");
    // A handful of ticks is a page or two however much the search found.
    const page = await (run?.approval?.peopleFirst && (run.approval.selection as Selection).only === "picked"
      ? rows.withIndex("by_jobId_and_choice_and_kind", (q) => q.eq("jobId", a.jobId).eq("choice", "in").eq("kind", a.kind))
      : rows.withIndex("by_jobId_and_kind_and_key", (q) => q.eq("jobId", a.jobId).eq("kind", a.kind))
    ).paginate({ numItems: PROMOTE_PAGE, cursor: a.cursor });
    return { run, rows: page.page, next: page.isDone ? null : page.continueCursor };
  },
});

type Row = Doc<"stagedRecords">;
export type KnownCompany = Pick<AccountInput, "industry" | "employees" | "country" | "linkedinUrl">;
const accountInput = (r: Row): AccountInput => ({
  domain: r.domain!, name: r.name!,
  ...defined({ employees: r.employees, country: r.country, linkedinUrl: r.linkedinUrl, segmentIds: r.segmentIds, industry: r.industry === NONE ? undefined : r.industry }),
});
const contactInput = (r: Row): ContactInput => ({
  accountDomain: r.accountDomain!, fullName: r.fullName!, ...defined({ title: r.title, email: r.email, linkedinUrl: r.linkedinUrl }),
});

function checkUpsert(access: Access, kind: StagedKind, rows: Row[]) {
  const fields = new Set(rows.flatMap(r => Object.keys(kind === "account" ? accountInput(r) : contactInput(r))));
  if (fields.delete("accountDomain")) fields.add("accountId");
  // The service matches again at write time. A row marked new can now edit an existing record and vice versa.
  const error = importWriteError(access, kind, "create", fields) ?? importWriteError(access, kind, "edit", fields);
  if (error) throw new ConvexError(error);
}

function selected(rows: Row[], companies: Row[], selection: Selection) {
  const byDomain = new Map(companies.map(r => [r.domain, r]));
  if (selection.only === "picked") return rows.filter(r => choiceKeeps(r.choice, selection));
  return rows.filter(r => choiceKeeps(r.choice, selection) && selects(r.kind, dimsOf(r), selection) && (!hasKeywords(selection.keywords)
    || keywordsPass(r.kind, r, r.kind === "account" ? r : byDomain.get(r.accountDomain), selection.keywords!)));
}

/** Whether companies are added only through the people kept at them. */
const needsPeople = (s: Selection) => s.only !== "picked" && Boolean(s.accountsWithContacts);

async function checkSelection(ctx: QueryCtx, access: Access, jobId: Id<"backgroundJobs">, selection: Selection, possibleContacts: boolean) {
  // Every kept contact needs its company. Only the server's untruncated cells can rule
  // out contacts without checking the rows. A keyword filter can eliminate the last one.
  checkUpsert(access, "account", []);
  if (possibleContacts && (selection.only === "picked" || !hasKeywords(selection.keywords))) checkUpsert(access, "contact", []);
  const checkContacts = possibleContacts && (!mayUpsertPeople(access) || lockedFields(access, "contact").length > 0);
  const checkCompanies = lockedFields(access, "account").length > 0;
  if (!checkContacts && !checkCompanies) return;

  // Cells don't describe optional fields. Bound the admission read and fail closed when we cannot verify all of them.
  const picked = selection.only === "picked";
  const contactsOnly = !checkCompanies && !selection.keywords?.company;
  const staged = ctx.db.query("stagedRecords");
  const rows = await (picked ? staged.withIndex("by_jobId_and_choice_and_kind", q => q.eq("jobId", jobId).eq("choice", "in"))
    : staged.withIndex("by_jobId_and_kind_and_key", q => {
      const run = q.eq("jobId", jobId);
      return contactsOnly ? run.eq("kind", "contact") : run;
    })).take(FIELD_CHECK_MAX + 1);
  const tooLarge = "This run is too large to verify your field permissions. Ask an admin to approve it.";
  if (rows.length > FIELD_CHECK_MAX) throw new ConvexError(tooLarge);
  const companies = rows.filter(r => r.kind === "account");
  if (picked && checkCompanies) {
    // A company the CRM already has comes along with its people without a tick of its own.
    const ticked = new Set(companies.map(r => r.domain));
    const others = [...new Set(rows.flatMap(r => r.kind === "contact" && !ticked.has(r.accountDomain) ? r.accountDomain! : []))];
    if (others.length > COMPANY_CHECK_MAX) throw new ConvexError(tooLarge);
    for (const domain of others) {
      const company = await stagedCompany(ctx, jobId, domain);
      if (company) companies.push(company);
    }
  }
  const kept = selected(rows, companies, selection);
  const contacts = kept.filter(r => r.kind === "contact");
  const domains = new Set(contacts.map(r => r.accountDomain));
  const accounts = new Set(needsPeople(selection) ? [] : kept.filter(r => r.kind === "account"));
  for (const company of companies) if (domains.has(company.domain)) accounts.add(company);
  if (accounts.size) checkUpsert(access, "account", [...accounts]);
  if (contacts.length) checkUpsert(access, "contact", contacts);
}

type Receipt = { added: number; refused: number };
/** A kept row and the CRM record it became. */
type Landed = { row: Id<"stagedRecords">; id: string };
const receiptArgs = { added: v.number(), refused: v.optional(v.number()) };
/** The approval a page belongs to, so a late one never touches a newer approval. Only a version before this one leaves it out (restartApproval). */
const approvalArg = { approvalJobId: v.optional(v.id("backgroundJobs")) };
const receiptText = (a: { added: number; refused?: number }) =>
  `${fmt(a.added)} record${a.added === 1 ? "" : "s"} added${a.refused ? `, ${fmt(a.refused)} refused` : ""}`;

function approvalDetail(receipt: Receipt, status: Doc<"backgroundJobs">["status"], error?: string) {
  if (error) return `Stopped after ${receiptText(receipt)}: ${error}`;
  return status === "completed" ? `${receiptText(receipt)}. Existing records only gained missing fields.` : `${receiptText(receipt)}…`;
}

/**
 * Write one page's rows. Answers the CRM record each accepted row became; the service says so per row it accepted, in order.
 * A batch replays within its approval and the ones that continue it (`batch`). A later add matches what is there by identity, and writes again what someone deleted in between.
 */
async function writePage(ctx: ActionCtx, ws: string, jobId: Id<"backgroundJobs">, batch: Id<"backgroundJobs">, kind: StagedKind, rows: Row[], access: Access): Promise<{ landed: Landed[]; refused: Id<"stagedRecords">[] }> {
  const scope = (object: StagedKind) => {
    const owners = scopeFor(access, object);
    return owners ? { field: "ownerId" as const, owners: [...owners.owners], unowned: owners.unowned } : undefined;
  };
  const landed: Landed[] = [];
  const refused: Id<"stagedRecords">[] = [];
  for (const source of new Set(rows.map(r => r.source))) {
    const group = rows.filter(r => r.source === source);
    const common = { source, approvalId: jobId, fill: "missing" as const, accountScope: scope("account") };
    const client = clientFor(ctx, access.userId as Id<"users">);
    let result;
    if (kind === "account") {
      const records = group.map(accountInput);
      result = await client.upsertAccounts(ws, { ...common, records, idempotencyKey: batchKey(`approve:${batch}`, "a", records) });
    } else {
      const records = group.map(contactInput);
      result = await client.upsertContacts(ws, { ...common, records, contactScope: scope("contact"), idempotencyKey: batchKey(`approve:${batch}`, "c", records) });
    }
    const rejected = new Set((result.rejected ?? []).map(r => r.index));
    const accepted = group.filter((_, i) => !rejected.has(i));
    const ids = result.landed ?? result.ids;
    // Without one id per accepted row (two rows became one record and the service only says which), a row still counts as added.
    landed.push(...accepted.map((r, i) => ({ row: r._id, id: ids.length === accepted.length ? ids[i] : "" })));
    refused.push(...group.filter((_, i) => rejected.has(i)).map(r => r._id));
  }
  return { landed, refused };
}

export const approverAccess = internalQuery({
  args: { orgId: v.id("organizations"), userId: v.id("users") },
  handler: async (ctx, a) => (await requireImportAccess(ctx, a, "a staged import", "principal")).access,
});

export const promote = internalAction({
  args: { jobId: v.id("backgroundJobs"), kind: v.union(v.literal("account"), v.literal("contact")), cursor: v.union(v.string(), v.null()), ...approvalArg, ...receiptArgs, attempt: v.optional(v.number()) },
  handler: async (ctx, a) => {
    const { approvalJobId } = a;
    const receipt = { added: a.added, refused: a.refused ?? 0 };
    try {
      const page = await ctx.runQuery(internal.staging.promotePage, { jobId: a.jobId, kind: a.kind, cursor: a.cursor });
      const { run, rows, next } = page;
      if (!run?.approval || run.state !== "approving") return null;
      if (!approvalJobId) {
        await ctx.runMutation(internal.staging.restartApproval, { jobId: a.jobId });
        return null;
      }
      if (run.approval.jobId !== approvalJobId) return null;
      const selection = run.approval.selection as Selection;
      // Companies kept only for their people are written with them.
      const nothingAlone = a.kind === "account" && needsPeople(selection);
      const companies = a.kind === "contact" && rows.length
        ? await ctx.runQuery(internal.staging.stagedAccounts, { jobId: a.jobId, domains: [...new Set(rows.map(r => r.accountDomain!))] })
        : [];
      const toWrite = (r: Row) => r.landedIn !== approvalJobId;
      const kept = nothingAlone ? [] : selected(rows, companies, selection).filter(toWrite);
      const contacts = a.kind === "contact" ? kept : [];
      const domains = new Set(contacts.map(r => r.accountDomain));
      const accounts = a.kind === "account" ? kept : companies.filter(r => domains.has(r.domain) && toWrite(r));

      // Authorize the whole page before the first write, including companies carried by contacts.
      const { orgId, approval: { byUserId: userId } } = run;
      const authorize = async () => {
        const access = await ctx.runQuery(internal.staging.approverAccess, { orgId, userId });
        if (accounts.length) checkUpsert(access, "account", accounts);
        if (contacts.length) checkUpsert(access, "contact", contacts);
        return access;
      };
      const access = await authorize();
      const batch = run.approval.batch ?? a.jobId;
      const companiesWritten = await writePage(ctx, run.orgId, a.jobId, batch, "account", accounts, access);
      const peopleWritten = await writePage(ctx, run.orgId, a.jobId, batch, "contact", contacts, accounts.length && contacts.length ? await authorize() : access);
      // A company that comes along for its people, and that the selection itself doesn't keep, isn't one the person chose: it isn't counted.
      const counted = new Set(selected(accounts, accounts, selection).map(r => r._id));
      // One refused beside its people is counted where the companies have pages of their own.
      const final = a.kind === "account" || needsPeople(selection);
      await ctx.runMutation(internal.staging.finishPage, {
        jobId: a.jobId, approvalJobId, kind: a.kind, next: nothingAlone ? null : next,
        refused: receipt.refused + peopleWritten.refused.length + (final ? companiesWritten.refused.filter(id => counted.has(id)).length : 0),
        refusedRows: peopleWritten.refused,
        landed: [...companiesWritten.landed.filter(l => counted.has(l.row)), ...peopleWritten.landed],
      });
    } catch (error) {
      const attempt = (a.attempt ?? 0) + 1;
      const message = error instanceof ConvexError && typeof error.data === "string" ? error.data
        : error instanceof Error ? error.message.slice(0, 300) : String(error);
      // The page starts over from its own receipt: a batch it already wrote replays under its key and counts the same.
      if (!(error instanceof ConvexError) && attempt < 5) {
        console.warn(`staged approval page failed (attempt ${attempt}), retrying: ${message}`);
        await ctx.scheduler.runAfter(5_000 * attempt, internal.staging.promote, { ...a, attempt });
        return null;
      }
      await ctx.runMutation(internal.staging.settleApproval, { jobId: a.jobId, approvalJobId, ...receipt, error: message });
      return null;
    }
    return null;
  },
});

/**
 * One page is in the CRM: note where each chosen row landed, count it once however many pages wrote it (a company
 * added through its people), and go on or settle, all in one transaction, so a retried page counts the same.
 */
export const finishPage = internalMutation({
  args: {
    jobId: v.id("backgroundJobs"), approvalJobId: v.id("backgroundJobs"), kind: v.union(v.literal("account"), v.literal("contact")),
    next: v.union(v.string(), v.null()), landed: v.array(v.object({ row: v.id("stagedRecords"), id: v.string() })), refused: v.number(), refusedRows: v.array(v.id("stagedRecords")),
  },
  handler: async (ctx, a) => {
    const run = await ctx.db.query("stagedRuns").withIndex("by_jobId", (q) => q.eq("jobId", a.jobId)).unique();
    const job = run?.approval?.jobId === a.approvalJobId ? await ctx.db.get(a.approvalJobId) : null;
    if (!run || !job || run.state !== "approving") return null;
    // From the job, not the caller: a page whose answer got lost runs again and must not take back what it counted.
    let added = job.counters?.added ?? 0;
    for (const { row, id } of a.landed) {
      const record = await ctx.db.get(row);
      if (record?.landedIn === a.approvalJobId) continue;
      added++;
      if (record) await ctx.db.patch(row, { landedIn: a.approvalJobId, refused: undefined, ...(id ? { landedId: id } : {}) });
    }
    for (const row of a.refusedRows) if (await ctx.db.get(row)) await ctx.db.patch(row, { refused: true });
    const receipt = { added, refused: a.refused };
    // People come first, with their companies: an ICP that names a buyer leaves a company out until one is there.
    const last = run.approval!.peopleFirst ? "account" as const : "contact" as const;
    if (!a.next && a.kind === last) {
      const ending = { jobId: a.jobId, approvalJobId: a.approvalJobId, ...receipt };
      if ((run.approval!.selection as Selection).only === "picked") {
        // Counted here: if this answer gets lost, the page that runs again finds its rows landed.
        await ctx.db.patch(job._id, { counters: receipt, updatedAt: Date.now() });
        await ctx.scheduler.runAfter(0, internal.staging.settlePicked, { ...ending, cursor: null });
      } else await settle(ctx, ending);
      return null;
    }
    const phase = job.phases[0];
    await ctx.db.patch(job._id, {
      detail: run.newRows ? "Adding the records you approved…" : `${receiptText(receipt)}…`,
      counters: receipt,
      phases: run.newRows ? job.phases : [{ ...phase, count: added, done: added }],
      updatedAt: Date.now(),
    });
    await ctx.scheduler.runAfter(0, internal.staging.promote, { jobId: a.jobId, approvalJobId: a.approvalJobId, ...receipt, kind: a.next ? a.kind : last, cursor: a.next });
    return null;
  },
});

/**
 * Everyone picked is in the CRM now: their ticks go and they read as already there, a page at a time, and then the
 * review opens again for the rest. An add that failed keeps its ticks, so adding again finishes it.
 */
export const settlePicked = internalMutation({
  args: { jobId: v.id("backgroundJobs"), approvalJobId: v.id("backgroundJobs"), cursor: v.union(v.string(), v.null()), ...receiptArgs },
  handler: async (ctx, { cursor, ...a }) => {
    const run = await ctx.db.query("stagedRuns").withIndex("by_jobId", (q) => q.eq("jobId", a.jobId)).unique();
    if (run?.state !== "approving" || run.approval?.jobId !== a.approvalJobId) return null;
    const page = await ctx.db.query("stagedRecords").withIndex("by_jobId_and_landedIn_and_kind", (q) => q.eq("jobId", a.jobId).eq("landedIn", a.approvalJobId))
      .paginate({ numItems: PROMOTE_PAGE, cursor });
    const cells = new Map<string, Required<CellChange>>();
    const move = (cell: string, by: 1 | -1, choice?: Choice) => {
      const sum = cells.get(cell) ?? { count: 0, out: 0, in: 0 };
      sum.count += by;
      if (choice) sum[choice] += by;
      cells.set(cell, sum);
    };
    for (const r of page.page) {
      const cell = cellKey(r.kind, { ...dimsOf(r), existing: true });
      move(cellKey(r.kind, dimsOf(r)), -1, r.choice);
      move(cell, 1);
      await ctx.db.patch(r._id, { choice: undefined, existing: true, cell });
    }
    for (const [cell, by] of cells) await changeCell(ctx, a.jobId, cell, by);
    if (page.isDone) return settle(ctx, a);
    await ctx.db.patch(a.approvalJobId, { updatedAt: Date.now() });
    await ctx.scheduler.runAfter(0, internal.staging.settlePicked, { ...a, cursor: page.continueCursor });
    return null;
  },
});

/**
 * A page or an ending from a version before approvalJobId (a deploy came in between) can't say which approval it belongs to,
 * and may have written rows without noting where they landed. An approval that version began starts over, once, with pages that name it:
 * rows already written replay and are noted. Any other approval has pages of its own and ignores it.
 */
async function restart(ctx: MutationCtx, jobId: Id<"backgroundJobs">) {
  const run = await ctx.db.query("stagedRuns").withIndex("by_jobId", (q) => q.eq("jobId", jobId)).unique();
  const job = run?.state === "approving" && run.approval && !run.approval.named ? await ctx.db.get(run.approval.jobId) : null;
  if (!run?.approval || !job) return null;
  await ctx.db.patch(run._id, { approval: { ...run.approval, named: true, peopleFirst: true } });
  // finishPage counts a row once, when it notes where it landed: a count without such rows would count them all again.
  const noted = await ctx.db.query("stagedRecords").withIndex("by_jobId_and_landedIn_and_kind", (q) => q.eq("jobId", jobId).eq("landedIn", job._id)).first();
  await ctx.db.patch(job._id, { updatedAt: Date.now(), ...(noted ? {} : { counters: undefined }) });
  await ctx.scheduler.runAfter(0, internal.staging.promote, { jobId, approvalJobId: job._id, kind: "contact", cursor: null, added: 0 });
  await ctx.scheduler.runAfter(APPROVAL_QUIET_MS, internal.staging.checkApproval, { jobId, approvalJobId: job._id });
  return null;
}

export const restartApproval = internalMutation({
  args: { jobId: v.id("backgroundJobs") },
  handler: (ctx, a) => restart(ctx, a.jobId),
});

/** Only a page of the version before finishPage calls this, between its writes and queueing the next page, which restarts the approval. Gone, that page dies first. */
export const approvalProgress = internalMutation({ args: { jobId: v.id("backgroundJobs"), ...receiptArgs }, handler: async () => null });

/** What the latest approval of a run added, for the list it lands on: the person who may not see the review sees nothing. */
export const landed = query({
  args: { jobId: v.id("backgroundJobs") },
  handler: async (ctx, a) => {
    const viewer = await viewerRun(ctx, a.jobId);
    if (!viewer?.run.approval) return null;
    const { run } = viewer;
    const icp = await icpOf(ctx, run);
    const { accounts, contacts } = run.approval!;
    // The review's copies go a day after its deadline, and the list of what it added with them.
    const kept = await ctx.db.query("stagedRecords").withIndex("by_jobId_and_landedIn_and_kind", (q) => q.eq("jobId", a.jobId).eq("landedIn", run.approval!.jobId)).first();
    const job = await ctx.db.get(run.approval!.jobId);
    return {
      state: run.state, icp: icp ? { key: icp.key, name: icp.name } : null, planned: { accounts, contacts },
      added: job?.counters?.added ?? 0, refused: job?.counters?.refused ?? 0, listed: kept !== null,
      open: staysOpen(run),
      stopped: run.state === "ready" || job?.status === "failed",
      // People are only ranked by their company's fit for someone who sees every company (scopedRecordClient.listContacts).
      ranked: !narrowsReads(viewer.access),
    };
  },
});

/** The CRM records of one kind the latest approval added, for a list narrowed to them. */
export const landedIds = internalQuery({
  args: { jobId: v.id("backgroundJobs"), kind: v.union(v.literal("account"), v.literal("contact")) },
  handler: async (ctx, a): Promise<string[]> => {
    const viewer = await viewerRun(ctx, a.jobId);
    const approval = viewer?.run.approval;
    if (!approval) return [];
    const rows = await ctx.db.query("stagedRecords").withIndex("by_jobId_and_landedIn_and_kind", (q) =>
      q.eq("jobId", a.jobId).eq("landedIn", approval.jobId).eq("kind", a.kind)).take(LANDED_MAX);
    return [...new Set(rows.flatMap((r) => r.landedId ?? []))];
  },
});

export const settleApproval = internalMutation({
  args: { jobId: v.id("backgroundJobs"), ...approvalArg, ...receiptArgs, error: v.optional(v.string()) },
  handler: async (ctx, { approvalJobId, ...a }) => approvalJobId ? settle(ctx, { ...a, approvalJobId }) : restart(ctx, a.jobId),
});

/** Hand an approval that lost its action back to the review page, where adding again continues it. Looks again while pages keep coming in. */
export const checkApproval = internalMutation({
  args: { jobId: v.id("backgroundJobs"), approvalJobId: v.id("backgroundJobs") },
  handler: async (ctx, a) => {
    const run = await ctx.db.query("stagedRuns").withIndex("by_jobId", (q) => q.eq("jobId", a.jobId)).unique();
    const job = run?.state === "approving" && run.approval?.jobId === a.approvalJobId ? await ctx.db.get(a.approvalJobId) : null;
    if (!job) return null;
    const quietUntil = job.updatedAt + APPROVAL_QUIET_MS;
    if (Date.now() < quietUntil) await ctx.scheduler.runAt(quietUntil, internal.staging.checkApproval, a);
    else await settle(ctx, { ...a, added: job.counters?.added ?? 0, refused: job.counters?.refused, error: "It took too long. Add them again to finish." });
    return null;
  },
});

async function settle(ctx: MutationCtx, a: { jobId: Id<"backgroundJobs">; approvalJobId: Id<"backgroundJobs">; added: number; refused?: number; error?: string }) {
  const run = await ctx.db.query("stagedRuns").withIndex("by_jobId", (q) => q.eq("jobId", a.jobId)).unique();
  if (!run?.approval || run.state !== "approving" || run.approval.jobId !== a.approvalJobId) return null;
  const now = Date.now();
  const status = a.error ? "failed" : "completed";
  const job = await ctx.db.get(run.approval.jobId);
  if (job) {
    await ctx.db.patch(job._id, {
      status, updatedAt: now, completedAt: now,
      detail: run.newRows
        ? (a.error ? "Could not finish adding the approved matches." : "Finished adding approved matches.")
        : approvalDetail({ added: a.added, refused: a.refused ?? 0 }, status, a.error),
      counters: { added: a.added, refused: a.refused ?? 0 },
      phases: job.phases.map((p) => ({ ...p, status, ...(!run.newRows && { count: a.added, done: a.added }) })),
      ...(a.error ? { error: a.error } : {}),
    });
  }
  // A failed approval can be retried from the review page: the pages already written are no-ops.
  // Keep the last receipt on the reviewable run until a retry replaces it.
  // History waits for success: people whose approval failed aren't in the CRM and must not stay out of the next import.
  // It is read from the staged rows, and a failed approval is added again from them, so one that ends at the deadline keeps them another day.
  const expiresAt = Math.max(run.expiresAt, now + 86_400_000);
  const picked = (run.approval.selection as Selection).only === "picked" || undefined;
  // One that some were picked from before stays as open as it was: it is no review the next import waits for, and nobody discards it.
  await ctx.db.patch(run._id, a.error ? { state: run.open ? "approved" : "ready", expiresAt }
    : { state: "approved", expiresAt, open: picked, ...(picked && { choices: (run.choices ?? 0) + 1 }) });
  if (a.added) await markOnboardingStep(ctx, run.orgId, "add_records");
  if (!a.error) await rememberReview(ctx, { ...run, expiresAt }, picked);
  return null;
}

// ───────────────────────────── Discard and expiry ─────────────────────────────

/** Delete a run's staged records and cells a page at a time. Its state ends as discarded unless it was approved. */
export const purge = internalMutation({
  args: { jobId: v.id("backgroundJobs") },
  handler: async (ctx, a) => {
    const records = await ctx.db.query("stagedRecords").withIndex("by_jobId_and_kind_and_key", (q) => q.eq("jobId", a.jobId)).take(PURGE_PAGE);
    for (const r of records) await ctx.db.delete(r._id);
    const cells = records.length < PURGE_PAGE
      ? await ctx.db.query("stagedCells").withIndex("by_jobId_and_cell", (q) => q.eq("jobId", a.jobId)).take(PURGE_PAGE)
      : [];
    for (const c of cells) await ctx.db.delete(c._id);
    if (records.length === PURGE_PAGE || cells.length === PURGE_PAGE) {
      await ctx.scheduler.runAfter(0, internal.staging.purge, a);
      return null;
    }
    const run = await ctx.db.query("stagedRuns").withIndex("by_jobId", (q) => q.eq("jobId", a.jobId)).unique();
    if (run && run.state !== "approved") await ctx.db.patch(run._id, { state: "discarded" });
    return null;
  },
});

async function expireReviewPage(ctx: MutationCtx) {
  const keys = await ctx.db.query("reviewedPeople").withIndex("by_until", q => q.lte("until", Date.now())).take(PURGE_PAGE);
  for (const key of keys) await ctx.db.delete(key._id);
  if (keys.length === PURGE_PAGE) await ctx.scheduler.runAfter(0, internal.staging.expireReviewedPeople, {});
}

export const expireReviewedPeople = internalMutation({ args: {}, handler: expireReviewPage });

/** Drop runs nobody approved in time, and the staged copies of approved ones (cron). */
export const expire = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    await expireReviewPage(ctx);
    // Finish each job in its own transaction. The next sweep picks up any backlog.
    for (const origin of ["icp", "people", "accounts"] as const) {
      const stale = await ctx.db.query("backgroundJobs").withIndex("by_status_origin_startedAt", q =>
        q.eq("status", "processing").eq("fillOrigin", origin).lte("startedAt", now - MAX_JOB_MS - FILL_GRACE_MS)).take(20);
      for (const job of stale) await ctx.scheduler.runAfter(0, internal.populateActions.finishJob, { jobId: job._id });
    }
    const overdue = await ctx.db.query("backgroundJobs").withIndex("by_retryAt", q =>
      q.gte("fillPlan.retryAt", 0).lte("fillPlan.retryAt", now - FILL_GRACE_MS)).take(20);
    for (const job of overdue) await ctx.scheduler.runAfter(0, internal.populateActions.finishJob, { jobId: job._id });
    // An approval whose own check was lost, or that began before checkApproval existed.
    const adding = await ctx.db.query("stagedRuns").withIndex("by_state_and_expiresAt", (q) => q.eq("state", "approving")).take(100);
    for (const { jobId, approval } of adding) {
      const job = approval && await ctx.db.get(approval.jobId);
      if (job && job.updatedAt + APPROVAL_QUIET_MS <= now) await ctx.scheduler.runAfter(0, internal.staging.checkApproval, { jobId, approvalJobId: job._id });
    }
    for (const state of ["ready", "approved"] as const) {
      const due = await ctx.db.query("stagedRuns").withIndex("by_state_and_expiresAt", (q) => q.eq("state", state).lt("expiresAt", now)).take(20);
      for (const run of due) {
        if (state === "ready") await ctx.db.patch(run._id, { state: "discarding" });
        else await ctx.db.patch(run._id, { expiresAt: Number.MAX_SAFE_INTEGER, open: undefined });
        await ctx.scheduler.runAfter(0, internal.staging.purge, { jobId: run.jobId });
      }
    }
    return null;
  },
});
