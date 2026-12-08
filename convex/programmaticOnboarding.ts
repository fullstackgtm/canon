import { ConvexError, v } from "convex/values";
import { internalMutation, internalQuery, type MutationCtx, type QueryCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { integrationEnabled, isSelfHost } from "./lib/integrationsAvailable";
import {
  buildOnboardingResultSnapshot,
  clampLeadCount,
  MAX_LEAD_COUNT,
  normalizeHandle,
  onboardingReplyStatusValidator,
  onboardingRunSourceValidator,
  onboardingRunStatusValidator,
  onboardingTriggerMetaValidator,
  parseXMention,
  PROGRAMMATIC_RATE_LIMITS,
  X_MAX_LEAD_COUNT,
  type OnboardingReplyStatus,
  type OnboardingRunSource,
  type OnboardingTriggerMeta,
} from "./lib/programmaticOnboarding";
import { rateLimitHit } from "./lib/rateLimit";
import { newToken, normalizeDomain, researchMissingProviderMessage, SESSION_CACHE_MS } from "./lib/researchPipeline";
import { appUrl } from "./lib/runtimeConfig";
import { buildStartingPlan } from "./lib/startingPlan";

async function consumeLimit(
  ctx: MutationCtx,
  key: string,
  rule: { limit: number; windowMs: number },
  now: number,
): Promise<boolean> {
  const existing = await ctx.db
    .query("researchRateLimits")
    .withIndex("by_key", (q) => q.eq("key", key))
    .first();
  const { allowed, next } = rateLimitHit(
    existing ? { windowStart: existing.windowStart, count: existing.count } : null,
    now,
    rule,
  );
  if (!allowed) return false;
  if (existing) await ctx.db.patch(existing._id, next);
  else await ctx.db.insert("researchRateLimits", { key, ...next });
  return true;
}

function buildShareUrl(sharePath: string): string | null {
  const origin = appUrl();
  return origin ? `${origin}${sharePath}` : null;
}

async function resolveSessionForSnapshot(
  ctx: QueryCtx | MutationCtx,
  session: Doc<"researchSessions">,
): Promise<Doc<"researchSessions">> {
  if (!session.briefSourceId) return session;
  const source = await ctx.db.get(session.briefSourceId);
  if (!source) return { ...session, briefStatus: "unavailable" };
  return { ...session, brief: source.brief, briefStatus: source.briefStatus ?? "unavailable" };
}

async function syncSingleRun(ctx: MutationCtx, run: Doc<"onboardingRuns">): Promise<void> {
  if (run.status === "failed") return;
  const rawSession = await ctx.db.get(run.sessionId);
  const now = Date.now();
  if (!rawSession) {
    await ctx.db.patch(run._id, {
      status: "failed",
      error: "Linked research session was not found.",
      updatedAt: now,
      completedAt: now,
    });
    return;
  }

  if (rawSession.status === "failed") {
    await ctx.db.patch(run._id, {
      status: "failed",
      error: rawSession.error ?? `Research failed for ${run.domain}.`,
      replyStatus: run.replyStatus === "pending" ? "none" : run.replyStatus,
      updatedAt: now,
      completedAt: now,
    });
    return;
  }

  if (rawSession.status !== "ready") return;

  const session = await resolveSessionForSnapshot(ctx, rawSession);
  const briefSettled = session.briefStatus === "ready" || session.briefStatus === "unavailable";
  const shareUrl = buildShareUrl(run.sharePath);
  const snapshot = buildOnboardingResultSnapshot({
    session,
    requestedLeadCount: run.requestedLeadCount,
    shareUrl,
    includeLinkInReply: run.triggerMeta?.includeLinkInReply ?? true,
  });

  if (run.waitForBrief && !briefSettled) {
    // Store the interim snapshot while buildBrief is still running; stay in `running`.
    await ctx.db.patch(run._id, { result: snapshot, updatedAt: now });
    return;
  }

  const transitionedToComplete = run.status !== "completed";
  await ctx.db.patch(run._id, {
    status: "completed",
    result: snapshot,
    error: undefined,
    updatedAt: now,
    completedAt: run.completedAt ?? now,
  });

  if (transitionedToComplete && run.replyStatus === "pending" && run.externalId?.startsWith("x:")) {
    await ctx.scheduler.runAfter(0, internal.programmaticOnboardingActions.deliverXReply, {
      runId: run._id,
    });
  }
}

export async function createOnboardingRun(
  ctx: MutationCtx,
  opts: {
    domain: string;
    accountId?: string;
    orgId?: Id<"organizations">;
    requestedByUserId?: Id<"users">;
    leadCount?: number;
    maxLeadCount?: number;
    forceRefresh?: boolean;
    waitForBrief?: boolean;
    source: OnboardingRunSource;
    externalId?: string;
    triggerMeta?: OnboardingTriggerMeta;
    replyStatus?: OnboardingReplyStatus;
    rateLimitKey?: string;
    rateLimitRule?: { limit: number; windowMs: number };
  },
): Promise<{
  runId: Id<"onboardingRuns">;
  sessionId: Id<"researchSessions">;
  sharePath: string;
  shareUrl: string | null;
  domain: string;
  status: "running" | "completed" | "failed";
  cached: boolean;
  deduplicated: boolean;
}> {
  const externalId = opts.externalId?.trim() || undefined;
  if (externalId) {
    const existing = await ctx.db
      .query("onboardingRuns")
      .withIndex("by_externalId", (q) => q.eq("externalId", externalId))
      .first();
    if (existing) {
      return {
        runId: existing._id,
        sessionId: existing.sessionId,
        sharePath: existing.sharePath,
        shareUrl: buildShareUrl(existing.sharePath),
        domain: existing.domain,
        status: existing.status,
        cached: existing.cachedSession,
        deduplicated: true,
      };
    }
  }

  let domain: string;
  try {
    domain = normalizeDomain(opts.domain);
  } catch (error) {
    throw new ConvexError(error instanceof Error ? error.message : "Invalid domain.");
  }

  const now = Date.now();
  if (opts.rateLimitKey && opts.rateLimitRule) {
    if (!(await consumeLimit(ctx, opts.rateLimitKey, opts.rateLimitRule, now))) {
      throw new ConvexError("Rate limit exceeded for programmatic onboarding.");
    }
  }

  const requestedLeadCount = clampLeadCount(opts.leadCount, opts.maxLeadCount ?? MAX_LEAD_COUNT);
  const forceRefresh = Boolean(opts.forceRefresh);
  const waitForBrief = opts.waitForBrief !== false;
  const replyStatus: OnboardingReplyStatus = opts.replyStatus ?? "none";

  let cached: Doc<"researchSessions"> | undefined;
  if (!forceRefresh) {
    const recent = await ctx.db
      .query("researchSessions")
      .withIndex("by_domain", (q) => q.eq("domain", domain).gte("createdAt", now - SESSION_CACHE_MS))
      .order("desc")
      .take(10);
    const reusable = recent.filter((s) => s.status === "ready" && s.icpSource !== "heuristic");
    cached = reusable.find((s) => !s.cachedFromToken) ?? reusable[0];
  }

  if (!cached && !integrationEnabled("openrouter")) {
    throw new ConvexError(researchMissingProviderMessage({ selfHost: isSelfHost() }));
  }

  const token = newToken(crypto.getRandomValues(new Uint8Array(16)));
  const sharePath = `/start/${token}`;

  let sessionId: Id<"researchSessions">;
  let briefSourceSessionId: Id<"researchSessions"> | undefined;

  if (cached) {
    briefSourceSessionId = cached.briefStatus === "pending" ? (cached.briefSourceId ?? cached._id) : undefined;
    sessionId = await ctx.db.insert("researchSessions", {
      token,
      domain,
      status: "ready",
      icp: cached.icp,
      icpSource: cached.icpSource,
      icpNote: cached.icpNote,
      filter: cached.filter,
      tamTotal: cached.tamTotal,
      segments: cached.segments,
      preview: cached.preview,
      tam: cached.tam,
      marketSegments: cached.marketSegments,
      companyFinding: cached.companyFinding,
      teamShape: cached.teamShape,
      completedCards: cached.completedCards,
      brief: cached.brief,
      briefStatus: cached.briefStatus,
      ...(briefSourceSessionId ? { briefSourceId: briefSourceSessionId } : {}),
      startingPlan: buildStartingPlan({
        team: cached.teamShape,
        company: cached.companyFinding,
        segmentId: cached.segments?.[0]?.id,
      }),
      events: [
        { at: now, kind: "cached", text: `Loaded recent research for ${domain}.` },
        ...(cached.events ?? []).filter((event) => event.kind !== "cached"),
      ].slice(0, 48),
      cachedFromToken: cached.token,
      createdAt: now,
      updatedAt: now,
    });
    await ctx.scheduler.runAfter(0, internal.recordActions.prepareSession, { sessionId });
    if (!cached.briefStatus) {
      await ctx.scheduler.runAfter(0, internal.researchSessionActions.buildBrief, { sessionId });
    }
  } else {
    sessionId = await ctx.db.insert("researchSessions", {
      token,
      domain,
      status: "deriving",
      events: [{ at: now, kind: "reading", text: `Reading ${domain}` }],
      createdAt: now,
      updatedAt: now,
    });
    await ctx.scheduler.runAfter(0, internal.researchSessionActions.run, { sessionId });
  }

  const runId = await ctx.db.insert("onboardingRuns", {
    domain,
    requestedLeadCount,
    forceRefresh,
    waitForBrief,
    status: "running",
    source: opts.source,
    ...(opts.accountId ? { accountId: opts.accountId } : {}),
    ...(opts.orgId ? { orgId: opts.orgId } : {}),
    ...(opts.requestedByUserId ? { requestedByUserId: opts.requestedByUserId } : {}),
    sessionId,
    ...(briefSourceSessionId ? { briefSourceSessionId } : {}),
    sharePath,
    cachedSession: Boolean(cached),
    ...(externalId ? { externalId } : {}),
    ...(opts.triggerMeta ? { triggerMeta: opts.triggerMeta } : {}),
    replyStatus,
    createdAt: now,
    updatedAt: now,
  });

  if (cached) {
    const inserted = await ctx.db.get(runId);
    if (inserted) await syncSingleRun(ctx, inserted);
  }

  const finalRun = await ctx.db.get(runId);
  return {
    runId,
    sessionId,
    sharePath,
    shareUrl: buildShareUrl(sharePath),
    domain,
    status: finalRun?.status ?? "running",
    cached: Boolean(cached),
    deduplicated: false,
  };
}

export const startRun = internalMutation({
  args: {
    domain: v.string(),
    leadCount: v.optional(v.number()),
    forceRefresh: v.optional(v.boolean()),
    waitForBrief: v.optional(v.boolean()),
    source: v.optional(onboardingRunSourceValidator),
    externalId: v.optional(v.string()),
    triggerMeta: v.optional(onboardingTriggerMetaValidator),
  },
  handler: async (ctx, args): Promise<StartOnboardingRunResult> => {
    const source = args.source ?? "internal";
    return createOnboardingRun(ctx, {
      domain: args.domain,
      leadCount: args.leadCount,
      forceRefresh: args.forceRefresh,
      waitForBrief: args.waitForBrief,
      source,
      externalId: args.externalId,
      triggerMeta: args.triggerMeta,
      replyStatus: "none",
      ...(source === "api"
        ? { rateLimitKey: "programmatic:api", rateLimitRule: PROGRAMMATIC_RATE_LIMITS.api }
        : {}),
    });
  },
});

export const ingestXMention = internalMutation({
  args: {
    tweetId: v.string(),
    text: v.string(),
    authorHandle: v.string(),
    authorId: v.optional(v.string()),
    source: v.optional(v.union(v.literal("x_mention"), v.literal("grokbot"))),
    replyMode: v.optional(v.union(v.literal("auto"), v.literal("external"))),
    includeLinkInReply: v.optional(v.boolean()),
    forceRefresh: v.optional(v.boolean()),
    waitForBrief: v.optional(v.boolean()),
    botHandle: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const tweetId = args.tweetId.trim();
    if (!tweetId || tweetId.length > 64) {
      return { accepted: false as const, reason: "invalid_tweet_id" };
    }
    const botHandle = normalizeHandle(args.botHandle || process.env.X_BOT_HANDLE || "canoncrm");
    const parsed = parseXMention({
      text: args.text,
      authorHandle: args.authorHandle,
      botHandle,
      requireBotMention: true,
    });
    if (!parsed.ok) {
      return { accepted: false as const, reason: parsed.reason };
    }

    const externalId = `x:${tweetId}`;
    const existing = await ctx.db
      .query("onboardingRuns")
      .withIndex("by_externalId", (q) => q.eq("externalId", externalId))
      .first();
    if (existing) {
      return {
        accepted: true as const,
        deduplicated: true,
        runId: existing._id,
        sessionId: existing.sessionId,
        domain: existing.domain,
        leadCount: existing.requestedLeadCount,
        sharePath: existing.sharePath,
        shareUrl: buildShareUrl(existing.sharePath),
        status: existing.status,
      };
    }

    const now = Date.now();
    const authorKey = normalizeHandle(args.authorHandle) || args.authorId?.trim() || "unknown";
    if (!(await consumeLimit(ctx, `x-author:${authorKey}`, PROGRAMMATIC_RATE_LIMITS.xAuthor, now))) {
      return { accepted: false as const, reason: "author_rate_limited" };
    }
    if (!(await consumeLimit(ctx, "x-bot:global", PROGRAMMATIC_RATE_LIMITS.xGlobal, now))) {
      return { accepted: false as const, reason: "global_rate_limited" };
    }

    const includeLinkInReply =
      args.includeLinkInReply !== undefined
        ? args.includeLinkInReply
        : process.env.X_BOT_INCLUDE_LINK !== "false";

    const created = await createOnboardingRun(ctx, {
      domain: parsed.domain,
      leadCount: parsed.leadCount,
      maxLeadCount: X_MAX_LEAD_COUNT,
      forceRefresh: args.forceRefresh,
      waitForBrief: args.waitForBrief,
      source: args.source ?? "x_mention",
      externalId,
      replyStatus: args.replyMode === "external" ? "draft" : "pending",
      triggerMeta: {
        authorHandle: normalizeHandle(args.authorHandle) || undefined,
        ...(args.authorId?.trim() ? { authorId: args.authorId.trim() } : {}),
        promptText: args.text.trim().slice(0, 500),
        intent: parsed.intent,
        includeLinkInReply,
      },
    });

    return {
      accepted: true as const,
      deduplicated: created.deduplicated,
      runId: created.runId,
      sessionId: created.sessionId,
      domain: created.domain,
      leadCount: parsed.leadCount,
      sharePath: created.sharePath,
      shareUrl: created.shareUrl,
      status: created.status,
    };
  },
});

export const syncFromSession = internalMutation({
  args: { sessionId: v.id("researchSessions") },
  handler: async (ctx, args) => {
    const direct = await ctx.db
      .query("onboardingRuns")
      .withIndex("by_sessionId", (q) => q.eq("sessionId", args.sessionId))
      .take(25);
    const viaBriefSource = await ctx.db
      .query("onboardingRuns")
      .withIndex("by_briefSourceSessionId", (q) => q.eq("briefSourceSessionId", args.sessionId))
      .take(25);

    const seen = new Set<string>();
    const runs: Doc<"onboardingRuns">[] = [];
    for (const run of [...direct, ...viaBriefSource]) {
      if (seen.has(run._id)) continue;
      seen.add(run._id);
      runs.push(run);
    }

    for (const run of runs) {
      await syncSingleRun(ctx, run);
    }
    return { synced: runs.length };
  },
});

export type OnboardingRunView = {
  runId: Id<"onboardingRuns">;
  domain: string;
  requestedLeadCount: number;
  forceRefresh: boolean;
  waitForBrief: boolean;
  status: "running" | "completed" | "failed";
  source: OnboardingRunSource;
  sessionId: Id<"researchSessions">;
  sharePath: string;
  shareUrl: string | null;
  cachedSession: boolean;
  externalId: string | null;
  triggerMeta: OnboardingTriggerMeta | null;
  pipelineStage: Doc<"researchSessions">["status"] | null;
  briefStatus: "pending" | "ready" | "unavailable" | null;
  result: NonNullable<Doc<"onboardingRuns">["result"]> | null;
  error: string | null;
  replyStatus: OnboardingReplyStatus;
  replyTweetId: string | null;
  replyError: string | null;
  repliedAt: number | null;
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
};

export type StartOnboardingRunResult = {
  runId: Id<"onboardingRuns">;
  sessionId: Id<"researchSessions">;
  sharePath: string;
  shareUrl: string | null;
  domain: string;
  status: "running" | "completed" | "failed";
  cached: boolean;
  deduplicated: boolean;
};

async function formatRunView(ctx: QueryCtx, run: Doc<"onboardingRuns">): Promise<OnboardingRunView> {
  const session = await ctx.db.get(run.sessionId);
  const resolved = session ? await resolveSessionForSnapshot(ctx, session) : null;
  return {
    runId: run._id,
    domain: run.domain,
    requestedLeadCount: run.requestedLeadCount,
    forceRefresh: run.forceRefresh,
    waitForBrief: run.waitForBrief,
    status: run.status,
    source: run.source,
    sessionId: run.sessionId,
    sharePath: run.sharePath,
    shareUrl: buildShareUrl(run.sharePath),
    cachedSession: run.cachedSession,
    externalId: run.externalId ?? null,
    triggerMeta: run.triggerMeta ?? null,
    pipelineStage: resolved?.status ?? null,
    briefStatus: resolved?.briefStatus ?? run.result?.briefStatus ?? null,
    result: run.result ?? null,
    error: run.error ?? null,
    replyStatus: run.replyStatus,
    replyTweetId: run.replyTweetId ?? null,
    replyError: run.replyError ?? null,
    repliedAt: run.repliedAt ?? null,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    completedAt: run.completedAt ?? null,
  };
}

export const getRun = internalQuery({
  args: { runId: v.id("onboardingRuns") },
  handler: async (ctx, args): Promise<OnboardingRunView | null> => {
    const run = await ctx.db.get(args.runId);
    return run ? formatRunView(ctx, run) : null;
  },
});

export const getRunByExternalId = internalQuery({
  args: { externalId: v.string() },
  handler: async (ctx, args): Promise<OnboardingRunView | null> => {
    const run = await ctx.db
      .query("onboardingRuns")
      .withIndex("by_externalId", (q) => q.eq("externalId", args.externalId.trim()))
      .first();
    return run ? formatRunView(ctx, run) : null;
  },
});

export const listRuns = internalQuery({
  args: {
    domain: v.optional(v.string()),
    source: v.optional(onboardingRunSourceValidator),
    status: v.optional(onboardingRunStatusValidator),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<OnboardingRunView[]> => {
    const limit = Math.min(Math.max(Math.trunc(args.limit ?? 20), 1), 50);
    let rows: Doc<"onboardingRuns">[];
    if (args.domain) {
      let normalized: string;
      try {
        normalized = normalizeDomain(args.domain);
      } catch {
        return [];
      }
      rows = await ctx.db
        .query("onboardingRuns")
        .withIndex("by_domain_and_createdAt", (q) => q.eq("domain", normalized))
        .order("desc")
        .take(limit);
    } else if (args.source) {
      rows = await ctx.db
        .query("onboardingRuns")
        .withIndex("by_source_and_createdAt", (q) => q.eq("source", args.source!))
        .order("desc")
        .take(limit);
    } else if (args.status) {
      rows = await ctx.db
        .query("onboardingRuns")
        .withIndex("by_status_and_createdAt", (q) => q.eq("status", args.status!))
        .order("desc")
        .take(limit);
    } else {
      rows = await ctx.db.query("onboardingRuns").order("desc").take(limit);
    }
    return Promise.all(rows.map((run) => formatRunView(ctx, run)));
  },
});

export const markReplyOutcome = internalMutation({
  args: {
    runId: v.id("onboardingRuns"),
    replyStatus: onboardingReplyStatusValidator,
    replyTweetId: v.optional(v.string()),
    replyError: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const run = await ctx.db.get(args.runId);
    if (!run) throw new ConvexError("Onboarding run not found.");
    const now = Date.now();
    await ctx.db.patch(args.runId, {
      replyStatus: args.replyStatus,
      ...(args.replyTweetId !== undefined ? { replyTweetId: args.replyTweetId } : {}),
      ...(args.replyError !== undefined ? { replyError: args.replyError.slice(0, 500) } : {}),
      ...(args.replyStatus === "sent" ? { repliedAt: now, replyError: undefined } : {}),
      updatedAt: now,
    });
    return { ok: true };
  },
});

const BOT_STATE_KEY = "default";

export const getBotState = internalQuery({
  args: {},
  handler: async (ctx) => {
    return ctx.db
      .query("xMentionBotState")
      .withIndex("by_key", (q) => q.eq("key", BOT_STATE_KEY))
      .first();
  },
});

export const saveBotState = internalMutation({
  args: {
    lastMentionId: v.optional(v.string()),
    lastPolledAt: v.number(),
    lastError: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("xMentionBotState")
      .withIndex("by_key", (q) => q.eq("key", BOT_STATE_KEY))
      .first();
    const patch = {
      ...(args.lastMentionId !== undefined ? { lastMentionId: args.lastMentionId } : {}),
      lastPolledAt: args.lastPolledAt,
      lastError: args.lastError?.slice(0, 500),
      updatedAt: args.lastPolledAt,
    };
    if (existing) await ctx.db.patch(existing._id, patch);
    else await ctx.db.insert("xMentionBotState", { key: BOT_STATE_KEY, ...patch });
    return null;
  },
});
