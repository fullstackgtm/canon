/** The one rule for who may write from a member's calendar link (convex/calendarFeeds.ts): the read that began last. */
import { v } from "convex/values";
import { internal } from "../../_generated/api";
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { FUTURE_DAYS, PAST_DAYS } from "./events";
import { SERIES_MOVE_MS } from "./follow";

const DAY = 86_400_000;
/** Known meetings one read compares: how far ahead of the window one may have been moved. */
export const FAR_DAYS = 400;
/** The days Canon keeps. Repeats are read a little past them, so a series moved later is not taken for gone at its end. */
export const keptDays = (now: number) => ({ from: now - PAST_DAYS * DAY, to: now + FUTURE_DAYS * DAY + SERIES_MOVE_MS, far: now + FAR_DAYS * DAY });
/** After a sign-in, for someone who doesn't open the calendar's page, which reads it at once. */
export const CONNECTED_READ_MS = 2 * 60_000;

export const calendarReadV = v.object({ calendarId: v.id("calendarFeeds"), readId: v.string() });
export type CalendarReadRef = { calendarId: Id<"calendarFeeds">; readId: string };

/** The calendar this read may still write for; null once another began, the link was replaced, or it was disconnected. */
export async function openRead(ctx: QueryCtx, read: CalendarReadRef): Promise<Doc<"calendarFeeds"> | null> {
  const feed = await ctx.db.get(read.calendarId);
  return feed?.readId === read.readId ? feed : null;
}

export const feedOf = (ctx: QueryCtx, orgId: Id<"organizations">, userId: Id<"users">) =>
  ctx.db.query("calendarFeeds").withIndex("by_userId_and_orgId", (q) => q.eq("userId", userId).eq("orgId", orgId)).unique();

/** The connecting a calendar is from: each has its own. */
export const savingOf = (feed: Doc<"calendarFeeds">): string => feed.savedId ?? feed._id;

/** The sign-in on the hosted app they started last, until its calendar is in (convex/hostedCalendar.ts). */
export const signInOf = (ctx: QueryCtx, orgId: Id<"organizations">, userId: Id<"users">) =>
  ctx.db.query("calendarSignIns").withIndex("by_userId_and_orgId", (q) => q.eq("userId", userId).eq("orgId", orgId)).unique();

/** Read the member's calendar now and match its people again. */
export async function readSoon(ctx: MutationCtx, orgId: Id<"organizations">, userId: Id<"users">): Promise<void> {
  const feed = await feedOf(ctx, orgId, userId);
  if (!feed) return;
  await ctx.db.patch(feed._id, { matchedAt: undefined });
  await ctx.scheduler.runAfter(5_000, internal.calendarFeedActions.read, { calendarId: feed._id });
}
