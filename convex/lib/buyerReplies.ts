/**
 * Telling a member that a buyer replied to their linked inbox (docs/gmail-sending.md, "Replies"). The notice in the
 * bell is the record: its `reply` says who by id, and whether it still waits on Home. It holds the subject, never the
 * text. It names nobody, because a notice outlives the member's sight of the person: whoever shows one asks
 * buyerReplies.named or .forHome, which read the names with the member's access as it is then.
 *
 * One rule takes a reply off Home: the member emails the person, from Canon or from the linked mailbox itself, or
 * presses Done. Reading the notice or opening the person doesn't, since neither answers anyone; nor does a sequence's
 * own next email (finishSend).
 */
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { currentContact } from "../dealCommittee";
import { workspaceMembers } from "../permissions";
import { answerEnquiries } from "./enquiries";
import { writerOf, type Colleague } from "./email/colleagues";
import { answersAnEmail, type ReplyClass } from "./email/replies";
import { noticeRecipient, writeNotice } from "./notifications";

/** The most waiting replies one member's Home reads. */
const WAITING_READ = 100;
/** Emails to a person read to tell whether this member wrote to them first. */
const SENDS_READ = 50;
/** Entries on a person's log read since their reply, to tell whether this member answered it already. */
const LOG_READ = 50;

export type ReceivedReply = {
  orgId: Id<"organizations">; userId: Id<"users">; contactId: string; from: string; to: string; subject: string; messageId: string; at: number;
  class?: ReplyClass;
  /** The day they asked to hear from the member again, when they named one. */
  backOn?: string;
  /** The language they wrote in. */
  language?: string;
  /** Whom it leads to. When one of them `wrote` it, it answers the member's email to `contactId`, who said nothing themselves. */
  colleagues?: Colleague[];
  /** It waits on Home without a notice in the bell. */
  quiet?: true;
  /** It reads as a person's own email and not a mailing (lib/email/firstEmails.ts), so it waits also when it answers nothing. */
  personal?: true;
};

/** What this mail from a buyer is to the member: an answer to them, or an email of the buyer's own accord (`first`). Null for a teammate's, and for mail that answers nothing and may be a mailing. */
export async function writtenToMember(ctx: QueryCtx, m: ReceivedReply & { inReplyTo?: string }): Promise<"answer" | "first" | null> {
  let is: "answer" | "first" = "answer";
  if (!answersAnEmail(m)) {
    const sends = await ctx.db.query("emailSends").withIndex("by_orgId_and_contactId", (q) => q.eq("orgId", m.orgId).eq("contactId", m.contactId)).order("desc").take(SENDS_READ);
    if (!sends.some((s) => s.userId === m.userId && s.state === "sent")) {
      if (!m.personal) return null;
      is = "first";
    }
  }
  const from = m.from.toLowerCase();
  return (await workspaceMembers(ctx, m.orgId)).some((u) => u.email.toLowerCase() === from) ? null : is;
}

/** Tell the inbox's owner of a reply, or of an email someone in Canon wrote them first, once per message. */
export async function tellReply(ctx: MutationCtx, m: ReceivedReply): Promise<void> {
  const told = await ctx.db.query("notifications")
    .withIndex("by_orgId_and_userId_and_replyMessageId", (q) => q.eq("orgId", m.orgId).eq("userId", m.userId).eq("reply.messageId", m.messageId)).first();
  if (told || !(await noticeRecipient(ctx, m.orgId, m.userId))) return;
  const writer = writerOf(m);
  // A colleague's answer is known by the email it answers.
  const is = writer ? "answer" : await writtenToMember(ctx, m);
  if (!is) return;
  // It was told of while they were not in Canon yet, and is delivered again as somebody adds them: one notice of it stays.
  const before = (await firstEmailsFrom(ctx, m.orgId, m.userId, m.from.toLowerCase())).find((n) => n.firstEmail?.messageId === m.messageId);
  if (before && before.firstEmail!.state !== "waiting") return;
  const said = {
    source: { kind: "module" as const, moduleId: "core:buyer-replies" },
    subject: writer ? "Someone else at a buyer's company answered you" : is === "first" ? "A buyer wrote to you" : "A buyer replied",
    badge: "Reply",
    message: writer ? "See who, and write to them from Home." : "Answer, set a follow-up or start a deal from Home.",
    link: "/dashboard/home",
    reply: {
      state: "waiting" as const, contactId: m.contactId, messageId: m.messageId, subject: m.subject, inbox: m.to, receivedAt: Math.min(m.at, Date.now()), from: m.from.toLowerCase(),
      ...(is === "first" ? { first: true as const } : {}), ...(m.class ? { class: m.class } : {}), ...(m.backOn ? { backOn: m.backOn } : {}), ...(m.language ? { language: m.language } : {}), ...(m.colleagues?.length ? { colleagues: m.colleagues } : {}),
    },
  };
  // The same notice, so a page that is open on it still finds it.
  if (before) await ctx.db.patch(before._id, { ...said, firstEmail: undefined, offBell: undefined });
  const noticeId = before?._id ?? await writeNotice(ctx, m.orgId, m.userId, said);
  if (m.quiet || before) await ctx.db.patch(noticeId, { readAt: Date.now() });
  // What the member wrote to the person emailed since is no answer to their colleague.
  if (writer) return;
  // They may have answered from the mailbox before Canon heard of the reply. An email they were only copied on answers nothing.
  const receivedAt = Math.min(m.at, Date.now());
  const since = await ctx.db.query("observations")
    .withIndex("by_orgId_subjectContactId_observedAt", (q) => q.eq("orgId", m.orgId).eq("subject.contactId", m.contactId).gte("observedAt", receivedAt)).order("desc").take(LOG_READ);
  const answered = since.some(({ body, occurredAt, observedAt }) => body.type === "email" && body.event.kind === "message" && body.event.addressed
    && body.event.userId === m.userId && (occurredAt ?? observedAt) >= receivedAt);
  if (!answered) return;
  const notice = (await waitingNotices(ctx, m.orgId, m.userId)).find((n) => n.reply?.messageId === m.messageId);
  if (notice) await finishReply(ctx, notice, Date.now());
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

/** Every member's notices of a reply this person wrote, under any id of theirs. */
export async function noticesFrom(ctx: QueryCtx, orgId: Id<"organizations">, contactIds: readonly string[]) {
  const pages = await Promise.all(contactIds.map((id) => ctx.db.query("notifications")
    .withIndex("by_orgId_and_replyContactId", (q) => q.eq("orgId", orgId).eq("reply.contactId", id)).order("desc").take(WAITING_READ)));
  return pages.flat().filter((n) => !writerOf(n.reply));
}
/** Those in which they asked to be left alone, as Canon read them. */
export const saysStop = (notice: Doc<"notifications">) => notice.reply?.class === "unsubscribe";

/** Take a reply off Home; its notice is read too. */
export async function finishReply(ctx: MutationCtx, notice: Doc<"notifications">, now: number): Promise<void> {
  if (notice.reply?.state !== "waiting") return;
  // Whom it led to is no longer needed, but for who wrote it, whom the bell still names.
  const { colleagues, ...reply } = notice.reply, writer = writerOf({ colleagues });
  await ctx.db.patch(notice._id, { reply: { ...reply, ...(writer ? { colleagues: [writer] } : {}), state: "done", doneAt: now }, readAt: notice.readAt ?? now });
}

/**
 * The member emailed the person: every reply that had arrived by then is answered. By Canon's clock for an email sent
 * here; `fromMailbox`, for one sent from the mailbox itself, goes by the emails' own dates, since they may answer there
 * before Canon hears of the reply, and by the message it names as the one it answers. It answers their website enquiry too.
 */
export async function answerReplies(ctx: MutationCtx, send: Pick<Doc<"emailSends">, "orgId" | "userId" | "contactId" | "at">, fromMailbox?: { inReplyTo?: string }): Promise<void> {
  for (const { notice, reply, contactId } of await waitingReplies(ctx, send.orgId, send.userId)) {
    const had = fromMailbox ? reply.receivedAt <= send.at || reply.messageId === fromMailbox.inReplyTo : notice.at <= send.at;
    if (contactId === send.contactId && had && !writerOf(reply)) await finishReply(ctx, notice, Date.now());
  }
  await answerEnquiries(ctx, send);
}

/** Addresses of one email looked up among those who wrote first. */
const ADDRESSES_READ = 50;
/** One sender's first emails. */
const FROM_READ = 20;
/** The member's notices of first emails from this address. */
export const firstEmailsFrom = (ctx: QueryCtx, orgId: Id<"organizations">, userId: Id<"users">, from: string) => ctx.db.query("notifications")
  .withIndex("by_orgId_and_userId_and_firstEmailFrom", (q) => q.eq("orgId", orgId).eq("userId", userId).eq("firstEmail.from", from)).take(FROM_READ);

/**
 * The member's email went to these addresses: whoever among them had answered in someone's place has their answer, in
 * Canon or not, and so has whoever had written first, unless they were only copied.
 */
export async function answerAddresses(ctx: MutationCtx, { orgId, userId, at, to, copied = [] }: Pick<Doc<"emailSends">, "orgId" | "userId" | "at"> & { to: readonly string[]; copied?: readonly string[] }): Promise<void> {
  const went = new Set(to.map((address) => address.toLowerCase()));
  for (const notice of await waitingNotices(ctx, orgId, userId)) {
    const writer = writerOf(notice.reply);
    if (writer?.address && went.has(writer.address) && notice.reply!.receivedAt <= at) await finishReply(ctx, notice, Date.now());
  }
  const only = new Set(copied.map((address) => address.toLowerCase()));
  for (const address of [...went].filter((a) => !only.has(a)).slice(0, ADDRESSES_READ)) for (const notice of await firstEmailsFrom(ctx, orgId, userId, address)) {
    if (notice.firstEmail?.state === "waiting" && notice.firstEmail.receivedAt <= at) await ctx.db.patch(notice._id, { firstEmail: { ...notice.firstEmail, state: "done" }, readAt: notice.readAt ?? Date.now() });
  }
}
