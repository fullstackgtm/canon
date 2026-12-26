/**
 * Post-claim CRM population: a waterfall of free people sources through
 * treg.to (lib/peopleSources.ts). The job is a queue of tasks, each its own
 * scheduled action:
 *
 *   people (leadsforge)  one search; one capped at 1,000 results is split
 *                        into narrower searches (splitFilters).
 *   people (quickenrich) one page of 100; the next cursor is the next task,
 *                        and a big query's first page splits it instead.
 *
 * Accounts whose name a source did not give (guessed from the domain) go on
 * the job's populateNames queue, which one name worker per job (runNames)
 * drains through Crustdata, 25 domains a call, in its own paced loop.
 *
 * recordTask schedules a task's children in the same transaction that counts
 * them as pending, so the job finishes exactly when the last task records.
 * Every page is written with fill: "missing" (a free source never overwrites
 * an existing value), and the CRM deduplicates people across sources.
 *
 * Limits: every call must cost $0. When a provider's free allowance runs out
 * or it rate-limits, providerPacing pauses that provider for every job until
 * the reset it names (or a doubling guess, at most 6 h); its tasks wait and
 * resume rather than fail. There is no volume cap on our side; a job gives up
 * waiting after MAX_JOB_MS.
 */
import { ConvexError, v } from "convex/values";
import { internalAction, internalMutation, internalQuery, mutation, type ActionCtx, type MutationCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { can, refusal } from "./lib/capabilities";
import { readIcps } from "./lib/icpsInterface";
import { agentClientOf, memberInOrg, requireUser } from "./lib";
import { fakeModel } from "./lib/modules/ai";
import { freePopulationQuery } from "./lib/modules/freePopulation";
import { stopPopulation } from "./lib/populationStop";
import { clientFor } from "./records";
import { atLeastVersion } from "./lib/recordClient";
import { leadsToPeople, splitFilters, type LeadsforgeFilters } from "./lib/leadsforge";
import { QE_PAGE, QE_SPLIT_ABOVE, splitQuickEnrich, type QuickEnrichQuery } from "./lib/quickenrich";
import { IDENTIFY_BATCH } from "./lib/crustdata";
import { pacedAs } from "./lib/providers/key";
import { blockFree, CallBlocked, checkCall, mayCall, withRetry, callState, companyName, identifyNames, leadsPage, peoplePage, tregFor, tregKey } from "./lib/providers/treg";
import { cacheAnswer, type CachedName } from "./lib/nameCache";
import { batchKey, nameFromDomain, normDomain, peopleToRecords, type Person } from "./lib/peopleSources";
import { icpGeosToCountries, segmentFor } from "./lib/researchPipeline";
import { TregRefusal } from "./lib/treg";
import { CALLS_PER_MIN, NO_FREE_ALLOWANCE, nextPause, nextSlot } from "./lib/pacing";
import { askedValidator, searchedCompanies, stagedAccount, stagedContact, type Asked, type SearchedCompanies } from "./lib/stagingValidators";
import { phasesOf } from "./lib/jobPhases";
import { acceptable, paidProvider, type PaidProvider } from "./lib/paidProviders";
import { CREDIT_USD, MICRO, creditsPerRecord } from "./lib/creditPacks";
import type { Market, Persona } from "./lib/addRecords";
import type { Lead, WebAsk } from "./lib/research/webProspects";
import { checkImporter } from "./automations";
import { holdCredits, settleHold } from "./credits";
import { addStagedBatch, dropUnbilled, keepBilled, ownDomain, preparePaidPage, unbilledRows, unstagedContacts, createStagedRun, finishIcpReview, readyRun, stagePage } from "./staging";
import { MAX_JOB_MS, MAX_RUNNING, canProgress, runningFills, cancelRetry, deferRetry, fillKeyFor, freeRoots, isSourceFailure, notifyFailure, registerFill, safeFailure, searchFailure, settleFill, staleForNotice } from "./lib/fillRecovery";
import { searchOff, tregSet } from "./lib/providers/key";

export type PopulateTask =
  | { kind: "people"; source: "leadsforge"; query: LeadsforgeFilters }
  /** `left`: the pages this search still needs, this one included, from its first page's total (the progress bar's estimate). */
  | { kind: "people"; source: "quickenrich"; transport?: "fake"; query: QuickEnrichQuery; cursor?: string | null; left?: number }
  /** Accounts the user named (Add records): written as unworked rows, their missing names queued for lookup. */
  | { kind: "accounts"; accounts: Array<{ domain: string; name?: string }> }
  | { kind: "people"; source: "paid"; provider: string; requestGeneration?: number; confirmedCreditsPerRecord?: number; market: Market; persona: Persona; cursor?: string | null; page: number; left?: number }
  /**
   * The public web on the starter's ChatGPT plan (webProspectActions.ts). Without `leads` it finds them; with them it
   * looks into the first and leaves the rest to its child. `named`: a person named these companies themselves.
   */
  | { kind: "web"; ask: WebAsk; leads?: Lead[]; named?: true };

const MAX_ATTEMPTS = 3;
export const paidPageCeiling = (provider: PaidProvider) => provider.usdPerRecord * provider.pageSize * 1.33;
/** A paid run with no credits left checks again this often (until the job's deadline). */
const CREDITS_RECHECK_MS = 10 * 60 * 1000;
const OUT_OF_CREDITS = "out_of_credits";
/** How often a running job publishes progress to the session (the contacts page reloads on it). */
const SESSION_PUBLISH_MS = 20_000;
/** Leave this many of QuickEnrich's reported requests for treg's other users. */
const QE_QUOTA_FLOOR = 500;
/** A paced call waits in its action for a slot this close; a later slot reschedules the task instead. */
const SLOT_WAIT_MS = 5_000;

/** The treg provider a task spends, and how far apart its sibling tasks start. */
function providerOf(task: PopulateTask): { provider: string; staggerMs: number } {
  if (task.kind === "accounts") return { provider: "accounts", staggerMs: 0 };
  if (task.kind === "web") return { provider: "web", staggerMs: 1_000 };
  if (task.source === "paid") return { provider: task.provider, staggerMs: 0 };
  return task.source === "leadsforge" ? { provider: "leadsforge", staggerMs: 2_000 } : { provider: "quickenrich", staggerMs: 1_000 };
}

/** The calls a queued task stands for: a QuickEnrich page counts the rest of its search. */
function expectedCalls(task: PopulateTask): number {
  if (task.kind === "web") return Math.max(1, task.leads?.length ?? 1);
  return task.kind === "people" && (task.source === "quickenrich" || task.source === "paid") ? Math.max(1, task.left ?? 1) : 1;
}

function describe(task: Exclude<PopulateTask, { kind: "web" }>): string {
  if (task.kind === "accounts") return `accounts ${task.accounts.length}`;
  if (task.source === "paid") return `${task.provider} page ${task.page}`;
  return task.source === "quickenrich" ? `quickenrich${task.cursor ? "+" : ""}` : `leadsforge ${JSON.stringify(task.query).length}`;
}

const NAMES_PROVIDER = "crustdata";
/** One name worker action runs this long, then hands off to a fresh one (actions are capped at 10 min). */
const NAMES_RUN_MS = 8 * 60 * 1000;

const isoToCountry = (iso: string) => icpGeosToCountries([iso.toLowerCase()])[0];

/**
 * Population relies on record service 1.5.0 (fill: "missing", nameIfCurrently):
 * an older service ignores them and would overwrite curated values. Convex and
 * the service deploy separately, so writers wait until the service catches up.
 */
const MIN_RECORD_CONTRACT = "1.5.0";
const RECORD_WAIT_MS = 2 * 60 * 1000;
async function recordServiceReady(ctx: ActionCtx, paid = false): Promise<boolean> {
  const client = clientFor(ctx);
  const minimum = paid && client.mode === "http" ? "1.69.0" : MIN_RECORD_CONTRACT;
  return atLeastVersion(await client.contractVersion(), minimum);
}

export const runTask = internalAction({
  args: {
    /** The research session a signup population reports progress to; absent for jobs started from Add records. */
    sessionId: v.optional(v.id("researchSessions")),
    jobId: v.id("backgroundJobs"),
    task: v.any(),
    attempt: v.number(),
    /** Stable across this task's retries and waits: its completion counts once. */
    taskId: v.optional(v.string()),
    fillAttempt: v.optional(v.number()),
    /** A call slot this task already reserved (it was rescheduled to reach it). */
    slot: v.optional(v.number()),
    waitedForSource: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    try {
      await taskBody(ctx, args);
    } catch {
      // Convex doesn't retry a scheduled action: anything that escapes (a failed read
      // before the task's own handling, a bookkeeping write) would leave the task
      // pending forever. Run it again, and after a few tries settle it as failed.
      console.error(`populate task crashed (attempt ${args.attempt + 1})`);
      if (args.attempt + 1 < MAX_ATTEMPTS + 2) {
        await ctx.scheduler.runAfter(10_000 * (args.attempt + 1), internal.populateActions.runTask, { ...args, attempt: args.attempt + 1 });
      } else {
        await recordAndMaybeFinish(ctx, { jobId: args.jobId, sessionId: args.sessionId, taskId: args.taskId, fillAttempt: args.fillAttempt, task: args.task as PopulateTask, people: 0, children: [], error: "processing" });
      }
    }
    return null;
  },
});

async function taskBody(ctx: ActionCtx, args: TaskArgs): Promise<null> {
  {
    const task = args.task as PopulateTask;
    if (task.kind !== "people" && task.kind !== "accounts") return null; // a task kind this version no longer runs
    const { provider } = providerOf(task);
    const [session, job, staged] = await Promise.all([
      args.sessionId ? ctx.runQuery(internal.researchSessions.getInternal, { sessionId: args.sessionId }) : null,
      ctx.runQuery(internal.populateActions.getJob, { jobId: args.jobId }),
      ctx.runQuery(internal.staging.runFor, { jobId: args.jobId }),
    ]);
    if (!job || job.status !== "processing" || !sameAttempt(job, args)) return null;
    // The job belongs to the workspace it fills (for a signup population, the org that claimed the session).
    const ws = job.orgId;
    const paced = await pacedAs(ctx, ws, provider);
    const pacing = task.kind === "people" ? await ctx.runQuery(internal.populateActions.getPacing, { provider: paced }) : null;
    const token = await tregKey(ctx, ws, "people.search");
    const base = { jobId: args.jobId, sessionId: args.sessionId, taskId: args.taskId, fillAttempt: args.fillAttempt, task, people: 0, children: [] as PopulateTask[] };
    if (job.counters?.stopped) {
      await recordAndMaybeFinish(ctx, base);
      return null;
    }
    if (task.kind === "people" && task.source === "quickenrich" && task.transport === "fake") {
      if (!fakeModel() || !staged || !ws) {
        await recordAndMaybeFinish(ctx, { ...base, error: "disabled", fatal: true });
      } else await recordAndMaybeFinish(ctx, base);
      return null;
    }
    if (!ws || !token) {
      await recordAndMaybeFinish(ctx, { ...base, error: "disabled", fatal: true });
      return null;
    }
    const now = Date.now();
    // The job's deadline holds whatever the provider is doing: a source that keeps
    // refusing would otherwise be retried after every pause, forever.
    if (now - job.startedAt >= MAX_JOB_MS) {
      const error = job.fillPlan?.ruleId ? "rule_timeout" : args.waitedForSource ? "timeout" : job.counters?.waiting_credits ? "credits" : "processing";
      await recordAndMaybeFinish(ctx, { ...base, abandoned: true, error });
      return null;
    }
    if (pacing?.freeBlocked && task.kind === "people" && task.source !== "paid") {
      await recordAndMaybeFinish(ctx, { ...base, error: "paused" });
      return null;
    }
    if (pacing && pacing.pausedUntil > now) {
      // A provider that would now charge has no reset to wait for: skip the search.
      if (pacing.reason?.startsWith(NO_FREE_ALLOWANCE)) {
        await recordAndMaybeFinish(ctx, { ...base, skipped: true });
        return null;
      }
      await wait(ctx, args, job.startedAt + MAX_JOB_MS, provider, pacing.pausedUntil, pacing.reason === "rate_limited" ? "rate_limited" : "capacity");
      return null;
    }
    if (!(await recordServiceReady(ctx, task.kind === "people" && task.source === "paid"))) {
      // Not yet on the record service this population needs: try again shortly (not counted as a call).
      await ctx.scheduler.runAfter(RECORD_WAIT_MS, internal.populateActions.runTask, args);
      await withRetry(() => ctx.runMutation(internal.populateActions.markWaiting, { jobId: args.jobId, provider: "record service", until: Date.now() + RECORD_WAIT_MS, reason: "update" }));
      return null;
    }
    let searching = false;
    let searched = false;
    let acceptedAccounts = 0, acceptedContacts = 0;
    let rejected = false;
    const started = Date.now();
    const meta = { customer: ws, feature: "populate" };
    const baseUrl = process.env.TREG_BASE_URL;
    try {
      let people: Person[] = [];
      const children: PopulateTask[] = [];
      let queuedNames = false;
      let namesQueued = 0;
      if (task.kind === "accounts") {
        // Named accounts carry no people: write them as they are, guessing a missing name for the name worker.
        await checkCall(ctx, { ...args, saving: true });
        ({ queued: queuedNames, added: namesQueued, accepted: acceptedAccounts, rejected } = await writeNamedAccounts(ctx, ws, args.jobId, task.accounts, Boolean(staged), args.fillAttempt ?? 0));
      } else if (task.source === "leadsforge") {
        searching = true;
        const page = await leadsPage(ctx, { filters: task.query, meta, baseUrl }, args);
        searching = false;
        searched = true;
        people = leadsToPeople(page.leads);
        const split = page.saturated ? splitFilters(task.query) : null;
        for (const query of split ?? []) children.push({ kind: "people", source: "leadsforge", query });
      } else if (task.source === "paid") {
        await checkCall(ctx, args);
        const paid = paidProvider(task.provider);
        if (!paid) {
          await recordAndMaybeFinish(ctx, { ...base, error: "unknown_source", fatal: true });
          return null;
        }
        if (!args.taskId || staged?.state !== "collecting") {
          await recordAndMaybeFinish(ctx, { ...base, error: "processing" });
          return null;
        }
        if (task.confirmedCreditsPerRecord !== creditsPerRecord(paid.usdPerRecord)) {
          await recordAndMaybeFinish(ctx, { ...base, error: "price_changed", fatal: true });
          return null;
        }
        const maxCostUsd = paidPageCeiling(paid);
        const key = `${args.jobId}:paid:${args.fillAttempt ?? 0}:${args.taskId}:${task.requestGeneration ?? 0}`;
        const ref = `${key}:${crypto.randomUUID()}`;
        const page = { jobId: args.jobId, sessionId: args.sessionId, taskId: args.taskId, fillAttempt: args.fillAttempt ?? 0, task, attempt: args.attempt, ref };
        const held = await withRetry(() => ctx.runMutation(internal.populateActions.reservePage, page));
        if (!held) return null;
        if (!held.ok) {
          if (held.reason === "workspace_cap") {
            await wait(ctx, args, job.startedAt + MAX_JOB_MS, task.provider, Date.now() + CREDITS_RECHECK_MS, "workspace_credit_cap");
            return null;
          }
          if (held.reason === "balance") {
            // Out of credits: keep what the run found and continue once the workspace buys more.
            await wait(ctx, args, job.startedAt + MAX_JOB_MS, task.provider, Date.now() + CREDITS_RECHECK_MS, OUT_OF_CREDITS);
            return null;
          }
          if (held.reason === "provider_limit") {
            await recordAndMaybeFinish(ctx, { ...base, error: "provider_limit" });
            return null;
          }
          await recordAndMaybeFinish(ctx, { ...base, capped: true });
          return null;
        }
        try {
          await checkCall(ctx, args);
          searching = true;
          const res = await tregFor(ctx, "people.search", {
            endpoint: paid.endpoint, idempotencyKey: key, body: paid.body(task.market, task.persona, paid.pageSize, task.cursor),
            meta: { customer: ws, feature: "paid_run" }, maxCostUsd, baseUrl,
          });
          if (res.status >= 400) throw new TregRefusal(res.status, "provider_error", `${paid.label} answered ${res.status}`, res.callId);
          // Only rows that meet the bar (full last name, LinkedIn URL, company domain) are kept.
          searching = false;
          searched = true;
          const own = session?.domain && normDomain(session.domain);
          const eligible = paid.rows(res.body).filter(acceptable).filter(r => r.companyDomain !== held.domain && r.companyDomain !== own);
          people = eligible.slice(0, paid.pageSize).map((r) => ({
            fullName: `${r.firstName} ${r.lastName}`.trim(),
            ...(r.title ? { title: r.title } : {}),
            ...(r.linkedinUrl ? { linkedinUrl: r.linkedinUrl } : {}),
            company: { domain: r.companyDomain!, ...(r.companyName ? { name: r.companyName } : {}) },
          }));
          const next = paid.page(res.body);
          const pages = next.total !== null ? Math.ceil(next.total / paid.pageSize) : undefined;
          if (next.next) children.push({ ...task, cursor: next.next, page: task.page + 1, ...(pages ? { left: Math.max(1, pages - task.page) } : {}) });
          const records = peopleToRecords(people);
          const guessed = new Set(records.derivedNames);
          const accounts = records.accounts.map(a => ({ ...a, segmentIds: [segmentFor(a).id], nameGuessed: guessed.has(a.domain) }));
          const rows = await preparePaidPage(ctx, ws, accounts, records.contacts);
          const shown = await withRetry(() => ctx.runMutation(internal.populateActions.commitPage, { ...page, ...rows }));
          // The CRM is another store: look again now the page is in review, so anyone added meanwhile is not billed.
          const checked = await preparePaidPage(ctx, ws, accounts, shown);
          await withRetry(() => ctx.runMutation(internal.populateActions.settlePage, { ...page, ...checked, children }));
        } catch (error) {
          const reason = searching || error instanceof TregRefusal ? searchFailure(error) : "processing";
          const temporary = error instanceof TregRefusal && error.temporary && !error.noFreeAllowance;
          const until = temporary ? await withRetry(() => ctx.runMutation(internal.populateActions.pause, {
            provider: paced, retryAt: error.retryAt ?? undefined, rateLimited: error.brief, reason,
          })) : undefined;
          await withRetry(() => ctx.runMutation(internal.populateActions.recoverPage, {
            ...page, reason, until, fatal: !temporary && (error instanceof TregRefusal || reason === "refused_401"),
          }));
        }
        return null;
      } else {
        // Every job shares one QuickEnrich call rate: wait for this call's slot, or come back when it is far off.
        const slot = args.slot !== undefined && Date.now() - args.slot < 2_000
          ? args.slot
          : await withRetry(() => ctx.runMutation(internal.populateActions.takeSlot, { provider, jobId: args.jobId }));
        if (slot < 0) {
          await wait(ctx, args, job.startedAt + MAX_JOB_MS, provider, Date.now() + 2 * 60_000, "queue");
          return null;
        }
        if (slot - Date.now() > SLOT_WAIT_MS) {
          await ctx.scheduler.runAt(slot, internal.populateActions.runTask, { ...args, slot });
          return null;
        }
        await sleepUntil(slot);
        searching = true;
        const page = await peoplePage(ctx, { query: task.query, cursor: task.cursor, meta, countryName: isoToCountry, baseUrl }, args);
        searching = false;
        searched = true;
        people = page.people;
        // A big query's first page: split it so the slices page in parallel, instead of one long cursor chain.
        const split = !task.cursor && (page.total ?? 0) > QE_SPLIT_ABOVE ? splitQuickEnrich(task.query) : null;
        // A first page knows the search's size: carry the pages left so the bar shows the whole search, not the next page.
        const pages = !task.cursor && page.total !== null ? Math.max(1, Math.ceil(page.total / QE_PAGE)) : task.left;
        // The slices are disjoint: share the parent's pages until each slice's first page reports its own total.
        if (split) for (const query of split) children.push({ kind: "people", source: "quickenrich", query, ...(pages ? { left: Math.ceil(pages / split.length) } : {}) });
        else if (page.next) children.push({ ...task, cursor: page.next, ...(pages ? { left: Math.max(1, pages - 1) } : {}) });
        // Stop before QuickEnrich's request quota runs dry rather than at it.
        if (page.rateRemaining !== null && page.rateRemaining < QE_QUOTA_FLOOR) {
          await withRetry(() => ctx.runMutation(internal.populateActions.pause, { provider: paced, reason: "quota_low" }));
        }
      }
      // Start the next pages before writing this one, so our writes don't pace the provider's cursor chain.
      const spawned = children.length > 0 && Boolean(args.taskId);
      if (spawned) await withRetry(() => ctx.runMutation(internal.populateActions.spawnChildren, { jobId: args.jobId, sessionId: args.sessionId, taskId: args.taskId!, fillAttempt: args.fillAttempt, task, children }));
      // Never the user's own company: the preview excludes it, and so does population.
      const own = session?.domain ? normDomain(session.domain) : null;
      people = people.filter((p) => normDomain(p.company.domain) !== own);
      // A search for named companies keeps only their people: never attach anyone to an account nobody asked for.
      const named = task.kind === "people" ? targetDomains(task) : null;
      if (named) people = people.filter((p) => named.has(normDomain(p.company.domain)));
      if (people.length) {
        const recs = peopleToRecords(people);
        const client = clientFor(ctx, bringerOf(job));
        // Content-addressed keys: a retry of the same batch is a no-op, two different batches never collide.
        // The preview's segments (industry x size), so new accounts show in the segment
        // views the user lands on; fill-only keeps any segments an account already has.
        const accounts = recs.accounts.map((a) => ({ ...a, segmentIds: [segmentFor(a).id] }));
        if (staged) {
          // Held for review: nothing reaches the CRM until a selection is approved (staging.ts).
          const guessed = new Set(recs.derivedNames);
          const kept = await stagePage(ctx, ws, args.jobId, provider, accounts.map((a) => ({ ...a, nameGuessed: guessed.has(a.domain) })), recs.contacts, args.fillAttempt ?? 0, { newOnly: !!staged.newRows, byName: !!staged.companies });
          recs.accounts = kept;
          recs.derivedNames = kept.filter(a => a.nameGuessed).map(a => a.domain);
        } else {
          // Accounts first: contacts attach to their account by domain.
          await checkCall(ctx, { ...args, saving: true });
          if (accounts.length) {
            const saved = await client.upsertAccounts(ws, { records: accounts, source: provider, idempotencyKey: batchKey(args.jobId, "a", accounts), fill: "missing" });
            acceptedAccounts = saved.upserted;
            rejected = !!saved.rejected?.length;
          }
          if (recs.contacts.length) {
            const saved = await client.upsertContacts(ws, { records: recs.contacts, source: provider, idempotencyKey: batchKey(args.jobId, "c", recs.contacts), fill: "missing" });
            acceptedContacts = saved.upserted;
            rejected ||= !!saved.rejected?.length;
          }
        }
        const routed = await routeAccountNames(ctx, ws, args.jobId, recs.accounts, recs.derivedNames, provider, args.fillAttempt ?? 0);
        queuedNames ||= routed.queued;
        namesQueued += routed.added;
      }
      if (pacing?.strikes) await withRetry(() => ctx.runMutation(internal.populateActions.clearPacing, { provider: paced }));
      console.log(`populate ${describe(task)}: ${people.length} people, ${children.length} next${queuedNames ? ", names queued" : ""}, ${Date.now() - started}ms`);
      await recordAndMaybeFinish(ctx, { ...base, searched, accounts: acceptedAccounts, people: staged ? people.length : acceptedContacts, ...(rejected ? { error: "processing" } : {}), children: spawned ? [] : children, startNames: queuedNames, namesQueued });
    } catch (error) {
      if (error instanceof CallBlocked) {
        if (error.state !== "stale") await recordAndMaybeFinish(ctx, { ...base, error: error.state === "paused" ? "paused" : undefined });
        return null;
      }
      const message = searching || error instanceof TregRefusal ? searchFailure(error) : "processing";
      if (error instanceof TregRefusal && error.temporary) {
        // Out of free capacity or rate-limited: pause the provider for every job and wait.
        // With no free allowance left the pause still spaces out later probes, but this search is skipped.
        const free = error.noFreeAllowance;
        const until = await withRetry(() => ctx.runMutation(internal.populateActions.pause, {
          provider: paced, retryAt: error.retryAt ?? undefined, rateLimited: error.brief, reason: free ? NO_FREE_ALLOWANCE : error.brief ? "rate_limited" : message,
        }));
        if (free) {
          console.warn(`populate ${describe(task)}: ${provider} has no free allowance left, skipped`);
          await recordAndMaybeFinish(ctx, { ...base, skipped: true });
          return null;
        }
        console.warn(`populate ${describe(task)}: ${provider} paused until ${new Date(until).toISOString()} (${message})`);
        await wait(ctx, args, job.startedAt + MAX_JOB_MS, provider, until, message);
        return null;
      }
      if (!(error instanceof TregRefusal) && message !== "refused_401" && args.attempt + 1 < MAX_ATTEMPTS) {
        console.warn(`populate ${describe(task)} attempt ${args.attempt + 1} failed, retrying: ${message}`);
        await ctx.scheduler.runAfter(5_000 * (args.attempt + 1), internal.populateActions.runTask, { ...args, attempt: args.attempt + 1 });
        return null;
      }
      console.error(`populate ${describe(task)} failed after ${Date.now() - started}ms: ${message}`);
      // A permanent refusal (e.g. the token is blocked) stops the whole job.
      await recordAndMaybeFinish(ctx, { ...base, searched, accounts: acceptedAccounts, people: acceptedContacts, error: message, fatal: error instanceof TregRefusal || message === "refused_401" });
    }
    return null;
  }
}

const paidAttempt = {
  jobId: v.id("backgroundJobs"), taskId: v.string(), fillAttempt: v.number(), task: v.any(),
  sessionId: v.optional(v.id("researchSessions")), attempt: v.number(), ref: v.string(),
};

async function paidDone(ctx: MutationCtx, a: { jobId: Id<"backgroundJobs">; taskId: string }) {
  return ctx.db.query("populateDone").withIndex("by_jobId_and_taskId", q => q.eq("jobId", a.jobId).eq("taskId", a.taskId)).first();
}

function pendingPage(ctx: MutationCtx, jobId: Id<"backgroundJobs">) {
  return ctx.db.query("creditLedger").withIndex("by_jobId_and_pending", q => q.eq("jobId", jobId).eq("pending", true)).first();
}

/** Refund a page that did not settle, and take its unbilled contacts out of review. */
async function releasePage(ctx: MutationCtx, jobId: Id<"backgroundJobs">, ref: string) {
  await dropUnbilled(ctx, jobId);
  await settleHold(ctx, { ref, chargeMicro: 0 });
}

type PaidTask = Extract<PopulateTask, { source: "paid" }>;

export const reservePage = internalMutation({
  args: paidAttempt,
  handler: async (ctx, a) => {
    const job = await ctx.db.get(a.jobId);
    if (!job || job.status !== "processing" || !sameAttempt(job, a) || await paidDone(ctx, a)) return null;
    const run = await ctx.db.query("stagedRuns").withIndex("by_jobId", q => q.eq("jobId", a.jobId)).unique();
    if (run?.state !== "collecting" || await callState(ctx, a) !== "ok") {
      await completePaidTask(ctx, a, { people: 0, children: [] });
      return null;
    }
    const task = a.task as PaidTask;
    const provider = paidProvider(task.provider);
    if (!provider || task.confirmedCreditsPerRecord !== creditsPerRecord(provider.usdPerRecord)) throw new Error("Paid price changed");
    const pending = await pendingPage(ctx, a.jobId);
    if (pending && pending.ref !== a.ref) return null;
    if (!pending) {
      if (await ctx.db.query("creditLedger").withIndex("by_ref", q => q.eq("ref", a.ref)).first()) return null;
      const ceiling = paidPageCeiling(provider);
      const amountMicro = task.confirmedCreditsPerRecord * MICRO * provider.pageSize;
      const cap = job.counters?.cap_micro ?? 0;
      if (cap - (job.counters?.spent_micro ?? 0) < amountMicro) return { ok: false as const, reason: "cap" as const };
      if ((task.page + (task.requestGeneration ?? 0)) * ceiling > cap / MICRO * CREDIT_USD) {
        return { ok: false as const, reason: "provider_limit" as const };
      }
      const held = await holdCredits(ctx, {
        orgId: job.orgId, spender: { jobId: a.jobId }, ref: a.ref,
        amountMicro, note: `${provider.label}: page ${task.page}`,
      });
      if (!held.ok) return held;
      // Convex kills actions after ten minutes without running their finally blocks.
      await ctx.scheduler.runAfter(11 * 60_000, internal.populateActions.recoverPage, a);
    }
    return { ok: true as const, domain: await ownDomain(ctx, job) };
  },
});

export const recoverPage = internalMutation({
  args: { ...paidAttempt, reason: v.optional(v.string()), fatal: v.optional(v.boolean()), until: v.optional(v.number()) },
  handler: async (ctx, a): Promise<null> => {
    const { ref, reason, fatal, until, ...args } = a;
    if ((await pendingPage(ctx, a.jobId))?.ref !== ref) return null;
    await releasePage(ctx, a.jobId, ref);
    if (await paidDone(ctx, a)) return null;
    const state = await callState(ctx, a);
    if (state !== "ok") {
      if (state !== "stale") await completePaidTask(ctx, a, { people: 0, children: [] });
      return null;
    }
    const task = a.task as PaidTask;
    const attempt = until ? 0 : a.attempt + 1;
    if (fatal || attempt >= MAX_ATTEMPTS) {
      await completePaidTask(ctx, a, { error: reason ?? "processing", fatal, people: 0, children: [] });
      return null;
    }
    const retry = until || reason === "http_410" ? { ...task, requestGeneration: (task.requestGeneration ?? 0) + 1 } : task;
    const job = await ctx.db.get(a.jobId);
    const delay = reason === "http_409" ? 60_000 : 5_000 * attempt;
    const at = Math.min(job!.startedAt + MAX_JOB_MS, until ?? Date.now() + delay);
    await ctx.scheduler.runAt(at, internal.populateActions.runTask, { ...args, task: retry, attempt, waitedForSource: !!until });
    if (until) await ctx.runMutation(internal.populateActions.markWaiting, { jobId: a.jobId, provider: task.provider, until: at, reason: reason ?? "capacity" });
    return null;
  },
});

async function completePaidTask(ctx: MutationCtx, a: TaskArgs, result: Pick<RecordArgs, "error" | "fatal" | "people" | "children" | "startNames" | "namesQueued" | "searched">) {
  const { jobId, taskId, task, fillAttempt, sessionId } = a;
  const { finished } = await ctx.runMutation(internal.populateActions.recordTask, { jobId, taskId, task, fillAttempt, sessionId, ...result });
  // A stopped run waited in finishJob for its last page.
  if (finished || (await ctx.db.get(jobId))?.counters?.stoppedByUser) await ctx.scheduler.runAfter(0, internal.populateActions.finishJob, { jobId, sessionId });
}

const paidRows = { accounts: v.array(stagedAccount), contacts: v.array(stagedContact) };

/** Put a paid page in review, unbilled, and return the contacts it showed. Its credit hold stays pending until settlePage. */
export const commitPage = internalMutation({
  args: { ...paidAttempt, ...paidRows },
  handler: async (ctx, a): Promise<typeof stagedContact.type[]> => {
    const { jobId, fillAttempt, ref } = a;
    if ((await pendingPage(ctx, jobId))?.ref !== ref || await paidDone(ctx, a)) return [];
    const contacts = await unstagedContacts(ctx, jobId, a.contacts);
    const domains = new Set(contacts.map(c => c.accountDomain));
    const accounts = a.accounts.filter(acc => domains.has(acc.domain));
    return await addStagedBatch(ctx, { jobId, fillAttempt, source: (a.task as PaidTask).provider, accounts, contacts, unbilled: true }) ? contacts : [];
  },
});

/**
 * Charge for the contacts commitPage showed that a later lookup still found missing from the CRM, and finish the task.
 * Stopping or discarding the run in between does not undo the charge: the member has already seen them.
 */
export const settlePage = internalMutation({
  args: { ...paidAttempt, ...paidRows, children: v.array(v.any()) },
  handler: async (ctx, a): Promise<null> => {
    const { jobId, fillAttempt, ref } = a;
    const hold = await pendingPage(ctx, jobId);
    if (!hold || hold.ref !== ref) return null;
    const task = a.task as PaidTask;
    const provider = paidProvider(task.provider);
    const price = task.confirmedCreditsPerRecord;
    if (!provider || price !== creditsPerRecord(provider.usdPerRecord) || -hold.amountMicro !== price * MICRO * provider.pageSize) throw new Error("Invalid page reservation");
    if (await paidDone(ctx, a)) {
      await releasePage(ctx, jobId, ref);
      return null;
    }
    const source = task.provider;
    const domains = new Set(a.contacts.map(c => c.accountDomain));
    const accounts = a.accounts.filter(acc => domains.has(acc.domain));
    await keepBilled(ctx, a);
    await settleHold(ctx, { ref, chargeMicro: a.contacts.length * price * MICRO });
    const names = await ctx.runMutation(internal.populateActions.routeNames, {
      jobId, source, derived: accounts.filter(acc => acc.nameGuessed).map(acc => acc.domain),
      named: accounts.filter(acc => !acc.nameGuessed).map(({ domain, name }) => ({ domain, name })),
    });
    if (names.overwrite.length) await ctx.runMutation(internal.staging.renameAccounts, { jobId, fillAttempt, names: names.overwrite });
    await ctx.runMutation(internal.populateActions.clearPacing, { provider: await pacedAs(ctx, hold.orgId, source) });
    await completePaidTask(ctx, a, { searched: true, people: a.contacts.length, children: a.children, startNames: names.queued > 0, namesQueued: names.added });
    await ctx.scheduler.runAfter(0, internal.credits.meterRun, { spender: { jobId }, provider: source });
    return null;
  },
});

type TaskArgs = { waitedForSource?: boolean; fillAttempt?: number; sessionId?: Id<"researchSessions">; jobId: Id<"backgroundJobs">; task: unknown; attempt: number; taskId?: string; slot?: number };

/** Re-run this task once the provider's pause ends (with jitter, so waiting tasks don't stampede). */
async function wait(ctx: ActionCtx, args: TaskArgs, deadline: number, provider: string, until: number, reason: string) {
  const at = Math.min(deadline, until + Math.floor(Math.random() * 60_000));
  await ctx.scheduler.runAt(at, internal.populateActions.runTask, { ...args, attempt: reason === "queue" ? args.attempt : 0, waitedForSource: reason !== OUT_OF_CREDITS && reason !== "workspace_credit_cap" });
  await withRetry(() => ctx.runMutation(internal.populateActions.markWaiting, { jobId: args.jobId, provider, until: at, reason }));
}

type RecordArgs = {
  fillAttempt?: number;
  accounts?: number;
  searched?: boolean;
  jobId: Id<"backgroundJobs">;
  sessionId?: Id<"researchSessions">;
  /** The task (or name-worker lineage) recording: a second record for it is ignored. */
  taskId?: string;
  task?: PopulateTask;
  people: number;
  names?: number;
  children: PopulateTask[];
  /** This task queued account names: start the job's name worker if none is running. */
  startNames?: boolean;
  /** Names this task newly queued (the names bar's total). */
  namesQueued?: number;
  /** The name worker found its queue empty and stops (it counted as one pending task). */
  namesDone?: boolean;
  /** The name worker gives up (deadline or repeated crashes): don't restart it for names still queued. */
  namesAbandon?: boolean;
  error?: string;
  fatal?: boolean;
  abandoned?: boolean;
  /** The provider has no free allowance left: the search was not run. */
  skipped?: boolean;
  /** A paid page that found its run's credit cap spent: the search ends. */
  capped?: boolean;
};

async function recordAndMaybeFinish(ctx: ActionCtx, args: RecordArgs) {
  const { finished } = await withRetry(() => ctx.runMutation(internal.populateActions.recordTask, args));
  if (finished) await finish(ctx, args.jobId, args.sessionId);
}

async function finish(ctx: ActionCtx, jobId: Id<"backgroundJobs">, sessionId: Id<"researchSessions"> | undefined) {
  await withRetry(() => ctx.runMutation(internal.populateActions.finishJob, { jobId, sessionId }));
}

/** The domains a search for named companies asked for, or null for a market search. */
function targetDomains(task: Extract<PopulateTask, { kind: "people" }>): Set<string> | null {
  if (task.source === "paid") return null;
  const list = task.source === "leadsforge" ? task.query.companyDomains?.include : task.query.company_url?.include;
  return list?.length ? new Set(list.map(normDomain)) : null;
}

/** Whose role the lookup of a fill's companies keeps to (convex/records.ts clientFor): an automation's is the member it acts as. */
const bringerOf = (job: Doc<"backgroundJobs"> | null) => job?.fillPlan?.actsAs ?? job?.fillStarter;
const starterOf = async (ctx: ActionCtx, jobId: Id<"backgroundJobs">) => bringerOf(await ctx.runQuery(internal.populateActions.getJob, { jobId }));

/**
 * Write the accounts a user named (fill-only) and queue lookups for the names
 * they left out. A name the user typed stays in this workspace: it never
 * reaches the shared name cache other workspaces read.
 */
async function writeNamedAccounts(ctx: ActionCtx, ws: string, jobId: Id<"backgroundJobs">, named: Array<{ domain: string; name?: string }>, staged: boolean, fillAttempt: number) {
  const accounts = named.map((a) => ({ domain: a.domain, name: a.name ?? nameFromDomain(a.domain) }));
  const derived = named.filter((a) => !a.name).map((a) => a.domain);
  let accepted = accounts.length, rejected = false;
  if (staged) await stagePage(ctx, ws, jobId, "manual", accounts.map((a, i) => ({ ...a, nameGuessed: !named[i].name })), [], fillAttempt);
  else {
    const saved = await clientFor(ctx, await starterOf(ctx, jobId)).upsertAccounts(ws, { records: accounts, source: "manual", idempotencyKey: batchKey(jobId, "a", accounts), fill: "missing" });
    accepted = saved.upserted;
    rejected = !!saved.rejected?.length;
  }
  const guessed = new Set(derived);
  return { accepted, rejected, ...await routeAccountNames(ctx, ws, jobId, accounts.filter((a) => guessed.has(a.domain)), derived, "manual", fillAttempt) };
}

/**
 * Queue guessed names for the name worker and write supplied ones over any guess.
 * `queued`: names wait for the worker; `added`: rows this call put on the queue (the names bar's total).
 */
async function routeAccountNames(ctx: ActionCtx, ws: string, jobId: Id<"backgroundJobs">, accounts: Array<{ domain: string; name: string }>, derivedNames: string[], source: string, fillAttempt: number): Promise<{ queued: boolean; added: number }> {
  const derived = new Set(derivedNames);
  const named = accounts.filter((a) => !derived.has(a.domain)).map((a) => ({ domain: a.domain, name: a.name }));
  let queued = false;
  let added = 0;
  for (let i = 0; i < Math.max(derivedNames.length, named.length); i += 400) {
    const routed = await withRetry(() => ctx.runMutation(internal.populateActions.routeNames, {
      jobId, derived: derivedNames.slice(i, i + 400), named: named.slice(i, i + 400), source,
    }));
    queued ||= routed.queued > 0;
    added += routed.added;
    if (routed.overwrite.length) await writeNames(ctx, ws, jobId, routed.overwrite, fillAttempt);
  }
  return { queued, added };
}

/**
 * Sort one page's account names. Names a source supplied go into the cache,
 * settle any of this job's queued domains, and come back to be written over
 * any guess still stored (guarded, so a real name is never replaced; a failed
 * write is replayed when the task retries). Guessed names are queued for the
 * name worker.
 */
export const routeNames = internalMutation({
  args: {
    jobId: v.id("backgroundJobs"),
    derived: v.array(v.string()),
    named: v.array(v.object({ domain: v.string(), name: v.string() })),
    source: v.string(),
  },
  handler: async (ctx, a): Promise<{ queued: number; added: number; overwrite: Array<{ domain: string; name: string; linkedinUrl?: string }> }> => {
    const now = Date.now();
    const overwrite: Array<{ domain: string; name: string; linkedinUrl?: string }> = [];
    for (const n of a.named) {
      const cached = await ctx.db.query("companyNames").withIndex("by_domain", (q) => q.eq("domain", n.domain)).unique();
      if (!cached) await ctx.db.insert("companyNames", { domain: n.domain, name: n.name, source: a.source, updatedAt: now });
      else if (!cached.name) await ctx.db.patch(cached._id, { name: n.name, source: a.source, updatedAt: now });
      const queued = await ctx.db.query("populateNames").withIndex("by_jobId_and_domain", (q) => q.eq("jobId", a.jobId).eq("domain", n.domain)).first();
      if (queued && !queued.resolved) await ctx.db.patch(queued._id, { resolved: true });
      else if (!queued) await ctx.db.insert("populateNames", { jobId: a.jobId, domain: n.domain, resolved: true });
      // Always send the (placeholder-guarded) name: the account may hold a guess
      // from the preview or an earlier page even when nothing is queued for it.
      overwrite.push(cached?.name ? { domain: n.domain, name: cached.name, ...(cached.linkedinUrl ? { linkedinUrl: cached.linkedinUrl } : {}) } : n);
    }
    // Guessed names only go on the queue; the worker writes them (from the cache
    // when it can) and settles each row only after its write, so nothing is lost
    // if this task fails. `queued` counts every unresolved row this page touches,
    // so a retried task restarts a worker for work an earlier attempt queued.
    let queued = 0;
    let added = 0;
    for (const domain of a.derived) {
      const seen = await ctx.db.query("populateNames").withIndex("by_jobId_and_domain", (q) => q.eq("jobId", a.jobId).eq("domain", domain)).first();
      if (seen) {
        if (!seen.resolved) queued++;
        continue;
      }
      await ctx.db.insert("populateNames", { jobId: a.jobId, domain, resolved: false });
      queued++;
      added++;
    }
    return { queued, added, overwrite };
  },
});

/** Settle resolved queue rows and remember the names found, for every later workspace. */
export const settleNames = internalMutation({
  args: {
    ids: v.array(v.id("populateNames")),
    found: v.array(v.object({ domain: v.string(), name: v.string(), linkedinUrl: v.optional(v.string()), source: v.string() })),
    /** Domains every resolver tried and could not name. */
    missed: v.optional(v.array(v.string())),
    /** Rows one resolver missed: they stay queued for the others. */
    tried: v.optional(v.array(v.object({ id: v.id("populateNames"), tried: v.array(v.string()) }))),
  },
  handler: async (ctx, a) => {
    const now = Date.now();
    for (const id of a.ids) await ctx.db.patch(id, { resolved: true });
    for (const t of a.tried ?? []) await ctx.db.patch(t.id, { tried: t.tried });
    for (const f of a.found) {
      const cached = await ctx.db.query("companyNames").withIndex("by_domain", (q) => q.eq("domain", f.domain)).unique();
      if (cached) await ctx.db.patch(cached._id, { name: f.name, ...(f.linkedinUrl ? { linkedinUrl: f.linkedinUrl } : {}), source: f.source, updatedAt: now });
      else await ctx.db.insert("companyNames", { ...f, updatedAt: now });
    }
    for (const domain of a.missed ?? []) {
      const cached = await ctx.db.query("companyNames").withIndex("by_domain", (q) => q.eq("domain", domain)).unique();
      if (cached?.name) continue;
      if (cached) await ctx.db.patch(cached._id, { updatedAt: now });
      else await ctx.db.insert("companyNames", { domain, source: "miss", updatedAt: now });
    }
    return null;
  },
});

export const cachedNames = internalQuery({
  args: { domains: v.array(v.string()) },
  handler: async (ctx, a): Promise<CachedName[]> => {
    const now = Date.now();
    const out: CachedName[] = [];
    for (const domain of a.domains) {
      const known = cacheAnswer(await ctx.db.query("companyNames").withIndex("by_domain", (q) => q.eq("domain", domain)).unique(), now);
      if (known) out.push(known);
    }
    return out;
  },
});

/**
 * Replace guessed account names with real ones. Only while the stored name is
 * still the placeholder we guessed (nameIfCurrently): a name a rep or a CRM
 * wrote is never touched, and the LinkedIn page only fills an empty field.
 */
async function writeNames(ctx: ActionCtx, ws: string, jobId: Id<"backgroundJobs">, names: Array<{ domain: string; name: string; linkedinUrl?: string }>, fillAttempt: number) {
  if (!names.length || await mayCall(ctx, { jobId, fillAttempt, saving: true }) !== "ok") return;
  // A run held for review names its staged accounts instead.
  if (await ctx.runQuery(internal.staging.runFor, { jobId })) {
    await withRetry(() => ctx.runMutation(internal.staging.renameAccounts, { jobId, names, fillAttempt }));
    return;
  }
  const records = names.map((n) => ({
    domain: n.domain,
    name: n.name,
    nameIfCurrently: nameFromDomain(n.domain),
    ...(n.linkedinUrl ? { linkedinUrl: n.linkedinUrl } : {}),
  }));
  await clientFor(ctx, await starterOf(ctx, jobId)).upsertAccounts(ws, { records, source: "names", idempotencyKey: batchKey(jobId, "n", records), fill: "missing" });
}


type NamesPage = { rows: Array<{ id: Id<"populateNames">; domain: string; tried: string[] }>; next: string | null };

/** One page of the job's unresolved names; the worker pages on so blocked rows can't hide later ones. */
export const nextNames = internalQuery({
  args: { jobId: v.id("backgroundJobs"), limit: v.number(), cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, a): Promise<NamesPage> => {
    const page = await ctx.db
      .query("populateNames")
      .withIndex("by_jobId_and_resolved", (q) => q.eq("jobId", a.jobId).eq("resolved", false))
      .paginate({ numItems: a.limit, cursor: a.cursor });
    return {
      rows: page.page.map((row) => ({ id: row._id, domain: row.domain, tried: row.tried ?? [] })),
      next: page.isDone ? null : page.continueCursor,
    };
  },
});

/**
 * Queue rows a worker pass reads. Cache hits settle without paced calls, so a
 * wide page keeps a cache-heavy queue fast; lookups stay capped per provider.
 */
const NAMES_BATCH = 1000;

/** Every resolver a domain must miss before it is cached as a miss. */
const NAME_RESOLVERS = ["crustdata", "companyenrich"];
/** A name lookup gives up after this, so a pass stays well inside the action limit. */
const NAME_CALL_TIMEOUT_MS = 20_000;
/** No lookup starts later than this into a worker run (Convex kills actions at 10 min). */
const NAMES_HARD_STOP_MS = 9 * 60 * 1000 - NAME_CALL_TIMEOUT_MS - 15_000;

/** CompanyEnrich lookups per worker pass, beside one 25-domain Crustdata call. */
const COMPANYENRICH_PER_PASS = 4;

/**
 * The job's one name worker. Each pass takes queued guessed names, settles
 * the ones the shared cache knows, and resolves the rest in parallel: up to
 * 25 through Crustdata (one call) and up to 4 through CompanyEnrich (one
 * domain a call), each on its own shared call slots and pauses. A provider
 * that is paused just gets no work that pass. Hands off to a fresh action
 * before the action time limit; stops when the queue is empty.
 */
export const runNames = internalAction({
  args: { sessionId: v.optional(v.id("researchSessions")), jobId: v.id("backgroundJobs"), crashes: v.optional(v.number()), workerId: v.optional(v.string()), fillAttempt: v.optional(v.number()) },
  handler: async (ctx, args) => {
    try {
      await nameWorker(ctx, args);
    } catch (error) {
      // Convex does not retry a scheduled action: an unexpected failure (e.g. the
      // record service down) would strand the job with its worker counted as
      // pending. The queue is intact, so run again, and give up after a few crashes.
      const crashes = (args.crashes ?? 0) + 1;
      console.error(`populate names worker crashed (${crashes}): ${searchFailure(error)}`);
      if (crashes >= NAMES_MAX_CRASHES) {
        await recordAndMaybeFinish(ctx, { jobId: args.jobId, sessionId: args.sessionId, taskId: args.workerId, fillAttempt: args.fillAttempt, people: 0, children: [], namesDone: true, namesAbandon: true });
      } else {
        await ctx.scheduler.runAfter(30_000 * crashes, internal.populateActions.runNames, { sessionId: args.sessionId, jobId: args.jobId, crashes, workerId: args.workerId, fillAttempt: args.fillAttempt });
      }
    }
    return null;
  },
});

const NAMES_MAX_CRASHES = 5;

async function nameWorker(ctx: ActionCtx, args: { sessionId?: Id<"researchSessions">; jobId: Id<"backgroundJobs">; crashes?: number; workerId?: string; fillAttempt?: number }) {
  {
    const ws = (await ctx.runQuery(internal.populateActions.getJob, { jobId: args.jobId }))?.orgId as string | undefined;
    const token = ws && await tregKey(ctx, ws, "company.enrich");
    let resolved = 0;
    const done = (abandon = false) =>
      recordAndMaybeFinish(ctx, { jobId: args.jobId, sessionId: args.sessionId, taskId: args.workerId, fillAttempt: args.fillAttempt, people: 0, names: resolved, children: [], namesDone: true, ...(abandon ? { namesAbandon: true } : {}) });
    // A later run starts with a clean crash count, in the same lineage.
    const next = { sessionId: args.sessionId, jobId: args.jobId, workerId: args.workerId, fillAttempt: args.fillAttempt };
    // Without a token or workspace no later run can do better: abandon the queue.
    if (!ws || !token) return void (await done(true));
    const paced = { [NAMES_PROVIDER]: await pacedAs(ctx, ws, NAMES_PROVIDER), companyenrich: await pacedAs(ctx, ws, "companyenrich") };
    const meta = { customer: ws, feature: "populate_names" };
    const baseUrl = process.env.TREG_BASE_URL;
    const started = Date.now();
    const failures: Record<string, number> = {};
    const bySource: Record<string, number> = {};
    const rowFailures = new Map<string, number>();
    let abandon = false;
    let cursor: string | null = null;
    let workThisSweep = false;
    let crust: Doc<"providerPacing"> | null = null;
    let ce: Doc<"providerPacing"> | null = null;
    const getPacingFor = (provider: string): Promise<Doc<"providerPacing"> | null> => ctx.runQuery(internal.populateActions.getPacing, { provider });
    /** Every queued name needs a paused resolver: run again when the first one resumes (at least a minute). */
    const waitForResolvers = async () => {
      const resumes = [crust, ce].filter((p) => p && p.pausedUntil > Date.now()).map((p) => p!.pausedUntil);
      const until = Math.max(Date.now() + 60_000, resumes.length ? Math.min(...resumes) : 0);
      await withRetry(() => ctx.runMutation(internal.populateActions.addNames, { jobId: args.jobId, names: resolved }));
      resolved = 0;
      await ctx.scheduler.runAt(until, internal.populateActions.runNames, next);
      if (resumes.length) {
        await withRetry(() => ctx.runMutation(internal.populateActions.markWaiting, { jobId: args.jobId, provider: "name lookup", until, reason: "rate limit" }));
      }
    };
    let pass = 0;
    while (Date.now() - started < NAMES_RUN_MS) {
      pass++;
      const job = await ctx.runQuery(internal.populateActions.getJob, { jobId: args.jobId });
      if (!job || !sameAttempt(job, args) || job.status !== "processing" || job.counters?.stopped) return void (await done());
      // Past the job's deadline the worker stops, whatever else is wrong; any names left keep their guesses.
      if (Date.now() - job.startedAt > MAX_JOB_MS) {
        await done(true);
        return;
      }
      if (pass === 1 && !(await recordServiceReady(ctx))) {
        await ctx.scheduler.runAfter(RECORD_WAIT_MS, internal.populateActions.runNames, next);
        return;
      }
      [crust, ce] = await Promise.all([getPacingFor(paced[NAMES_PROVIDER]), getPacingFor(paced.companyenrich)]);
      const now = Date.now();
      if (crust?.freeBlocked || ce?.freeBlocked) return void (await done(true));
      const crustOpen = !crust || crust.pausedUntil <= now;
      const ceOpen = !ce || ce.pausedUntil <= now;
      // A wide page: cache hits settle without provider calls; only misses wait for lookups.
      const page: NamesPage = await ctx.runQuery(internal.populateActions.nextNames, { jobId: args.jobId, limit: NAMES_BATCH, cursor });
      const batch = page.rows;
      const sweepStart = cursor === null;
      cursor = page.next;
      if (!batch.length) {
        if (sweepStart) return void (await done()); // the whole queue is empty
        if (!workThisSweep) {
          await waitForResolvers();
          return;
        }
        workThisSweep = false;
        continue; // end of a sweep that did work: start the next one
      }

      // The shared cache first: another workspace may have resolved these already.
      const cached = await ctx.runQuery(internal.populateActions.cachedNames, { domains: batch.map((b) => b.domain) });
      const cachedSet = new Set(cached.map((c) => c.domain));
      const cachedNamesFound = cached.filter((c): c is { domain: string; name: string; linkedinUrl?: string } => "name" in c);
      const misses = batch.filter((b) => !cachedSet.has(b.domain));
      // Each miss goes to a resolver that hasn't tried it yet.
      const toCrust = crustOpen ? misses.filter((b) => !b.tried.includes(NAMES_PROVIDER)).slice(0, IDENTIFY_BATCH) : [];
      const inCrust = new Set(toCrust.map((b) => b.id));
      const toCe = ceOpen ? misses.filter((b) => !inCrust.has(b.id) && !b.tried.includes("companyenrich")).slice(0, COMPANYENRICH_PER_PASS) : [];
      const hardStop = started + NAMES_HARD_STOP_MS;
      // Nothing on this page can run now (its misses need a paused resolver): page on.
      // Only a whole sweep with no work waits for a resolver to resume.
      if (!cached.length && !toCrust.length && !toCe.length) {
        if (cursor === null) {
          if (!workThisSweep) {
            await waitForResolvers();
            return;
          }
          workThisSweep = false;
        }
        continue;
      }
      workThisSweep = true;

      const found: Array<{ domain: string; name: string; linkedinUrl?: string; source: string }> = cachedNamesFound.map((c) => ({ ...c, source: "cache" }));
      const missedBy = new Map<string, string>(); // row id -> the resolver that just missed it
      const settled = batch.filter((b) => cachedSet.has(b.domain)).map((b) => b.id);
      type Got = { names: Array<{ domain: string; name: string; linkedinUrl?: string }>; processed: typeof batch };
      const attempt = async (provider: keyof typeof paced, items: typeof batch, run: () => Promise<Got>) => {
        if (!items.length) return;
        try {
          const got = await run();
          for (const f of got.names) found.push({ ...f, source: provider });
          const named = new Set(got.names.map((f) => f.domain));
          // Only items actually looked up count; ones skipped for time stay queued as they were.
          for (const b of got.processed) {
            if (named.has(b.domain)) settled.push(b.id);
            else missedBy.set(b.id, provider);
          }
          failures[provider] = 0;
        } catch (error) {
          if (error instanceof TregRefusal && error.temporary) {
            await withRetry(() => ctx.runMutation(internal.populateActions.pause, {
              provider: paced[provider], retryAt: error.retryAt ?? undefined, rateLimited: error.brief, reason: searchFailure(error),
            }));
            return; // these domains stay queued for the next pass
          }
          // Names are optional, including on a paid fill.
          if (error instanceof TregRefusal) {
            if (error.code === "not_free") await blockFree(ctx, paced[provider]);
            abandon = true;
            return;
          }
          // Retry a failing batch a few passes (a 502 passes), then skip it: names are cosmetic.
          failures[provider] = (failures[provider] ?? 0) + 1;
          console.error(`populate names via ${provider} failed (${failures[provider]}): ${searchFailure(error)}`);
          // After repeated failures count the batch as this resolver's miss: the other resolver
          // still gets to try it, and nothing is settled without a name or every resolver's miss.
          if (failures[provider] >= 3) {
            for (const b of items) missedBy.set(b.id, provider);
            failures[provider] = 0;
          }
        }
      };
      // A negative slot means "not before -slot": refused, nothing reserved.
      const crustSlot = toCrust.length ? await withRetry(() => ctx.runMutation(internal.populateActions.takeSlot, { provider: NAMES_PROVIDER, notAfter: hardStop })) : 0;
      const ceSlot = toCe.length ? await withRetry(() => ctx.runMutation(internal.populateActions.takeSlot, { provider: "companyenrich", count: toCe.length, notAfter: hardStop })) : 0;
      if (crustSlot < 0) toCrust.length = 0;
      if (ceSlot < 0) toCe.length = 0;
      if (!cached.length && !toCrust.length && !toCe.length) {
        // No slot fits this run's budget: hand off to a fresh run at the earliest one.
        const at = Math.min(...[crustSlot, ceSlot].filter((x) => x < 0).map((x) => -x));
        await withRetry(() => ctx.runMutation(internal.populateActions.addNames, { jobId: args.jobId, names: resolved }));
        resolved = 0;
        await ctx.scheduler.runAt(at, internal.populateActions.runNames, next);
        return;
      }
      const ceInterval = Math.ceil(60_000 / CALLS_PER_MIN.companyenrich);
      let ceStop: TregRefusal | null = null;
      await Promise.all([
        attempt(NAMES_PROVIDER, toCrust, async () => {
          await sleepUntil(crustSlot);
          if (await mayCall(ctx, args, paced[NAMES_PROVIDER]) !== "ok") {
            abandon = true;
            return { names: [], processed: [] };
          }
          const m = await identifyNames(ctx, { domains: toCrust.map((b) => b.domain), meta, baseUrl, timeoutMs: NAME_CALL_TIMEOUT_MS });
          return { names: [...m].map(([domain, c]) => ({ domain, ...c })), processed: toCrust };
        }),
        attempt("companyenrich", toCe, async () => {
          const names: Array<{ domain: string; name: string }> = [];
          const processed: typeof batch = [];
          for (let i = 0; i < toCe.length; i++) {
            // Past the budget the rest stay queued for the next run.
            if (ceSlot + i * ceInterval > hardStop || Date.now() > hardStop) break;
            await sleepUntil(ceSlot + i * ceInterval);
            if (await mayCall(ctx, args, paced.companyenrich) !== "ok") {
              abandon = true;
              break;
            }
            let name: string | null;
            try {
              name = await companyName(ctx, { domain: toCe[i].domain, meta, baseUrl, timeoutMs: NAME_CALL_TIMEOUT_MS });
            } catch (error) {
              // A refusal ends this resolver's pass, keeping what it already found.
              if (error instanceof TregRefusal) {
                ceStop = error;
                break;
              }
              // An ordinary failure costs only this row a retry; after three it counts as a miss.
              const n = (rowFailures.get(toCe[i].id) ?? 0) + 1;
              rowFailures.set(toCe[i].id, n);
              console.error(`populate names via companyenrich failed (${n}): ${searchFailure(error)}`);
              if (n >= 3) processed.push(toCe[i]);
              continue;
            }
            if (name) names.push({ domain: toCe[i].domain, name });
            processed.push(toCe[i]);
          }
          return { names, processed };
        }),
      ]);
      const stop = ceStop as TregRefusal | null;
      if (stop?.code === "not_free") await blockFree(ctx, paced.companyenrich);
      if (stop?.temporary) {
        await withRetry(() => ctx.runMutation(internal.populateActions.pause, {
          provider: paced.companyenrich, retryAt: stop.retryAt ?? undefined, rateLimited: stop.brief, reason: searchFailure(stop),
        }));
      } else if (stop) abandon = true;
      if (found.length) await writeNames(ctx, ws, args.jobId, found, args.fillAttempt ?? 0);
      // A miss settles (and is cached for every workspace) only once every resolver has missed it.
      const missed: string[] = [];
      const triedUpdates: Array<{ id: Id<"populateNames">; tried: string[] }> = [];
      for (const b of batch) {
        const by = missedBy.get(b.id);
        if (!by) continue;
        const tried = [...new Set([...b.tried, by])];
        if (NAME_RESOLVERS.every((r) => tried.includes(r))) {
          settled.push(b.id);
          missed.push(b.domain);
        } else triedUpdates.push({ id: b.id, tried });
      }
      if (settled.length || found.length || triedUpdates.length) {
        await withRetry(() => ctx.runMutation(internal.populateActions.settleNames, {
          ids: settled,
          found: found.filter((f) => f.source !== "cache"),
          missed,
          tried: triedUpdates,
        }));
      }
      resolved += found.length;
      if (abandon) return void (await done(true));
      for (const f of found) bySource[f.source] = (bySource[f.source] ?? 0) + 1;
      // Nothing could run this pass (both handed their work back): don't spin.
      if (!settled.length && !found.length && !triedUpdates.length) await new Promise((r) => setTimeout(r, 2_000));
    }
    console.log(`populate names: ${resolved} resolved this run (${JSON.stringify(bySource)}, ${pass} passes), handing off`);
    await withRetry(() => ctx.runMutation(internal.populateActions.addNames, { jobId: args.jobId, names: resolved }));
    await ctx.scheduler.runAfter(0, internal.populateActions.runNames, next);
    return;
  }
}

async function sleepUntil(at: number) {
  const ms = at - Date.now();
  if (ms > 0) await new Promise((r) => setTimeout(r, ms));
}

// Only kept companies enter the name queue. Its size and progress do not belong in shared jobs.
function newOnlyFill(job: Doc<"backgroundJobs">) {
  return job.fillPlan?.staged && job.fillPlan.ruleId !== undefined;
}

export const addNames = internalMutation({
  args: { jobId: v.id("backgroundJobs"), names: v.number() },
  handler: async (ctx, a) => {
    const job = await ctx.db.get(a.jobId);
    if (!job || job.status !== "processing") return null;
    if (newOnlyFill(job)) return ctx.db.patch(a.jobId, { updatedAt: Date.now() });
    const counters = { ...(job.counters ?? {}), names: (job.counters?.names ?? 0) + a.names };
    await ctx.db.patch(a.jobId, { counters, detail: progressOf(counters), phases: phasesOf(counters, Date.now()), updatedAt: Date.now() });
    return null;
  },
});

function sameAttempt(job: Doc<"backgroundJobs">, args: { fillAttempt?: number }) {
  return (job.counters?.fillAttempt ?? 0) === (args.fillAttempt ?? 0);
}

export const canCall = internalQuery({
  args: { jobId: v.optional(v.id("backgroundJobs")), fillAttempt: v.optional(v.number()), saving: v.optional(v.boolean()), freeProvider: v.optional(v.string()) },
  handler: callState,
});

export const getJob = internalQuery({
  args: { jobId: v.id("backgroundJobs") },
  handler: async (ctx, args) => ctx.db.get(args.jobId),
});

export const getPacing = internalQuery({
  args: { provider: v.string() },
  handler: async (ctx, args) => ctx.db.query("providerPacing").withIndex("by_provider", (q) => q.eq("provider", args.provider)).unique(),
});

export const pause = internalMutation({
  args: { provider: v.string(), retryAt: v.optional(v.number()), rateLimited: v.optional(v.boolean()), reason: v.string() },
  handler: async (ctx, args): Promise<number> => {
    const now = Date.now();
    const row = await ctx.db.query("providerPacing").withIndex("by_provider", (q) => q.eq("provider", args.provider)).unique();
    if (args.reason === "not_free") {
      if (row?.freeBlocked) return now;
      if (row) await ctx.db.patch(row._id, { freeBlocked: true, reason: "not_free", updatedAt: now });
      else await ctx.db.insert("providerPacing", { provider: args.provider, freeBlocked: true, reason: "not_free", pausedUntil: 0, strikes: 0, updatedAt: now });
      if (process.env.FSGTM_AGENT_SLACK_BOT_TOKEN) {
        await ctx.scheduler.runAfter(0, internal.waitlistSlack.freeSearchPaused, { provider: args.provider });
      }
      return now;
    }
    const next = nextPause(row, now, args.retryAt, args.rateLimited);
    if (!next.changed) return next.pausedUntil;
    const { pausedUntil, strikes } = next;
    const reason = args.reason.startsWith(NO_FREE_ALLOWANCE) ? NO_FREE_ALLOWANCE
      : ["quota_low", "rate_limited", "capacity"].includes(args.reason) ? args.reason : safeFailure(args.reason).code;
    if (row) await ctx.db.patch(row._id, { pausedUntil, strikes, reason, updatedAt: now });
    else await ctx.db.insert("providerPacing", { provider: args.provider, pausedUntil, strikes, reason, updatedAt: now });
    return pausedUntil;
  },
});

/** Reserve the next call slot for a rate-limited provider (shared by every job). */
export const takeSlot = internalMutation({
  /** `notAfter`: refuse (without reserving) a slot that would start later than this. */
  args: { provider: v.string(), count: v.optional(v.number()), notAfter: v.optional(v.number()), jobId: v.optional(v.id("backgroundJobs")) },
  handler: async (ctx, args): Promise<number> => {
    const now = Date.now();
    const row = await ctx.db.query("providerPacing").withIndex("by_provider", (q) => q.eq("provider", args.provider)).unique();
    const { at, next, intervalMs } = nextSlot(row?.nextSlotAt, now, CALLS_PER_MIN[args.provider] ?? 60, args.count ?? 1);
    // Rule pages can occupy two seconds ahead, leaving the next signup at most one more interval behind them.
    const job = args.jobId && await ctx.db.get(args.jobId);
    const notAfter = job?.fillPlan?.ruleId
      ? Math.min(now + 2_000, job.startedAt + MAX_JOB_MS - 1, args.notAfter ?? Infinity)
      : args.notAfter;
    // A caller that can't use the slot in time leaves the shared queue where it was.
    if (notAfter !== undefined && at + ((args.count ?? 1) - 1) * intervalMs > notAfter) return -at;
    if (row) await ctx.db.patch(row._id, { nextSlotAt: next, updatedAt: now });
    else await ctx.db.insert("providerPacing", { provider: args.provider, pausedUntil: 0, strikes: 0, nextSlotAt: next, updatedAt: now });
    return at;
  },
});

/**
 * Count one call against a provider's daily cap across all workspaces (UTC
 * day); false once the cap is reached. For free calls that spend treg's own
 * credits, so we take only a modest share.
 */
export const takeDaily = internalMutation({
  args: { provider: v.string(), cap: v.number() },
  handler: async (ctx, a): Promise<boolean> => {
    const day = new Date().toISOString().slice(0, 10);
    const now = Date.now();
    const row = await ctx.db.query("providerPacing").withIndex("by_provider", (q) => q.eq("provider", a.provider)).unique();
    const count = row?.day === day ? row.dayCount ?? 0 : 0;
    if (count >= a.cap) return false;
    if (row) await ctx.db.patch(row._id, { day, dayCount: count + 1, updatedAt: now });
    else await ctx.db.insert("providerPacing", { provider: a.provider, pausedUntil: 0, strikes: 0, day, dayCount: 1, updatedAt: now });
    return true;
  },
});

/** A success after pauses: the provider is healthy again, so the next pause starts from the shortest guess. */
export const clearPacing = internalMutation({
  args: { provider: v.string() },
  handler: async (ctx, args) => {
    const row = await ctx.db.query("providerPacing").withIndex("by_provider", (q) => q.eq("provider", args.provider)).unique();
    if (row && row.strikes && row.pausedUntil <= Date.now()) await ctx.db.patch(row._id, { strikes: 0, updatedAt: Date.now() });
    return null;
  },
});

/**
 * Ops: end a provider's pause now (strikes too) and pull its waiting tasks
 * forward, e.g. after a pause outlived its cause. Run with `convex run`.
 * Pages through the scheduler's table: a deployment keeps days of finished runs.
 */
export const resumeProvider = internalAction({
  args: { provider: v.string() },
  handler: async (ctx, args): Promise<number> => {
    const before = Date.now();
    let cursor: string | null = null;
    let moved = 0;
    for (;;) {
      const page: { moved: number; cursor: string; isDone: boolean } = await ctx.runMutation(internal.populateActions.resumeProviderPage, { provider: args.provider, before, cursor, offset: moved });
      moved += page.moved;
      if (page.isDone) return moved;
      cursor = page.cursor;
    }
  },
});

export const resumeProviderPage = internalMutation({
  /**
   * `before`: only runs scheduled before the resume began, so a task moved by an earlier page isn't moved again.
   * `offset`: tasks moved by earlier pages, so the stagger continues across pages.
   */
  args: { provider: v.string(), before: v.number(), cursor: v.union(v.string(), v.null()), offset: v.number() },
  handler: async (ctx, args): Promise<{ moved: number; cursor: string; isDone: boolean }> => {
    const now = Date.now();
    if (args.cursor === null) {
      const row = await ctx.db.query("providerPacing").withIndex("by_provider", (q) => q.eq("provider", args.provider)).unique();
      if (row) await ctx.db.patch(row._id, { pausedUntil: 0, strikes: 0, freeBlocked: undefined, reason: "resumed", updatedAt: now });
    }
    const page = await ctx.db.system.query("_scheduled_functions").paginate({ cursor: args.cursor, numItems: 1000 });
    let moved = 0;
    for (const fn of page.page) {
      if (fn._creationTime >= args.before || fn.state.kind !== "pending" || fn.scheduledTime <= now || !fn.name.includes("populateActions")) continue;
      const taskArgs = fn.args[0] as TaskArgs;
      const task = taskArgs.task as PopulateTask;
      const index = args.offset + moved;
      if (fn.name.endsWith("runNames") && [NAMES_PROVIDER, "companyenrich"].includes(args.provider)) {
        await ctx.scheduler.cancel(fn._id);
        await ctx.scheduler.runAfter(index * Math.ceil(60_000 / CALLS_PER_MIN[args.provider]), internal.populateActions.runNames, taskArgs);
      } else if (fn.name.endsWith("runTask") && task?.kind === "people" && providerOf(task).provider === args.provider) {
        await ctx.scheduler.cancel(fn._id);
        await ctx.scheduler.runAfter(index * providerOf(task).staggerMs, internal.populateActions.runTask, taskArgs);
      } else continue;
      const c = { ...((await ctx.db.get(taskArgs.jobId))?.counters ?? {}) };
      if (c.waitingUntil) {
        delete c.waitingUntil;
        await ctx.db.patch(taskArgs.jobId, { counters: c, updatedAt: now });
      }
      moved++;
    }
    return { moved, cursor: page.continueCursor, isDone: page.isDone };
  },
});

export const markWaiting = internalMutation({
  args: { jobId: v.id("backgroundJobs"), provider: v.string(), until: v.number(), reason: v.string() },
  handler: async (ctx, a) => {
    const job = await ctx.db.get(a.jobId);
    if (!job || job.status !== "processing") return null;
    const c = { ...(job.counters ?? {}) };
    const key = `wait_${a.provider.replace(/\W+/g, "_")}`;
    if ((c.waitingUntil ?? 0) >= a.until && (c[key] ?? 0) >= a.until) return null;
    c.waitingUntil = Math.max(c.waitingUntil ?? 0, a.until);
    c[key] = Math.max(c[key] ?? 0, a.until);
    if (a.provider === "name lookup" && newOnlyFill(job)) return ctx.db.patch(a.jobId, { counters: c, updatedAt: Date.now() });
    const mins = Math.max(1, Math.round((a.until - Date.now()) / 60_000));
    if (a.reason === OUT_OF_CREDITS || a.reason === "workspace_credit_cap") c.waiting_credits = 1;
    const progress = newOnlyFill(job) ? "Daily import in progress" : progressOf(c);
    await ctx.db.patch(a.jobId, {
      counters: c,
      detail: a.reason === "queue" ? `${progress} · waiting about ${mins} min for a search slot`
        : a.reason === "workspace_credit_cap" ? `${progress} · monthly workspace credit cap: waiting for next month or an admin to raise it` : a.reason === OUT_OF_CREDITS ? `${progress} · out of credits: buy more in Settings → Billing & usage and the run continues` : `${progress} · waiting about ${mins} min for ${/budget_unavailable/.test(a.reason) ? `treg to confirm ${a.provider}'s budget` : `${a.provider}'s ${/rate|429/.test(a.reason) ? "rate limit" : "free allowance"} to reset`}`,
      phases: phasesOf(c, Date.now()),
      updatedAt: Date.now(),
    });
    return null;
  },
});

/** Why the job is still open while other tasks finish: shown until the wait ends. */
function waitingNote(until: number, now: number): string {
  return `a search is waiting for its provider and resumes around ${new Date(until).toISOString().slice(11, 16)} UTC (about ${Math.max(1, Math.round((until - now) / 60_000))} min)`;
}

const count = (n: number, one: string, many: string) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

function progressOf(c: Record<string, number>): string {
  const fmt = (n: number | undefined) => (n ?? 0).toLocaleString("en-US");
  if (c.done_web !== undefined || c.pending_web !== undefined) return `${count(c.accounts ?? 0, "company", "companies")} and ${count(c.people, "person", "people")} found on the web`;
  const bySource = ["leadsforge", "quickenrich"].filter((s) => c[`people_${s}`]).map((s) => `${s} ${fmt(c[`people_${s}`])}`);
  return `${fmt(c.people)} people found${bySource.length ? ` (${bySource.join(", ")})` : ""} · ${fmt(c.tasks)} calls${c.names ? ` · ${fmt(c.names)} company names resolved` : ""}${c.pending > 0 ? ` · ${fmt(c.pending)} to go` : ""}`;
}

/** The populateDone key that marks a task's children as already scheduled. */
const spawnKey = (taskId: string) => `${taskId}>`;

/** Schedule a task's children (staggered to the provider's rate limit) and count them as pending. */
async function scheduleChildren(ctx: MutationCtx, c: Record<string, number>, a: { jobId: Id<"backgroundJobs">; sessionId?: Id<"researchSessions"> }, children: PopulateTask[]) {
  const add = (k: string, n: number) => (c[k] = (c[k] ?? 0) + n);
  const perProvider = new Map<string, number>();
  for (const child of children) {
    const { provider, staggerMs } = providerOf(child);
    const i = perProvider.get(provider) ?? 0;
    perProvider.set(provider, i + 1);
    add("pending", 1);
    add(`pending_${provider}`, 1);
    add(`expect_${provider}`, expectedCalls(child));
    const taskId = `t${(c.nextTaskId = (c.nextTaskId ?? 0) + 1)}`;
    if (child.kind === "web") {
      const run = { jobId: a.jobId, task: child, fillAttempt: c.fillAttempt ?? 0, taskId };
      await ctx.scheduler.runAfter(i * staggerMs, internal.webProspectActions.run, run);
      // Convex kills actions after ten minutes without running their finally blocks.
      await ctx.scheduler.runAfter(i * staggerMs + 11 * 60_000, internal.populateActions.webTaskLost, run);
      continue;
    }
    await ctx.scheduler.runAfter(i * staggerMs, internal.populateActions.runTask, { sessionId: a.sessionId, jobId: a.jobId, task: child, attempt: 0, fillAttempt: c.fillAttempt ?? 0, taskId });
  }
}

/**
 * Schedule a task's children as soon as its provider call returns, before its
 * writes. Once per task: a retry that fetches the same page again spawns nothing.
 */
export const spawnChildren = internalMutation({
  args: { jobId: v.id("backgroundJobs"), sessionId: v.optional(v.id("researchSessions")), taskId: v.string(), fillAttempt: v.optional(v.number()), task: v.any(), children: v.array(v.any()) },
  handler: async (ctx, a) => {
    const job = await ctx.db.get(a.jobId);
    if (!job || job.status !== "processing" || job.counters?.stopped) return null;
    if (!sameAttempt(job, a)) return null;
    const key = spawnKey(a.taskId);
    if (await ctx.db.query("populateDone").withIndex("by_jobId_and_taskId", (q) => q.eq("jobId", a.jobId).eq("taskId", key)).first()) return null;
    await ctx.db.insert("populateDone", { jobId: a.jobId, taskId: key });
    const c = { ...(job.counters ?? {}) };
    // This task's page estimate moves to its children now, so the bar never counts it twice.
    const task = a.task as PopulateTask;
    const { provider } = providerOf(task);
    c[`expect_${provider}`] = Math.max(0, (c[`expect_${provider}`] ?? 0) - expectedCalls(task));
    await scheduleChildren(ctx, c, a, a.children as PopulateTask[]);
    await ctx.db.patch(a.jobId, { counters: c, updatedAt: Date.now() });
    return null;
  },
});

/** A web task that died without recording: the companies after the one it was on still get their turn. */
export const webTaskLost = internalMutation({
  args: { jobId: v.id("backgroundJobs"), task: v.any(), fillAttempt: v.number(), taskId: v.string() },
  handler: async (ctx, a): Promise<null> => {
    const task = a.task as Extract<PopulateTask, { kind: "web" }>;
    const { finished } = await ctx.runMutation(internal.populateActions.recordTask, { ...a, people: 0, children: webRest(task), error: "web_slow" });
    if (finished) await ctx.runMutation(internal.populateActions.finishJob, { jobId: a.jobId });
    return null;
  },
});

/** What is left of a web task once its first company is done. */
export const webRest = (task: Extract<PopulateTask, { kind: "web" }>): PopulateTask[] =>
  (task.leads?.length ?? 0) > 1 ? [{ ...task, leads: task.leads!.slice(1) }] : [];

/**
 * Add one task's results to the job, schedule its children (staggered to the
 * provider's rate limit), and report whether the job just finished.
 */
export const recordTask = internalMutation({
  args: {
    jobId: v.id("backgroundJobs"),
    sessionId: v.optional(v.id("researchSessions")),
    taskId: v.optional(v.string()),
    fillAttempt: v.optional(v.number()),
    task: v.optional(v.any()),
    people: v.number(),
    accounts: v.optional(v.number()),
    searched: v.optional(v.boolean()),
    names: v.optional(v.number()),
    children: v.array(v.any()),
    startNames: v.optional(v.boolean()),
    namesQueued: v.optional(v.number()),
    namesDone: v.optional(v.boolean()),
    namesAbandon: v.optional(v.boolean()),
    error: v.optional(v.string()),
    fatal: v.optional(v.boolean()),
    abandoned: v.optional(v.boolean()),
    skipped: v.optional(v.boolean()),
    capped: v.optional(v.boolean()),
    /** What a web task did: the searches it ran, the pages it read, and the companies it didn't offer. */
    web: v.optional(v.object({ searches: v.number(), pages: v.number(), out: v.number(), nosite: v.number(), unread: v.number() })),
  },
  handler: async (ctx, a): Promise<{ finished: boolean }> => {
    const job = await ctx.db.get(a.jobId);
    // A task still in flight when the job was stopped by hand: the job is already settled.
    if (!job || job.status !== "processing" || !sameAttempt(job, a)) return { finished: false };
    // A task that ran twice (a retry after a partial failure) counts once.
    if (a.taskId) {
      const seen = await ctx.db.query("populateDone").withIndex("by_jobId_and_taskId", (q) => q.eq("jobId", a.jobId).eq("taskId", a.taskId!)).first();
      // Already counted: report the job's real state, so a retry can still finalize a
      // job whose last record committed but whose final note did not.
      if (seen) return { finished: job.status === "processing" && (job.counters?.pending ?? 1) <= 0 };
      await ctx.db.insert("populateDone", { jobId: a.jobId, taskId: a.taskId });
    }
    const c = { ...(job.counters ?? {}) };
    const newId = (prefix: string) => `${prefix}${(c.nextTaskId = (c.nextTaskId ?? 0) + 1)}`;
    const add = (k: string, n: number) => (c[k] = (c[k] ?? 0) + n);
    const task = a.task as PopulateTask | undefined;
    const code = !task || c.stoppedByUser ? undefined : a.error ?? (a.skipped ? "allowance" : a.capped ? "credits" : a.abandoned ? "timeout" : undefined);
    const key = code === "processing" ? "save" : task ? providerOf(task).provider : "names";
    const prior = c["failed_" + key] ? job.fillErrors?.[key] : undefined;
    const failure = code ? safeFailure(code, prior) : undefined;
    if (failure?.code === "not_free") c.notFree = 1;
    if (task) {
      const { provider } = providerOf(task);
      if (task.kind === "people" && (a.searched || (code ? isSourceFailure(code) : !c.stopped))) {
        add("searches", 1);
        if (code && isSourceFailure(code)) {
          add("searchFailures", 1);
          add("searchFailures_" + provider, 1);
        } else add("success_" + provider, 1);
      }
      if (a.accounts) add("accounts", a.accounts);
      add("tasks", 1);
      add("people", a.people);
      add(`done_${provider}`, 1);
      if (failure) add(`failed_${key}`, 1);
      if (a.skipped) add(`skipped_${provider}`, 1);
      if (a.capped) c.capped = 1;
      c[`pending_${provider}`] = Math.max(0, (c[`pending_${provider}`] ?? 0) - 1);
      // A task that spawned its children early already handed its estimate on to them.
      const spawned = a.taskId ? await ctx.db.query("populateDone").withIndex("by_jobId_and_taskId", (q) => q.eq("jobId", a.jobId).eq("taskId", spawnKey(a.taskId!))).first() : null;
      if (!spawned) c[`expect_${provider}`] = Math.max(0, (c[`expect_${provider}`] ?? 0) - expectedCalls(task));
      if (task.kind !== "accounts") add(`people_${provider}`, a.people);
      for (const [what, n] of Object.entries(a.web ?? {})) add(`web_${what}`, n);
      // A paid page that ran means credits were there: any wait for them is over.
      if (task.kind === "people" && task.source === "paid" && !a.abandoned) delete c.waiting_credits;
    }
    const newOnly = newOnlyFill(job);
    if (!newOnly) {
      if (a.names) add("names", a.names);
      if (a.namesQueued) add("namesQueued", a.namesQueued);
    }
    if (failure) add("failed", 1);
    if (a.abandoned) add("abandoned", 1);
    if (a.skipped) add("skipped", 1);
    if (a.fatal && task) c.stopped = 1;
    const children = (c.stopped ? [] : a.children) as PopulateTask[];
    // The name worker counts as one pending task while it runs.
    let worker = 0;
    if (a.namesDone) {
      // Names queued after the worker's last look keep it going rather than strand.
      const more = c.stopped || a.namesAbandon ? null : await ctx.db.query("populateNames").withIndex("by_jobId_and_resolved", (q) => q.eq("jobId", a.jobId).eq("resolved", false)).first();
      if (more) {
        // The same worker carries on: a new lineage id, as its old one just counted as done.
        await ctx.scheduler.runAfter(0, internal.populateActions.runNames, { sessionId: a.sessionId, jobId: a.jobId, workerId: newId("w"), fillAttempt: c.fillAttempt ?? 0 });
        worker++;
      } else c.namesWorker = 0;
    }
    if (a.namesAbandon) c.namesAbandoned = 1;
    if (a.startNames && !c.namesWorker && !c.stopped && !c.namesAbandoned) {
      c.namesWorker = 1;
      await ctx.scheduler.runAfter(0, internal.populateActions.runNames, { sessionId: a.sessionId, jobId: a.jobId, workerId: newId("w"), fillAttempt: c.fillAttempt ?? 0 });
      worker++;
    }
    add("pending", worker - 1);
    await scheduleChildren(ctx, c, a, children);
    if (task && c.people > 0 && c.pending <= (c.namesWorker ?? 0)) await startFirstEmailSearch(ctx, job);
    const finished = c.pending <= 0;
    const now = Date.now();
    if ((c.waitingUntil ?? 0) <= now) delete c.waitingUntil;
    for (const k of Object.keys(c)) if (k.startsWith("wait_") && c[k] <= now) delete c[k];
    // The contacts page reloads when the session's count changes: publish progress,
    // throttled so the session row (read by every page view) stays uncontended.
    const publish = !finished && a.people > 0 && now - (c.sessionPublishedAt ?? 0) >= SESSION_PUBLISH_MS;
    if (publish) c.sessionPublishedAt = now;
    await ctx.db.patch(a.jobId, {
      counters: c,
      detail: newOnly ? "Daily import in progress." : finished ? "Counting your new records…" : `${progressOf(c)}${c.waitingUntil ? ` · ${waitingNote(c.waitingUntil, now)}` : ""}`,
      phases: phasesOf(c, now),
      updatedAt: now,
      ...(failure ? { fillErrors: { ...job.fillErrors, [key]: failure } } : {}),
      ...(a.fatal && failure ? { error: failure.message } : {}),
    });
    if (publish && a.sessionId && job.href === "/dashboard/contacts" && (await ctx.db.get(a.sessionId))?.claimedByOrgId === job.orgId) await ctx.db.patch(a.sessionId, { contactsSampled: c.people, contactsNote: `Populating your CRM… ${progressOf(c)}.`, updatedAt: now });
    return { finished };
  },
});

/**
 * Every person of this fill is in the CRM (at most company names are still being looked up), so a workspace that has
 * never searched for emails starts now rather than at midnight. People held for review are not in the CRM yet.
 */
async function startFirstEmailSearch(ctx: MutationCtx, job: Doc<"backgroundJobs">) {
  const org = await ctx.db.get(job.orgId);
  if (!org?.nightlyEmailOwner || org.nightlyEmailRun) return;
  if (await ctx.db.query("stagedRuns").withIndex("by_jobId", (q) => q.eq("jobId", job._id)).first()) return;
  await ctx.scheduler.runAfter(0, internal.nightlyEmails.start, { orgId: org._id, first: true });
}

/** Older scheduled callers can still supply workspace totals. Only this fill counts. */
export const finishJob = internalMutation({
  args: { jobId: v.id("backgroundJobs"), sessionId: v.optional(v.id("researchSessions")), accounts: v.optional(v.number()), contacts: v.optional(v.number()) },
  handler: async (ctx, a) => {
    const job = await ctx.db.get(a.jobId);
    if (!job) return null;
    const now = Date.now();
    if (job.status === "failed" && job.fillPlan?.retryAt && !canProgress(job, now)) {
      await notifyFailure(ctx, job);
      await cancelRetry(ctx, job);
      return null;
    }
    if (job.status !== "processing") return null;
    let c = { ...job.counters };
    if (c.pending > 0 && !c.stoppedByUser && canProgress(job, now)) return null;
    if (c.cap_micro !== undefined) {
      const hold = await pendingPage(ctx, a.jobId);
      // The page is in review and its last CRM lookup is running. settlePage or recoverPage finishes the job.
      if (hold && c.stoppedByUser && canProgress(job, now) && (await unbilledRows(ctx, a.jobId)).length) return null;
      await dropUnbilled(ctx, a.jobId);
      if (hold) {
        await settleHold(ctx, { ref: hold.ref, chargeMicro: 0 });
        c = { ...(await ctx.db.get(a.jobId))?.counters };
      }
    }
    if (c.pending > 0 && !c.stoppedByUser) {
      c.abandoned = c.pending;
      c.pending = 0;
    }
    const org = await ctx.db.get(job.orgId);
    if (!org || org.clerkDeletedAt !== undefined) {
      await ctx.db.patch(a.jobId, { status: "completed", detail: "Workspace deleted.", completedAt: Date.now(), error: undefined, fillPlan: undefined, fillKey: undefined });
      return null;
    }
    const quiet = staleForNotice(job, now);
    const staged = await readyRun(ctx, a.jobId);
    const result = await settleFill(ctx, { ...job, counters: c }, staged, now);
    const { status } = result;
    if (staged && !result.fillPlan) {
      const incomplete = c.stopped || c.searchFailures || c.failed || c.skipped || c.abandoned || c.capped || c.waiting_credits;
      await finishIcpReview(ctx, staged, status === "completed" && !incomplete, result.detail, quiet ? undefined : job.fillPlan?.actsAs);
    }
    await ctx.db.patch(a.jobId, {
      status, counters: c, detail: staged?.run.newRows && status === "completed" ? "Daily import finished." : result.detail, fillPlan: result.fillPlan,
      phases: phasesOf(c, now, status, result.people),
      error: status === "failed" ? result.detail : undefined,
      updatedAt: now, completedAt: now,
    });
    const sessionId = job.fillPlan?.sessionId ?? a.sessionId;
    if (!quiet && !staged && sessionId && (await ctx.db.get(sessionId))?.claimedByOrgId === job.orgId) {
      await ctx.db.patch(sessionId, { contactsNote: result.detail, contactsSampled: result.people,
        ...(!job.fillStarter && (result.people || c.accounts) ? { signupAddedRecords: true } : {}), updatedAt: now });
    }
    if (c.cap_micro !== undefined) {
      // A paid run: report its last charges to Metronome now, and again once any unsettled hold is stale.
      const provider = ["icypeas", "prospeo", "crustdata"].find((p) => c[`done_${p}`] !== undefined) ?? "paid";
      await ctx.scheduler.runAfter(0, internal.credits.meterRun, { spender: { jobId: a.jobId }, provider });
      await ctx.scheduler.runAfter(16 * 60 * 1000, internal.credits.meterRun, { spender: { jobId: a.jobId }, provider });
    }
    return null;
  },
});

/**
 * A manager stops a running population: no new searches start, its waiting
 * tasks are cancelled, and the job settles with what it found so far.
 */
export const stop = mutation({
  args: { jobId: v.id("backgroundJobs") },
  handler: stopPopulation,
});

/** Cancel a stopped job's scheduled tasks and name worker, then finish it. */
export const settleStopped = internalAction({
  args: { jobId: v.id("backgroundJobs") },
  handler: async (ctx, args) => {
    let cursor: string | null = null;
    let sessionId: Id<"researchSessions"> | undefined;
    for (;;) {
      const page: { sessionId?: Id<"researchSessions">; cursor: string; isDone: boolean } = await ctx.runMutation(internal.populateActions.cancelJobPage, { jobId: args.jobId, cursor });
      sessionId ??= page.sessionId;
      if (page.isDone) break;
      cursor = page.cursor;
    }
    await finish(ctx, args.jobId, sessionId);
    return null;
  },
});

export const cancelJobPage = internalMutation({
  args: { jobId: v.id("backgroundJobs"), cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, args): Promise<{ sessionId?: Id<"researchSessions">; cursor: string; isDone: boolean }> => {
    const page = await ctx.db.system.query("_scheduled_functions").paginate({ cursor: args.cursor, numItems: 1000 });
    let sessionId: Id<"researchSessions"> | undefined;
    for (const fn of page.page) {
      if (!["pending", "inProgress"].includes(fn.state.kind) || !fn.name.includes("populateActions") || !/(runTask|runNames)$/.test(fn.name)) continue;
      const fnArgs = fn.args[0] as { jobId: Id<"backgroundJobs">; sessionId?: Id<"researchSessions"> };
      if (fnArgs.jobId !== args.jobId) continue;
      // A running task can't be cancelled, but it still names the session to settle.
      sessionId ??= fnArgs.sessionId;
      if (fn.state.kind === "pending") await ctx.scheduler.cancel(fn._id);
    }
    return { sessionId, cursor: page.continueCursor, isDone: page.isDone };
  },
});

/**
 * Start populating a workspace: create the tray job and schedule each root task.
 * `sessionId` is the claimed research session a signup population reports to;
 * a job started from Add records has none.
 */
export async function startPopulation(
  ctx: Pick<ActionCtx, "runMutation" | "scheduler">,
  sessionId: Id<"researchSessions"> | undefined,
  orgId: Id<"organizations">,
  roots: PopulateTask[],
  label?: { title: string; detail: string },
  /** Hold what the fill finds for review instead of writing it (staging.ts); `capMicro`: a paid run's credit cap. */
  opts?: FillOptions,
): Promise<Id<"backgroundJobs">> {
  return ctx.runMutation(internal.populateActions.beginFill, {
    orgId, sessionId, roots, ...opts,
    title: label?.title ?? "Populate your CRM", detail: label?.detail ?? "Searching your market…",
  });
}

// Remove after all actions started before beginFill was deployed have drained.
export const initJob = internalMutation({
  args: { jobId: v.id("backgroundJobs"), pending: v.number(), byProvider: v.optional(v.record(v.string(), v.number())), capMicro: v.optional(v.number()) },
  handler: initLegacyJob,
});

async function initLegacyJob(ctx: MutationCtx, args: { jobId: Id<"backgroundJobs">; pending: number; byProvider?: Record<string, number>; capMicro?: number }) {
  const counters: Record<string, number> = { pending: args.pending, tasks: 0, people: 0, ...(args.capMicro !== undefined ? { cap_micro: args.capMicro, spent_micro: 0 } : {}) };
  for (const [provider, n] of Object.entries(args.byProvider ?? {})) counters[`pending_${provider}`] = counters[`expect_${provider}`] = n;
  await ctx.db.patch(args.jobId, { counters, phases: phasesOf(counters, Date.now()) });
  return null;
}

type FillOptions = Pick<NonNullable<Doc<"backgroundJobs">["fillPlan"]>, "starter" | "icpKey" | "ruleId" | "actsAs" | "strategy"> & {
  stage?: boolean; capMicro?: number; asked?: Asked; companies?: SearchedCompanies;
};

export const beginFill = internalMutation({
  args: {
    orgId: v.id("organizations"), sessionId: v.optional(v.id("researchSessions")), roots: v.array(v.any()),
    title: v.string(), detail: v.string(), stage: v.optional(v.boolean()),
    icpKey: v.optional(v.string()), ruleId: v.optional(v.id("automationRules")), actsAs: v.optional(v.id("users")), strategy: v.optional(v.boolean()),
    starter: v.optional(v.id("users")), capMicro: v.optional(v.number()), asked: v.optional(askedValidator), companies: v.optional(searchedCompanies),
  },
  handler: initPopulationJob,
});

// The new search supersedes the previous retry in the same transaction that queues its roots.
async function initPopulationJob(ctx: MutationCtx, args: FillOptions & {
  orgId: Id<"organizations">; sessionId?: Id<"researchSessions">; roots: PopulateTask[];
  title: string; detail: string;
}): Promise<Id<"backgroundJobs">> {
  const { orgId, sessionId, roots, title, detail, stage, starter, capMicro } = args;
  const now = Date.now();
  const from = args.asked?.icpKey ? (await readIcps(ctx, orgId)).find((i) => i.key === args.asked!.icpKey) : undefined;
  if (args.asked?.icpKey && !from) throw new ConvexError("That ICP is gone. Open the ICPs page and search again.");
  // A zero says the search found no companies. Without it, Data health can't tell that from an older run that never counted them.
  const counters: Record<string, number> = { pending: 0, tasks: 0, people: 0, accounts: 0 };
  if (capMicro !== undefined) {
    counters.cap_micro = capMicro;
    counters.spent_micro = 0;
  }
  // The retry plan is cleared on the last attempt. Keep the route back to the search.
  const fillOrigin = args.icpKey || (sessionId && !stage) ? "icp"
    : stage && starter ? (roots.some(root => root.kind === "accounts" || (root.kind === "web" && root.named)) ? "accounts" : "people")
    : undefined;
  const jobId = await ctx.db.insert("backgroundJobs", {
    orgId, kind: "contact_sweep", title, detail, fillStarter: starter, fillOrigin, href: "/dashboard/contacts", phases: [],
    status: "processing", startedAt: now, updatedAt: now,
  });
  if (stage) await createStagedRun(ctx, {
    jobId, orgId, icpKey: args.icpKey, title: from ? `Matches for ${from.name}` : title, ...(args.asked ? { asked: args.asked } : {}), ...(args.companies ? { companies: args.companies } : {}),
    ...(args.ruleId ? { newRows: { accounts: 0, contacts: 0 } } : {}), ...(roots.some(root => root.kind === "web") ? { web: true as const } : {}),
  });
  if (capMicro === undefined && freeRoots(roots)) {
    await registerFill(ctx, jobId, orgId, {
      roots, staged: !!stage, sessionId, starter, attempt: 0,
      icpKey: args.icpKey, ruleId: args.ruleId, actsAs: args.actsAs, strategy: args.strategy,
    });
  } else {
    await ctx.db.patch(jobId, { fillKey: "manual:" + await fillKeyFor(roots, !!stage) });
  }
  await scheduleChildren(ctx, counters, { jobId, sessionId }, roots);
  await ctx.db.patch(jobId, { counters, phases: phasesOf(counters, now) });
  return jobId;
}

/** A free staged run and all its initial tasks, created inside the caller's transaction. */
export async function startFreePopulation(ctx: MutationCtx, input: { query: string; title: string; detail?: string }): Promise<{ jobId: Id<"backgroundJobs"> }> {
  const user = await requireUser(ctx);
  if (!can(user, "strategy.edit")) throw new ConvexError(refusal("strategy.edit"));
  if (await agentClientOf(ctx)) throw new ConvexError("Only a person can start this staged population.");
  const query = freePopulationQuery(input.query);
  const fake = fakeModel();
  if (!fake && !(await tregSet(ctx, user.orgId))) throw new ConvexError(searchOff());
  if (await runningFills(ctx, user.orgId, true) >= MAX_RUNNING) throw new ConvexError("Three fills are already running. Wait for one to finish.");
  const session = await ctx.db.query("researchSessions").withIndex("by_claimedByOrgId", (q) => q.eq("claimedByOrgId", user.orgId)).order("desc").first();
  if (!session) throw new ConvexError("This free population needs a claimed signup research session.");
  const jobId = await initPopulationJob(ctx, {
    orgId: user.orgId, sessionId: session._id, starter: user._id, stage: true, strategy: true,
    title: input.title + (fake ? " (test transport)" : ""), detail: input.detail ?? "Searching your market…",
    roots: [{ kind: "people", source: "quickenrich", query, ...(fake ? { transport: "fake" as const } : {}) }],
  });
  return { jobId };
}

const retryArgs = { jobId: v.id("backgroundJobs"), retryAt: v.number(), giveUpAt: v.optional(v.number()) };

export const retryFill = internalMutation({
  args: retryArgs,
  handler: async (ctx, args): Promise<void> => {
    // A failed nested mutation rolls back all of its writes, including scheduled pages.
    try {
      await ctx.runMutation(internal.populateActions.restartFill, args);
    } catch (error) {
      console.error(`populate retry failed: ${searchFailure(error)}`);
      const job = await ctx.db.get(args.jobId);
      if (job?.status === "failed" && job.fillPlan?.retryAt === args.retryAt) await deferRetry(ctx, job, args.giveUpAt);
    }
  },
});

export const restartFill = internalMutation({
  args: retryArgs,
  handler: async (ctx, args): Promise<void> => {
    const { jobId, retryAt } = args;
    const job = await ctx.db.get(jobId);
    const plan = job?.fillPlan;
    const now = Date.now();
    if (!job || job.status !== "failed" || !plan || plan.retryAt !== retryAt) return;
    if (now < retryAt) {
      await ctx.scheduler.runAt(retryAt, internal.populateActions.retryFill, args);
      return;
    }
    const run = await ctx.db.query("stagedRuns").withIndex("by_jobId", q => q.eq("jobId", jobId)).unique();
    const org = await ctx.db.get(job.orgId);
    if (!org || org.clerkDeletedAt !== undefined) return cancelRetry(ctx, job);
    const memberId = plan.actsAs ?? plan.starter;
    const member = memberId && await memberInOrg(ctx, memberId, job.orgId);
    const rule = plan.ruleId && await ctx.db.get(plan.ruleId);
    if (rule?.orgId === job.orgId && rule.status === "active" && plan.actsAs === (rule.actsAs ?? rule.createdBy)
        && !await checkImporter(ctx, rule, plan.actsAs)) {
      return cancelRetry(ctx, job);
    }
    const fake = plan.roots.every(root => root.source === "quickenrich" && root.transport === "fake");
    if (!canProgress(job, now) || job.counters?.cap_micro !== undefined || job.counters?.notFree || job.counters?.stoppedByUser ||
        !freeRoots(plan.roots) || !(fake ? fakeModel() : await tregSet(ctx, job.orgId)) ||
        (memberId && (!member || !can(member, plan.strategy ? "strategy.edit" : "imports.run"))) ||
        (plan.ruleId && (!rule || rule.orgId !== job.orgId || rule.status !== "active" || (rule.actsAs ?? rule.createdBy) !== plan.actsAs)) ||
        (plan.icpKey && !(await readIcps(ctx, job.orgId)).some(i => i.key === plan.icpKey && i.active)) ||
        (plan.sessionId && (await ctx.db.get(plan.sessionId))?.claimedByOrgId !== job.orgId) ||
        (plan.staged ? run?.state !== "ready" : run !== null)) {
      await notifyFailure(ctx, job);
      await cancelRetry(ctx, job);
      return;
    }
    if (await runningFills(ctx, job.orgId, !!plan.starter && !plan.ruleId) >= MAX_RUNNING) return deferRetry(ctx, job, args.giveUpAt);
    if (run) await ctx.db.patch(run._id, { state: "collecting", choices: (run.choices ?? 0) + 1 }); // Numbers read before this search don't cover what it adds.
    // Keep the task sequence monotonic across attempts. Old completion receipts remain valid.
    const counters: Record<string, number> = { pending: 0, tasks: 0, people: 0, accounts: 0, fillAttempt: plan.attempt + 1, nextTaskId: job.counters?.nextTaskId ?? 0 };
    await scheduleChildren(ctx, counters, { jobId, sessionId: plan.sessionId }, plan.roots);
    if (plan.sessionId && !plan.staged) await ctx.db.patch(plan.sessionId, { contactsNote: "Trying the search again…", updatedAt: now });
    await ctx.db.patch(jobId, {
      status: "processing", counters, phases: phasesOf(counters, now), startedAt: now, updatedAt: now,
      completedAt: undefined, error: undefined, detail: "Trying the search again…",
      fillPlan: { ...plan, attempt: plan.attempt + 1, retryAt: undefined },
    });
  },
});
