/**
 * The calls, meetings, notes, emails, tasks and deal people a CRM holds, brought in as part of connecting it: once the
 * first sync has the companies, people and deals they are about, the import engines (hubspotImport.ts,
 * salesforceImport.ts) read what the sync leaves out, and after each later sync what changed. Which read is due is
 * lib/crmHistory.ts. Nothing here writes to the CRM.
 */
import { ConvexError, v } from "convex/values";
import { internalMutation, internalQuery, mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { getCurrentUser, requireCap } from "./lib";
import { can } from "./lib/capabilities";
import { connectRequired } from "./lib/connectRequired";
import { LEAD } from "../engine/src/sync/salesforceImport/objects.ts";
import { readsHubspotFiles } from "../engine/src/connectors/hubspotScopes.ts";
import { bringsHistory, crmConnection, crmProvider, HISTORY, planHistory, sameCrm, type CrmProvider, type HistoryRead } from "./lib/crmHistory";
import type { ImportObject } from "./lib/hubspotImport";
import { mayReview } from "./lib/overnight";
import { narrowsReads } from "./lib/access";
import { accessFor, requireUnrestricted } from "./permissions";
import { beginRun, continueRun, isStale, recentRuns } from "./hubspotImport";
import { beginJob, continueJob, jobRunning, jobStale, recentJobs } from "./salesforceImport";

const NAME: Record<CrmProvider, string> = { hubspot: "HubSpot", salesforce: "Salesforce" };

/** An import run of either CRM, as this module reads it. */
type Read = {
  startedBy?: Id<"users">;
  startedAt: number; finishedAt?: number; error?: string;
  /** Reads only what changed. */
  since?: number;
  state: "running" | "stopped" | "done";
  counts: Array<{ object: string; count: number }>;
  /** Why each Salesforce lead that did not come in stayed out, by its name. */
  leadsRefused?: string[];
  history: boolean;
  /** Neither finished nor failed, whether or not anything still works on it. */
  unfinished: boolean;
  /** Carry it on from the page it reached. A step of it that is still going stops. */
  resume: (ctx: MutationCtx) => Promise<void>;
};

const readOfRun = (run: Doc<"crmImports">): Read => ({
  startedBy: run.startedBy,
  startedAt: run.startedAt, finishedAt: run.finishedAt, error: run.error, since: run.since,
  state: run.status === "completed" ? "done" : run.status === "failed" || isStale(run) ? "stopped" : "running",
  counts: run.results.map((r) => ({ object: r.object, count: r.read })),
  history: bringsHistory("hubspot", run.objects),
  unfinished: run.status === "running",
  resume: (ctx) => continueRun(ctx, run),
});
const readOfJob = (job: Doc<"sfImportJobs">): Read => ({
  startedBy: job.startedBy,
  startedAt: job.startedAt, finishedAt: job.finishedAt, error: job.error, since: job.history?.since,
  state: job.status === "done" ? "done" : jobRunning(job) && !jobStale(job) ? "running" : "stopped",
  counts: job.objects.map((o) => ({ object: o.apiName, count: o.upserted })),
  leadsRefused: job.rejectedSample.flatMap((r) => (r.object === LEAD ? [r.reason] : [])),
  history: bringsHistory("salesforce", job.requestedObjects),
  unfinished: jobRunning(job),
  resume: (ctx) => continueJob(ctx, job),
});

const allReads = async (ctx: QueryCtx, orgId: Id<"organizations">, provider: CrmProvider): Promise<Read[]> =>
  provider === "hubspot" ? (await recentRuns(ctx, orgId)).map(readOfRun) : (await recentJobs(ctx, orgId)).map(readOfJob);

/** The runs of the CRM as it is connected now, newest first. */
const readsOf = async (ctx: QueryCtx, connection: Doc<"integrations">, provider: CrmProvider) =>
  (await allReads(ctx, connection.orgId, provider)).filter((r) => sameCrm(connection, r.startedAt));

/** A read of everything that stopped and that no finished read has replaced. */
const stoppedRead = (reads: readonly Read[], connection: Doc<"integrations">) => {
  const last = reads.find((r) => r.history && r.since === undefined);
  return last?.state === "stopped" && last.startedAt > (connection.historyRead?.finishedAt ?? 0) ? last : null;
};

/** Carry on, from the page it reached, each connected CRM's newest read if it began before `before` and has not ended (integrations.restartCutOffSyncs). */
export const resumeCutOffReads = internalMutation({
  args: { provider: crmProvider, before: v.number() },
  returns: v.null(),
  handler: async (ctx, { provider, before }) => {
    for (const connection of await ctx.db.query("integrations").withIndex("by_provider", (q) => q.eq("provider", provider)).take(100)) {
      if (!connection.isActive) continue;
      const [newest] = await readsOf(ctx, connection, provider);
      if (!newest?.unfinished || newest.startedAt >= before) continue;
      // Only for someone who could still run it. Otherwise the screen says it stopped, and who can carry it on.
      if (newest.startedBy && await mayReview(ctx, connection.orgId, newest.startedBy)) await newest.resume(ctx);
    }
    return null;
  },
});

/** A finished import from before reads were kept on the connection. What it missed is not known. */
const olderRead = (reads: readonly Read[]): HistoryRead | undefined => {
  const done = reads.find((r) => r.history && r.since === undefined && r.state === "done");
  return done && { through: done.startedAt, fullAt: done.startedAt, finishedAt: done.finishedAt ?? done.startedAt, missed: 1, skipped: [] };
};

/**
 * Start the read that is due, or carry on the one that stopped. Does nothing, and says so, while any import runs: the
 * next sync comes back to it. `allLeads`: read everything again, with the old leads the first read left in Salesforce.
 */
async function begin(ctx: MutationCtx, connection: Doc<"integrations">, provider: CrmProvider, startedBy: Id<"users">, allLeads = false): Promise<boolean> {
  const reads = await readsOf(ctx, connection, provider);
  if (reads[0]?.state === "running") return false;
  const stopped = allLeads ? null : stoppedRead(reads, connection);
  if (stopped) { await stopped.resume(ctx); return true; }
  const last = connection.historyRead ?? olderRead(reads);
  const { since, whole: skipped } = allLeads ? { since: undefined, whole: [] } : planHistory(last, Date.now(), provider);
  const settled = connection.historyRead?.leads;
  const leads = allLeads || (settled && settled.openSince === undefined) ? { all: true } : settled && { openSince: settled.openSince, left: settled.left };
  // Without files, attachments show by id. Reading every note again helps only once the connection may read files.
  const whole = skipped.flatMap((s) => (s !== "files" ? [s] : readsHubspotFiles(connection.scopes) ? ["files", "notes"] : []));
  if (provider === "hubspot") await beginRun(ctx, { orgId: connection.orgId, startedBy, objects: [...HISTORY.hubspot] as ImportObject[], ...(since === undefined ? {} : { since, whole }) });
  else await beginJob(ctx, { orgId: connection.orgId, startedBy, objects: [...HISTORY.salesforce], history: { ...(since === undefined ? {} : { since }), whole, ...(leads ? { leads } : {}) } });
  return true;
}

const synced = (status: string | undefined) => status === "success" || status === "partial";

/** After a sync: bring in the history of what it brought, for whoever connected the CRM or asked for it. */
export const afterSync = internalMutation({
  args: { orgId: v.id("organizations"), provider: crmProvider, syncRunId: v.id("integrationSyncRuns") },
  returns: v.null(),
  handler: async (ctx, { orgId, provider, syncRunId }) => {
    const [connection, sync] = await Promise.all([crmConnection(ctx, orgId, provider), ctx.db.get(syncRunId)]);
    if (!connection?.historyBy || !sync || !synced(sync.status) || !sameCrm(connection, sync.startedAt)) return null;
    // An import of the CRM connected before stops at its next step.
    const [newest] = await allReads(ctx, orgId, provider);
    if (newest?.state === "running" && !sameCrm(connection, newest.startedAt)) {
      await ctx.scheduler.runAfter(2 * 60_000, internal.crmHistory.afterSync, { orgId, provider, syncRunId });
      return null;
    }
    // Only as someone who could run the import themselves. Otherwise the screen says who can.
    if (await mayReview(ctx, orgId, connection.historyBy)) await begin(ctx, connection, provider, connection.historyBy);
    else await ctx.db.patch(connection._id, { historyBy: undefined });
    return null;
  },
});

/** Whether a run's CRM is still the one connected (lib/crmHistory.ts sameCrm). */
export const stillConnected = internalQuery({
  args: { orgId: v.id("organizations"), provider: crmProvider, startedAt: v.number() },
  returns: v.boolean(),
  handler: async (ctx, a) => sameCrm(await crmConnection(ctx, a.orgId, a.provider), a.startedAt),
});

/** Bring the CRM's history in now, or as soon as the running sync ends, and keep it current with each sync. */
export const bring = mutation({
  args: { provider: crmProvider, /** Also the old Salesforce leads the first read left there. */ allLeads: v.optional(v.boolean()) },
  returns: v.null(),
  handler: async (ctx, { provider, allLeads }) => {
    const user = await requireCap(ctx, "imports.run");
    await requireUnrestricted(ctx, `the ${NAME[provider]} history`);
    const connection = await crmConnection(ctx, user.orgId, provider);
    if (!connection?.isActive) connectRequired(provider, `/dashboard/integrations/${provider}`, `Connect ${NAME[provider]} before continuing.`);
    if (!synced(connection.lastSyncStatus) && connection.lastSyncStatus !== "in_progress") throw new ConvexError(`Sync ${NAME[provider]} first. Its history comes in after that.`);
    await ctx.db.patch(connection._id, { historyBy: user._id });
    const begun = synced(connection.lastSyncStatus) && await begin(ctx, connection, provider, user._id, provider === "salesforce" && allLeads === true);
    if (allLeads && !begun) throw new ConvexError("Canon is reading Salesforce now. Ask for the rest when that is done.");
    return null;
  },
});

const WHO_MAX = 3;
/** Leads that did not come in, listed with why. */
const REFUSED_MAX = 5;

/** Up to three people who can bring the history in, for someone who can't. */
async function whoCan(ctx: QueryCtx, orgId: Id<"organizations">): Promise<string[]> {
  const names: string[] = [];
  for (const u of await ctx.db.query("users").withIndex("by_orgId", (q) => q.eq("orgId", orgId)).take(200)) {
    if (u.isActive && !u.isHidden && (await mayReview(ctx, orgId, u._id))) names.push(u.name);
    if (names.length === WHO_MAX) break;
  }
  return names;
}

const state = v.union(v.literal("none"), v.literal("unsynced"), v.literal("waiting"), v.literal("running"), v.literal("stopped"), v.literal("done"));

/** Where the CRM's history is: not in, held up by a sync that failed, on its way, stopped, or in and up to when. Null when the CRM is not connected. */
export const status = query({
  args: { provider: crmProvider },
  returns: v.union(v.null(), v.object({
    provider: crmProvider, state,
    /** Each sync brings what changed. */
    keeps: v.boolean(),
    /** Changes up to here are in. */
    asOf: v.optional(v.number()),
    /** What came in so far, or with the last full read, by the CRM's object. Left out for a role that sees part of the workspace. */
    counts: v.array(v.object({ object: v.string(), count: v.number() })),
    skipped: v.array(v.string()),
    /** Old Salesforce leads that stayed there, and since when one had to be new or worked on to come in. */
    leadsLeft: v.optional(v.object({ count: v.number(), since: v.number() })),
    /** This connection's Salesforce leads were never read: they come with the next sync. */
    leadsNext: v.optional(v.literal(true)),
    /** Salesforce leads the last reads could not bring in: why, the first by name, and how many. */
    leadsRefused: v.optional(v.object({ count: v.number(), reasons: v.array(v.string()) })),
    error: v.optional(v.string()),
    refreshing: v.boolean(),
    canBring: v.boolean(),
    whoCan: v.array(v.string()),
  })),
  handler: async (ctx, { provider }) => {
    const user = await getCurrentUser(ctx);
    const connection = user && await crmConnection(ctx, user.orgId, provider);
    if (!user || !connection?.isActive) return null;
    const access = await accessFor(ctx, user);
    const sees = !narrowsReads(access) && !access.preview;
    const reads = await readsOf(ctx, connection, provider);
    const running = reads[0]?.state === "running" && reads[0].history ? reads[0] : null;
    const full = reads.find((r) => r.history && r.since === undefined);
    const read = connection.historyRead ?? olderRead(reads);
    // What the last read of changes refused is as much out as what the full one did.
    const refused = [...new Set([full, reads.find((r) => r.history && r.state === "done")].flatMap((r) => r?.leadsRefused ?? []))];
    const stopped = stoppedRead(reads, connection);
    const last = reads.find((r) => r.history);
    const canBring = sees && can(user, "imports.run");
    return {
      provider,
      state: read ? "done" as const : running ? "running" as const : stopped ? "stopped" as const : connection.historyBy ? connection.lastSyncStatus === "error" ? "unsynced" as const : "waiting" as const : "none" as const,
      keeps: Boolean(connection.historyBy),
      ...(read ? { asOf: read.through } : {}),
      counts: sees && full ? full.counts.map((c) => (c.object === LEAD && read?.leads ? { ...c, count: read.leads.came } : c)).filter((c) => c.count > 0) : [],
      ...(sees && read?.leads?.left && read.leads.openSince !== undefined ? { leadsLeft: { count: read.leads.left, since: read.leads.openSince } } : {}),
      ...(provider === "salesforce" && read && !read.leads && !read.skipped.includes(LEAD) ? { leadsNext: true as const } : {}),
      ...(sees && refused.length ? { leadsRefused: { count: refused.length, reasons: refused.slice(0, REFUSED_MAX) } } : {}),
      skipped: read?.skipped ?? [],
      ...(last?.state === "stopped" ? { error: sees && last.error ? last.error : "It stopped before it finished." } : {}),
      refreshing: Boolean(read && running),
      canBring,
      whoCan: canBring ? [] : await whoCan(ctx, user.orgId),
    };
  },
});
