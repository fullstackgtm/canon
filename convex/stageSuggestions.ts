/**
 * A conversation says its deal is won or lost (lib/conversations/facts.ts groundedOutcome: the other company's own
 * words, quoted). Canon never moves the stage itself: it suggests the deal's pipeline's closed stage, as a
 * callSuggestions row of kind `stage` on the deal's stream, shown on the deal page and in "From your conversations".
 * Accepting it is the person's own deal edit (objects.ts saveDealAsCaller), so the stage sets probability, forecast
 * category, closed and won together, and the change syncs and wakes stage agents like any other edit. A deal that
 * closed or moved to that stage meanwhile drops the suggestion.
 *
 * The stage is a protected field (lib/canon/gate.ts): a conversation could not propose it through the fact gate, and
 * an auto-accept rule could not apply it. That stays so.
 */
import { ConvexError, v } from "convex/values";
import { internalMutation, mutation, type QueryCtx } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import { requireUser } from "./lib";
import { requireWriteAccess, roleIn, sightJudge } from "./permissions";
import type { Access } from "./lib/access";
import { can, refusal } from "./lib/capabilities";
import { isLatestInboundQuote } from "./lib/conversations/store";
import { orgPipelines } from "./pipelines";
import { stageOf, type Pipeline, type PipelineStage } from "./lib/pipelines";
import { dealOfStream } from "./dealCommittee";
import { canDecide } from "./callSuggestions";
import { conversationClosed } from "./conversations";
import { requireWritable, saveDealAsCaller } from "./objects";

const EVIDENCE_MAX = 600;

/** The closed stage an outcome moves this deal to: its pipeline's first active one for that outcome. */
export function closedStageFor(pipelines: readonly Pipeline[], stage: string | null, outcome: "won" | "lost"): PipelineStage | null {
  const pipeline = (stage ? stageOf(pipelines, stage)?.pipeline : null) ?? pipelines.find((p) => p.isDefault) ?? null;
  const category = outcome === "won" ? "closed_won" : "closed_lost";
  return pipeline?.stages.find((s) => s.active && s.forecastCategory === category) ?? null;
}

async function streamOf(ctx: QueryCtx, deal: Doc<"deals">): Promise<string | null> {
  const entity = await ctx.db.query("canonEntities").withIndex("by_orgId_projectionId", (q) => q.eq("orgId", deal.orgId).eq("projectionId", deal._id)).first();
  return entity?._id ?? null;
}

/** Suggest the closed stage a conversation named, unless the deal is closed, already there, or has one pending. */
export const record = internalMutation({
  args: {
    orgId: v.id("organizations"), userId: v.id("users"), conversationId: v.id("conversations"),
    channel: v.union(v.literal("email"), v.literal("linkedin")),
    dealId: v.id("deals"), outcome: v.union(v.literal("won"), v.literal("lost")), evidence: v.string(),
  },
  handler: async (ctx, args): Promise<number> => {
    if (await conversationClosed(ctx, args.conversationId)) return 0;
    const deal = await ctx.db.get(args.dealId);
    if (!deal || deal.orgId !== args.orgId || deal.isClosed || deal.archivedAt !== undefined) return 0;
    const target = closedStageFor(await orgPipelines(ctx, args.orgId), deal.stage ?? null, args.outcome);
    if (!target || target.value === deal.stage) return 0;
    const streamId = await streamOf(ctx, deal);
    if (!streamId) return 0;
    const pending = await ctx.db.query("callSuggestions")
      .withIndex("by_orgId_and_dealId_and_status", (q) => q.eq("orgId", args.orgId).eq("dealId", streamId).eq("status", "pending")).take(50);
    if (pending.some((s) => s.kind === "stage")) return 0;
    // One per deal, conversation and stage: a dismissal sticks for that thread, and a later thread may ask again.
    const key = `stage:${streamId}:${args.conversationId}:${target.value}`;
    const seen = await ctx.db.query("callSuggestions").withIndex("by_orgId_and_kind_and_key", (q) => q.eq("orgId", args.orgId).eq("kind", "stage").eq("key", key)).first();
    if (seen) return 0;
    await ctx.db.insert("callSuggestions", {
      orgId: args.orgId, conversationId: args.conversationId, userId: args.userId, kind: "stage", key, dealId: streamId, via: args.channel,
      values: { stage: target.value, name: target.label }, evidence: args.evidence.slice(0, EVIDENCE_MAX), status: "pending", createdAt: Date.now(),
    });
    return 1;
  },
});

async function currentEvidence(ctx: QueryCtx, access: Access, suggestion: Doc<"callSuggestions">): Promise<boolean> {
  const { conversationId, orgId, userId, via, evidence } = suggestion;
  const thread = conversationId ? await ctx.db.get(conversationId) : null;
  if (!thread || thread.orgId !== orgId || thread.ownerUserId !== userId || thread.channel !== via) return false;
  if (!await roleIn(ctx, { _id: userId }, orgId)) return false;
  if (userId !== access.userId) {
    const judge = sightJudge(ctx, [access]);
    if (!thread.contactIds.some((id) => judge.record("contact", id))) {
      throw new ConvexError("You can't verify this conversation here. Review the deal and edit its stage manually.");
    }
  }
  const quote = evidence && evidence.length < EVIDENCE_MAX ? evidence : "";
  return isLatestInboundQuote(ctx, access, thread, quote, suggestion._creationTime);
}

/** Move the deal to the suggested stage, as the caller's own edit. */
export const accept = mutation({
  args: { id: v.id("callSuggestions") },
  handler: async (ctx, args): Promise<{ moved: true; stage: string; dealId: string; version: number } | { moved: false; reason: string }> => {
    const user = await requireUser(ctx);
    const access = await requireWriteAccess(ctx, user);
    const s = await ctx.db.get(args.id);
    if (!s || s.kind !== "stage" || !s.dealId || !s.values.stage || !await canDecide(ctx, user, access, s)) throw new ConvexError("This suggestion is gone or already handled");
    if (!can(user, "deals.write")) throw new ConvexError(refusal("deals.write"));
    const streamId = s.dealId as Id<"canonEntities">;
    const values = { stage: s.values.stage };
    await requireWritable(ctx, user, access, "deal", "edit", streamId, values);
    const deal = await dealOfStream(ctx, user.orgId, s.dealId);
    const now = Date.now();
    if (!deal || deal.archivedAt !== undefined || deal.isClosed || deal.stage === s.values.stage) {
      await ctx.db.patch(s._id, { status: "dismissed", decidedAt: now });
      return { moved: false, reason: "This deal is archived, closed or already at that stage." };
    }
    if (!await currentEvidence(ctx, access, s)) {
      await ctx.db.patch(s._id, { status: "dismissed", decidedAt: now });
      return { moved: false, reason: "This suggestion may be out of date. Review the conversation and edit the deal stage manually." };
    }
    const result = await saveDealAsCaller(ctx, user, streamId, values, undefined, undefined, undefined, undefined, true);
    if (result.status !== "applied" && result.status !== "unchanged") {
      throw new ConvexError(result.status === "invalid" ? result.errors.map((e) => e.message).join("; ") : "The deal changed meanwhile; try again");
    }
    await ctx.db.patch(s._id, { status: "created", recordId: s.dealId, decidedAt: now });
    return { moved: true, stage: s.values.name ?? s.values.stage, dealId: s.dealId, version: result.version };
  },
});
