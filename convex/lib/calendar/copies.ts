/** Keeping the members' own calendars in step with their planned meetings: what other writers call (convex/ownCalendar.ts does the work). */
import { internal } from "../../_generated/api";
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { linkOf } from "./bookingLinks";
import { isOldWord, TOLD_MAX, type CopyEntry } from "./ownCopy.ts";

type Member = { _id: Id<"users">; orgId: Id<"organizations"> };
/** Someone who moves a meeting twice, or takes a change back, makes one email. */
const SETTLE_MS = 20_000;
/** Members one meeting was ever with. */
const OWNERS_MAX = 10;

export const copiesOf = (ctx: QueryCtx, meetingId: string) => ctx.db.query("calendarCopies").withIndex("by_meetingId", (q) => q.eq("meetingId", meetingId)).take(OWNERS_MAX);
export const setupOf = (ctx: QueryCtx, user: Member) =>
  ctx.db.query("meetingSetups").withIndex("by_userId_and_orgId", (q) => q.eq("userId", user._id).eq("orgId", user.orgId)).unique();
/** Whether what this member plans goes to their own calendar by itself. */
export const keepsCopies = async (ctx: QueryCtx, user: Member) => (await setupOf(ctx, user))?.ownCalendar !== false;

/** Where this member meets, "" for nowhere. Before they said it for every meeting, it is what their booking link says. */
export const placeOf = async (ctx: QueryCtx, user: Member): Promise<string> => (await setupOf(ctx, user))?.place ?? (await linkOf(ctx, user))?.location ?? "";
/** Where a meeting booked from this link is. */
export const linkPlace = async (ctx: QueryCtx, link: Doc<"bookingLinks">): Promise<string> => link.location ?? placeOf(ctx, { _id: link.userId, orgId: link.orgId });

/** A member just planned this meeting. */
export async function copyPlanned(ctx: MutationCtx, orgId: Id<"organizations">, meetingId: string): Promise<void> {
  await ctx.scheduler.runAfter(0, internal.ownCalendar.sync, { orgId, meetingId, planned: true });
}

/** This meeting was written: whoever has it in their calendar hears what changed. */
export async function copyChanged(ctx: MutationCtx, orgId: Id<"organizations">, meetingId: string): Promise<void> {
  if ((await copiesOf(ctx, meetingId)).length) await ctx.scheduler.runAfter(SETTLE_MS, internal.ownCalendar.sync, { orgId, meetingId });
}

const copyOf = async (ctx: QueryCtx, link: Doc<"calendarEventLinks">) => (await copiesOf(ctx, link.meetingStreamId)).find((c) => c.userId === link.ownerUserId);

/** Whether what the calendar shows now is how it was before, late. Then it changes nothing here. `startAt` null: it is off, or gone. */
export async function isEcho(ctx: QueryCtx, link: Doc<"calendarEventLinks">, startAt: number | null, now: number): Promise<boolean> {
  const copy = await copyOf(ctx, link);
  return copy !== undefined && isOldWord(copy.told, startAt, now);
}

/** The member changed the event in their calendar, so it already has what the meeting says now, and is not sent it. */
export async function calendarSaid(ctx: MutationCtx, link: Doc<"calendarEventLinks">, now: Pick<CopyEntry, "method" | "startAt" | "endAt">): Promise<void> {
  const copy = await copyOf(ctx, link), last = copy?.told.at(-1);
  if (!copy || !last) return;
  await ctx.db.patch(copy._id, { told: [...copy.told, { ...now, sequence: last.sequence + 1, digest: last.digest, at: Date.now() }].slice(-TOLD_MAX) });
}
