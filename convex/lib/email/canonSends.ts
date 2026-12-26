/**
 * Telling an email Canon sent from one its owner sent in Gmail or Outlook (docs/gmail-sending.md). Both reach Canon
 * again: as the `mail_sent` webhook (emailAccounts.logSent) and when conversation intake reads the mailbox
 * (conversations.storeEmail). Neither may put Canon's own on the timeline a second time.
 */
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { internal } from "../../_generated/api";
import { currentContact } from "../../dealCommittee";
import { emailMessageKey } from "../conversations/intake";
import { DAILY_SEND_CAP, DAY_MS } from "./compose";
import { bareMessageId, messageIdForms } from "./messageIds";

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
  const send = sends.find((s) => (s.providerId && m.providerIds?.includes(s.providerId)) || (s.draftId && m.providerIds?.includes(s.draftId)))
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

/** People one email of the member's went to that are read. */
const WRITTEN_READ = 20;

/** The member's own email that an answer names: who in Canon it is logged on, whom it was addressed to first, the addresses known to be on it, and whether it also went to someone whose address was not kept. */
export type Written = { contactIds: string[]; on: string[]; others: boolean };

/** The member's own email with one of these Message-IDs, the first that is known. A teammate's, which their inbox was copied on, is not theirs. */
export async function writtenTo(ctx: QueryCtx, { orgId, userId }: { orgId: Id<"organizations">; userId: Id<"users"> }, messageIds: readonly string[]): Promise<Written | null> {
  const current = (ids: string[]) => Promise.all([...new Set(ids)].map(async (id) => await currentContact(ctx, orgId, id) ?? id));
  const mailboxes = new Set((await ctx.db.query("emailAccounts").withIndex("by_userId", (q) => q.eq("userId", userId)).take(50)).map((a) => a.address.toLowerCase()));
  for (const given of messageIds) {
    const id = bareMessageId(given);
    const known = await ctx.db.query("emailSends").withIndex("by_orgId_and_userId_and_messageId", (q) => q.eq("orgId", orgId).eq("userId", userId).eq("messageId", id)).first();
    // From a person's own mailbox the send names its email (lib/email/ownMailbox.ts canonMessageId), so it is known before Sent is read.
    const named = known ? null : ctx.db.normalizeId("emailSends", /^canon-([^@:]+)(?::new)?@/.exec(id)?.[1] ?? "");
    const send = known ?? (named && await ctx.db.get(named));
    if (send && send.orgId === orgId && send.userId === userId && send.state !== "failed") {
      return { contactIds: await current([send.contactId]), on: [send.to, ...send.cc ?? []].map((a) => a.toLowerCase()), others: false };
    }
    const lines = (await Promise.all(messageIdForms(id).map((form) => ctx.db.query("observations")
      .withIndex("by_orgId_bodyKey", (q) => q.eq("orgId", orgId).eq("body.key", emailMessageKey(form))).take(WRITTEN_READ)))).flat();
    const people = lines.flatMap(({ subject, body }) => (subject.object === "contact" && body.type === "email" && body.event.kind === "message" && body.event.direction === "out" && body.event.userId === userId && mailboxes.has(body.event.from.toLowerCase())
      ? [{ contactId: subject.contactId, to: body.event.to.toLowerCase().split(/[\s,]+/).filter(Boolean), addressed: body.event.addressed === true, others: body.event.others === true }] : []));
    if (people.length) return { contactIds: await current(people.sort((a, b) => Number(b.addressed) - Number(a.addressed)).map((p) => p.contactId)), on: [...new Set(people.flatMap((p) => p.to))], others: people.some((p) => p.others) };
  }
  return null;
}
