/** Accounts at Unipile. Each is one connection's: a member's mailbox, their LinkedIn or their calendar. */
import { internal } from "../_generated/api";
import type { MutationCtx, QueryCtx } from "../_generated/server";

/** The calendars read through this account: one, or two while one takes the other's place. */
export const feedsOf = (ctx: QueryCtx, account: string) => ctx.db.query("calendarFeeds").withIndex("by_hosted_account", (q) => q.eq("hosted.account", account)).take(2);

/** Whether a member's calendar is read through this account. */
export const isCalendarsAccount = async (ctx: QueryCtx, account: string): Promise<boolean> => (await feedsOf(ctx, account)).length > 0;

/** Whether a mailbox or a LinkedIn that is still linked uses this account. */
export async function isAnothersAccount(ctx: QueryCtx, account: string): Promise<boolean> {
  const mailbox = await ctx.db.query("emailAccounts").withIndex("by_unipileAccountId", (q) => q.eq("unipileAccountId", account)).first();
  const linkedin = await ctx.db.query("linkedinAccounts").withIndex("by_unipileAccountId", (q) => q.eq("unipileAccountId", account)).first();
  return [mailbox, linkedin].some((row) => row !== null && row.status !== "disconnected");
}

/** Whether anything of anybody's still goes through this account. */
export const isUsedAccount = async (ctx: QueryCtx, account: string): Promise<boolean> => await isCalendarsAccount(ctx, account) || isAnothersAccount(ctx, account);

/** Remove an account at Unipile, where Canon's way in and what it costs end, unless something still uses it. */
export async function dropUnusedAccount(ctx: MutationCtx, account: string): Promise<void> {
  if (await isUsedAccount(ctx, account)) return;
  await ctx.scheduler.runAfter(0, internal.linkedinActions.deleteRemote, { unipileAccountId: account });
}
