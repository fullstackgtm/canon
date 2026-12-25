/**
 * Telling an email Canon sent from one its owner sent in Gmail or Outlook (docs/gmail-sending.md). Both reach Canon
 * again: as the `mail_sent` webhook (emailAccounts.logSent) and when conversation intake reads the mailbox
 * (conversations.storeEmail). Neither may put Canon's own on the timeline a second time.
 */
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import { internal } from "../../_generated/api";
import { DAILY_SEND_CAP, DAY_MS } from "./compose";
import { bareMessageId } from "./messageIds";

/**
 * How long before the date on an email Canon can have claimed its send: seconds, since it calls Unipile at once. Kept
 * short, because the member's own email under the same subject may be heard of first. And how far that date can run behind.
 */
const CLAIMED_MS = 2 * 60_000;
const CLOCK_SLACK_MS = 60_000;

const sameSet = (a: readonly string[], b: readonly string[]) => new Set(a).size === new Set(b).size && a.every((x) => b.includes(x));

export type MailboxEmail = {
  messageId: string; inReplyTo?: string; subject: string; at: number;
  /** Everyone on its To and Cc. */
  to: readonly string[];
  /** The ids Unipile gives it, one of which the send may have kept. */
  providerIds?: readonly string[];
};

const line = (subject: string) => subject.replace(/\s+/g, " ").trim().slice(0, 300);

/**
 * Whether Canon sent this email (by hand or for a sequence): its `emailSends` row is written before Unipile is called,
 * so it is there whenever the email is heard of. Unipile's id says so, else the same subject at about the same time to
 * exactly the people Canon sent it to: one person, and whoever was in copy. A send is one email: the first that matches is kept on it
 * (`messageId`), so the owner's next one to the same person is theirs. So is one that answers a reply Canon got after
 * the send. A send recorded as failed that went out after all is not one, so it is logged.
 */
export async function sentByCanon(ctx: MutationCtx, account: Pick<Doc<"emailAccounts">, "_id" | "orgId" | "userId">, m: MailboxEmail): Promise<boolean> {
  const id = bareMessageId(m.messageId);
  const sends = (await ctx.db.query("emailSends")
    .withIndex("by_accountId_and_at", (q) => q.eq("accountId", account._id).gte("at", m.at - DAY_MS).lte("at", m.at + CLOCK_SLACK_MS)).order("desc").take(DAILY_SEND_CAP))
    .filter((s) => s.state !== "failed");
  if (sends.some((s) => s.messageId === id)) return true;
  const answered = m.inReplyTo ? await repliedAt(ctx, account, bareMessageId(m.inReplyTo)) : null;
  const send = sends.find((s) => s.providerId && m.providerIds?.includes(s.providerId))
    ?? sends.find((s) => !s.messageId && s.at >= m.at - CLAIMED_MS && sameSet(m.to, [s.to.toLowerCase(), ...(s.cc ?? [])]) && line(s.subject) === line(m.subject)
      && (answered === null || answered <= s.at));
  if (!send) return false;
  await ctx.db.patch(send._id, { messageId: id });
  if (send.state === "unknown" && (send.onDeal || send.invitation)) await ctx.scheduler.runAfter(0, internal.emailAccounts.heard, { sendId: send._id });
  return true;
}

/** When the reply with this Message-ID reached the member, if Canon told them of it. */
async function repliedAt(ctx: MutationCtx, { orgId, userId }: { orgId: Id<"organizations">; userId: Id<"users"> }, messageId: string): Promise<number | null> {
  const told = await ctx.db.query("notifications")
    .withIndex("by_orgId_and_userId_and_replyMessageId", (q) => q.eq("orgId", orgId).eq("userId", userId).eq("reply.messageId", messageId)).first();
  return told?.reply?.receivedAt ?? null;
}
