/**
 * One recorded call into Canon, from where its transcript is in hand: stored, logged as a meeting on who it was with,
 * and read for what it changes and suggests (convex/callFactActions.ts). A Granola note and a call someone brings in
 * both come through here.
 */
import type { FunctionArgs } from "convex/server";
import type { ActionCtx } from "../../_generated/server";
import { internal } from "../../_generated/api";
import type { Id } from "../../_generated/dataModel";

type Recording = FunctionArgs<typeof internal.callIntelligence.importProviderTranscript>;
type Meeting = Omit<FunctionArgs<typeof internal.granola.logMeeting>, "orgId" | "userId" | "callId">;
export type Logged = { status: "logged" | "updated" | "skipped"; dealId: Id<"deals"> | null; reason?: string; save?: { shard: number; seq: number } };

/** `meeting` is asked for once the call is stored, and answers null for a call that is logged on nobody. */
export async function importCall(ctx: ActionCtx, a: {
  recording: Recording; writer: Id<"users"> | null; meeting: () => Promise<Meeting | null>;
}): Promise<{ callId: Id<"callRecordings">; insights: number; logged: Logged | null }> {
  const { orgId } = a.recording;
  const { callId } = await ctx.runMutation(internal.callIntelligence.importProviderTranscript, a.recording);
  const meeting = a.writer ? await a.meeting() : null;
  const logged: Logged | null = a.writer && meeting ? await ctx.runMutation(internal.granola.logMeeting, { orgId, userId: a.writer, callId, ...meeting }) : null;
  const analysis: { insights: number } = await ctx.runMutation(internal.callIntelligence.analyzeImportedCall, { orgId, callId, ...(a.writer ? { userId: a.writer } : {}) });
  // What the meeting changed (recent meetings) and what it suggests adding (lib/calls/suggestions.ts).
  if (a.writer) await ctx.scheduler.runAfter(0, internal.callFactActions.propose, { orgId, callId, userId: a.writer });
  return { callId, insights: analysis.insights, logged };
}
