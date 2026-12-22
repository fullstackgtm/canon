import { ConvexError, v } from "convex/values";
import { action, internalMutation, internalQuery, query } from "./_generated/server";
import { internal } from "./_generated/api";
import { unrestrictedUser } from "./permissions";
import { can, refusal } from "./lib/capabilities";
import { auditCoverage, partialReason } from "./lib/workspaceAudit";
import type { Id, Doc } from "./_generated/dataModel";
import type { QueryCtx, MutationCtx } from "./_generated/server";
import { clearHealthCheck, healthCheck, requireCheck } from "./lib/healthCheck";
import type { Capture } from "./workspaceAuditActions";

const HISTORY_LIMIT = 30;

export const activeCrmIntegrations = internalQuery({
  args: { orgId: v.id("organizations") },
  handler: async (ctx, args) => {
    return ctx.db
      .query("integrations")
      .withIndex("by_orgId", (q) => q.eq("orgId", args.orgId))
      .take(20)
      .then((rows) => rows.filter((row) => row.isActive && (row.provider === "hubspot" || row.provider === "salesforce")));
  },
});

type OrgId = Id<"organizations">;
type Check = Doc<"healthChecks">;

async function latestAppReading(ctx: QueryCtx, orgId: OrgId, since = 0) {
  const readings = await Promise.all(["manual", "sync"].map(source => ctx.db.query("healthSnapshots")
    .withIndex("by_orgId_source_at", q => q.eq("orgId", orgId).eq("source", source).gte("at", since))
    .order("desc").first()));
  return readings.filter(row => row !== null).sort((a, b) => b.at - a.at || b._creationTime - a._creationTime)[0];
}

// A row without startedAt is waiting. Its scheduled mutation must present
// that exact row ID, so cancelling or replacing the request is final.
async function begin(ctx: MutationCtx, orgId: OrgId, syncRunId?: Id<"integrationSyncRuns">, waiting?: Check["_id"]) {
  const current = await healthCheck(ctx, orgId);
  if (waiting && current?._id !== waiting) return null;
  const org = await ctx.db.get(orgId);
  if (!org || org.clerkDeletedAt) return null;
  if (current?.startedAt !== undefined) {
    await ctx.db.patch(current._id, { again: true, syncRunId: syncRunId ?? current.syncRunId });
    return null;
  }
  if (current) await clearHealthCheck(ctx, orgId);
  const checkId = await ctx.db.insert("healthChecks", {
    orgId, startedAt: Date.now(), syncRunId: syncRunId ?? current?.syncRunId,
    attempt: waiting ? current!.attempt : 0, again: false,
  });
  // Convex can terminate an action at ten minutes without running finally.
  const job = await ctx.scheduler.runAfter(11 * 60_000, internal.healthSnapshots.expire, { checkId });
  await ctx.db.patch(checkId, { job });
  return checkId;
}

export const beginManual = internalMutation({
  args: { orgId: v.id("organizations") },
  handler: async (ctx, { orgId }) => {
    const checkId = await begin(ctx, orgId);
    if (checkId) return { checkId };
    const last = await latestAppReading(ctx, orgId);
    return { message: "A check is already running", lastReading: last ? {
      at: last.at, score: last.coverage?.complete === false ? null : last.score, findings: last.findings, coverage: last.coverage,
    } : null };
  },
});

export const captureForOrg = internalMutation({
  args: { orgId: v.id("organizations"), syncRunId: v.optional(v.id("integrationSyncRuns")), waiting: v.optional(v.id("healthChecks")) },
  handler: async (ctx, { orgId, syncRunId, waiting }) => {
    const checkId = await begin(ctx, orgId, syncRunId, waiting);
    if (checkId) await ctx.scheduler.runAfter(0, internal.workspaceAuditActions.capture, { orgId, checkId, source: "sync", syncRunId });
  },
});

async function release(ctx: MutationCtx, check: Check, retry: boolean) {
  const { orgId, syncRunId, again, attempt } = check;
  await clearHealthCheck(ctx, orgId);
  const minutes = again ? 0 : retry ? [5, 15, 45][attempt] : undefined;
  if (minutes === undefined) return;
  const waiting = await ctx.db.insert("healthChecks", { orgId, syncRunId, attempt: again ? 0 : attempt + 1, again: false });
  const job = await ctx.scheduler.runAfter(minutes * 60_000, internal.healthSnapshots.captureForOrg, { orgId, syncRunId, waiting });
  await ctx.db.patch(waiting, { job });
}

export const expire = internalMutation({
  args: { checkId: v.id("healthChecks") },
  handler: async (ctx, { checkId }) => {
    const check = await ctx.db.get(checkId);
    if (check?.startedAt !== undefined) await release(ctx, check, true);
  },
});

export const finish = internalMutation({
  args: {
    orgId: v.id("organizations"),
    source: v.string(),
    checkId: v.id("healthChecks"),
    coverage: auditCoverage,
    score: v.number(),
    findings: v.number(),
    weightedFindings: v.number(),
    records: v.object({
      accounts: v.number(),
      contacts: v.number(),
      deals: v.number(),
      total: v.number(),
    }),
    severityCounts: v.object({
      info: v.number(),
      warning: v.number(),
      critical: v.number(),
    }),
    byObjectType: v.record(
      v.string(),
      v.object({
        records: v.number(),
        findings: v.number(),
        weightedFindings: v.number(),
        score: v.number(),
      }),
    ),
    byRule: v.record(v.string(), v.number()),
  },
  handler: async (ctx, args) => {
    const check = await requireCheck(ctx, args);
    const { checkId, ...reading } = args;
    await ctx.db.insert("healthSnapshots", { ...reading, at: check.startedAt });
    const { reason } = reading.coverage;
    await release(ctx, check, reason === "syncing" || reason === "changed");
  },
});

/**
 * Backfill ingest for CLI health history (`backfill runs` replays the local
 * health.jsonl timeline). Deduped on (orgId, at) — replays are idempotent.
 * Chunked by the caller; each call is a single bounded mutation.
 */
export const insertBackfillEntries = internalMutation({
  args: {
    orgId: v.id("organizations"),
    entries: v.array(
      v.object({
        at: v.number(),
        score: v.number(),
        findings: v.number(),
        weightedFindings: v.number(),
        records: v.object({
          accounts: v.number(),
          contacts: v.number(),
          deals: v.number(),
          total: v.number(),
        }),
        severityCounts: v.object({
          info: v.number(),
          warning: v.number(),
          critical: v.number(),
        }),
        byObjectType: v.record(
          v.string(),
          v.object({
            records: v.number(),
            findings: v.number(),
            weightedFindings: v.number(),
            score: v.number(),
          }),
        ),
        byRule: v.record(v.string(), v.number()),
      }),
    ),
  },
  handler: async (ctx, args) => {
    let inserted = 0;
    let deduped = 0;
    let skippedFuture = 0;
    const now = Date.now();
    for (const entry of args.entries) {
      if (entry.at > now) {
        skippedFuture += 1;
        continue;
      }
      const existing = await ctx.db
        .query("healthSnapshots")
        .withIndex("by_orgId_at", (q) => q.eq("orgId", args.orgId).eq("at", entry.at))
        .first();
      if (existing) {
        deduped += 1;
        continue;
      }
      await ctx.db.insert("healthSnapshots", {
        orgId: args.orgId,
        ...entry,
        source: "cli",
      });
      inserted += 1;
    }
    return { inserted, deduped, skippedFuture };
  },
});

/**
 * Capture a hygiene reading for the signed-in user's org (the Home page's
 * "Run health check" action).
 */
export const capture = action({
  args: {},
  handler: async (ctx): Promise<Capture> => {
    const user = await ctx.runQuery(internal.users.currentUser, {});
    if (!user) throw new ConvexError("User not found");
    if (!can(user, "cleanup.run")) throw new ConvexError(refusal("cleanup.run"));
    await ctx.runQuery(internal.permissions.requireUnrestrictedCaller, { what: "a CRM health reading" });
    const orgId = user.orgId;
    const result = await ctx.runMutation(internal.healthSnapshots.beginManual, { orgId });
    if (result.checkId === undefined) return result;
    return ctx.runAction(internal.workspaceAuditActions.capture, { orgId, checkId: result.checkId, source: "manual" });
  },
});

export const forSync = query({
  args: { syncRunId: v.id("integrationSyncRuns") },
  handler: async (ctx, { syncRunId }) => {
    const user = await unrestrictedUser(ctx);
    if (!user) return null;
    const run = await ctx.db.get(syncRunId);
    if (!run || run.orgId !== user.orgId) return null;
    if (!run.finishedAt || await healthCheck(ctx, user.orgId)) {
      return { complete: false as const, message: "Checking workspace health." };
    }
    const reading = await latestAppReading(ctx, user.orgId, run.finishedAt);
    if (!reading?.coverage) return { complete: false as const, message: "No health check has finished since this sync." };
    if (!reading.coverage.complete) return { complete: false as const, message: partialReason(reading.coverage.reason) };
    return { complete: true as const, findings: reading.findings, categories: Object.keys(reading.byRule).length, notes: reading.coverage.notes };
  },
});

/**
 * The Home health panel: latest reading, delta vs the previous one, and a
 * bounded history for the trend line. Null when no reading exists yet.
 */
export const timeline = query({
  args: {},
  handler: async (ctx) => {
    const user = await unrestrictedUser(ctx);
    if (!user) return null;

    // Keep the upper end open so new readings invalidate this subscription.
    // Allow room for future-dated CLI entries saved before the ingest check.
    const latest = await ctx.db
      .query("healthSnapshots")
      .withIndex("by_orgId_at", (q) => q.eq("orgId", user.orgId))
      .order("desc")
      .take(HISTORY_LIMIT + 10);
    const now = Date.now();
    const rows = latest.filter(row => row.at <= now).slice(0, HISTORY_LIMIT);
    if (rows.length === 0) return { current: null, previous: null, scoreDelta: null, history: [] };

    const [current, previous] = rows;
    return {
      current: current.coverage?.complete === false ? { ...current, score: null, byObjectType: {} } : current,
      previous: previous?.coverage?.complete === false ? { ...previous, score: null, byObjectType: {} } : previous ?? null,
      scoreDelta: previous && current.coverage?.complete !== false && previous.coverage?.complete !== false ? current.score - previous.score : null,
      history: [...rows]
        .reverse()
        .map((row) => ({ at: row.at, score: row.coverage?.complete === false ? null : row.score, findings: row.findings, coverage: row.coverage })),
    };
  },
});
