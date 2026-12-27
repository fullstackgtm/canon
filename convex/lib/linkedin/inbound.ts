/**
 * Replies arriving through Unipile's webhooks (docs/deal-plays.md, DP4): a
 * LinkedIn message someone sent one of Canon's senders, and an email that
 * landed in a linked Gmail inbox. Before this a reply was noticed only when
 * the replier's next cadence message came due. Pure parsers: they read only
 * the fields Canon needs and return null for anything else.
 *
 * A cadence reply (`linkedinReplyOf`) carries ids only, never text, and our own
 * messages are not replies. Conversation intake (docs/conversation-intake.md)
 * reads more, for accounts whose owner turned it on: `linkedinMessageOf` keeps the
 * text of every 1:1 message, the ones the account sent included. The webhook
 * route asks whether the account opted in before it keeps anything.
 */
import { bareMessageId, headerIds } from "../email/messageIds.ts";
import { isAutomated, sentByMachine } from "../email/replies.ts";
import { htmlToText, markQuotes } from "../emailLog/mime.ts";

const str = (x: unknown) => (typeof x === "string" && x.trim() ? x.trim() : null);
const obj = (x: unknown) => (x && typeof x === "object" ? (x as Record<string, unknown>) : null);
const when = (x: unknown) => {
  const t = typeof x === "number" ? x : typeof x === "string" ? Date.parse(x) : Number.NaN;
  return Number.isFinite(t) && t > 0 ? t : null;
};

export type LinkedinReply = { accountId: string; chatId: string; messageId: string; senderProviderId: string; at: number | null };

/** A LinkedIn message someone else sent (Unipile `messaging` source, `message_received`). */
export function linkedinReplyOf(body: unknown): LinkedinReply | null {
  const b = obj(body);
  if (!b || b.event !== "message_received") return null;
  const type = str(b.account_type);
  if (type && type.toUpperCase() !== "LINKEDIN") return null;
  const sender = obj(b.sender);
  const accountId = str(b.account_id);
  const chatId = str(b.chat_id);
  const messageId = str(b.message_id);
  const senderProviderId = str(sender?.attendee_provider_id);
  if (!accountId || !chatId || !messageId || !senderProviderId) return null;
  // A message the account itself sent (from LinkedIn directly, or our own send echoing back) is not a reply.
  const self = str(obj(b.account_info)?.user_id);
  if (b.is_sender === true || (self && self === senderProviderId)) return null;
  return { accountId, chatId, messageId, senderProviderId, at: when(b.timestamp) };
}

/** Who the account is talking to in a 1:1 chat: LinkedIn's provider id, and the name and profile link when given. */
export type Counterpart = { providerId: string; name: string | null; profileUrl: string | null };

export type LinkedinMessage = {
  accountId: string; chatId: string; messageId: string; direction: "in" | "out"; at: number | null;
  /** The sender's provider id. */
  from: string; text: string; counterpart: Counterpart;
};

/** At most this much of a message's text is kept. */
export const MESSAGE_TEXT_MAX = 50_000;

const attendeeOf = (x: unknown): Counterpart | null => {
  const a = obj(x);
  const providerId = str(a?.attendee_provider_id);
  return providerId ? { providerId, name: str(a?.attendee_name), profileUrl: str(a?.attendee_profile_url) } : null;
};

/**
 * Any message in a 1:1 LinkedIn chat, either way (Unipile `message_received`), for conversation intake. Null for
 * group chats, spam, sponsored messages and events (reactions, read receipts), and when the other person is unknown.
 */
export function linkedinMessageOf(body: unknown): LinkedinMessage | null {
  const b = obj(body);
  if (!b || b.event !== "message_received") return null;
  const type = str(b.account_type);
  if (type && type.toUpperCase() !== "LINKEDIN") return null;
  const accountId = str(b.account_id);
  const chatId = str(b.chat_id);
  const messageId = str(b.message_id);
  const sender = attendeeOf(b.sender);
  if (!accountId || !chatId || !messageId || !sender || b.is_event === true || b.is_event === 1) return null;
  const folders = Array.isArray(b.folder) ? b.folder.map((f) => String(f).toUpperCase()) : [];
  if (folders.some((f) => f.includes("SPAM")) || /sponsored/i.test(str(b.chat_content_type) ?? "")) return null;
  const self = str(obj(b.account_info)?.user_id);
  const out = b.is_sender === true || b.is_sender === 1 || (self !== null && self === sender.providerId);
  const others = (Array.isArray(b.attendees) ? b.attendees : []).flatMap((a) => attendeeOf(a) ?? [])
    .filter((a) => a.providerId !== self && !(out && a.providerId === sender.providerId));
  const distinct = new Map([...others, ...(out ? [] : [sender])].map((a) => [a.providerId, a]));
  if (b.is_group === true || distinct.size !== 1) return null;
  const counterpart = [...distinct.values()][0];
  return {
    accountId, chatId, messageId, direction: out ? "out" : "in", at: when(b.timestamp), from: sender.providerId,
    text: (typeof b.message === "string" ? b.message : "").slice(0, MESSAGE_TEXT_MAX), counterpart,
  };
}

export type MailPerson = { email: string; name?: string };

/** One name and address on an email, as Unipile gives them; null without an address. */
export function mailPersonOf(raw: unknown): MailPerson | null {
  const r = obj(raw);
  const email = str(r?.identifier)?.toLowerCase();
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;
  const name = str(r?.display_name);
  return name && name.toLowerCase() !== email ? { email, name: name.slice(0, 200) } : { email };
}

/** An email's headers by lowercased name, the first of each. */
export function mailHeadersOf(mail: Record<string, unknown>): Map<string, string> {
  const headers = new Map<string, string>();
  for (const h of Array.isArray(mail.headers) ? mail.headers : []) {
    const name = str(obj(h)?.name)?.toLowerCase();
    const value = str(obj(h)?.value);
    if (name && value && !headers.has(name)) headers.set(name, value);
  }
  return headers;
}

export type EmailReply = {
  accountId: string; from: string; fromName: string | null; subject: string; body: string; inReplyTo: string | null; messageId: string; at: number | null;
  /** Unipile's id, to read the email again. */
  emailId: string | null;
  /** To and Cc. */
  recipients: MailPerson[];
  /** What its headers say, where they came along: the emails before it, latest first, and whether a machine answered for the person (`automatic`), or it or a mailing list wrote it. */
  headers: { references: string[]; automatic: boolean; automated: boolean } | null;
  /** The mailbox put it with spam or advertising itself. */
  aside?: true;
};
/** Folders and labels a mailbox sorts what nobody asked for into: Gmail's tabs, junk and trash. */
const ASIDE = /SPAM|JUNK|TRASH|DELETED|CATEGORY_(PROMOTIONS|SOCIAL|FORUMS)/;
/** The most people on one email that are read. */
const RECIPIENTS_READ = 30;
/** A thread's emails read, latest first. */
const REFERENCES_READ = 20;
/** What a received email's headers say of the ones before it and of who sent it. */
export const threadHeaders = (headers: ReadonlyMap<string, string>, from: string) => ({ references: headerIds(headers.get("references")).reverse().slice(0, REFERENCES_READ), automatic: sentByMachine(headers), automated: sentByMachine(headers) || isAutomated(headers, from) });

/** A received email as emailActions.receive takes it. */
export const receivedArgs = ({ accountId, fromName, inReplyTo, at, emailId, headers, ...mail }: EmailReply) => ({
  unipileAccountId: accountId, ...mail, ...(fromName ? { fromName } : {}), ...(inReplyTo ? { inReplyTo } : {}), ...(at ? { at } : {}), ...(emailId ? { emailId } : {}), ...(headers ? { headers } : {}),
});

/** A received email's HTML as plain text, a quoted email behind ">". */
export const plainOf = (html: string) => htmlToText(markQuotes(html));

/** An email received in a linked inbox (Unipile `email` source, `mail_received`). Sent mail is ignored. */
export function emailReplyOf(body: unknown): EmailReply | null {
  const b = obj(body);
  if (!b || b.event !== "mail_received") return null;
  const folders = Array.isArray(b.folders) ? b.folders.map((f) => String(f).toUpperCase()) : [];
  if (folders.some((f) => f.includes("SENT") || f.includes("DRAFT")) || str(b.role)?.toLowerCase() === "sent") return null;
  const accountId = str(b.account_id);
  const from = str(obj(b.from_attendee)?.identifier)?.toLowerCase() ?? null;
  const messageId = str(b.message_id) ?? str(b.email_id);
  if (!accountId || !from || !from.includes("@") || !messageId) return null;
  const text = (str(b.body_plain) ?? plainOf(str(b.body) ?? "")).slice(0, 50_000);
  const parent = str(obj(b.in_reply_to)?.message_id);
  const inReplyTo = parent ? bareMessageId(parent).slice(0, 300) : null;
  // Bare, as conversation intake keys the same email (lib/conversations/email.ts), so the two lines meet.
  const recipients = [...new Map([b.to_attendees, b.cc_attendees].flatMap((list) => (Array.isArray(list) ? list : [])).flatMap((p) => mailPersonOf(p) ?? []).map((p) => [p.email, p])).values()].slice(0, RECIPIENTS_READ);
  return {
    accountId, from, fromName: mailPersonOf(b.from_attendee)?.name ?? null, subject: (str(b.subject) ?? "").slice(0, 300), body: text, inReplyTo, messageId: bareMessageId(messageId).slice(0, 300), at: when(b.date),
    emailId: str(b.email_id) ?? str(b.id), recipients, headers: Array.isArray(b.headers) && b.headers.length ? threadHeaders(mailHeadersOf(b), from) : null,
    ...(["spam", "junk", "trash"].includes(str(b.role)?.toLowerCase() ?? "") || folders.some((f) => ASIDE.test(f)) ? { aside: true } : {}),
  };
}
