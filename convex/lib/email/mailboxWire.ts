"use node";
/**
 * SMTP and IMAP for a person's own mailbox linked with an app password (lib/email/ownMailbox.ts), for Node actions only. Each connection goes to
 * an address checked first, so a server name can't reach the install's private network, and each is encrypted with a
 * certificate valid for that name. Failures come back as MailboxError; a server's own words are never kept.
 */
import { resolveMx } from "node:dns/promises";
import { isIP } from "node:net";
import { Readable } from "node:stream";
import { ImapFlow, type MessageStructureObject } from "imapflow";
import MailComposer from "nodemailer/lib/mail-composer/index.js";
import SMTPConnection from "nodemailer/lib/smtp-connection/index.js";
import { PublicHttpSsrfError, resolvePublicAddresses } from "../../../engine/src/publicHttp.ts";
import type { MailCalendar } from "../linkedin/unipile.ts";
import { parseMime } from "../emailLog/mime.ts";
import { bodyHtml } from "./compose.ts";
import { bareMessageId } from "./messageIds.ts";
import { allowedPrivateHosts, canonMessageId, imapUserOf, isCanonNotice, MailboxError, NOTICE_HEADER, problemOf, rawMailOf, type MailRole } from "./ownMailbox.ts";

export type SmtpPort = 465 | 587;
export type Mailbox = { accountId: string; address: string; name: string | null; imapHost: string; smtpHost: string; smtpPort: SmtpPort; password: string };
export type Outgoing = { messageId: string; to: { address: string; name?: string }; subject: string; html: string; replyTo?: string | null; cc?: readonly string[]; files?: ReadonlyArray<{ name: string; content: Buffer }>; calendar?: MailCalendar; /** Canon's notice to the mailbox's owner. */ notice?: true };

/** What a mailbox sends its owner to show that it can. `reminders`: Canon will send their own notices through it too. */
export const testEmail = (address: string, reminders: boolean): Outgoing => ({
  messageId: canonMessageId(`test-${crypto.randomUUID()}`, address), to: { address }, subject: "Canon can send from this mailbox",
  html: bodyHtml(`Canon sent this from your mailbox to check that it can. You can delete it.\n\nCanon now sends the emails you write in it from here, and reads this inbox to tell you who answered.${reminders ? " It also sends you your own reminders from here, such as tasks due that day. You can turn those off in My work." : ""} To stop, unlink the mailbox under Integrations.`),
});

/** What Canon does with a linked mailbox, however it reaches it: these servers, Google (lib/email/gmailWire.ts) or Microsoft (lib/email/graphWire.ts). */
export type MailWire = {
  /** Sends once. `kept` hears, before the email can go, by which id the mailbox will know it. Answers its Message-ID. */
  send(mail: Outgoing, kept?: (draftId: string, messageId: string) => Promise<void>): Promise<string>;
  /** Put a sent email in Sent, where the mailbox doesn't by itself. */
  file?(mail: Outgoing): Promise<void>;
  draft(mail: Outgoing): Promise<void>;
  places(): Promise<{ inbox: InboxPlace; sent: InboxPlace | null }>;
  fresh(from: { inbox: InboxPlace; sent: InboxPlace | null; since: number }, limit: number): Promise<{ inbox: NewMail; sent: NewMail | null }>;
  past(page: { afterMs: number; cursor?: string; limit: number }): Promise<{ items: RawMail[]; cursor: string | null }>;
  /** The latest emails to or from any of these addresses, which are plain addresses (lib/email/threads.ts). */
  withPerson(addresses: readonly string[], limit: number): Promise<ThreadedMail[]>;
  byId(messageId: string, from?: string): Promise<RawMail[]>;
};

export const serverWire = (box: Mailbox): MailWire => ({
  send: async (mail) => { await sendMail(box, mail); return mail.messageId; },
  file: (mail) => fileInSent(box, mail),
  draft: (mail) => saveDraft(box, mail),
  places: () => readPlaces(box),
  fresh: (from, limit) => newMail(box, from, limit),
  past: (page) => pastMail(box, page),
  withPerson: (addresses, limit) => mailsWith(box, addresses, limit),
  byId: (messageId, from) => mailsById(box, messageId, from),
});

const CONNECT_MS = 10_000;
const REPLY_MS = 30_000;
/** Longer for a send: its files may go up a slow line, and an answer missed leaves its sender guessing. */
const SEND_REPLY_MS = 120_000;
/** Bytes of one email read: headers and text come first, attachments last. */
export const SOURCE_MAX = 512 * 1024;

/** The hosts a domain gets its mail at; none when it can't be asked. */
export const mailHostsOf = (domain: string) => resolveMx(domain).then((mx) => mx.sort((a, b) => a.priority - b.priority).map((m) => m.exchange), () => [] as string[]);

/** The address to connect to: checked to be public, unless whoever runs the install named the host. */
async function addressOf(host: string): Promise<string> {
  if (isIP(host)) throw new MailboxError("private_host", host);
  if (allowedPrivateHosts(process.env.CANON_MAIL_HOSTS).has(host)) return host;
  try {
    const found = await resolvePublicAddresses(host);
    // Containers often have no IPv6 route.
    return (found.find((a) => a.family === 4) ?? found[0]).address;
  } catch (cause) {
    throw new MailboxError(cause instanceof PublicHttpSsrfError ? "private_host" : "unreachable", host);
  }
}

/** The email as it goes over the wire. */
export const compose = (box: Pick<Mailbox, "address" | "name">, mail: Outgoing, headers: Record<string, string> = {}): Promise<Buffer> => new MailComposer({
  from: { name: box.name ?? "", address: box.address },
  to: [{ name: mail.to.name ?? "", address: mail.to.address }],
  ...(mail.cc?.length ? { cc: [...mail.cc] } : {}),
  subject: mail.subject,
  html: mail.html,
  text: parseMime(`Content-Type: text/html; charset=utf-8\r\n\r\n${mail.html}`).text,
  messageId: `<${mail.messageId}>`,
  // Marked as a machine's, so no out-of-office note answers it.
  headers: { ...headers, ...(mail.notice ? { [NOTICE_HEADER]: "1", "auto-submitted": "auto-generated" } : {}) },
  // A calendar part beside the text, which mail programs show as an invitation, and the same as a file.
  ...(mail.calendar ? { icalEvent: { method: mail.calendar.method, content: mail.calendar.text, filename: "invite.ics" } } : {}),
  attachments: (mail.files ?? []).map((f) => ({ filename: f.name, content: f.content, contentType: "application/pdf" })),
  ...(mail.replyTo ? { inReplyTo: `<${mail.replyTo}>`, references: [`<${mail.replyTo}>`] } : {}),
  disableFileAccess: true,
  disableUrlAccess: true,
}).compile().build();

/**
 * Send one email. Throws MailboxError; "unconfirmed" is the only one after which the email may have gone: its text
 * was on its way (the stream had been read) when the server stopped answering. It goes to everyone or to nobody: a
 * server that takes some of the addresses never gets the text.
 */
export async function sendMail(box: Mailbox, mail: Outgoing): Promise<void> {
  const source = await compose(box, mail);
  const host = await addressOf(box.smtpHost);
  let handed = false;
  // nodemailer notes in it whom the server refused.
  const envelope: { from: string; to: string[]; size: number; rejected?: string[] } = { from: box.address, to: [mail.to.address, ...(mail.cc ?? [])], size: source.length };
  let refuse = (_: MailboxError) => {};
  const text = new Readable({ read() {
    if (envelope.rejected?.length) return refuse(new MailboxError("recipient", box.smtpHost));
    handed = true;
    this.push(source);
    this.push(null);
  } });
  const smtp = new SMTPConnection({
    host, port: box.smtpPort, secure: box.smtpPort === 465, requireTLS: true,
    tls: { servername: box.smtpHost, minVersion: "TLSv1.2" }, name: box.address.slice(box.address.lastIndexOf("@") + 1),
    connectionTimeout: CONNECT_MS, greetingTimeout: CONNECT_MS, socketTimeout: SEND_REPLY_MS,
  });
  try {
    await new Promise<void>((resolve, reject) => {
      refuse = reject;
      const fail = (cause: unknown) => reject(new MailboxError(problemOf(cause, "smtp", handed), box.smtpHost));
      smtp.once("error", fail);
      smtp.once("end", () => fail(null));
      smtp.connect((cause) => {
        if (cause) return fail(cause);
        smtp.login({ user: box.address, pass: box.password }, (refused) => {
          if (refused) return fail(refused);
          smtp.send(envelope, text, (failed) => (failed ? fail(failed) : resolve()));
        });
      });
    });
  } finally {
    // A late error on a connection being closed has nobody to tell.
    smtp.on("error", () => {});
    smtp.close();
  }
}

/** Sign in over IMAP, do one thing, and sign out. */
async function reading<T>(box: Mailbox, work: (imap: ImapFlow) => Promise<T>): Promise<T> {
  const host = await addressOf(box.imapHost);
  const imap = new ImapFlow({
    host, port: 993, secure: true, servername: box.imapHost, tls: { servername: box.imapHost, minVersion: "TLSv1.2" },
    auth: { user: imapUserOf(box.address, box.imapHost), pass: box.password },
    logger: false, disableAutoIdle: true, connectionTimeout: CONNECT_MS, greetingTimeout: CONNECT_MS, socketTimeout: REPLY_MS,
  });
  imap.on("error", () => {});
  try {
    await imap.connect();
    const out = await work(imap);
    await imap.logout().catch(() => {});
    return out;
  } catch (cause) {
    throw cause instanceof MailboxError ? cause : new MailboxError(problemOf(cause, "imap"), box.imapHost);
  } finally {
    imap.close();
  }
}

export type InboxPlace = { uidValidity: string; lastUid: number };

/** Open a folder without marking anything read. */
async function open(imap: ImapFlow, box: Mailbox, path: string) {
  try {
    return await imap.mailboxOpen(path, { readOnly: true });
  } catch {
    throw new MailboxError("inbox", box.imapHost);
  }
}

export type RawMail = ReturnType<typeof rawMailOf>;
/** With the thread the mailbox itself has the email in, where it says one. */
export type ThreadedMail = RawMail & { thread_id?: string };

/** The files on an email, as Unipile's API lists them. From its structure: a file can lie past the bytes that are read. */
function filesIn(part: MessageStructureObject | undefined): NonNullable<RawMail["attachments"]> {
  if (!part) return [];
  if (part.childNodes?.length && part.type !== "message/rfc822") return part.childNodes.flatMap(filesIn);
  const name = part.dispositionParameters?.filename ?? part.parameters?.name;
  const isText = part.type === "text/plain" || part.type === "text/html";
  if (!name && part.disposition !== "attachment" && (isText || part.type.startsWith("multipart/"))) return [];
  return [{ name: name ?? "", mime: part.type, ...(part.id ? { cid: part.id } : {}), ...(part.disposition ? { inline: part.disposition === "inline" } : {}) }];
}

async function mailsAt(imap: ImapFlow, box: Mailbox, uids: number[], role: MailRole, uidValidity: string, files = false, threads = false): Promise<Array<{ uid: number; at: number; mail: ThreadedMail | null }>> {
  const out: Array<{ uid: number; at: number; mail: ThreadedMail | null }> = [];
  if (!uids.length) return out;
  for await (const m of imap.fetch(uids, { uid: true, internalDate: true, flags: true, source: { start: 0, maxLength: SOURCE_MAX }, ...(files ? { bodyStructure: true } : {}), ...(threads ? { threadId: true } : {}) }, { uid: true })) {
    const date = new Date(m.internalDate ?? NaN).getTime();
    const at = Number.isFinite(date) ? date : Date.now();
    if (!m.source || m.flags?.has("\\Draft") || (files && m.flags?.has("\\Deleted"))) { out.push({ uid: m.uid, at, mail: null }); continue; }
    const parsed = parseMime(new Uint8Array(m.source), { quotes: true });
    if (isCanonNotice(parsed, box.address)) { out.push({ uid: m.uid, at, mail: null }); continue; }
    out.push({ uid: m.uid, at, mail: { ...rawMailOf(parsed, {
      accountId: box.accountId, inbox: box.address, id: `${role}:${uidValidity}:${m.uid}`, at,
      role: parsed.from?.email === box.address ? "sent" : role, source: m.source.toString("latin1"), ...(files ? { attachments: filesIn(m.bodyStructure) } : {}),
    }), ...(threads && m.threadId ? { thread_id: m.threadId } : {}) } });
  }
  return out.sort((a, b) => a.uid - b.uid);
}

/** The highest UID in the open folder. Not every server says which comes next. */
async function lastUidOf(imap: ImapFlow, folder: { uidNext?: number; exists: number }): Promise<number> {
  if (Number.isFinite(folder.uidNext)) return Math.max(0, folder.uidNext! - 1);
  const last = folder.exists > 0 ? await imap.fetchOne("*", { uid: true }) : false;
  return last ? last.uid : 0;
}

export type NewMail = { place: InboxPlace; mails: Array<{ uid: number; at: number; mail: RawMail | null }>; more: boolean };

/** The emails that match. A server that refuses to look is a failure, never an empty folder. */
async function search(imap: ImapFlow, box: Mailbox, query: Parameters<ImapFlow["search"]>[0]): Promise<number[]> {
  const uids = await imap.search(query, { uid: true });
  if (!uids) throw new MailboxError("inbox", box.imapHost);
  return uids;
}

/** Where a folder stood at `since`, by when each email came in. */
async function placeAt(imap: ImapFlow, box: Mailbox, folder: { uidNext?: number; exists: number }, since: number): Promise<number> {
  // SINCE knows only days, in the server's own time zone.
  const uids = folder.exists > 0 ? await search(imap, box, { since: new Date(since - 86_400_000) }) : [];
  let first = Infinity;
  if (uids.length) for await (const m of imap.fetch(uids, { uid: true, internalDate: true }, { uid: true })) {
    if (new Date(m.internalDate ?? NaN).getTime() >= since) first = Math.min(first, m.uid);
  }
  return Number.isFinite(first) ? first - 1 : lastUidOf(imap, folder);
}

/** A folder's mail after `from`, oldest first, up to `limit`. One never read, or that the server numbered afresh, is read from `since`. */
async function newIn(imap: ImapFlow, box: Mailbox, path: string, role: MailRole, known: InboxPlace | null, since: number, limit: number): Promise<NewMail> {
  const folder = await open(imap, box, path);
  const uidValidity = String(folder.uidValidity);
  const from = known?.uidValidity === uidValidity ? known : { uidValidity, lastUid: await placeAt(imap, box, folder, since) };
  if (folder.uidNext <= from.lastUid + 1) return { place: from, mails: [], more: false };
  // "n:*" also answers the last email when it is older than n.
  const uids = (await search(imap, box, { uid: `${from.lastUid + 1}:*` })).filter((u) => u > from.lastUid).sort((a, b) => a - b);
  return { place: from, mails: await mailsAt(imap, box, uids.slice(0, limit), role, uidValidity), more: uids.length > limit };
}

const folderOf = async (imap: ImapFlow, use: string) => (await imap.list()).find((f) => f.specialUse === use && !f.flags.has("\\Noselect"))?.path ?? null;

const noFolder = (cause: unknown) => { if (cause instanceof MailboxError && cause.problem === "inbox") return null; throw cause; };

const endOf = async (imap: ImapFlow, box: Mailbox, path: string): Promise<InboxPlace> => {
  const folder = await open(imap, box, path);
  return { uidValidity: String(folder.uidValidity), lastUid: await lastUidOf(imap, folder) };
};

/** Sign in, read the inbox's latest email, and say where it and Sent end now, so only later mail is new. */
export const readPlaces = (box: Mailbox): Promise<{ inbox: InboxPlace; sent: InboxPlace | null }> => reading(box, async (imap) => {
  const inbox = await endOf(imap, box, "INBOX");
  if (imap.mailbox && imap.mailbox.exists > 0) await imap.fetchOne("*", { uid: true, envelope: true });
  const path = await folderOf(imap, "\\Sent");
  return { inbox, sent: path ? await endOf(imap, box, path).catch(noFolder) : null };
});

/** What arrived in the inbox and what went out into Sent since each was read. A mailbox without a Sent folder that opens still has its inbox read. */
export const newMail = (box: Mailbox, from: { inbox: InboxPlace; sent: InboxPlace | null; since: number }, limit: number): Promise<{ inbox: NewMail; sent: NewMail | null }> => reading(box, async (imap) => {
  const inbox = await newIn(imap, box, "INBOX", "inbox", from.inbox, from.since, limit);
  const path = await folderOf(imap, "\\Sent");
  return { inbox, sent: path ? await newIn(imap, box, path, "sent", from.sent, from.since, limit).catch(noFolder) : null };
});

/** A page of the mailbox's mail since `afterMs`, newest first: all of it where the server has such a folder (Gmail), else the inbox, then Sent. */
export const pastMail = (box: Mailbox, page: { afterMs: number; cursor?: string; limit: number }): Promise<{ items: RawMail[]; cursor: string | null }> => reading(box, async (imap) => {
  const all = await folderOf(imap, "\\All");
  const sent = all ? null : await folderOf(imap, "\\Sent");
  const folders: Array<{ path: string; role: MailRole }> = all ? [{ path: all, role: "inbox" }] : [{ path: "INBOX", role: "inbox" }, ...(sent ? [{ path: sent, role: "sent" as const }] : [])];
  const [index, before] = (page.cursor ?? "0:0").split(":").map(Number);
  const folder = folders[index];
  if (!folder) return { items: [], cursor: null };
  const opened = folder.role === "sent" ? await open(imap, box, folder.path).catch(noFolder) : await open(imap, box, folder.path);
  if (!opened) return { items: [], cursor: null };
  const uids = (await search(imap, box, { since: new Date(page.afterMs) })).filter((u) => !before || u < before).sort((a, b) => b - a);
  const picked = uids.slice(0, page.limit);
  const mails = await mailsAt(imap, box, picked, folder.role, String(opened.uidValidity));
  const next = uids.length > picked.length ? `${index}:${picked[picked.length - 1]}` : index + 1 < folders.length ? `${index + 1}:0` : null;
  return { items: mails.flatMap((m) => (m.mail && m.at >= page.afterMs ? [m.mail] : [])).reverse(), cursor: next };
});

/** The latest emails with someone: from all mail where the server has such a folder (Gmail), else from the inbox, the archive and Sent. */
const mailsWith = (box: Mailbox, addresses: readonly string[], limit: number): Promise<ThreadedMail[]> => reading(box, async (imap) => {
  const all = await folderOf(imap, "\\All");
  const paths = all ? [all] : ["INBOX", await folderOf(imap, "\\Archive"), await folderOf(imap, "\\Sent")];
  const mails: ThreadedMail[] = [];
  for (const path of paths) {
    const folder = path && (path === "INBOX" || path === all ? await open(imap, box, path) : await open(imap, box, path).catch(noFolder));
    if (!folder || !folder.exists) continue;
    const uids = await search(imap, box, { or: addresses.flatMap((address) => [{ from: address }, { to: address }, { cc: address }]) });
    const latest = uids.sort((a, b) => b - a).slice(0, limit);
    mails.push(...(await mailsAt(imap, box, latest, "inbox", String(folder.uidValidity), false, true)).flatMap(({ mail }) => mail ?? []));
  }
  return mails.sort((a, b) => Date.parse(b.date) - Date.parse(a.date)).slice(0, limit);
});

const NOT_KEPT = new Set(["\\Trash", "\\Junk", "\\Drafts", "\\Sent", "\\All"]);
/** Folders looked in for one email, the likely ones first. */
const FOLDERS_MAX = 30;

/** The email with this Message-ID, wherever its owner filed it; none once it is deleted. */
export const mailsById = (box: Mailbox, messageId: string, from?: string): Promise<RawMail[]> => reading(box, async (imap) => {
  const id = bareMessageId(messageId);
  const all = await folderOf(imap, "\\All");
  const rank = (f: { path: string; specialUse?: string }) => (f.path === "INBOX" ? 0 : f.specialUse === "\\Archive" ? 1 : 2);
  const paths = all ? [all] : (await imap.list()).filter((f) => !f.flags.has("\\Noselect") && !NOT_KEPT.has(f.specialUse ?? ""))
    .sort((a, b) => rank(a) - rank(b)).slice(0, FOLDERS_MAX).map((f) => f.path);
  const mails: RawMail[] = [];
  for (const path of paths) {
    const folder = path === "INBOX" || path === all ? await open(imap, box, path) : await open(imap, box, path).catch(noFolder);
    if (!folder?.exists) continue;
    const uids = await search(imap, box, { header: { "message-id": id } });
    const found = (await mailsAt(imap, box, uids.slice(-5), "inbox", String(folder.uidValidity), true)).flatMap(({ mail }) => (mail && bareMessageId(mail.message_id) === id ? [mail] : []));
    mails.push(...found);
    // Another email with the same id may be in a folder before theirs.
    if (found.some((mail) => !from || mail.from_attendee?.identifier.toLowerCase() === from)) break;
  }
  return mails;
});

/** Save an email in the mailbox's drafts. */
export async function saveDraft(box: Mailbox, mail: Outgoing): Promise<void> {
  const source = await compose(box, mail);
  await reading(box, async (imap) => {
    const drafts = await folderOf(imap, "\\Drafts");
    if (!drafts) throw new MailboxError("no_folder", box.imapHost);
    await imap.append(drafts, source, ["\\Draft", "\\Seen"]);
  });
}

/** Put a sent email in Sent, unless it is there: some servers keep no copy of what they send. */
export async function fileInSent(box: Mailbox, mail: Outgoing): Promise<void> {
  const source = await compose(box, mail);
  await reading(box, async (imap) => {
    const sent = await folderOf(imap, "\\Sent");
    if (!sent) return;
    await open(imap, box, sent);
    if ((await search(imap, box, { header: { "message-id": mail.messageId } })).length === 0) await imap.append(sent, source, ["\\Seen"]);
  });
}
