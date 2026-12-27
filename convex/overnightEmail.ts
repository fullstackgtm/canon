/**
 * The one email a member gets in the morning: imports that wait for a person (docs/icp-auto-import.md, "The morning
 * after"), tasks due today (convex/dueTasks.ts) and what waits on Home (convex/homeMorning.ts). Each part has its own choice (noticeMode in lib/outbound/queue.ts),
 * on until a member turns it off. It goes through the outbox and its gate, at most once per member and workspace day,
 * whichever part is ready first, and carries the others too: none goes before the hour the tasks are told.
 */
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, type MutationCtx } from "./_generated/server";
import { HOME_SOURCE, IMPORT_SOURCE, TASK_SOURCE } from "./lib/approvalNotice";
import { dueSentence, MORNING, tasksDueToday } from "./lib/dueTasks";
import { homeStillRead, homeToday, partWords, withTasks, type HomePart } from "./lib/homeMorning";
import type { Verdict } from "./lib/outbound/gate";
import { noticeMode, queueWorkspaceEmail, wake } from "./lib/outbound/queue";
import { NOTIFY_MAX } from "./lib/notifications";
import { importsDaily, mayReview, needsPerson, overnightItems, type OvernightItem } from "./lib/overnight";
import { appUrl } from "./lib/runtimeConfig";
import { localTime, wallIn, zoneOf } from "./lib/timeZone";
import { inWorkspace } from "./lib/workspaceLink";
import { workspaceMembers } from "./permissions";

const HOUR = 3_600_000;
const CAUSE = "overnight:";
const NOTHING_WAITS = "Nothing the member wants to hear of waits any more.";
const RECHECK_MS = HOUR / 2, HOME_RECHECK_MS = 5 * 60_000;
/** With something to send, searches still running are waited for this long; with nothing yet, this long. */
const WAIT_MS = 3 * HOUR;
const GIVE_UP_MS = 12 * HOUR;

const wants = async (ctx: MutationCtx, orgId: Id<"organizations">, userId: Id<"users">) =>
  await noticeMode(ctx, orgId, userId, IMPORT_SOURCE) !== "off" && mayReview(ctx, orgId, userId);

/** What one member's email says: the imports that wait, how many of their tasks are due and what waits on Home, each only if they want it. */
type Morning = { items: OvernightItem[]; tasks: number; home: HomePart[] };
const isQuiet = ({ items, tasks, home }: Morning) => !items.length && !tasks && !home.length;
/** Kinds of thing the subject names. The email lists them all. */
const IN_SUBJECT = 3;

/** A page of `org` in Canon, opened in that workspace whichever one they had open last. */
const linker = (site: string | null, workspace: string) => (href: string) => (site ? inWorkspace(new URL(href, site), workspace) : null);

export function composeOvernightEmail(org: Pick<Doc<"organizations">, "name" | "clerkOrgId">, { items, tasks, home }: Morning, site: string | null) {
  const link = linker(site, org.clerkOrgId), at = (words: string, href: string) => (site ? `\n${words}: ${link(href)}` : "");
  const day = home.length ? withTasks(home, tasks).map(partWords) : [];
  const name = org.name.replace(/[\s\p{Cc}\p{Cf}]+/gu, " ").trim();
  const subject = day.length ? `${day.slice(0, IN_SUBJECT).join(", ")} in ${name}`
    : tasks ? `${dueSentence(tasks)} in ${name}`
    : items[0]?.kind === "review" ? `New matches to review in ${name}`
    : items[0]?.kind === "blocked" ? `Finish a review to restart your daily import in ${name}` : `Your daily import is paused in ${name}`;
  const off = (href: string) => (site ? `: ${link(href)}` : ".");
  const choices = [
    ...(day.length ? ["The part about Home comes on workdays. If you don't open Canon, it comes less often and then stops.", `Turn it off at the end of Home${off("/dashboard/home#morning-email")}`] : []),
    ...(tasks ? [`Turn off the part about tasks in My work${off("/dashboard/tasks")}`] : []),
    ...(items.length ? [`Turn off the part about imports under Daily imports on Home${off("/dashboard/home#daily-imports")}`] : []),
  ];
  const body = [
    ...(day.length ? [`This waits for you today:\n${day.map((words) => `- ${words}`).join("\n")}${at("Open Home", "/dashboard/home")}`] : []),
    ...(tasks && !day.length ? [`${dueSentence(tasks)}. Finish ${tasks === 1 ? "it" : "them"} or move ${tasks === 1 ? "it" : "them"} to another day.${at("Open My work", "/dashboard/tasks#today")}`] : []),
    ...items.map((i) => `${i.notice ?? ""}${at(i.action, i.href)}`),
    `This is from ${name}.${org.clerkOrgId.startsWith("org_") ? "" : " If a link doesn't open, switch to that workspace first."}`,
    ["Canon sends this at most once a day, and only when something waits for you.", ...choices].join("\n"),
  ].join("\n\n");
  return { subject, body };
}

async function morningOf(ctx: MutationCtx, org: Doc<"organizations">, userId: Id<"users">, now: number): Promise<Morning> {
  const tasks = await noticeMode(ctx, org._id, userId, TASK_SOURCE) !== "off";
  const imports = await importsDaily(ctx, org._id) && await wants(ctx, org._id, userId);
  return {
    items: imports ? (await overnightItems(ctx, org._id, now)).filter(needsPerson) : [],
    tasks: tasks ? await tasksDueToday(ctx, org, userId, now) : 0,
    home: await noticeMode(ctx, org._id, userId, HOME_SOURCE) === "off" ? [] : await homeToday(ctx, org, userId, today(org, now), tasks),
  };
}

/** The workspace day an email belongs to: one cause, so one email, per member and day. */
const today = (org: Doc<"organizations">, now: number) => localTime(now, zoneOf(org)).date;

/** Queue a member's email for today with what waits for them now. `late`: today's already went, so this has to wait. `home`: it is still to go and tells of Home. */
export async function queueMorningEmail(ctx: MutationCtx, org: Doc<"organizations">, member: Id<"users">, now: number): Promise<{ late: boolean; home: boolean }> {
  const morning = await morningOf(ctx, org, member, now);
  const home = morning.home.length > 0;
  if (isQuiet(morning)) return { late: false, home };
  const zone = zoneOf(org), notBefore = Math.max(now, wallIn(zone, Date.parse(today(org, now)) + MORNING * 60_000));
  const row = await queueWorkspaceEmail(ctx, { orgId: org._id, to: { member }, ...composeOvernightEmail(org, morning, appUrl()), cause: CAUSE + today(org, now), notBefore });
  if (row.state === "refused" && (await ctx.db.get(row.id))?.reason === NOTHING_WAITS) {
    // It was dropped unsent because all it told of was done, and something waits again.
    await ctx.db.patch(row.id, { state: "queued", reason: undefined, notBefore });
    await wake(ctx);
    return { late: false, home };
  }
  // One still in the outbox is written again from what waits when it is sent.
  const goes = row.state === "queued" || row.state === "held";
  return { late: !row.created && !goes, home: home && goes };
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
  if (await noticeMode(ctx, row.orgId, row.to.member, HOME_SOURCE) !== "off" && await homeStillRead(ctx, org, row.to.member, now)) return { state: "held", notBefore: now + HOME_RECHECK_MS, reason: "Canon is still reading what waits on Home." };
  const morning = await morningOf(ctx, org, row.to.member, now);
  if (isQuiet(morning)) return { state: "refused", reason: NOTHING_WAITS };
  // What waited when it was queued can be done by now, so it says what waits at this attempt.
  const { subject, body: text } = composeOvernightEmail(org, morning, appUrl());
  row.rendered = { subject, text };
  await ctx.db.patch(row._id, { rendered: row.rendered });
  return null;
}
