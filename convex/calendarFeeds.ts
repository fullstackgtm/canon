/**
 * A member's calendar, read from the private link it gives them (docs/calendar-meetings.md, "The private link"): one a
 * member, its state, and who may write from it. The link is a password to the whole calendar, so nothing here returns
 * it to a browser; convex/calendarFeedActions.ts fetches and reads it.
 */
import { ConvexError, v } from "convex/values";
import { internalMutation, internalQuery, mutation, query, type MutationCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { getCurrentUser, memberInOrg, requireUser } from "./lib";
import { PAST_DAYS } from "./lib/calendar/events";
import { linkOf } from "./lib/calendar/bookingLinks";
import { calendarReadV, feedOf, openRead } from "./lib/calendar/feeds";
import type { KnownLink } from "./lib/calendar/follow";
import { isPlannedUid } from "./lib/calendar/uid";
import { forget, restored, stopped } from "./lib/connectionStops";
import { sealedV, type Sealed } from "./lib/sealed";

const MINUTE = 60_000, DAY = 86_400_000;
/** Read every ten minutes: the tick that looks every five finds it due just before. */
const READ_EVERY_MS = 9.5 * MINUTE;
const RETRY_MAX_MS = 6 * 60 * MINUTE;
/** Reads that fail in a row before the member hears of it: of a link that is refused, and of one that can't be reached. */
const REFUSED_MAX = 2, UNREACHED_MAX = 3;
/** Until then a failed read is nobody's concern. */
const failuresMax = (problem: string | undefined) => (problem === "unreachable" ? UNREACHED_MAX : REFUSED_MAX);
const DUE_MAX = 200;
const NAMES_MAX = 500;
/** Known meetings one read compares: how far ahead of the window one may have been moved. */
export const FAR_DAYS = 400;
const LINKS_MAX = 2000;

const providerV = v.union(v.literal("google"), v.literal("microsoft"), v.literal("other"));
export const calendarProblemV = v.union(v.literal("refused"), v.literal("not_calendar"), v.literal("unreachable"), v.literal("too_big"), v.literal("emptied"));

const namesOf = (ctx: Pick<MutationCtx, "db">, feed: Pick<Doc<"calendarFeeds">, "orgId" | "userId">) =>
  ctx.db.query("calendarNames").withIndex("by_userId_and_orgId_and_icalUid", (q) => q.eq("userId", feed.userId).eq("orgId", feed.orgId)).take(NAMES_MAX);

/** The link goes, and with it who its meetings are with. The meetings stay. */
async function remove(ctx: MutationCtx, feed: Doc<"calendarFeeds">) {
  for (const name of await namesOf(ctx, feed)) await ctx.db.delete(name._id);
  await ctx.db.delete(feed._id);
  await forget(ctx, feed._id);
}

/** The caller's calendar as they see it: whose, how it goes, and never its link. */
export const mine = query({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user) return null;
    const feed = await feedOf(ctx, user.orgId, user._id);
    if (!feed) return { calendar: null };
    const { provider, address, connectedAt, lastReadAt, found, unnamed, problem, failures } = feed;
    return { calendar: {
      provider, address: address ?? null, connectedAt, lastReadAt: lastReadAt ?? null, found: found ?? 0, unnamed: unnamed ?? 0,
      problem: (failures ?? 0) >= failuresMax(problem) ? problem ?? null : null,
    } };
  },
});

export const disconnect = mutation({
  args: {},
  handler: async (ctx): Promise<null> => {
    const user = await requireUser(ctx);
    const feed = await feedOf(ctx, user.orgId, user._id);
    if (feed) await remove(ctx, feed);
    return null;
  },
});

export type Claimed = {
  calendarId: Id<"calendarFeeds">; readId: string; orgId: Id<"organizations">; userId: Id<"users">; link: string; memberEmail: string; provider: Doc<"calendarFeeds">["provider"];
  names: Array<{ icalUid: string; person: { email: string; name: string } | null }>;
  lastReadAt: number | null; matchedAt: number | null; digest: string | null; total: number | null;
};

/** Begin a read of this link: any other that is under way writes nothing more. */
async function begin(ctx: MutationCtx, calendarId: Id<"calendarFeeds">, user: Doc<"users">): Promise<Claimed> {
  const readId = crypto.randomUUID();
  await ctx.db.patch(calendarId, { readId, nextReadAt: Date.now() + READ_EVERY_MS });
  const feed = (await ctx.db.get(calendarId))!;
  return {
    calendarId, readId, orgId: feed.orgId, userId: feed.userId, link: feed.link, memberEmail: (feed.address ?? user.email).toLowerCase(), provider: feed.provider,
    names: (await namesOf(ctx, feed)).map(({ icalUid, person }) => ({ icalUid, person: person ?? null })),
    lastReadAt: feed.lastReadAt ?? null, matchedAt: feed.matchedAt ?? null, digest: feed.digest ?? null, total: feed.total ?? null,
  };
}

/** Keep the link of a calendar that was just read, unless the member changed or removed the one it `replaces` meanwhile. One that shows the meetings the old link did is the same calendar under a new address. Its read begins here, so nobody else's link can come between. */
export const store = internalMutation({
  args: { orgId: v.id("organizations"), userId: v.id("users"), link: sealedV, provider: providerV, address: v.optional(v.string()), icalUids: v.array(v.string()), replaces: v.union(sealedV, v.null()) },
  handler: async (ctx, { orgId, userId, link, provider, address, icalUids, replaces }): Promise<Claimed> => {
    const user = await memberInOrg(ctx, userId, orgId);
    if (!user) throw new ConvexError("You are not in this workspace any more.");
    const now = Date.now();
    const fresh = { link, provider, address, readId: crypto.randomUUID(), nextReadAt: now + READ_EVERY_MS, matchedAt: undefined, digest: undefined, total: undefined, failures: undefined, problem: undefined };
    const old = await feedOf(ctx, orgId, userId), booking = await linkOf(ctx, { _id: userId, orgId });
    // Free times read from the old one are no longer offered, or taken.
    if (booking) await ctx.db.patch(booking._id, { changedAt: now, setAt: now });
    // Each saving encrypts anew, so the same text is the same saving.
    if ((old?.link ?? null) !== replaces) throw new ConvexError("Your calendar was changed or disconnected while Canon read this link. Paste it again if you still want it.");
    if (old) {
      const shown = new Set(icalUids);
      const names = await namesOf(ctx, old);
      const known = await ctx.db.query("calendarEventLinks").withIndex("by_orgId_ownerUserId_startAt", (q) => q.eq("orgId", orgId).eq("ownerUserId", userId).gte("startAt", now - PAST_DAYS * DAY)).take(LINKS_MAX);
      const its = [...known.filter((l) => l.calendarId === old._id), ...names];
      if (!its.length || its.some((x) => shown.has(x.icalUid))) {
        await ctx.db.patch(old._id, fresh);
        return begin(ctx, old._id, user);
      }
      await remove(ctx, old);
    }
    return begin(ctx, await ctx.db.insert("calendarFeeds", { orgId, userId, connectedAt: now, ...fresh }), user);
  },
});

/** Begin a read. Null once the member left or disconnected. */
export const claim = internalMutation({
  args: { calendarId: v.id("calendarFeeds") },
  handler: async (ctx, { calendarId }): Promise<Claimed | null> => {
    const feed = await ctx.db.get(calendarId);
    if (!feed) return null;
    const user = await memberInOrg(ctx, feed.userId, feed.orgId);
    if (!user) {
      await remove(ctx, feed);
      return null;
    }
    return begin(ctx, feed._id, user);
  },
});

export const current = internalQuery({
  args: { orgId: v.id("organizations"), userId: v.id("users") },
  handler: async (ctx, { orgId, userId }): Promise<{ id: Id<"calendarFeeds">; link: Sealed; total: number | null; memberEmail: string } | null> => {
    const feed = await feedOf(ctx, orgId, userId);
    return feed && { id: feed._id, link: feed.link, total: feed.total ?? null, memberEmail: (feed.address ?? (await ctx.db.get(userId))?.email ?? "").toLowerCase() };
  },
});

/** The meetings Canon knows from the member's calendar, as follow.ts compares them. */
export const known = internalQuery({
  args: { calendarRead: calendarReadV },
  handler: async (ctx, { calendarRead }): Promise<Array<KnownLink & { id: Id<"calendarEventLinks"> }>> => {
    const feed = await openRead(ctx, calendarRead);
    if (!feed) return [];
    const now = Date.now();
    const links = await ctx.db.query("calendarEventLinks")
      .withIndex("by_orgId_ownerUserId_startAt", (q) => q.eq("orgId", feed.orgId).eq("ownerUserId", feed.userId).gte("startAt", now - (PAST_DAYS + 7) * DAY).lte("startAt", now + FAR_DAYS * DAY))
      // The latest first: what a very full calendar leaves out is long over.
      .order("desc").take(LINKS_MAX);
    return links.map((l) => ({ id: l._id, icalUid: l.icalUid, instanceStart: l.instanceStart, startAt: l.startAt, canceled: l.canceled ?? false, mine: l.calendarId === feed._id }));
  },
});

/** The read went well. `matchedAt`: when its people were matched, if they were and none is left to do. */
export const finish = internalMutation({
  args: {
    calendarRead: calendarReadV, readAt: v.number(),
    applied: v.optional(v.object({ digest: v.string(), total: v.number(), namesGuests: v.boolean(), found: v.number(), unnamed: v.number(), done: v.boolean() })),
  },
  handler: async (ctx, { calendarRead, readAt, applied }): Promise<boolean> => {
    const feed = await openRead(ctx, calendarRead);
    if (!feed) return false;
    const { done, ...counts } = applied ?? { done: false };
    await ctx.db.patch(feed._id, { lastReadAt: readAt, failures: undefined, problem: undefined, ...counts, ...(applied ? { matchedAt: done ? readAt : undefined } : {}) });
    await restored(ctx, feed._id);
    return true;
  },
});

/** The read failed. The member hears of a link that is refused again and again, or can't be reached for a while. */
export const failed = internalMutation({
  args: { calendarRead: calendarReadV, problem: calendarProblemV },
  handler: async (ctx, { calendarRead, problem }): Promise<null> => {
    const feed = await openRead(ctx, calendarRead);
    if (!feed) return null;
    const failures = (feed.failures ?? 0) + 1;
    await ctx.db.patch(feed._id, { failures, problem, nextReadAt: Date.now() + Math.min(RETRY_MAX_MS, READ_EVERY_MS * 2 ** (failures - 1)) });
    if (failures >= failuresMax(problem)) {
      await stopped(ctx, { orgId: feed.orgId, userId: feed.userId, kind: "calendar", ref: feed._id, ...(feed.provider === "other" ? {} : { provider: feed.provider }) }, { since: feed.lastReadAt ?? feed.connectedAt, passing: problem === "unreachable" });
    }
    return null;
  },
});

/** Who one of the caller's calendar meetings is with, for all of its series; no person: it is not a buyer meeting. */
export const setName = internalMutation({
  args: { orgId: v.id("organizations"), userId: v.id("users"), icalUid: v.string(), person: v.optional(v.object({ email: v.string(), name: v.string() })) },
  handler: async (ctx, { orgId, userId, icalUid, person }): Promise<Id<"calendarFeeds">> => {
    const feed = await feedOf(ctx, orgId, userId);
    if (!feed) throw new ConvexError("Your calendar is not connected any more.");
    const old = await ctx.db.query("calendarNames").withIndex("by_userId_and_orgId_and_icalUid", (q) => q.eq("userId", userId).eq("orgId", orgId).eq("icalUid", icalUid)).unique();
    if (old) await ctx.db.patch(old._id, { person, at: Date.now() });
    else {
      if ((await namesOf(ctx, feed)).length >= NAMES_MAX) throw new ConvexError(`Canon keeps who ${NAMES_MAX} calendar meetings are with. Plan this one from the person's page.`);
      await ctx.db.insert("calendarNames", { orgId, userId, icalUid, ...(person ? { person } : {}), at: Date.now() });
    }
    return feed._id;
  },
});

/** Which of these meetings come from the member's connected calendar, so they are moved and canceled there. */
export const inCalendar = internalQuery({
  args: { orgId: v.id("organizations"), userId: v.id("users"), meetingIds: v.array(v.string()) },
  handler: async (ctx, { orgId, userId, meetingIds }): Promise<string[]> => {
    const feed = await feedOf(ctx, orgId, userId);
    if (!feed) return [];
    const links = await Promise.all(meetingIds.map((id) => ctx.db.query("calendarEventLinks").withIndex("by_meetingStreamId", (q) => q.eq("meetingStreamId", id)).take(5)));
    return meetingIds.filter((_, i) => links[i].some((l) => l.calendarId === feed._id && !l.canceled && !isPlannedUid(l.icalUid)));
  },
});

/** Every 5 minutes (crons.ts): read the calendars that are due. */
export const tick = internalMutation({
  args: {},
  handler: async (ctx): Promise<number> => {
    const due = await ctx.db.query("calendarFeeds").withIndex("by_nextReadAt", (q) => q.lte("nextReadAt", Date.now())).take(DUE_MAX);
    for (const [i, feed] of due.entries()) await ctx.scheduler.runAfter(i * 250, internal.calendarFeedActions.read, { calendarId: feed._id });
    // More are due than one look takes: go on once these have begun.
    if (due.length === DUE_MAX) await ctx.scheduler.runAfter(MINUTE, internal.calendarFeeds.tick, {});
    return due.length;
  },
});
