/**
 * Telling a member that a buyer replied to their linked inbox (docs/gmail-sending.md, "Replies"). The notice in the
 * bell is the record: its `reply` says who by id, and whether it still waits on Home. It holds the subject, never the
 * text. It names nobody, because a notice outlives the member's sight of the person: whoever shows one asks
 * buyerReplies.named or .forHome, which read the names with the member's access as it is then.
 *
 * One rule takes a reply off Home: the member emails the person from Canon, or presses Done. Reading the notice or
 * opening the person doesn't, since neither answers anyone; nor does a sequence's own next email (finishSend).
 */
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { currentContact } from "../dealCommittee";
import { workspaceMembers } from "../permissions";
import { answersAnEmail, type ReplyClass } from "./email/replies";
import { noticeRecipient, writeNotice } from "./notifications";

/** The most waiting replies one member's Home reads. */
const WAITING_READ = 100;
/** Emails to a person read to tell whether this member wrote to them first. */
const SENDS_READ = 50;

export type ReceivedReply = {
  orgId: Id<"organizations">; userId: Id<"users">; contactId: string; from: string; to: string; subject: string; messageId: string; at: number;
  class?: ReplyClass;
};

/** Tell the inbox's owner of a reply, once per message. Mail that answers nothing, or comes from a teammate, tells no one. */
export async function tellReply(ctx: MutationCtx, m: ReceivedReply): Promise<void> {
  const told = await ctx.db.query("notifications")
    .withIndex("by_orgId_and_userId_and_replyMessageId", (q) => q.eq("orgId", m.orgId).eq("userId", m.userId).eq("reply.messageId", m.messageId)).first();
  if (told || !(await noticeRecipient(ctx, m.orgId, m.userId))) return;
  if (!answersAnEmail(m)) {
    const sends = await ctx.db.query("emailSends").withIndex("by_orgId_and_contactId", (q) => q.eq("orgId", m.orgId).eq("contactId", m.contactId)).order("desc").take(SENDS_READ);
    if (!sends.some((s) => s.userId === m.userId && s.state === "sent")) return;
  }
  const from = m.from.toLowerCase();
  if ((await workspaceMembers(ctx, m.orgId)).some((u) => u.email.toLowerCase() === from)) return;
  await writeNotice(ctx, m.orgId, m.userId, {
    source: { kind: "module", moduleId: "core:buyer-replies" },
    subject: "A buyer replied",
    badge: "Reply",
    message: "Answer, set a follow-up or start a deal from Home.",
    link: "/dashboard/home",
    reply: {
      state: "waiting", contactId: m.contactId, messageId: m.messageId, subject: m.subject, inbox: m.to, receivedAt: Math.min(m.at, Date.now()),
      ...(m.class ? { class: m.class } : {}),
    },
  });
}

/** A member's notices of replies that wait, newest first. */
export const waitingNotices = (ctx: QueryCtx, orgId: Id<"organizations">, userId: Id<"users">) => ctx.db.query("notifications")
  .withIndex("by_orgId_and_userId_and_replyState", (q) => q.eq("orgId", orgId).eq("userId", userId).eq("reply.state", "waiting")).order("desc").take(WAITING_READ);

/** Those replies, each under the person it is about now: a merged person's are their survivor's. */
export async function waitingReplies(ctx: QueryCtx, orgId: Id<"organizations">, userId: Id<"users">) {
  const rows = await waitingNotices(ctx, orgId, userId);
  const current = new Map<string, string>();
  for (const { reply } of rows) {
    if (reply && !current.has(reply.contactId)) current.set(reply.contactId, await currentContact(ctx, orgId, reply.contactId) ?? reply.contactId);
  }
  return rows.flatMap((n) => (n.reply ? [{ notice: n, reply: n.reply, contactId: current.get(n.reply.contactId)! }] : []));
}

/** Take a reply off Home; its notice is read too. */
export async function finishReply(ctx: MutationCtx, notice: Doc<"notifications">, now: number): Promise<void> {
  if (notice.reply?.state !== "waiting") return;
  await ctx.db.patch(notice._id, { reply: { ...notice.reply, state: "done" }, readAt: notice.readAt ?? now });
}

/** The member emailed the person from Canon: every reply that had arrived by then is answered. */
export async function answerReplies(ctx: MutationCtx, send: Pick<Doc<"emailSends">, "orgId" | "userId" | "contactId" | "at">): Promise<void> {
  for (const { notice, contactId } of await waitingReplies(ctx, send.orgId, send.userId)) {
    if (contactId === send.contactId && notice.at <= send.at) await finishReply(ctx, notice, Date.now());
  }
}
