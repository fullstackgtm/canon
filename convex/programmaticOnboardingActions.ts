import { v } from "convex/values";
import { internalAction, type ActionCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import type { OnboardingRunView, StartOnboardingRunResult } from "./programmaticOnboarding";
import { onboardingRunSourceValidator, onboardingTriggerMetaValidator } from "./lib/programmaticOnboarding";
import { fetchRecentMentions, postXReply, resolveXReplyAuth } from "./lib/xClient";

const DEFAULT_WAIT_TIMEOUT_MS = 60_000;
const MIN_WAIT_TIMEOUT_MS = 5_000;
const MAX_WAIT_TIMEOUT_MS = 90_000;
const POLL_INTERVAL_MS = 1_500;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitForRunCompletion(
  ctx: ActionCtx,
  runId: Id<"onboardingRuns">,
  timeoutMs = DEFAULT_WAIT_TIMEOUT_MS,
): Promise<{ run: OnboardingRunView | null; timedOut: boolean }> {
  const clamped = Math.min(Math.max(Math.trunc(timeoutMs), MIN_WAIT_TIMEOUT_MS), MAX_WAIT_TIMEOUT_MS);
  const deadline = Date.now() + clamped;
  while (true) {
    const run: OnboardingRunView | null = await ctx.runQuery(internal.programmaticOnboarding.getRun, { runId });
    if (!run || run.status === "completed" || run.status === "failed") {
      return { run, timedOut: false };
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return { run, timedOut: true };
    }
    await sleep(Math.min(POLL_INTERVAL_MS, remaining));
  }
}

/**
 * Starts the full onboarding pipeline for a domain without browser interaction
 * and optionally waits for research + brief completion before returning the
 * stored run snapshot.
 */
export const runAndWait = internalAction({
  args: {
    domain: v.string(),
    leadCount: v.optional(v.number()),
    forceRefresh: v.optional(v.boolean()),
    waitForBrief: v.optional(v.boolean()),
    source: v.optional(onboardingRunSourceValidator),
    externalId: v.optional(v.string()),
    triggerMeta: v.optional(onboardingTriggerMetaValidator),
    timeoutMs: v.optional(v.number()),
  },
  handler: async (
    ctx,
    args,
  ): Promise<{ started: StartOnboardingRunResult; run: OnboardingRunView | null; timedOut: boolean }> => {
    const started: StartOnboardingRunResult = await ctx.runMutation(internal.programmaticOnboarding.startRun, {
      domain: args.domain,
      leadCount: args.leadCount,
      forceRefresh: args.forceRefresh,
      waitForBrief: args.waitForBrief,
      source: args.source ?? "internal",
      externalId: args.externalId,
      triggerMeta: args.triggerMeta,
    });
    const { run, timedOut } = await waitForRunCompletion(ctx, started.runId, args.timeoutMs);
    return { started, run, timedOut };
  },
});

export type DeliverXReplyResult = {
  delivered: boolean;
  alreadySent?: boolean;
  replyTweetId?: string | null;
  reason?: string;
  error?: string;
};

/**
 * Posts the formatted X reply for a completed X-mention onboarding run when
 * `X_BOT_REPLY_MODE=auto` and X write credentials are configured. Otherwise
 * leaves the formatted reply stored with `replyStatus: "draft"` so an operator
 * or external agent (such as Grok Bot) can publish it and record the outcome.
 */
export const deliverXReply = internalAction({
  args: { runId: v.id("onboardingRuns") },
  handler: async (ctx, args): Promise<DeliverXReplyResult> => {
    const run: OnboardingRunView | null = await ctx.runQuery(internal.programmaticOnboarding.getRun, {
      runId: args.runId,
    });
    if (!run || run.status !== "completed" || !run.result) return { delivered: false, reason: "run_not_ready" };
    if (run.replyStatus === "sent") return { delivered: true, alreadySent: true, replyTweetId: run.replyTweetId };
    if (!run.externalId?.startsWith("x:")) return { delivered: false, reason: "not_an_x_mention" };
    if (run.result.leads.length === 0) {
      await ctx.runMutation(internal.programmaticOnboarding.markReplyOutcome, {
        runId: args.runId,
        replyStatus: "draft",
        replyError: "No matching leads found; held as draft instead of posting an empty reply.",
      });
      return { delivered: false, reason: "no_leads" };
    }

    const inReplyToTweetId = run.externalId.slice(2);
    const autoReplyEnabled = process.env.X_BOT_REPLY_MODE?.trim().toLowerCase() === "auto";
    const auth = resolveXReplyAuth(process.env);

    if (!autoReplyEnabled || !auth) {
      await ctx.runMutation(internal.programmaticOnboarding.markReplyOutcome, {
        runId: args.runId,
        replyStatus: "draft",
        replyError: !autoReplyEnabled
          ? "Auto-reply is disabled (set X_BOT_REPLY_MODE=auto to post automatically)."
          : "X reply credentials are not configured.",
      });
      return { delivered: false, reason: !autoReplyEnabled ? "draft_mode" : "credentials_missing" };
    }

    try {
      const posted = await postXReply({
        text: run.result.replyText,
        inReplyToTweetId,
        auth,
      });
      await ctx.runMutation(internal.programmaticOnboarding.markReplyOutcome, {
        runId: args.runId,
        replyStatus: "sent",
        replyTweetId: posted.tweetId,
      });
      return { delivered: true, replyTweetId: posted.tweetId };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await ctx.runMutation(internal.programmaticOnboarding.markReplyOutcome, {
        runId: args.runId,
        replyStatus: "failed",
        replyError: message,
      });
      return { delivered: false, reason: "post_failed", error: message };
    }
  },
});

export type PollXMentionsResult = {
  configured: boolean;
  processed?: number;
  fetched?: number;
  accepted?: number;
  error?: string;
};

/**
 * Polls X API v2 `GET /2/users/{id}/mentions` on a cron schedule and ingests
 * any new mentions into programmatic onboarding. No-ops cleanly when
 * `X_BOT_USER_ID` or `X_BOT_BEARER_TOKEN` is unset.
 */
export const pollXMentions = internalAction({
  args: {},
  handler: async (ctx): Promise<PollXMentionsResult> => {
    const userId = process.env.X_BOT_USER_ID?.trim();
    const bearerToken = process.env.X_BOT_BEARER_TOKEN?.trim();
    if (!userId || !bearerToken) return { configured: false, processed: 0 };

    const now = Date.now();
    const state = await ctx.runQuery(internal.programmaticOnboarding.getBotState, {});
    try {
      const { mentions, newestId } = await fetchRecentMentions({
        userId,
        bearerToken,
        sinceId: state?.lastMentionId,
      });
      let accepted = 0;
      // Process oldest-first so runs are created in chronological order.
      for (const mention of [...mentions].reverse()) {
        const outcome = await ctx.runMutation(internal.programmaticOnboarding.ingestXMention, {
          tweetId: mention.tweetId,
          text: mention.text,
          authorHandle: mention.authorHandle,
          authorId: mention.authorId,
          source: "x_mention",
          replyMode: "auto",
        });
        if (outcome.accepted) accepted += 1;
      }
      await ctx.runMutation(internal.programmaticOnboarding.saveBotState, {
        lastMentionId: newestId ?? state?.lastMentionId,
        lastPolledAt: now,
        lastError: undefined,
      });
      return { configured: true, fetched: mentions.length, accepted };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await ctx.runMutation(internal.programmaticOnboarding.saveBotState, {
        lastMentionId: state?.lastMentionId,
        lastPolledAt: now,
        lastError: message,
      });
      return { configured: true, error: message };
    }
  },
});
