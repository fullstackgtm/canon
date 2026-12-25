/**
 * What a person is told about their tasks while they are away (docs/icp-auto-import.md, "Follow-ups due today"): the
 * ones due this morning, and that a teammate gave them one. A notice outlives its reader's access and workspace admins
 * read the outbox, so neither names a task or its record: My work does, with the reader's access as it is then.
 */
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { accessAs, roleIn } from "../permissions";
import { hiddenFields, may } from "./access";
import { TASK_SOURCE } from "./approvalNotice";
import { awaitsLogin } from "./clerkRoles";
import { writeNotice } from "./notifications";
import { localTime, zoneOf } from "./timeZone";

/** The minute of the workspace's day its members are told of what is due. */
export const MORNING = 8 * 60;
/** Tasks one person has due on one day that are read. */
const DUE_READ = 200;
/** A teammate handing over several tasks within this makes one notice. */
const GIVEN_WINDOW_MS = 3_600_000;
const GIVEN_READ = 20;
/** The fields My work lists by: it shows nothing to a role that any of them is hidden from. */
const LISTED_BY = ["ownerId", "status", "dueDate"];

/** The member, when they are active here, can sign in and their role lets them open their own tasks in My work. */
async function taskReader(ctx: QueryCtx, orgId: Id<"organizations">, userId: Id<"users">): Promise<Doc<"users"> | null> {
  const user = await ctx.db.get(userId);
  const role = user && !user.isHidden && !awaitsLogin(user.clerkUserId) ? await roleIn(ctx, user, orgId) : null;
  if (!role) return null;
  const access = await accessAs(ctx, orgId, userId, role);
  const hidden = hiddenFields(access, "task");
  return may(access, "task", "read") && !LISTED_BY.some((f) => hidden.includes(f)) ? user : null;
}

/** When a field was given the value the row shows. */
function setAt(row: Doc<"recordRows">, field: string): number {
  const factId = row.meta[field]?.factId;
  return row.fields[field]?.candidates.find((c) => c.factId === factId)?.observedAt ?? 0;
}

/**
 * How many of a member's open tasks are due today, in the workspace's time zone. A due date or owner set since this
 * morning is left out: whoever set it was here, and a teammate's hand-over has its own notice. So is a task as a
 * workspace import brought it: nothing acts after one until a person here does, by setting its date or owner.
 */
export async function tasksDueToday(ctx: QueryCtx, org: Doc<"organizations">, userId: Id<"users">, now: number): Promise<number> {
  const { date, minute } = localTime(now, zoneOf(org));
  if (!await taskReader(ctx, org._id, userId)) return 0;
  const rows = await ctx.db.query("recordRows").withIndex("by_object_and_dueDay_and_orgId_and_dueOwnerId", (q) =>
    q.eq("object", "task").eq("due.day", date).eq("orgId", org._id).eq("due.ownerId", userId)).take(DUE_READ);
  const morning = Math.floor(now / 60_000) * 60_000 - (minute - MORNING) * 60_000;
  const archive = await ctx.db.query("workspaceImports").withIndex("by_orgId", (q) => q.eq("orgId", org._id)).order("desc").first();
  return rows.filter((r) => {
    const last = Math.max(setAt(r, "dueDate"), setAt(r, "ownerId"));
    return last < morning && last >= (archive?.startedAt ?? 0);
  }).length;
}

type Row = { lifecycle: Doc<"recordRows">["lifecycle"]; values: Record<string, unknown> };
const isOpen = (row: Row) => row.lifecycle.status === "active" && row.values.status !== "completed";
const text = (x: unknown) => (typeof x === "string" && x ? x : null);

/** What a task's row is found by: the day it is due while it is open, and its owner. */
export const dueOf = (row: Row): NonNullable<Doc<"recordRows">["due"]> => ({ day: isOpen(row) ? text(row.values.dueDate) : null, ownerId: text(row.values.ownerId) });

export const dueSentence = (count: number) => (count === 1 ? "1 task is due today" : `${count} tasks are due today`);

/** Who gave whom a task in this transaction: a bulk hand-over writes its notice once. */
const given = new WeakMap<object, Map<string, "one" | "several">>();

/** After a person's write to a task: tell its new owner, unless that is the person. A rule, a CRM or an import tells nobody. */
export async function tellNewOwner(ctx: MutationCtx, orgId: Id<"organizations">, by: string, before: Row | null, after: Row): Promise<void> {
  const owner = typeof after.values.ownerId === "string" ? ctx.db.normalizeId("users", after.values.ownerId) : null;
  const giver = ctx.db.normalizeId("users", by);
  if (!owner || !giver || owner === giver || before?.values.ownerId === owner || !isOpen(after)) return;
  const told = given.get(ctx) ?? new Map<string, "one" | "several">();
  given.set(ctx, told);
  const pair = `${giver}:${owner}`;
  const already = told.get(pair);
  if (already === "several") return;
  if (!already && !await taskReader(ctx, orgId, owner)) return;
  const name = (await ctx.db.get(giver))?.name || "A teammate";
  const now = Date.now();
  const unread = await ctx.db.query("notifications").withIndex("by_orgId_userId_readAt", (q) => q.eq("orgId", orgId).eq("userId", owner).eq("readAt", undefined)).order("desc").take(GIVEN_READ);
  const notice = unread.find((n) => n.source.kind === "module" && n.source.moduleId === TASK_SOURCE && n.source.key === giver && n.at > now - GIVEN_WINDOW_MS);
  told.set(pair, notice ? "several" : "one");
  if (notice) await ctx.db.patch(notice._id, { subject: `${name} gave you tasks`, message: "Open My work to see them.", at: now });
  else await writeNotice(ctx, orgId, owner, { source: { kind: "module", moduleId: TASK_SOURCE, key: giver }, subject: `${name} gave you a task`, message: "Open My work to see it.", link: "/dashboard/tasks" });
}
