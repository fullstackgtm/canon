/**
 * Reads Home for a person who isn't there (convex/homeMorning.ts), with the same reads and the same order as the page,
 * as the member they are now. What can't be read is left out: the email says less then, and never guesses.
 */
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { internalAction, internalMutation, internalQuery } from "./_generated/server";
import { accountsToStart } from "./accountHandovers";
import { repliesOnHome } from "./buyerReplies";
import { callsOnHome } from "./callList";
import { dealsToReview } from "./dealReview";
import { enquiriesOnHome } from "./enquiries";
import { firstEmailsOnHome } from "./firstEmails";
import { followUpsOnHome } from "./followUps";
import { hiddenFields, may } from "./lib/access";
import { TASK_SOURCE } from "./lib/approvalNotice";
import { homeMorningOf, homeParts, morningAfter, nextMorning, sightOf, withoutTasks } from "./lib/homeMorning";
import { homeLists, homeOf } from "./lib/homeOrder";
import { noticeMode } from "./lib/outbound/queue";
import { localTime, zoneOf } from "./lib/timeZone";
import { lostOnHome } from "./lostBuyers";
import { meetingsOnHome } from "./meetings";
import { queueMorningEmail } from "./overnightEmail";
import { readAs } from "./permissions";
import type { ActionCaller } from "./records";
import { renewalsOnHome } from "./renewals";
import { unansweredOnHome } from "./unanswered";

/** Lists read side by side, and how long all of them may take. */
const AT_ONCE = 3, LIMIT_MS = 120_000;

/** `tasks`: they want to hear of their tasks in the morning. */
type Known = { caller: ActionCaller; hidden: readonly string[]; sight: string; zone: string; tasks: boolean };

/** What reading Home for them takes to know: who they are here now, what they may see, and the workspace's clock. */
export const about = internalQuery({
  args: readAs.fields,
  handler: async (ctx, { orgId, userId }): Promise<Known | null> => {
    const known = await sightOf(ctx, orgId, userId);
    return known && { ...known, zone: zoneOf(await ctx.db.get(orgId)), tasks: await noticeMode(ctx, orgId, userId, TASK_SOURCE) !== "off" };
  },
});

/** `at`: when the sweep asked. `last`: today's last try, which takes what it can get. */
export const read = internalAction({
  args: { ...readAs.fields, at: v.number(), last: v.boolean() },
  handler: async (ctx, { at, last, ...as }): Promise<null> => {
    const known: Known | null = await ctx.runQuery(internal.homeMorningRead.about, as);
    if (!known) return null;
    const { caller } = known;
    const dayAt = (ms: number) => localTime(ms, known.zone).date, today = dayAt(at);
    const sees = homeLists((page) => !known.hidden.includes(page), (object, field) => may(caller.access, object, "read") && !(field && hiddenFields(caller.access, object).includes(field)));

    let failed = false;
    const waiting: Array<() => Promise<void>> = [];
    const list = <T,>(name: string, on: boolean, run: () => Promise<T>): { value?: T } => {
      const got: { value?: T } = {};
      if (on) waiting.push(async () => {
        try {
          got.value = await run();
        } catch (error) {
          failed = true;
          console.error(`Home's ${name} could not be read for the morning email`, error);
        }
      });
      return got;
    };
    const enquiries = list("enquiries", true, () => enquiriesOnHome(ctx, caller, {})), replies = list("replies", true, () => repliesOnHome(ctx, caller, {}));
    const firstEmails = list("first emails", true, () => firstEmailsOnHome(ctx, caller)), meetings = list("meetings", true, () => meetingsOnHome(ctx, caller));
    const tasks = list("follow-ups", sees.tasks, () => followUpsOnHome(ctx, caller, { today })), calls = list("calls", sees.calls, () => callsOnHome(ctx, caller, { today }));
    const renewals = list("renewals", true, () => renewalsOnHome(ctx, caller, { today })), unanswered = list("unanswered emails", true, () => unansweredOnHome(ctx, caller));
    const accounts = list("accounts to start", sees.accounts, () => accountsToStart(ctx, caller, {})), deals = list("deals to settle", sees.deals, () => dealsToReview(ctx, caller, { today }));
    const lost = list("lost buyers", sees.deals, () => lostOnHome(ctx, caller, { today }));

    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<"late">((resolve) => { timer = setTimeout(() => resolve("late"), LIMIT_MS); });
    const work = Promise.all(Array.from({ length: AT_ONCE }, async () => { for (let next; (next = waiting.shift());) await next(); }));
    if (await Promise.race([work, late]) === "late") {
      failed = true;
      waiting.length = 0;
    }
    clearTimeout(timer);
    // The sweep tries again in a few minutes.
    if (failed && !last) return null;

    const all = {
      enquiries: enquiries.value, replies: replies.value, firstEmails: firstEmails.value, meetings: meetings.value, tasks: tasks.value, unanswered: unanswered.value,
      accounts: accounts.value, calls: calls.value, deals: deals.value, renewals: renewals.value, lost: lost.value,
    };
    const home = homeOf(known.tasks ? all : withoutTasks(all), today, dayAt);
    await ctx.runMutation(internal.homeMorningRead.save, { ...as, at, sight: known.sight, parts: homeParts(home, today, dayAt) });
    return null;
  },
});

/** Keep what Home had and put it in the morning's email, unless they opened Canon meanwhile. */
export const save = internalMutation({
  args: { ...readAs.fields, at: v.number(), sight: v.string(), parts: v.array(v.object({ kind: v.string(), n: v.number() })) },
  handler: async (ctx, { orgId, userId, at, sight, parts }): Promise<null> => {
    const org = await ctx.db.get(orgId), row = await homeMorningOf(ctx, orgId, userId), now = Date.now();
    if (!org || !row?.nextAt || row.openedAt >= at) return null;
    const zone = zoneOf(org), day = localTime(at, zone).date;
    if (localTime(now, zone).date !== day) return null;
    await ctx.db.patch(row._id, { read: parts.length ? { day, sight, parts } : undefined, tries: undefined, nextAt: nextMorning(now, zone, userId) });
    if (!parts.length) return null;
    const { home } = await queueMorningEmail(ctx, org, userId, now);
    // A morning with nothing to say, or whose email had gone already or can't go, is not one of those they let pass.
    if (home) await ctx.db.patch(row._id, { emailed: row.emailed + 1, nextAt: morningAfter(row.emailed + 1, now, zone, userId as Id<"users">) });
    return null;
  },
});
