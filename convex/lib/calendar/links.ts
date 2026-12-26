/**
 * One meeting that reaches Canon more than once ends as one meeting (docs/calendar-meetings.md): a Granola note of a
 * meeting the calendar logged updates that meeting (`calendarMeetingFor`, convex/granola.ts logMeeting), and a
 * calendar event of a meeting a Granola note, or a transcript someone brought in, logged links to it (`recordedMeetingFor`, convex/calendarEvents.ts).
 * One a person planned in Canon has a link of its own from the start (`linkPlanned`), under the UID its calendar file
 * carries, so whichever of the two comes later finds it. All match the same owner, a scheduled start within MERGE_WINDOW_MS, and at least one Canon person on both.
 */
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { MERGE_WINDOW_MS } from "./events.ts";
import { isPlannedUid, plannedUid } from "./uid.ts";

const CANDIDATES_MAX = 20;
/** How far a note's recorded start (its call's date) can be from the calendar's: a recording started late, or early. */
const RECORDED_SLACK_MS = 6 * 3_600_000;
const DAY_MS = 24 * 3_600_000;
const overlaps = (a: readonly string[], b: readonly string[]) => a.some((x) => b.includes(x));

/** A person planned this meeting: let its Granola note or calendar event find it. `instanceStart` is the start its calendar last had. */
export async function linkPlanned(ctx: MutationCtx, orgId: Id<"organizations">, ownerUserId: Id<"users">, meetingStreamId: string, startAt: number, contactIds: string[]): Promise<void> {
  await ctx.db.insert("calendarEventLinks", { orgId, ownerUserId, icalUid: plannedUid(meetingStreamId), instanceStart: startAt, meetingStreamId, startAt, contactIds, updatedAt: Date.now() });
}

/** Keep a planned meeting's link true to it: moved with its start, naming who it turned out to be with, and gone with the meeting. */
export async function syncPlanned(ctx: MutationCtx, orgId: Id<"organizations">, meetingStreamId: string, change: { deleted: boolean; startAt?: unknown; /** The person someone just named. `plan`: whose meeting it is and when, while it is ahead. */ named?: { contactId: string; plan: { ownerUserId: Id<"users">; startAt: number } | null } }): Promise<void> {
  const { named } = change;
  if (!change.deleted && typeof change.startAt !== "number" && !named) return;
  const links = await ctx.db.query("calendarEventLinks").withIndex("by_meetingStreamId", (q) => q.eq("meetingStreamId", meetingStreamId)).take(CANDIDATES_MAX);
  for (const link of links) {
    if (link.orgId !== orgId || !isPlannedUid(link.icalUid)) continue;
    if (change.deleted) await ctx.db.delete(link._id);
    else await ctx.db.patch(link._id, { ...(typeof change.startAt === "number" ? { startAt: change.startAt } : {}), ...(named && !link.contactIds.includes(named.contactId) ? { contactIds: [...link.contactIds, named.contactId] } : {}) });
  }
  // Planned with nobody, it had no link: its calendar event is found from now on.
  if (named?.plan && !links.length) await linkPlanned(ctx, orgId, named.plan.ownerUserId, meetingStreamId, named.plan.startAt, [named.contactId]);
}

/** Whether a meeting is still there: one someone deleted keeps its link. Left out, any will do. */
type Stands = (meetingStreamId: string) => Promise<boolean>;
const any: Stands = async () => true;
async function standing<T extends { meetingStreamId: string }>(links: readonly T[], stands: Stands): Promise<T[]> {
  const kept = await Promise.all(links.map((l) => stands(l.meetingStreamId)));
  return links.filter((_, i) => kept[i]);
}

/** The meeting stream of `userId`'s calendar event, or with `planned` only a meeting they planned in Canon, starting near `startAt` with one of `contactIds`, or null. */
export async function calendarMeetingFor(ctx: QueryCtx, orgId: Id<"organizations">, userId: Id<"users">, startAt: number, contactIds: readonly string[], planned = false, stands = any): Promise<string | null> {
  const links = await ctx.db.query("calendarEventLinks")
    .withIndex("by_orgId_ownerUserId_startAt", (q) => q.eq("orgId", orgId).eq("ownerUserId", userId).gte("startAt", startAt - MERGE_WINDOW_MS).lte("startAt", startAt + MERGE_WINDOW_MS))
    .take(CANDIDATES_MAX);
  // The one planned last: an earlier plan for the same time may have been called off.
  return (await standing(links.filter((l) => (!planned || isPlannedUid(l.icalUid)) && overlaps(l.contactIds, contactIds)), stands)).sort((a, b) => b.updatedAt - a.updatedAt)[0]?.meetingStreamId ?? null;
}

/**
 * The meeting a calendar that is no longer connected showed at exactly this time and under this title, which the one
 * connected in its place gives another UID: the ways to read a calendar may name one event differently. `same`: whether
 * they also share a title, and a person or company.
 */
export async function leftBehind(ctx: QueryCtx, orgId: Id<"organizations">, userId: Id<"users">, startAt: number, same: (link: Doc<"calendarEventLinks">) => Promise<boolean>): Promise<Doc<"calendarEventLinks"> | null> {
  const links = await ctx.db.query("calendarEventLinks")
    .withIndex("by_orgId_ownerUserId_startAt", (q) => q.eq("orgId", orgId).eq("ownerUserId", userId).eq("startAt", startAt)).take(CANDIDATES_MAX);
  for (const link of links) if (link.calendarId && !link.canceled && !isPlannedUid(link.icalUid) && !(await ctx.db.get(link.calendarId)) && await same(link)) return link;
  return null;
}

type Recorded = { meetingStreamId: string; contactIds: string[]; callId: Id<"callRecordings">; from: number; to: number; untimed: boolean };

/** `userId`'s calls already logged as meetings, from a Granola note or brought in by hand, that may have started in `from` to `to`. */
async function recordedBetween(ctx: QueryCtx, orgId: Id<"organizations">, userId: Id<"users">, from: number, to: number): Promise<Recorded[]> {
  const iso = (t: number) => new Date(t).toISOString();
  const read = (provider: "granola" | "manual", slack: number) => ctx.db.query("callRecordings")
    .withIndex("by_orgId_provider_callDate", (q) => q.eq("orgId", orgId).eq("provider", provider).gte("callDate", iso(from - slack)).lte("callDate", iso(to + slack)))
    .take(CANDIDATES_MAX * 5);
  // One brought in without its time is dated somewhere in its day.
  const calls = [...await read("granola", RECORDED_SLACK_MS), ...await read("manual", DAY_MS)];
  return calls.flatMap((call): Recorded[] => {
    const m = (call.sourceMetadata ?? {}) as { meetingStreamId?: unknown; contactIds?: unknown; scheduledStartAt?: unknown; dayStart?: unknown };
    if (call.ownerId !== userId || typeof m.meetingStreamId !== "string") return [];
    const contactIds = Array.isArray(m.contactIds) ? m.contactIds.filter((x): x is string => typeof x === "string") : [];
    const at = typeof m.scheduledStartAt === "number" ? m.scheduledStartAt : call.callDate ? Date.parse(call.callDate) : NaN;
    const untimed = typeof m.dayStart === "number";
    const span = untimed ? { from: m.dayStart as number, to: (m.dayStart as number) + DAY_MS - 1 } : { from: at, to: at };
    return Number.isFinite(span.from) ? [{ meetingStreamId: m.meetingStreamId, contactIds, callId: call._id, ...span, untimed }] : [];
  });
}

/**
 * The meeting stream a recorded call of `userId`'s logged (a Granola note, or a transcript they brought in) for a
 * meeting scheduled near `startAt`, with one of `contactIds`, or null. A note's date is when recording began; the
 * scheduled start it kept is what matches. `untimed`: that call only had its day, so the calendar's time is the first it gets.
 */
export async function recordedMeetingFor(ctx: QueryCtx, orgId: Id<"organizations">, userId: Id<"users">, startAt: number, contactIds: readonly string[], stands = any): Promise<Recorded | null> {
  const near = await standing((await recordedBetween(ctx, orgId, userId, startAt, startAt))
    .filter((c) => (c.untimed ? c.from <= startAt && startAt <= c.to : Math.abs(c.from - startAt) <= MERGE_WINDOW_MS) && overlaps(c.contactIds, contactIds)), stands);
  return near.find((c) => !c.untimed) ?? near[0] ?? null;
}

/** The one meeting `userId` has in the day from `dayStart` with one of `contactIds`: a call brought in without its time was that one. With two, nobody can tell. */
export async function meetingOnDay(ctx: QueryCtx, orgId: Id<"organizations">, userId: Id<"users">, dayStart: number, contactIds: readonly string[], stands = any): Promise<string | null> {
  const end = dayStart + DAY_MS - 1;
  const links = await ctx.db.query("calendarEventLinks")
    .withIndex("by_orgId_ownerUserId_startAt", (q) => q.eq("orgId", orgId).eq("ownerUserId", userId).gte("startAt", dayStart).lte("startAt", end)).take(CANDIDATES_MAX * 5);
  const recorded = (await recordedBetween(ctx, orgId, userId, dayStart, end)).filter((c) => !c.untimed && c.from >= dayStart && c.from <= end);
  const found = new Set((await standing<{ meetingStreamId: string }>([...links, ...recorded].filter((l) => overlaps(l.contactIds, contactIds)), stands)).map((l) => l.meetingStreamId));
  return found.size === 1 ? [...found][0] : null;
}
