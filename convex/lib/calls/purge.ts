/**
 * Deleting a recorded call (a Granola disconnect, or a call someone brought in and takes out again): its transcript,
 * insights and suggestions, and the meeting it logged. Companies, people and deals stay, and so do values already
 * accepted onto them.
 */
import type { Doc } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import { convexLedgerStore, mirrorDecidedFacts } from "../../canon";
import { settlePlan } from "../../canonGate";
import { recordVisibleTo, saveAsCaller } from "../../objects";
import { decideFacts } from "../canon/ledger";
import { accessFor } from "../../permissions";
import { may } from "../access";
import { isBroughtIn } from "./broughtIn";

/** Delete `call` as `user`. `done` is false when it has more than `segmentsMax` transcript lines: that many went, and the rest is for the next step. `save`: the meeting's deletion. */
export async function purgeCall(ctx: MutationCtx, call: Doc<"callRecordings">, user: Doc<"users"> | null, segmentsMax: number): Promise<{ done: boolean; save?: { shard: number; seq: number } }> {
  const segments = await ctx.db.query("callTranscriptSegments").withIndex("by_callId", (q) => q.eq("callId", call._id)).take(segmentsMax);
  for (const s of segments) await ctx.db.delete(s._id);
  if (segments.length === segmentsMax) return { done: false };
  for (const i of await ctx.db.query("callInsights").withIndex("by_callId", (q) => q.eq("callId", call._id)).take(500)) await ctx.db.delete(i._id);
  for (const s of await ctx.db.query("callSuggestions").withIndex("by_callId", (q) => q.eq("callId", call._id)).take(200)) await ctx.db.delete(s._id);
  const metadata = (call.sourceMetadata ?? {}) as Record<string, unknown>;
  // Field updates it proposed and nobody decided yet are rejected, as the person deleting it; accepted values stay.
  const plan = (metadata.callFacts as { patchPlanId?: string } | undefined)?.patchPlanId;
  const planId = plan ? ctx.db.normalizeId("patchPlans", plan) : null;
  if (planId && user) {
    const pending = (await ctx.db.query("facts").withIndex("by_patchPlanId", (q) => q.eq("patchPlanId", planId)).take(500)).filter((f) => f.status === "proposed");
    if (pending.length) {
      const at = Date.now();
      const decider = { kind: "user" as const, userId: user._id };
      const out = await decideFacts(convexLedgerStore(ctx), { orgId: call.orgId, decisions: pending.map((f) => ({ factId: f._id, status: "rejected" as const })), decider, at });
      await mirrorDecidedFacts(ctx, out.decided, decider, at);
      await settlePlan(ctx, planId, user._id, at);
    }
  }
  const meeting = metadata.meetingStreamId;
  let save: { shard: number; seq: number } | undefined;
  if (typeof meeting === "string" && user) {
    // Best-effort: a meeting someone already deleted, or one this person may not delete, is left as it is.
    const goes = !isBroughtIn(call) || (await mayDelete(ctx, user, meeting) && !await standsWithout(ctx, call, meeting));
    const gone = goes ? await saveAsCaller(ctx, user, "meeting", { op: "delete", streamId: meeting }).catch(() => undefined) : undefined;
    if (gone && "seq" in gone) save = { shard: gone.shard, seq: gone.seq };
  }
  await ctx.db.delete(call._id);
  return { done: true, ...(save ? { save } : {}) };
}

/** Whether `user` may delete this meeting: their role may, and they see it. */
async function mayDelete(ctx: MutationCtx, user: Doc<"users">, meeting: string): Promise<boolean> {
  const [access, streamId] = [await accessFor(ctx, user), ctx.db.normalizeId("canonEntities", meeting)];
  return may(access, "meeting", "delete") && streamId !== null && await recordVisibleTo(ctx, access, user.orgId, streamId);
}

/** Whether a brought-in call's meeting is there without it: it was before the call came, or the calendar or another recording is on it too. */
async function standsWithout(ctx: MutationCtx, call: Doc<"callRecordings">, meeting: string): Promise<boolean> {
  if ((call.sourceMetadata as { joinedMeeting?: unknown }).joinedMeeting === true) return true;
  if (await ctx.db.query("calendarEventLinks").withIndex("by_meetingStreamId", (q) => q.eq("meetingStreamId", meeting)).first()) return true;
  const calls = await ctx.db.query("callRecordings").withIndex("by_orgId_meetingStreamId", (q) => q.eq("orgId", call.orgId).eq("meetingStreamId", meeting)).take(2);
  return calls.some((c) => c._id !== call._id);
}
