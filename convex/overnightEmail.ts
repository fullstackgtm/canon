/**
 * The one email a member gets in the morning: imports that wait for a person (docs/icp-auto-import.md, "The morning
 * after") and tasks due today (convex/dueTasks.ts). Each part has its own choice (noticeMode in lib/outbound/queue.ts):
 * imports on until a member turns them off, tasks off until they turn them on. It goes through the outbox and its gate,
 * at most once per member and workspace day, whichever part is ready first, and carries the other part too.
 */
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, type MutationCtx } from "./_generated/server";
import { IMPORT_SOURCE, TASK_SOURCE } from "./lib/approvalNotice";
import { dueSentence, tasksDueToday } from "./lib/dueTasks";
import type { Verdict } from "./lib/outbound/gate";
import { noticeMode, queueWorkspaceEmail, wake } from "./lib/outbound/queue";
import { NOTIFY_MAX } from "./lib/notifications";
import { importsDaily, mayReview, needsPerson, overnightItems, type OvernightItem } from "./lib/overnight";
import { appUrl } from "./lib/runtimeConfig";
import { localTime, zoneOf } from "./lib/timeZone";
import { workspaceMembers } from "./permissions";

const HOUR = 3_600_000;
const CAUSE = "overnight:";
const NOTHING_WAITS = "Nothing the member wants to hear of waits any more.";
const RECHECK_MS = HOUR / 2;
/** With something to send, searches still running are waited for this long; with nothing yet, this long. */
const WAIT_MS = 3 * HOUR;
const GIVE_UP_MS = 12 * HOUR;

const wants = async (ctx: MutationCtx, orgId: Id<"organizations">, userId: Id<"users">) =>
  await noticeMode(ctx, orgId, userId, IMPORT_SOURCE) !== "off" && mayReview(ctx, orgId, userId);

/** What one member's email says: the imports that wait and how many of their tasks are due, each only if they want it. */
type Morning = { items: OvernightItem[]; tasks: number };

export function composeOvernightEmail(workspace: string, { items, tasks }: Morning, url: string | null) {
  const name = workspace.replace(/[\s\p{Cc}\p{Cf}]+/gu, " ").trim();
  const subject = tasks ? `${dueSentence(tasks)} in ${name}`
    : items[0]?.kind === "review" ? `New matches to review in ${name}`
    : items[0]?.kind === "blocked" ? `Finish a review to restart your daily import in ${name}` : `Your daily import is paused in ${name}`;
  const off = [
    ...(tasks ? [`Turn off the part about tasks in My work${url ? `: ${url}/dashboard/tasks` : "."}`] : []),
    ...(items.length ? [`Turn off the part about imports under Daily imports on Home${url ? `: ${url}/dashboard/home#daily-imports` : "."}`] : []),
  ];
  const body = [
    ...(tasks ? [`${dueSentence(tasks)}. Finish ${tasks === 1 ? "it" : "them"} or move ${tasks === 1 ? "it" : "them"} to another day.${url ? `\nOpen My work: ${url}/dashboard/tasks#today` : ""}`] : []),
    ...items.map((i) => `${i.notice ?? ""}${url ? `\n${i.action}: ${url}${i.href}` : ""}`),
    `This is from ${name}. If a link doesn't open, switch to that workspace first.`,
    ["Canon sends this at most once a day, and only when something waits for you.", ...off].join("\n"),
  ].join("\n\n");
  return { subject, body };
}

async function morningOf(ctx: MutationCtx, org: Doc<"organizations">, userId: Id<"users">, now: number): Promise<Morning> {
  const imports = await importsDaily(ctx, org._id) && await wants(ctx, org._id, userId);
  return {
    items: imports ? (await overnightItems(ctx, org._id, now)).filter(needsPerson) : [],
    tasks: await noticeMode(ctx, org._id, userId, TASK_SOURCE) === "off" ? 0 : await tasksDueToday(ctx, org, userId, now),
  };
}

/** The workspace day an email belongs to: one cause, so one email, per member and day. */
const today = (org: Doc<"organizations">, now: number) => localTime(now, zoneOf(org)).date;

/** Queue a member's email for today with what waits for them now. `late`: today's already went, so this has to wait. */
export async function queueMorningEmail(ctx: MutationCtx, org: Doc<"organizations">, member: Id<"users">, now: number): Promise<{ late: boolean }> {
  const morning = await morningOf(ctx, org, member, now);
  if (!morning.items.length && !morning.tasks) return { late: false };
  const row = await queueWorkspaceEmail(ctx, { orgId: org._id, to: { member }, ...composeOvernightEmail(org.name, morning, appUrl()), cause: CAUSE + today(org, now) });
  if (row.state === "refused" && (await ctx.db.get(row.id))?.reason === NOTHING_WAITS) {
    // It was dropped unsent because all it told of was done, and something waits again.
    await ctx.db.patch(row.id, { state: "queued", reason: undefined, notBefore: now });
    await wake(ctx);
    return { late: false };
  }
  // One still in the outbox is written again from what waits when it is sent.
  return { late: !row.created && row.state !== "queued" && row.state !== "held" };
}

/** Scheduled by each ICP slot (automations.icpSlot), and a day later for `members` whose email had gone before the slot's searches ended. */
export const check = internalMutation({
  args: { orgId: v.id("organizations"), slot: v.number(), members: v.optional(v.array(v.id("users"))) },
  handler: async (ctx, { orgId, slot, members }): Promise<null> => {
    const org = await ctx.db.get(orgId);
    if (!org || !await importsDaily(ctx, orgId)) return null;
    const to: Id<"users">[] = [];
    for (const { id } of await workspaceMembers(ctx, orgId)) if (to.length < NOTIFY_MAX && (!members || members.includes(id)) && await wants(ctx, orgId, id)) to.push(id);
    if (!to.length) return null;
    const now = Date.now();
    const items = await overnightItems(ctx, orgId, now);
    const waiting = items.filter(needsPerson);
    if (items.some((i) => i.kind === "searching") && now < slot + (waiting.length ? WAIT_MS : GIVE_UP_MS)) {
      await ctx.scheduler.runAfter(RECHECK_MS, internal.overnightEmail.check, { orgId, slot, ...(members ? { members } : {}) });
      return null;
    }
    if (!waiting.length) return null;
    const late: Id<"users">[] = [];
    for (const member of to) if ((await queueMorningEmail(ctx, org, member, now)).late) late.push(member);
    // Nobody gets two emails in a day: these hear of it tomorrow if it still waits. Once is enough, as tomorrow's email carries it either way.
    if (late.length && !members) await ctx.scheduler.runAfter(24 * HOUR, internal.overnightEmail.check, { orgId, slot, members: late });
    return null;
  },
});

export function isOvernightEmail(row: Doc<"outboundMessages">) {
  return row.module === undefined && row.channel === "email" && row.cause.startsWith(CAUSE);
}

/** Asked again at each send: a choice, a role, a review, a task or the day can change while it waits. The next day sends its own. */
export async function overnightEmailVerdict(ctx: MutationCtx, row: Doc<"outboundMessages">): Promise<Verdict | null> {
  const now = Date.now();
  const org = await ctx.db.get(row.orgId);
  if (!org || org.clerkDeletedAt || !("member" in row.to) || row.cause !== CAUSE + today(org, now)) return { state: "refused", reason: "The day it was for is over." };
  const morning = await morningOf(ctx, org, row.to.member, now);
  if (!morning.items.length && !morning.tasks) return { state: "refused", reason: NOTHING_WAITS };
  // What waited when it was queued can be done by now, so it says what waits at this attempt.
  const { subject, body: text } = composeOvernightEmail(org.name, morning, appUrl());
  row.rendered = { subject, text };
  await ctx.db.patch(row._id, { rendered: row.rendered });
  return null;
}
