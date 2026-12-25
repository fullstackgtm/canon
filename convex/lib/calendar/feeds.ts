/** The one rule for who may write from a member's calendar link (convex/calendarFeeds.ts): the read that began last. */
import { v } from "convex/values";
import { internal } from "../../_generated/api";
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";

export const calendarReadV = v.object({ calendarId: v.id("calendarFeeds"), readId: v.string() });
export type CalendarReadRef = { calendarId: Id<"calendarFeeds">; readId: string };

/** The calendar this read may still write for; null once another began, the link was replaced, or it was disconnected. */
export async function openRead(ctx: QueryCtx, read: CalendarReadRef): Promise<Doc<"calendarFeeds"> | null> {
  const feed = await ctx.db.get(read.calendarId);
  return feed?.readId === read.readId ? feed : null;
}

export const feedOf = (ctx: QueryCtx, orgId: Id<"organizations">, userId: Id<"users">) =>
  ctx.db.query("calendarFeeds").withIndex("by_userId_and_orgId", (q) => q.eq("userId", userId).eq("orgId", orgId)).unique();

/** Read the member's calendar now and match its people again. */
export async function readSoon(ctx: MutationCtx, orgId: Id<"organizations">, userId: Id<"users">): Promise<void> {
  const feed = await feedOf(ctx, orgId, userId);
  if (!feed) return;
  await ctx.db.patch(feed._id, { matchedAt: undefined });
  await ctx.scheduler.runAfter(5_000, internal.calendarFeedActions.read, { calendarId: feed._id });
}
