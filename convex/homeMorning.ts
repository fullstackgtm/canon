/**
 * Tells a person in the morning what waits for them on Home, also when they set no task (docs/icp-auto-import.md, "What
 * waits on Home"). It is a part of the one morning email (overnightEmail.ts). A person is looked at from the morning
 * after they opened Canon, on workdays, and someone who stays away soon less often and then not at all: one row per
 * person says when next, so a workspace nobody opens costs nothing. Home itself is read in homeMorningRead.ts.
 */
import { internal } from "./_generated/api";
import { internalMutation, mutation, query } from "./_generated/server";
import { agentClientOf, getCurrentUser } from "./lib";
import { HOME_SOURCE } from "./lib/approvalNotice";
import { AWAY_MS, homeMorningOf, nextMorning, READ_UNTIL } from "./lib/homeMorning";
import { credentialMember } from "./lib/membership";
import { noticeRoute } from "./lib/outbound/noticeRoute";
import { noticeMode } from "./lib/outbound/queue";
import { localTime, zoneOf } from "./lib/timeZone";

/** People one sweep starts, a second apart, before it hands on. */
const PER_SWEEP = 50;
const RETRY_MS = 10 * 60_000;
/** Times Home is read on one morning before the email goes without it, or with what could be read. */
const TRIES = 3;
const SEEN_AGAIN_MS = 3_600_000;

/** A person has Canon open. An agent that reads for them doesn't count. */
export const opened = mutation({
  args: {},
  handler: async (ctx): Promise<null> => {
    const user = await agentClientOf(ctx) ? null : await getCurrentUser(ctx);
    const org = user && await ctx.db.get(user.orgId);
    if (!org) return null;
    const now = Date.now(), row = await homeMorningOf(ctx, org._id, user._id);
    const next = { openedAt: now, emailed: 0, nextAt: nextMorning(now, zoneOf(org), user._id), tries: undefined, read: undefined };
    if (!row) await ctx.db.insert("homeMornings", { orgId: org._id, userId: user._id, ...next });
    else if (row.read || row.emailed || row.nextAt !== next.nextAt || now - row.openedAt > SEEN_AGAIN_MS) await ctx.db.patch(row._id, next);
    return null;
  },
});

/** Read Home for whoever's morning it is. */
export const sweep = internalMutation({
  args: {},
  handler: async (ctx): Promise<null> => {
    const now = Date.now();
    const due = await ctx.db.query("homeMornings").withIndex("by_nextAt", (q) => q.gt("nextAt", 0).lte("nextAt", now)).take(PER_SWEEP);
    let started = 0;
    for (const { _id, orgId, userId, openedAt, tries = 0 } of due) {
      const org = await ctx.db.get(orgId), user = await ctx.db.get(userId);
      if (!org || org.clerkDeletedAt || !await credentialMember(ctx, user, orgId)) {
        await ctx.db.delete(_id);
        continue;
      }
      // Opening Canon starts it again, so also once they turn it on or link a mailbox.
      if (now - openedAt > AWAY_MS || await noticeMode(ctx, orgId, userId, HOME_SOURCE) === "off" || (await noticeRoute(ctx, orgId, userId)).by === null) {
        await ctx.db.patch(_id, { nextAt: undefined, tries: undefined, read: undefined });
        continue;
      }
      const zone = zoneOf(org), { weekday, minute } = localTime(now, zone);
      // The server was off that morning, or Home couldn't be read.
      if (weekday === 0 || weekday === 6 || minute >= READ_UNTIL || tries >= TRIES) {
        await ctx.db.patch(_id, { nextAt: nextMorning(now, zone, userId), tries: undefined });
        continue;
      }
      await ctx.db.patch(_id, { nextAt: now + RETRY_MS, tries: tries + 1 });
      await ctx.scheduler.runAfter(started++ * 1000, internal.homeMorningRead.read, { orgId, userId, at: now, last: tries + 1 === TRIES });
    }
    if (due.length === PER_SWEEP) await ctx.scheduler.runAfter(started * 1000, internal.homeMorning.sweep, {});
    return null;
  },
});

/** Whether the caller gets the part about Home; null where Canon can't send one, so there is nothing to choose. */
export const emailChoice = query({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user || (await noticeRoute(ctx, user.orgId, user._id)).by === null) return null;
    return { moduleId: HOME_SOURCE, on: await noticeMode(ctx, user.orgId, user._id, HOME_SOURCE) !== "off" };
  },
});
