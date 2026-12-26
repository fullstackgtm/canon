/**
 * Tells each person, on the morning a task of theirs is due, that it is (docs/icp-auto-import.md, "Follow-ups due
 * today"): one notice in the bell however many are due and, unless they turned it off, the morning's one email
 * (overnightEmail.ts). A task is told on its due day only. Moved to another day, it is told on that one; overdue, it
 * isn't told again.
 */
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, query } from "./_generated/server";
import { getCurrentUser } from "./lib";
import { TASK_SOURCE } from "./lib/approvalNotice";
import { dueOf, dueSentence, MORNING, tasksDueToday } from "./lib/dueTasks";
import { writeNotice } from "./lib/notifications";
import { noticeRoute } from "./lib/outbound/noticeRoute";
import { localTime, zoneOf } from "./lib/timeZone";
import { noticeMode } from "./lib/outbound/queue";
import { queueMorningEmail } from "./overnightEmail";

const HOUR = 3_600_000;
/** Workspaces one sweep looks at, and people one workspace's turn starts, before each hands on. */
const ORGS_PER_SWEEP = 100;
const OWNERS_PER_TURN = 200;
/** Tasks last saved before their rows kept a due day, filled in at once. */
const FILL = { numItems: 100, cursor: null, maximumBytesRead: 4 * 1024 * 1024 };

/** Every calendar day it is somewhere now, UTC-12 to UTC+14. */
const daysNow = (now: number) => [...new Set([-12, 0, 14].map((h) => new Date(now + h * HOUR).toISOString().slice(0, 10)))];

/**
 * Start the morning of each workspace that has a task due and has reached it. The index is read from one workspace to
 * the next, so one with nothing due costs nothing. A server that was off in the morning catches up later that day.
 */
export const sweep = internalMutation({
  args: { from: v.optional(v.object({ day: v.string(), orgId: v.id("organizations") })) },
  handler: async (ctx, { from }): Promise<null> => {
    // Nobody is told until every task can be found, or a morning would be marked told without some of them.
    const unfilled = from ? [] : (await ctx.db.query("recordRows").withIndex("by_object_and_dueDay_and_orgId_and_dueOwnerId", (q) => q.eq("object", "task").eq("due.day", undefined)).paginate(FILL)).page;
    if (unfilled.length) {
      for (const row of unfilled) await ctx.db.patch(row._id, { due: dueOf(row) });
      await ctx.scheduler.runAfter(0, internal.dueTasks.sweep, {});
      return null;
    }
    const now = Date.now();
    let left = ORGS_PER_SWEEP;
    for (const day of daysNow(now)) {
      if (from && day < from.day) continue;
      let after: string = from?.day === day ? from.orgId : "";
      for (;;) {
        const row: Doc<"recordRows"> | null = await ctx.db.query("recordRows").withIndex("by_object_and_dueDay_and_orgId_and_dueOwnerId", (q) =>
          q.eq("object", "task").eq("due.day", day).gt("orgId", after as Id<"organizations">)).first();
        if (!row) break;
        after = row.orgId;
        const org = await ctx.db.get(row.orgId);
        const local = org && !org.clerkDeletedAt ? localTime(now, zoneOf(org)) : null;
        if (local?.date === day && local.minute >= MORNING) {
          const told = await ctx.db.query("dueTaskDays").withIndex("by_orgId", (q) => q.eq("orgId", row.orgId)).unique();
          if (!told || told.day < day) {
            if (told) await ctx.db.patch(told._id, { day });
            else await ctx.db.insert("dueTaskDays", { orgId: row.orgId, day });
            await ctx.scheduler.runAfter(0, internal.dueTasks.owners, { orgId: row.orgId, day });
          }
        }
        if (--left <= 0) {
          await ctx.scheduler.runAfter(0, internal.dueTasks.sweep, { from: { day, orgId: row.orgId } });
          return null;
        }
      }
    }
    return null;
  },
});

/** One turn per person with a task due in the workspace, so one person's failure keeps nobody else from being told. */
export const owners = internalMutation({
  args: { orgId: v.id("organizations"), day: v.string(), after: v.optional(v.string()) },
  handler: async (ctx, { orgId, day, after = "" }): Promise<null> => {
    for (let i = 0; i < OWNERS_PER_TURN; i++) {
      const row: Doc<"recordRows"> | null = await ctx.db.query("recordRows").withIndex("by_object_and_dueDay_and_orgId_and_dueOwnerId", (q) =>
        q.eq("object", "task").eq("due.day", day).eq("orgId", orgId).gt("due.ownerId", after)).first();
      const owner = row?.due?.ownerId;
      if (typeof owner !== "string") return null;
      after = owner;
      const userId = ctx.db.normalizeId("users", owner);
      if (userId) await ctx.scheduler.runAfter(0, internal.dueTasks.tell, { orgId, userId, day });
    }
    await ctx.scheduler.runAfter(0, internal.dueTasks.owners, { orgId, day, after });
    return null;
  },
});

export const tell = internalMutation({
  args: { orgId: v.id("organizations"), userId: v.id("users"), day: v.string() },
  handler: async (ctx, { orgId, userId, day }): Promise<null> => {
    const org = await ctx.db.get(orgId);
    const now = Date.now();
    if (!org || org.clerkDeletedAt || localTime(now, zoneOf(org)).date !== day) return null;
    const count = await tasksDueToday(ctx, org, userId, now);
    if (!count) return null;
    await writeNotice(ctx, orgId, userId, {
      source: { kind: "module", moduleId: TASK_SOURCE }, subject: dueSentence(count),
      message: count === 1 ? "Open My work to finish it or move it to another day." : "Open My work to finish them or move them to another day.", link: "/dashboard/tasks#today",
    });
    if (await noticeMode(ctx, orgId, userId, TASK_SOURCE) !== "off") await queueMorningEmail(ctx, org, userId, now);
    return null;
  },
});

/** Whether the caller gets the morning email about their tasks; null where Canon can't send one, so there is nothing to choose. */
export const emailChoice = query({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user || (await noticeRoute(ctx, user.orgId, user._id)).by === null) return null;
    return { moduleId: TASK_SOURCE, on: await noticeMode(ctx, user.orgId, user._id, TASK_SOURCE) !== "off" };
  },
});
