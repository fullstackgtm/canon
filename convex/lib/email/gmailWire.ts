"use node";
/**
 * The Gmail API for a mailbox its owner signed in to with Google (lib/email/google.ts), for Node actions only: the same
 * things lib/email/mailboxWire.ts does over SMTP and IMAP, with the same failures. Every call goes to one host of
 * Google's, over 443, and a calendar's (lib/calendar/signedIn.ts) to another. Google's own words are never kept.
 */
import { parseMime } from "../emailLog/mime.ts";
import { GMAIL } from "./google.ts";
import { compose, SOURCE_MAX, type InboxPlace, type MailWire, type NewMail, type Outgoing, type RawMail, type ThreadedMail } from "./mailboxWire.ts";
import { bareMessageId } from "./messageIds.ts";
import { CANON_ID_HEADER, GOOGLE, isCanonNotice, MailboxError, needsPerson, rawMailOf, type MailProblem, type MailRole } from "./ownMailbox.ts";
import { askWith, GROUP, orElse, placesOf, SEND_REPLY_MS, STAYED, WHOLE, type Ask, type SignedInBox, type Tokens } from "./signInWire.ts";

const failed = (problem: MailProblem) => new MailboxError(problem, GOOGLE);
const ME = "/gmail/v1/users/me";
/** `path`: at the Gmail API, or a whole address at another of Google's. */
const ask = (box: Tokens, path: string, init?: Ask) => askWith(box, GOOGLE, new URL(path, GMAIL).href, init);

const LIMITED = /rate.?limit|dailyLimit|quotaExceeded|RESOURCE_EXHAUSTED/i;
/** What an answer other than success means, where nothing may have been sent. Google names a reason in one of three places. */
async function problemIn(response: Response): Promise<MailProblem> {
  const said = await response.text().catch(() => "");
  if (/SERVICE_DISABLED|accessNotConfigured/.test(said)) return "api_off";
  if (/SCOPE_INSUFFICIENT|insufficientPermissions/.test(said)) return "signin";
  if (/Mail service not enabled|notACalendarUser/i.test(said)) return "no_mailbox";
  if (response.status === 429 || response.status === 408 || response.status >= 500 || LIMITED.test(said)) return "busy";
  if (response.status === 413 || /too large/i.test(said)) return "too_large";
  if (/Invalid (To|Cc) header|Recipient address/i.test(said)) return "recipient";
  return response.status === 403 ? "blocked" : "refused";
}

/** Google counts requests by the minute. One it turns away is made again, a few times over a bit more than that. */
const WAITS_MS = [5_000, 20_000, 40_000];
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Read something; null when it isn't there. Nothing asked for this way changes the mailbox. */
async function find(box: Tokens, path: string, init?: Ask): Promise<Response | null> {
  for (let tries = 0; ; tries++) {
    const response = await ask(box, path, init).catch(orElse("busy", GOOGLE));
    if (response.ok) return response;
    if (response.status === 404) { await response.body?.cancel(); return null; }
    const again = tries < WAITS_MS.length && (response.status === 429 || (response.status === 403 && LIMITED.test(await response.clone().text().catch(() => ""))));
    if (!again) throw failed(await problemIn(response));
    await response.body?.cancel();
    await pause(WAITS_MS[tries]);
  }
}
export async function read<T>(box: Tokens, path: string): Promise<T> {
  const response = await find(box, path);
  if (!response) throw failed("refused");
  return await response.json().catch(() => { throw failed("busy"); }) as T;
}
const query = (options: Record<string, string | readonly string[]>) => new URLSearchParams(Object.entries(options).flatMap(([name, value]) => [value].flat().map((one) => [name, one]))).toString();

const profile = (box: Tokens) => read<{ emailAddress?: unknown; historyId?: unknown }>(box, `${ME}/profile`);
/** Whose mailbox a sign-in opened. */
export async function whoSignedIn(token: string): Promise<{ address: string; name: string | null }> {
  return { address: String((await profile({ token: async () => token })).emailAddress ?? "").trim().toLowerCase(), name: null };
}

type Named = { id?: unknown; threadId?: unknown };
const idOf = (m: Named | undefined) => (typeof m?.id === "string" ? m.id : null);

/** The mailbox's emails with this Message-ID, spam and deleted ones left out. */
const withMessageId = async (box: Tokens, messageId: string) => (await read<{ messages?: Named[] }>(box, `${ME}/messages?${query({ q: `rfc822msgid:${bareMessageId(messageId)}`, maxResults: "5" })}`)).messages ?? [];

/** An email's source and what Gmail is told beside it. Gmail puts an answer in its thread only when told which one. */
async function parcel(box: SignedInBox, mail: Outgoing, wrap: (message: { threadId?: string }) => object, headers?: Record<string, string>): Promise<Ask> {
  const source = await compose(box, mail, headers);
  const thread = mail.replyTo ? (await withMessageId(box, mail.replyTo))[0]?.threadId : undefined;
  const boundary = `canon-${crypto.randomUUID()}`;
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(wrap(typeof thread === "string" ? { threadId: thread } : {}))}\r\n--${boundary}\r\nContent-Type: message/rfc822\r\n\r\n`),
    source, Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return { method: "POST", body: new Uint8Array(body), headers: { "Content-Type": `multipart/related; boundary="${boundary}"` }, wait: SEND_REPLY_MS };
}
const UPLOAD = `/upload${ME}`;

/**
 * Send one email, in one request that is never made twice. Only "unconfirmed" says it may have gone. Google may give it
 * another Message-ID, so the id Canon gave it is in a header as well, and the one it has now is answered.
 */
async function send(box: SignedInBox, mail: Outgoing): Promise<string> {
  const response = await ask(box, `${UPLOAD}/messages/send?uploadType=multipart`, await parcel(box, mail, (message) => message, { [CANON_ID_HEADER]: mail.messageId })).catch(orElse("unconfirmed", GOOGLE));
  if (!response.ok) {
    if (!STAYED.has(response.status)) throw failed("unconfirmed");
    const problem = await problemIn(response);
    throw failed(problem === "busy" ? "limit" : problem);
  }
  // It went. Should this not be answered, the next read of Sent says it (ownMailbox.settle).
  const id = idOf(await response.json().catch(() => undefined) as Named | undefined);
  const sent = id && await read<{ payload?: { headers?: Array<{ name?: unknown; value?: unknown }> } }>(box, `${ME}/messages/${id}?${query({ format: "metadata", metadataHeaders: "Message-ID" })}`).catch(() => null);
  const named = sent && sent.payload?.headers?.find((h) => /^message-id$/i.test(String(h.name)))?.value;
  return typeof named === "string" ? bareMessageId(named) : mail.messageId;
}

/** Labels of what its owner didn't keep, or hasn't sent. */
const NOT_MAIL = new Set(["DRAFT", "TRASH", "SPAM"]);
/** The text before an email's source, the start of the source, and the text after it: a large file on the email is passed over and never held. */
async function sourceIn(response: Response): Promise<{ about: string; raw: string }> {
  const most = Math.ceil(SOURCE_MAX / 3) * 4, decoder = new TextDecoder();
  let about = "", raw = "", inside = false, done = false;
  const reader = response.body!.getReader();
  for (;;) {
    const part = await reader.read();
    if (part.done) return { about, raw };
    let text = decoder.decode(part.value, { stream: true });
    if (!inside && !done) {
      about += text;
      const start = /"raw"\s*:\s*"/.exec(about);
      if (!start) continue;
      text = about.slice(start.index + start[0].length);
      about = about.slice(0, start.index + start[0].length);
      inside = true;
    }
    if (inside) {
      const end = text.indexOf('"');
      if (raw.length < most) raw += text.slice(0, end < 0 ? undefined : end).slice(0, most - raw.length);
      if (end < 0) continue;
      [inside, done, text] = [false, true, text.slice(end)];
    }
    about += text;
  }
}

/** One email. `mail` is null when it is gone, isn't one its owner kept or sent, or is Canon's own notice; `at` is null when it is gone. */
async function mailOf(box: SignedInBox, id: string, role: MailRole, attachments?: RawMail["attachments"]): Promise<{ at: number | null; mail: RawMail | null }> {
  let response: Response | null;
  try {
    response = await find(box, `${ME}/messages/${id}?${query({ format: "raw", fields: "labelIds,internalDate,raw" })}`, { wait: SEND_REPLY_MS });
  } catch (cause) {
    // One Google can't give can't hold up the rest.
    if (cause instanceof MailboxError && cause.problem !== "busy" && !needsPerson(cause.problem)) return { at: null, mail: null };
    throw cause;
  }
  if (!response) return { at: null, mail: null };
  const { about, raw } = await sourceIn(response).catch(() => { throw failed("busy"); });
  let told: { labelIds?: unknown; internalDate?: unknown };
  try { told = JSON.parse(about) as typeof told; } catch { throw failed("busy"); }
  const source = Buffer.from(raw.replace(/\\u003d|=/g, ""), "base64url").subarray(0, SOURCE_MAX);
  const parsed = parseMime(new Uint8Array(source), { quotes: true });
  const at = Number(told.internalDate) || parsed.date || Date.now();
  if ((Array.isArray(told.labelIds) ? told.labelIds : []).some((l) => NOT_MAIL.has(String(l))) || isCanonNotice(parsed, box.address)) return { at, mail: null };
  return { at, mail: rawMailOf(parsed, {
    accountId: box.accountId, inbox: box.address, id, at, role: parsed.from?.email === box.address ? "sent" : role, source: source.toString("latin1"), ...(attachments ? { attachments } : {}),
  }) };
}

/** The `uidValidity` of a place in a folder: the last change to the mailbox that was read (its history id), or for a folder not read before, or not for too long, a second. Both are a group (signInWire.ts) and how far into it. */
const HISTORY = "gmail-history", TIME = "gmail-time";
const FOLDERS = { inbox: "INBOX", sent: "SENT" } as const;
const historyPlace = (historyId: unknown): InboxPlace => {
  const id = Number(historyId);
  if (!Number.isSafeInteger(id * GROUP) || id <= 0) throw failed("busy");
  return { uidValidity: HISTORY, lastUid: id * GROUP + WHOLE };
};

type Item = { id: string; group: number };
type Change = { message?: Named; labelIds?: unknown };
type History = { history?: Array<{ id?: unknown; messagesAdded?: Change[]; labelsAdded?: Change[] }>; nextPageToken?: string; historyId?: unknown };

/** What got to a folder since a change, in that order, at least `limit` where there is as much, and never part of one change. Also mail moved there later, out of spam for example. Null when Google no longer knows that far back. */
async function changed(box: SignedInBox, label: string, place: InboxPlace, limit: number): Promise<{ items: Item[]; more: boolean; end: InboxPlace } | null> {
  // A read that stopped inside a change needs that one again.
  const last = Math.floor(place.lastUid / GROUP), from = place.lastUid % GROUP === WHOLE ? last : last - 1;
  const items = new Map<string, Item>();
  let page: History = {};
  do {
    const response = await find(box, `${ME}/history?${query({ startHistoryId: String(from), labelId: label, historyTypes: ["messageAdded", "labelAdded"], maxResults: "500", ...(page.nextPageToken ? { pageToken: page.nextPageToken } : {}) })}`);
    if (!response) return null;
    page = await response.json().catch(() => { throw failed("busy"); }) as History;
    for (const { id: change, messagesAdded = [], labelsAdded = [] } of page.history ?? []) {
      for (const { message } of [...messagesAdded, ...labelsAdded.filter(({ labelIds }) => Array.isArray(labelIds) && labelIds.includes(label))]) {
        const id = idOf(message);
        if (id && !items.has(id)) items.set(id, { id, group: Number(change) * GROUP });
      }
    }
  } while (page.nextPageToken && items.size <= limit);
  const all = [...items.values()];
  const cut = all.findIndex((item, i) => i >= limit && item.group !== all[i - 1].group);
  return { items: cut < 0 ? all : all.slice(0, cut), more: cut >= 0 || Boolean(page.nextPageToken), end: historyPlace(page.historyId) };
}

/** How long Google's search may take to know an email. */
const SEARCH_LAG_MS = 5_000;

/** A folder's mail since a time, oldest first, until none is left; then its place is the last change before that. */
async function since(box: SignedInBox, label: string, role: MailRole, place: InboxPlace, limit: number): Promise<NewMail> {
  const end = historyPlace((await profile(box)).historyId);
  await pause(SEARCH_LAG_MS);
  const ids: string[] = [];
  let pageToken: string | undefined;
  do {
    const page: { messages?: Named[]; nextPageToken?: string } = await read(box, `${ME}/messages?${query({ labelIds: label, q: `after:${Math.floor(place.lastUid / GROUP) - 1}`, maxResults: "500", ...(pageToken ? { pageToken } : {}) })}`);
    ids.push(...(page.messages ?? []).flatMap((m) => idOf(m) ?? []));
    pageToken = page.nextPageToken;
  } while (pageToken);
  // Google lists the latest first.
  const found: Array<{ group: number; at: number; mail: RawMail | null }> = [];
  for (const id of ids.reverse()) {
    const { at, mail } = await mailOf(box, id, role);
    const group = Math.max(Math.floor((at ?? 0) / GROUP) * GROUP, found.at(-1)?.group ?? 0);
    if (at === null || group + WHOLE <= place.lastUid) continue;
    if (found.length >= limit && group !== found.at(-1)!.group) break;
    found.push({ group, at, mail });
  }
  const uids = placesOf(found.map((m) => m.group));
  const mails = found.flatMap(({ at, mail }, i) => (uids[i] > place.lastUid ? [{ uid: uids[i], at, mail }] : []));
  // Until none is left there is more to ask, so a busy folder gets to its history too.
  return mails.length ? { place, mails, more: true } : { place: end, mails, more: false };
}

async function newIn(box: SignedInBox, folder: keyof typeof FOLDERS, known: InboxPlace | null, from: number, limit: number): Promise<NewMail> {
  const label = FOLDERS[folder];
  const news = known?.uidValidity === HISTORY ? await changed(box, label, known, limit) : null;
  if (!known || !news) return since(box, label, folder, known?.uidValidity === TIME ? known : timePlace(from), limit);
  const uids = placesOf(news.items.map((item) => item.group));
  const mails: NewMail["mails"] = [];
  let at = 0;
  for (const [i, item] of news.items.entries()) {
    if (uids[i] <= known.lastUid) continue;
    const one = await mailOf(box, item.id, folder);
    at = one.at ?? at;
    mails.push({ uid: uids[i], at, mail: one.mail });
  }
  const last = mails.at(-1);
  if (last && !news.more) last.uid = Math.max(last.uid, news.end.lastUid);
  return { place: last ? known : news.end, mails, more: news.more };
}

/** Where to read a folder on from when only a time is known. */
export const timePlace = (from: number): InboxPlace => ({ uidValidity: TIME, lastUid: Math.floor(from / GROUP) * GROUP - 1 });

type Part = { mimeType?: unknown; filename?: unknown; headers?: Array<{ name?: unknown; value?: unknown }>; parts?: Part[] };
/** The files on an email, as Unipile's API lists them. */
function filesIn(part: Part | undefined): NonNullable<RawMail["attachments"]> {
  if (!part) return [];
  const type = String(part.mimeType ?? "");
  if (part.parts?.length && type !== "message/rfc822") return part.parts.flatMap(filesIn);
  const header = (name: string) => String(part.headers?.find((h) => String(h.name).toLowerCase() === name)?.value ?? "");
  const name = String(part.filename ?? ""), placed = /^\s*(\w+)/.exec(header("content-disposition"))?.[1].toLowerCase(), cid = header("content-id");
  if (!name && placed !== "attachment" && (type.startsWith("text/") || type.startsWith("multipart/"))) return [];
  return [{ name, mime: type, ...(cid ? { cid } : {}), ...(placed ? { inline: placed === "inline" } : {}) }];
}

const PAGE = "gmail:";
const AT_ONCE = 6;

export const gmailWire = (box: SignedInBox): MailWire => ({
  send: (mail) => send(box, mail),
  draft: async (mail) => {
    const response = await ask(box, `${UPLOAD}/drafts?uploadType=multipart`, await parcel(box, mail, (message) => ({ message }))).catch(orElse("busy", GOOGLE));
    if (!response.ok) throw failed(await problemIn(response));
    await response.body?.cancel();
  },
  places: async () => {
    const end = historyPlace((await profile(box)).historyId);
    return { inbox: end, sent: end };
  },
  fresh: async (from, limit) => ({ inbox: await newIn(box, "inbox", from.inbox, from.since, limit), sent: await newIn(box, "sent", from.sent, from.since, limit) }),
  // All Mail, as over IMAP, so archived mail too. A page begun over IMAP starts over.
  past: async (page) => {
    const token = page.cursor?.startsWith(PAGE) ? page.cursor.slice(PAGE.length) : undefined;
    const listed = await read<{ messages?: Named[]; nextPageToken?: string }>(box, `${ME}/messages?${query({ q: `after:${Math.floor(page.afterMs / 1000) - 1} -in:chats`, maxResults: String(page.limit), ...(token ? { pageToken: token } : {}) })}`);
    const items: RawMail[] = [];
    for (const m of listed.messages ?? []) {
      const id = idOf(m), { at, mail } = id ? await mailOf(box, id, "inbox") : { at: null, mail: null };
      if (mail && at !== null && at >= page.afterMs) items.push(mail);
    }
    return { items: items.reverse(), cursor: listed.nextPageToken ? `${PAGE}${listed.nextPageToken}` : null };
  },
  withPerson: async (addresses, limit) => {
    // Gmail's search leaves out spam and deleted mail by itself.
    const q = `{${addresses.flatMap((address) => [`from:${address}`, `to:${address}`, `cc:${address}`]).join(" ")}} -in:chats -in:drafts`;
    const { messages = [] } = await read<{ messages?: Named[] }>(box, `${ME}/messages?${query({ q, maxResults: String(limit) })}`);
    const mails: ThreadedMail[] = [];
    // Someone waits for these, and Google allows only so many at once.
    for (let i = 0; i < messages.length; i += AT_ONCE) mails.push(...(await Promise.all(messages.slice(i, i + AT_ONCE).map(async (m) => { const id = idOf(m), mail = id && (await mailOf(box, id, "inbox")).mail; return mail ? [{ ...mail, ...(typeof m.threadId === "string" ? { thread_id: m.threadId } : {}) }] : []; }))).flat());
    return mails;
  },
  byId: async (messageId, from) => {
    const mails: RawMail[] = [];
    for (const m of await withMessageId(box, messageId)) {
      const id = idOf(m);
      if (!id) continue;
      const { payload } = await read<{ payload?: Part }>(box, `${ME}/messages/${id}?${query({ format: "full", fields: "payload" })}`);
      const { mail } = await mailOf(box, id, "inbox", filesIn(payload));
      if (!mail) continue;
      mails.push(mail);
      if (!from || mail.from_attendee?.identifier.toLowerCase() === from) break;
    }
    return mails;
  },
});
