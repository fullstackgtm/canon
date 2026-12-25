/**
 * One meeting that reaches Canon more than once ends as one meeting (docs/calendar-meetings.md): a Granola note of a
 * meeting the calendar logged updates that meeting (`calendarMeetingFor`, convex/granola.ts logMeeting), and a
 * calendar event of a meeting a Granola note logged links to it (`granolaMeetingFor`, convex/calendarEvents.ts).
 * One a person planned in Canon has a link of its own from the start (`linkPlanned`), under the UID its calendar file
 * carries, so whichever of the two comes later finds it. All match the same owner, a scheduled start within MERGE_WINDOW_MS, and at least one Canon person on both.
 */
import type { Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { MERGE_WINDOW_MS } from "./events.ts";
import { isPlannedUid, plannedUid } from "./uid.ts";

const CANDIDATES_MAX = 20;
/** How far a note's recorded start (its call's date) can be from the calendar's: a recording started late, or early. */
const RECORDED_SLACK_MS = 6 * 3_600_000;
const overlaps = (a: readonly string[], b: readonly string[]) => a.some((x) => b.includes(x));

/** A person planned this meeting: let its Granola note or calendar event find it. `instanceStart` is the start its calendar last had. */
export async function linkPlanned(ctx: MutationCtx, orgId: Id<"organizations">, ownerUserId: Id<"users">, meetingStreamId: string, startAt: number, contactIds: string[]): Promise<void> {
  await ctx.db.insert("calendarEventLinks", { orgId, ownerUserId, icalUid: plannedUid(meetingStreamId), instanceStart: startAt, meetingStreamId, startAt, contactIds, updatedAt: Date.now() });
}

/** Keep a planned meeting's link true to it: moved with its start, and gone with the meeting. */
export async function syncPlanned(ctx: MutationCtx, orgId: Id<"organizations">, meetingStreamId: string, change: { deleted: boolean; startAt?: unknown }): Promise<void> {
  if (!change.deleted && typeof change.startAt !== "number") return;
  const links = await ctx.db.query("calendarEventLinks").withIndex("by_meetingStreamId", (q) => q.eq("meetingStreamId", meetingStreamId)).take(CANDIDATES_MAX);
  for (const link of links) {
    if (link.orgId !== orgId || !isPlannedUid(link.icalUid)) continue;
    if (change.deleted) await ctx.db.delete(link._id);
    else await ctx.db.patch(link._id, { startAt: change.startAt as number });
  }
}

/** The meeting stream of `userId`'s calendar event, or with `planned` only a meeting they planned in Canon, starting near `startAt` with one of `contactIds`, or null. */
export async function calendarMeetingFor(ctx: QueryCtx, orgId: Id<"organizations">, userId: Id<"users">, startAt: number, contactIds: readonly string[], planned = false): Promise<string | null> {
  const links = await ctx.db.query("calendarEventLinks")
    .withIndex("by_orgId_ownerUserId_startAt", (q) => q.eq("orgId", orgId).eq("ownerUserId", userId).gte("startAt", startAt - MERGE_WINDOW_MS).lte("startAt", startAt + MERGE_WINDOW_MS))
    .take(CANDIDATES_MAX);
  // The one planned last: an earlier plan for the same time may have been called off.
  return links.filter((l) => (!planned || isPlannedUid(l.icalUid)) && overlaps(l.contactIds, contactIds)).sort((a, b) => b.updatedAt - a.updatedAt)[0]?.meetingStreamId ?? null;
}

/**
 * The meeting stream a Granola note of `userId`'s logged for a meeting scheduled near `startAt`, with one of
 * `contactIds`, or null. The call's date is when recording began; the scheduled start it kept is what matches.
 */
export async function granolaMeetingFor(ctx: QueryCtx, orgId: Id<"organizations">, userId: Id<"users">, startAt: number, contactIds: readonly string[]): Promise<string | null> {
  const iso = (t: number) => new Date(t).toISOString();
  const calls = await ctx.db.query("callRecordings")
    .withIndex("by_orgId_provider_callDate", (q) => q.eq("orgId", orgId).eq("provider", "granola").gte("callDate", iso(startAt - RECORDED_SLACK_MS)).lte("callDate", iso(startAt + RECORDED_SLACK_MS)))
    .take(CANDIDATES_MAX * 5);
  for (const call of calls) {
    const m = (call.sourceMetadata ?? {}) as { meetingStreamId?: unknown; contactIds?: unknown; scheduledStartAt?: unknown };
    const people = Array.isArray(m.contactIds) ? m.contactIds.filter((x): x is string => typeof x === "string") : [];
    const scheduled = typeof m.scheduledStartAt === "number" ? m.scheduledStartAt : call.callDate ? Date.parse(call.callDate) : NaN;
    if (call.ownerId === userId && typeof m.meetingStreamId === "string" && Math.abs(scheduled - startAt) <= MERGE_WINDOW_MS && overlaps(people, contactIds)) return m.meetingStreamId;
  }
  return null;
}
