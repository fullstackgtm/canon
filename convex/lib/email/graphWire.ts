"use node";
/**
 * Microsoft Graph for a mailbox its owner signed in to with Microsoft (lib/email/microsoft.ts), for Node actions only:
 * the same things lib/email/mailboxWire.ts does over SMTP and IMAP, with the same failures. Every call goes to one of
 * Microsoft's two fixed hosts. Microsoft's own words are never kept.
 */
import { parseMime } from "../emailLog/mime.ts";
import { bareMessageId } from "./messageIds.ts";
import { compose, SOURCE_MAX, type InboxPlace, type MailWire, type NewMail, type Outgoing, type RawMail, type ThreadedMail } from "./mailboxWire.ts";
import { GRAPH } from "./microsoft.ts";
import { isCanonNotice, MailboxError, MICROSOFT, needsPerson, rawMailOf, type MailProblem, type MailRole } from "./ownMailbox.ts";
import { askWith, GROUP as SECOND, orElse, placesOf, SEND_REPLY_MS, STAYED, WHOLE, type Ask, type SignedInBox, type Tokens } from "./signInWire.ts";

/** The `uidValidity` of a place in a Microsoft folder. Its `lastUid` is a time: the second read up to, plus how many of that second's emails were (signInWire.ts placesOf). */
export const GRAPH_PLACE = "graph";

/** A larger file goes up in parts: one request takes about 4 MB, and a file grows by a third in it. */
const WHOLE_FILE_MAX = 3_000_000;
/** One part, a multiple of 320 KiB as Microsoft asks. */
const PART_BYTES = 10 * 320 * 1024;

const failed = (problem: MailProblem) => new MailboxError(problem, MICROSOFT);

const ask = (box: Tokens, path: string, { headers, ...init }: Ask = {}) =>
  // An id that stays the same when Microsoft moves an email from Drafts to Sent.
  askWith(box, MICROSOFT, `${GRAPH}${path}`, { ...init, headers: { Prefer: 'IdType="ImmutableId"', ...headers } });

const codeOf = async (response: Response) => { const body = await response.json().catch(() => null) as { error?: { code?: unknown } } | null; return String(body?.error?.code ?? ""); };

/** What an answer other than success means, where nothing may have been sent. */
async function problemIn(response: Response): Promise<MailProblem> {
  const code = await codeOf(response);
  if (/MailboxNotEnabledForRESTAPI|MailboxNotSupportedForRESTAPI|MailboxNotFound|ErrorNonExistentMailbox/i.test(code)) return "no_mailbox";
  if (response.status === 429 || response.status === 408 || response.status >= 500) return "busy";
  if (response.status === 413 || /MessageSizeExceeded|AttachmentSizeLimit/i.test(code)) return "too_large";
  if (/InvalidRecipients/i.test(code)) return "recipient";
  if (/ExceededMessageLimit|MessageSubmissionBlocked|QuotaExceeded/i.test(code)) return "limit";
  return response.status === 403 ? "blocked" : "refused";
}

/** A request that must succeed. No answer is "busy": nothing asked for this way sends an email. */
async function must(box: Tokens, path: string, init?: Ask): Promise<Response> {
  const response = await ask(box, path, init).catch(orElse("busy", MICROSOFT));
  if (!response.ok) throw failed(await problemIn(response));
  return response;
}
/** Read something. `path`: at Graph. */
export const read = async <T>(box: Tokens, path: string, init?: Ask) => await (await must(box, path, init)).json().catch(() => { throw failed("busy"); }) as T;
const json = (body: unknown, method = "POST"): Ask => ({ method, body: JSON.stringify(body), headers: { "Content-Type": "application/json" } });

/** Whose mailbox a sign-in opened. */
export async function whoSignedIn(token: string): Promise<{ address: string; name: string | null }> {
  const me = await read<{ mail?: unknown; userPrincipalName?: unknown; displayName?: unknown }>({ token: async () => token }, "/me?$select=mail,userPrincipalName,displayName");
  const address = String(me.mail || me.userPrincipalName || "").trim().toLowerCase();
  return { address, name: typeof me.displayName === "string" ? me.displayName.trim() || null : null };
}

const messagePath = (id: string) => `/me/messages/${encodeURIComponent(id)}`;

async function attach(box: SignedInBox, id: string, file: { name: string; content: Buffer }): Promise<void> {
  const size = file.content.length;
  if (size < WHOLE_FILE_MAX) {
    await (await must(box, `${messagePath(id)}/attachments`, { ...json({ "@odata.type": "#microsoft.graph.fileAttachment", name: file.name, contentType: "application/pdf", contentBytes: file.content.toString("base64") }), wait: SEND_REPLY_MS })).body?.cancel();
    return;
  }
  const { uploadUrl } = await read<{ uploadUrl?: unknown }>(box, `${messagePath(id)}/attachments/createUploadSession`, json({ AttachmentItem: { attachmentType: "file", name: file.name, contentType: "application/pdf", size } }));
  // The address is its own permission, so Canon's token doesn't go with it.
  if (typeof uploadUrl !== "string" || !uploadUrl.startsWith("https://")) throw failed("busy");
  for (let from = 0; from < size; from += PART_BYTES) {
    const part = file.content.subarray(from, from + PART_BYTES);
    const put = await fetch(uploadUrl, {
      method: "PUT", redirect: "error", signal: AbortSignal.timeout(SEND_REPLY_MS), body: new Uint8Array(part),
      headers: { "Content-Type": "application/octet-stream", "Content-Range": `bytes ${from}-${from + part.length - 1}/${size}` },
    }).catch(() => { throw failed("busy"); });
    await put.body?.cancel();
    if (!put.ok) throw failed(put.status === 413 ? "too_large" : "busy");
  }
}

/** Put an email in Drafts: its source as every own mailbox's (mailboxWire.ts compose), then its files one by one. One that isn't whole is taken away again. */
async function makeDraft(box: SignedInBox, mail: Outgoing): Promise<{ id: string; messageId: string }> {
  const source = await compose(box, { ...mail, files: [] });
  const draft = await read<{ id?: unknown; internetMessageId?: unknown }>(box, "/me/messages", { method: "POST", body: source.toString("base64"), headers: { "Content-Type": "text/plain" }, wait: SEND_REPLY_MS });
  if (typeof draft.id !== "string") throw failed("busy");
  const id = draft.id;
  try {
    for (const file of mail.files ?? []) await attach(box, id, file);
  } catch (cause) {
    await dropDraft(box, id);
    throw cause;
  }
  return { id, messageId: typeof draft.internetMessageId === "string" ? bareMessageId(draft.internetMessageId) : mail.messageId };
}
const dropDraft = async (box: SignedInBox, id: string) => { await ask(box, messagePath(id), { method: "DELETE" }).then((r) => r.body?.cancel(), () => {}); };

/** Send one email. Everything up to the last request leaves it unsent; that one is never made twice, and only "unconfirmed" says it may have gone. */
async function send(box: SignedInBox, mail: Outgoing, kept?: (draftId: string, messageId: string) => Promise<void>): Promise<string> {
  const { id, messageId } = await makeDraft(box, mail);
  try {
    await kept?.(id, messageId).catch(() => { throw failed("busy"); });
    const response = await ask(box, `${messagePath(id)}/send`, { method: "POST", wait: SEND_REPLY_MS })
      .catch(orElse("unconfirmed", MICROSOFT));
    if (response.ok) { await response.body?.cancel(); return messageId; }
    if (!STAYED.has(response.status)) throw failed("unconfirmed");
    const problem = await problemIn(response);
    throw failed(problem === "busy" ? "limit" : problem);
  } catch (cause) {
    if (!(cause instanceof MailboxError && cause.problem === "unconfirmed")) await dropDraft(box, id);
    throw cause;
  }
}

type Listed = { id: string; at: number; messageId: string | null; draft: boolean };
type Folder = "inbox" | "sentitems";
type Page = { value?: Array<{ id?: unknown; receivedDateTime?: unknown; sentDateTime?: unknown; internetMessageId?: unknown; isDraft?: unknown }>; "@odata.nextLink"?: unknown };
/** When an email got to its folder. One that was a draft for a day still says in Sent that it was "received" then. */
const TIME_IN = { inbox: "receivedDateTime", sentitems: "sentDateTime" } as const;
const query = (options: Record<string, string>) => Object.entries(options).map(([name, value]) => `$${name}=${encodeURIComponent(value)}`).join("&");

/**
 * A folder's emails between two times, by when they got there, at least `limit` where there are as many, and never only
 * some of those of one second: Microsoft tells the time to the second, and the next read goes on from a second. None is
 * left out once the last one is newer than `settled`: an earlier one may still show, so a read can't go on from there.
 */
async function list(box: SignedInBox, folder: Folder, range: { from: number; before?: number }, order: "asc" | "desc", limit: number, settled = Infinity): Promise<{ items: Listed[]; more: boolean }> {
  const day = (ms: number) => new Date(ms).toISOString();
  const time = TIME_IN[folder];
  const items: Listed[] = [];
  let path: string | null = `/me/mailFolders/${folder}/messages?${query({
    select: `id,${time},internetMessageId,isDraft`, orderby: `${time} ${order}`, top: String(limit + 1),
    filter: `${time} ge ${day(range.from)}${range.before === undefined ? "" : ` and ${time} lt ${day(range.before)}`}`,
  })}`;
  const past = (item: Listed) => items.length > limit && items[limit - 1].at <= settled && item.at !== items[limit - 1].at;
  while (path) {
    const page: Page = await read<Page>(box, path);
    for (const m of page.value ?? []) {
      const at = Date.parse(String(m[time]));
      if (typeof m.id !== "string" || !Number.isFinite(at)) continue;
      items.push({ id: m.id, at: Math.floor(at / SECOND) * SECOND, messageId: typeof m.internetMessageId === "string" ? bareMessageId(m.internetMessageId) : null, draft: m.isDraft === true });
    }
    const next = page["@odata.nextLink"];
    path = typeof next === "string" && next.startsWith(`${GRAPH}/`) && !(items.length && past(items[items.length - 1])) ? next.slice(GRAPH.length) : null;
  }
  const end = items.findIndex((item, i) => i >= limit && past(item));
  return { items: end < 0 ? items : items.slice(0, end), more: end >= 0 };
}

/** The start of an email's source: headers and text come first, files last. */
async function sourceOf(box: SignedInBox, id: string): Promise<Uint8Array | null> {
  const response = await ask(box, `${messagePath(id)}/$value`).catch(orElse("busy", MICROSOFT));
  if (!response.ok) {
    const problem = await problemIn(response);
    if (problem === "busy" || needsPerson(problem)) throw failed(problem);
    // Deleted or moved since it was listed, or one Microsoft can't give: it can't hold up the rest.
    return null;
  }
  const parts: Uint8Array[] = [];
  let size = 0;
  const reader = response.body?.getReader();
  try {
    while (reader && size < SOURCE_MAX) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      size += value.length;
    }
  } catch {
    throw failed("busy");
  }
  await reader?.cancel().catch(() => {});
  return new Uint8Array(Buffer.concat(parts).subarray(0, SOURCE_MAX));
}

async function mailOf(box: SignedInBox, item: Listed, role: MailRole, attachments?: RawMail["attachments"]): Promise<RawMail | null> {
  const source = item.draft ? null : await sourceOf(box, item.id);
  if (!source) return null;
  const parsed = parseMime(source, { quotes: true });
  if (isCanonNotice({ ...parsed, messageId: parsed.messageId ?? item.messageId }, box.address)) return null;
  return rawMailOf({ ...parsed, messageId: parsed.messageId ?? item.messageId }, {
    accountId: box.accountId, inbox: box.address, id: item.id, at: item.at, role: parsed.from?.email === box.address ? "sent" : role,
    source: Buffer.from(source).toString("latin1"), ...(attachments ? { attachments } : {}),
  });
}

/** How long an email may take to show in its folder after the time it bears: it is read again until then. */
const LATE_MS = 5 * 60_000;

async function newIn(box: SignedInBox, folder: Folder, role: MailRole, known: InboxPlace | null, since: number, limit: number): Promise<NewMail> {
  const place = known?.uidValidity === GRAPH_PLACE ? known : { uidValidity: GRAPH_PLACE, lastUid: since };
  const settled = Math.floor((Date.now() - LATE_MS) / SECOND) * SECOND - 1;
  const { items, more } = await list(box, folder, { from: Math.floor((place.lastUid + 1) / SECOND) * SECOND }, "asc", limit, settled);
  const mails: NewMail["mails"] = [];
  // Those of one second in an order of their own, so each has its number.
  const ordered = [...items].sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1));
  const uids = placesOf(ordered.map((item) => item.at));
  for (const [i, item] of ordered.entries()) {
    const uid = uids[i];
    if (uid <= place.lastUid) continue;
    mails.push({ uid: more ? uid : Math.max(place.lastUid, Math.min(uid, settled)), at: item.at, mail: await mailOf(box, item, role) });
  }
  return { place, mails, more };
}

/** Deleted mail and junk aren't mail its owner kept. */
const NOT_KEPT = ["deleteditems", "junkemail"] as const;
const notKept = (box: SignedInBox) => Promise.all(NOT_KEPT.map(async (name) => (await read<{ id?: string }>(box, `/me/mailFolders/${name}?${query({ select: "id" })}`)).id));
/** Microsoft allows four requests to one mailbox at once. */
const AT_ONCE = 4;

export const graphWire = (box: SignedInBox): MailWire => ({
  send: (mail, kept) => send(box, mail, kept),
  draft: async (mail) => { await makeDraft(box, mail); },
  places: async () => {
    const end = async (folder: Folder): Promise<InboxPlace> => {
      const time = TIME_IN[folder];
      const { value } = await read<Page>(box, `/me/mailFolders/${folder}/messages?${query({ select: time, orderby: `${time} desc`, top: "1" })}`);
      const at = Date.parse(String(value?.[0]?.[time]));
      return { uidValidity: GRAPH_PLACE, lastUid: Number.isFinite(at) ? Math.floor(at / SECOND) * SECOND + WHOLE : Date.now() - LATE_MS };
    };
    return { inbox: await end("inbox"), sent: await end("sentitems") };
  },
  fresh: async (from, limit) => ({ inbox: await newIn(box, "inbox", "inbox", from.inbox, from.since, limit), sent: await newIn(box, "sentitems", "sent", from.sent, from.since, limit) }),
  past: async (page) => {
    const folders = [["inbox", "inbox"], ["sentitems", "sent"]] as const;
    const [index, before] = (page.cursor ?? "0:0").split(":").map(Number);
    if (!folders[index]) return { items: [], cursor: null };
    const [folder, role] = folders[index];
    const { items, more } = await list(box, folder, { from: page.afterMs, ...(before ? { before } : {}) }, "desc", page.limit);
    const mails: RawMail[] = [];
    for (const item of items) { const mail = await mailOf(box, item, role); if (mail) mails.push(mail); }
    return { items: mails.reverse(), cursor: more ? `${index}:${items[items.length - 1].at}` : index + 1 < folders.length ? `${index + 1}:0` : null };
  },
  withPerson: async (addresses, limit) => {
    // A search answers the latest first, and takes neither an order nor a filter.
    const search = `"${addresses.map((address) => `participants:${address}`).join(" OR ")}"`;
    const [{ value = [] }, apart] = await Promise.all([
      read<{ value?: Array<{ id: string; receivedDateTime: string; internetMessageId?: string; isDraft?: boolean; parentFolderId?: string; conversationId?: string }> }>(box, `/me/messages?${query({ search, select: "id,receivedDateTime,internetMessageId,isDraft,parentFolderId,conversationId", top: String(limit) })}`), notKept(box),
    ]);
    const kept = value.filter((m) => !m.isDraft && !apart.includes(m.parentFolderId)), mails: ThreadedMail[] = [];
    for (let i = 0; i < kept.length; i += AT_ONCE) mails.push(...(await Promise.all(kept.slice(i, i + AT_ONCE).map(async (m) => {
      const mail = await mailOf(box, { id: m.id, at: Date.parse(m.receivedDateTime) || Date.now(), messageId: m.internetMessageId ? bareMessageId(m.internetMessageId) : null, draft: false }, "inbox");
      return mail ? [{ ...mail, ...(m.conversationId ? { thread_id: m.conversationId } : {}) }] : [];
    }))).flat());
    return mails;
  },
  byId: async (messageId, from) => {
    const id = bareMessageId(messageId);
    const { value = [] } = await read<{ value?: Array<{ id: string; receivedDateTime: string; isDraft?: boolean; parentFolderId?: string }> }>(box, `/me/messages?${query({ filter: `internetMessageId eq '${`<${id}>`.replaceAll("'", "''")}'`, select: "id,receivedDateTime,isDraft,parentFolderId", top: "5" })}`);
    if (!value.length) return [];
    const apart = await notKept(box);
    const mails: RawMail[] = [];
    for (const m of value) {
      if (m.isDraft || apart.includes(m.parentFolderId)) continue;
      const files = await read<{ value?: Array<{ name?: unknown; contentType?: unknown; isInline?: unknown }> }>(box, `${messagePath(m.id)}/attachments?${query({ select: "name,contentType,isInline" })}`);
      const mail = await mailOf(box, { id: m.id, at: Date.parse(m.receivedDateTime) || Date.now(), messageId: id, draft: false }, "inbox",
        (files.value ?? []).map((f) => ({ name: String(f.name ?? ""), mime: String(f.contentType ?? ""), inline: f.isInline === true })));
      if (!mail) continue;
      mails.push(mail);
      if (!from || mail.from_attendee?.identifier.toLowerCase() === from) break;
    }
    return mails;
  },
});
