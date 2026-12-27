/**
 * The part of the morning email about Home (convex/homeMorning.ts): what kind of day it is, in Home's order. It counts
 * and names nobody, as workspace admins can read the outbox and an email outlives its reader's access.
 */
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { readerOf, roleBasesOf } from "../permissions";
import { navSettings } from "../recipeViews";
import { memberCaller, type ActionCaller } from "../records";
import { viewerAccessHash } from "./access";
import { artifactSha256 } from "./artifactVersioning";
import type { homeOf } from "./homeOrder";
import { localTime, wallIn, zoneOf } from "./timeZone";

const HOUR = 3_600_000, DAY = 24 * HOUR;
/** Whoever still works past midnight is on the day before. */
const DAY_STARTS_MS = 4 * HOUR;
/** Home is read from this minute of the day, a few people at a time, so it is known when the email goes at eight (lib/dueTasks.ts MORNING). */
const READ_FROM = 7 * 60 + 30, READ_SPREAD = 25;
/** Until then the morning's email waits for a Home that is still to be read, or read again (convex/homeMorning.ts). */
const READ_BY = 9 * 60;
/** Later than this it is no morning any more. */
export const READ_UNTIL = 12 * 60;
/** Someone who doesn't open Canon hears of Home on the next mornings, then once a week, then no more until they open it again. */
const DAILY = 3, WEEKLY = 2;
/** Nor is anything read for them after this long. */
export const AWAY_MS = 30 * DAY;

const WORDS = {
  wrote: ["buyer waits for an answer", "buyers wait for an answer"],
  meeting: ["meeting today", "meetings today"],
  booking: ["booked meeting to settle", "booked meetings to settle"],
  outcome: ["past meeting without an outcome", "past meetings without an outcome"],
  follow_up: ["overdue follow-up", "overdue follow-ups"],
  task: ["task due today", "tasks due today"],
  asked: ["buyer who asked for a call", "buyers who asked for a call"],
  renewal: ["customer whose next sale comes up", "customers whose next sale comes up"],
  silent: ["person who hasn't answered", "people who haven't answered"],
  account: ["company to start", "companies to start"],
  call: ["person to call", "people to call"],
  reach: ["person to write to", "people to write to"],
  lost: ["lost buyer to try again", "lost buyers to try again"],
  deal: ["deal that needs a decision", "deals that need a decision"],
} as const;
type Kind = keyof typeof WORDS;
export type HomePart = { kind: Kind; n: number };
const KINDS = Object.keys(WORDS) as Kind[];
/** What the choice about tasks covers too: turned off there, it doesn't come back in this part. */
const ABOUT_TASKS: ReadonlySet<string> = new Set<Kind>(["task", "follow_up"]);

export const partWords = ({ kind, n }: HomePart) => `${n} ${WORDS[kind][n === 1 ? 0 : 1]}`;

/** `state`: "ask" once it ended and nobody has said how it went (lib/meetings.ts). */
type Met = { startAt: number; state: string };
type Items = { items: ReadonlyArray<Pick<ReturnType<typeof homeOf>["items"][number], "kind"> & { row: unknown; meetings: readonly Met[] }>; deals: readonly unknown[] };

/** Home's rows by what they ask for, each buyer once as there, and every meeting. `dayAt`: the calendar day a time falls on. */
export function homeParts({ items, deals }: Items, today: string, dayAt: (at: number) => string): HomePart[] {
  const counts = new Map<Kind, number>();
  const add = (kind: Kind, n = 1) => n && counts.set(kind, (counts.get(kind) ?? 0) + n);
  const met = ({ startAt, state }: Met) => add(state !== "ahead" && state !== "now" ? "outcome" : state === "now" || dayAt(startAt) <= today ? "meeting" : "booking");
  const due = (day: string | null | undefined) => add(day === today ? "task" : "follow_up");
  for (const item of items) {
    if (item.kind === "enquiry" || item.kind === "reply" || item.kind === "first_email") add("wrote");
    else if (item.kind === "meeting" || item.kind === "meeting_over") met(item.row as Met);
    else if (item.kind === "task") due((item.row as { dueDate: string }).dueDate);
    else if (item.kind === "no_reply") add("silent");
    else if (item.kind === "call") {
      const call = item.row as { reason: string; phone: unknown; task: { dueDate: string | null } | null };
      if (call.reason === "due") due(call.task?.dueDate);
      else add(call.reason === "asked" ? "asked" : call.phone ? "call" : "reach");
    } else add(item.kind);
    for (const m of item.meetings) met(m);
  }
  add("deal", deals.length);
  return KINDS.flatMap((kind) => (counts.has(kind) ? [{ kind, n: counts.get(kind)! }] : []));
}

/** Home's reads for someone who wants to hear of no tasks: what Home would show under a follow-up then stands by itself, and is counted. A call due for one is as good as made. */
export const withoutTasks = <C extends { reason: string }, R extends { tasks?: unknown; calls?: { rows: C[] } | null }>(reads: R): R => ({
  ...reads, tasks: undefined, ...(reads.calls ? { calls: { ...reads.calls, rows: reads.calls.rows.map((c) => (c.reason === "due" ? { ...c, reason: "handled" } : c)) } } : {}),
});

/** Home's parts with the tasks due today, which the tasks' own part counts too: once, whichever knows of more. */
export function withTasks(parts: readonly HomePart[], tasks: number): HomePart[] {
  const n = Math.max(tasks, parts.find((p) => p.kind === "task")?.n ?? 0);
  return KINDS.flatMap((kind) => (kind === "task" ? (n ? [{ kind, n }] : []) : parts.filter((p) => p.kind === kind)));
}

/** When Home is next read for someone: on the first workday morning after the day it is, `days` on or later. */
export function nextMorning(now: number, zone: string, userId: string, days = 1): number {
  let day = Date.parse(localTime(now - DAY_STARTS_MS, zone).date) + days * DAY;
  while ([0, 6].includes(new Date(day).getUTCDay())) day += DAY;
  const spread = [...userId].reduce((n, c) => (n * 31 + c.charCodeAt(0)) % READ_SPREAD, 0);
  return wallIn(zone, day + (READ_FROM + spread) * 60_000);
}

/** The next morning for someone who had this many of these emails since they last opened Canon; undefined: none until they open it again. */
export const morningAfter = (emailed: number, now: number, zone: string, userId: string): number | undefined =>
  (emailed < DAILY ? nextMorning(now, zone, userId) : emailed < DAILY + WEEKLY ? nextMorning(now, zone, userId, 7) : undefined);

export const homeMorningOf = (ctx: QueryCtx | MutationCtx, orgId: Id<"organizations">, userId: Id<"users">) =>
  ctx.db.query("homeMornings").withIndex("by_orgId_and_userId", (q) => q.eq("orgId", orgId).eq("userId", userId)).unique();

/**
 * A member as Home is read for them now, and `sight`: one word for all that decides which of its rows they get, so it
 * changes when any of it does. null for whoever is no active member here or can't sign in. Taken in one read, so the
 * word is about this caller.
 */
export async function sightOf(ctx: QueryCtx | MutationCtx, orgId: Id<"organizations">, userId: Id<"users">): Promise<{ caller: ActionCaller; hidden: readonly string[]; sight: string } | null> {
  const as = { orgId, userId }, reader = await readerOf(ctx, as);
  if (!reader) return null;
  const caller = memberCaller(reader, as), hidden = (await navSettings(ctx, orgId, caller.role)).hidden;
  const sight = await artifactSha256({
    access: await viewerAccessHash(orgId, userId, caller.access), hidden: [...hidden].sort(),
    base: (await roleBasesOf(ctx, orgId))[caller.role] ?? null, capabilities: [...caller.capabilities ?? []].sort(),
  });
  return { caller, hidden, sight };
}

/** What Home had for a member this morning, if they may still see what it was counted from and haven't opened Canon since, which clears it. */
export async function homeToday(ctx: MutationCtx, org: Doc<"organizations">, userId: Id<"users">, today: string, withTaskParts: boolean): Promise<HomePart[]> {
  const read = (await homeMorningOf(ctx, org._id, userId))?.read;
  if (!read || read.day !== today || read.sight !== (await sightOf(ctx, org._id, userId))?.sight) return [];
  return (read.parts as HomePart[]).filter((p) => p.kind in WORDS && (withTaskParts || !ABOUT_TASKS.has(p.kind)));
}

/** Whether Home is still to be read for a member this morning. The one email of the day waits for it, or it would go without that part. */
export async function homeStillRead(ctx: MutationCtx, org: Doc<"organizations">, userId: Id<"users">, now: number): Promise<boolean> {
  const zone = zoneOf(org), { date, minute } = localTime(now, zone);
  const nextAt = (await homeMorningOf(ctx, org._id, userId))?.nextAt;
  return minute < READ_BY && nextAt !== undefined && localTime(nextAt, zone).date <= date;
}
