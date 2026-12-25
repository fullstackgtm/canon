/**
 * The one way Canon says "this connection needs you": a member's mailbox, calendar or ChatGPT plan, or the workspace's HubSpot or
 * Salesforce. Whoever learns that a connection stopped calls `stopped`, and whoever learns that it works calls
 * `restored`; both may be called again and again. The person who can fix it hears of a stop once, in the bell, and Home
 * says it until it is over (convex/connectionStops.ts).
 */
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { internal } from "../_generated/api";
import { couldAnswer } from "./mailGap";

const DAY = 86_400_000;
/** A stop that is over within this long was no one's concern. */
const GRACE_MS = 10 * 60_000;
/** One the provider may repair by itself gets this long. */
const PASSING_GRACE_MS = DAY;
/** The bell speaks of one connection at most this often, however often it stops. */
export const QUIET_MS = DAY;
/** The email service first fills in its own copy of a mailbox that came back. */
const CATCH_UP_AFTER_MS = 2 * 60_000;
const OWN_READ = 100;

type Stop = Doc<"connectionStops">;
type Connection = Pick<Stop, "orgId" | "userId" | "kind" | "ref" | "address" | "provider">;

export const stopOf = (ctx: QueryCtx, ref: string) => ctx.db.query("connectionStops").withIndex("by_ref", (q) => q.eq("ref", ref)).unique();
export const ownStops = (ctx: QueryCtx, userId: Id<"users">) => ctx.db.query("connectionStops").withIndex("by_userId", (q) => q.eq("userId", userId)).take(OWN_READ);

const tellLater = (ctx: MutationCtx, id: Id<"connectionStops">, openedAt: number, passing: boolean) =>
  ctx.scheduler.runAfter(passing ? PASSING_GRACE_MS : GRACE_MS, internal.connectionStops.tell, { id, openedAt });

/** The connection stopped. `since`: what came in before then is in Canon. `passing`: the provider may repair it by itself. */
export async function stopped(ctx: MutationCtx, connection: Connection, { since, passing = false }: { since: number; passing?: boolean }): Promise<void> {
  const row = await stopOf(ctx, connection.ref);
  if (row && row.endedAt === undefined) {
    // What looked passing needs a person after all.
    if (!row.passing || passing) return;
    await ctx.db.patch(row._id, { passing: undefined });
    await tellLater(ctx, row._id, row.openedAt, false);
    return;
  }
  const openedAt = Date.now();
  const fresh = { ...connection, passing: passing || undefined, since, openedAt, shownAt: undefined, noticeIds: undefined, endedAt: undefined };
  if (row) await ctx.db.patch(row._id, fresh);
  const id = row?._id ?? await ctx.db.insert("connectionStops", fresh);
  await tellLater(ctx, id, openedAt, passing);
}

async function settleNotices(ctx: MutationCtx, row: Stop) {
  for (const id of row.noticeIds ?? []) {
    const notice = await ctx.db.get(id);
    if (notice && notice.readAt === undefined) await ctx.db.patch(id, { readAt: Date.now() });
  }
}

/** The connection works. Its message goes away, and a mailbox's mail from the gap is read. */
export async function restored(ctx: MutationCtx, ref: string): Promise<void> {
  const row = await stopOf(ctx, ref);
  if (!row || row.endedAt !== undefined) return;
  const now = Date.now();
  await settleNotices(ctx, row);
  await ctx.db.patch(row._id, {
    endedAt: now,
    // What an earlier stop left to read is still to be read.
    ...(row.kind === "mailbox" ? { missed: { from: Math.min(row.since, row.missed?.from ?? Infinity), to: now } } : {}),
  });
  if (row.kind === "mailbox") await ctx.scheduler.runAfter(CATCH_UP_AFTER_MS, internal.emailActions.catchUp, { ref, endedAt: now });
}

/** The connection was removed on purpose: nothing needs anyone. */
export async function forget(ctx: MutationCtx, ref: string): Promise<void> {
  const row = await stopOf(ctx, ref);
  if (!row) return;
  await settleNotices(ctx, row);
  await ctx.db.delete(row._id);
}

/** A mailbox whose mail Canon has not read: from when, and until when (null: it is still stopped). */
export type Unread = { address: string; from: number; until: number | null };

/** What the member's mailboxes hold that Canon has not read. */
export const mailGaps = async (ctx: QueryCtx, orgId: Id<"organizations">, userId: Id<"users">) =>
  (await ownStops(ctx, userId)).flatMap((row): Array<{ ref: string; gap: Unread }> => {
    if (row.kind !== "mailbox" || row.orgId !== orgId) return [];
    const { missed, endedAt, since, address = "", lost = [] } = row;
    const open = endedAt === undefined ? [{ from: Math.min(since, missed?.from ?? Infinity), until: null }]
      : missed ? [{ from: missed.from, until: missed.to }] : [];
    return [...open, ...lost.map(({ from, to }) => ({ from, until: to })).reverse()].map((gap) => ({ ref: row.ref, gap: { address, ...gap } }));
  });

/** Which of the member's unread mail could answer an email. */
export async function unreadMail(ctx: QueryCtx, orgId: Id<"organizations">, userId: Id<"users">) {
  const gaps = await mailGaps(ctx, orgId, userId);
  /** `accountId`: the mailbox it went out of; null when Canon can't tell, so any of them could hold the answer. */
  return (email: { sentAt: number; accountId: string | null }): Unread | null =>
    gaps.find(({ ref, gap }) => (email.accountId === null || email.accountId === ref) && couldAnswer(gap, email.sentAt))?.gap ?? null;
}
