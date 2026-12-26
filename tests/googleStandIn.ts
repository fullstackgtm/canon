/**
 * Google's sign-in, the Gmail API and the Calendar API as Canon uses them (convex/lib/email/gmailWire.ts,
 * convex/lib/calendar/signedIn.ts), in memory: one person's mailbox and calendar, one registered client. It answers what Google's documentation says each call answers. No test proves Google does.
 */
import { createHash, randomUUID } from "node:crypto";

type Label = "INBOX" | "SENT" | "DRAFT" | "SPAM" | "TRASH";
export type StoredMail = { id: string; threadId: string; labels: Label[]; at: number; mime: string; messageId: string };
type Change = { id: number; mail: StoredMail; kind: "messageAdded" | "labelAdded"; labels: Label[] };
const CLIENT = "123456789012-standin.apps.googleusercontent.com", SECRET = "stand-in-secret";
const SCOPES = ["https://www.googleapis.com/auth/gmail.readonly", "https://www.googleapis.com/auth/gmail.compose"];

const EVENTS = "https://www.googleapis.com/auth/calendar.events.owned.readonly";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body, null, 2), { status, headers: { "Content-Type": "application/json; charset=UTF-8" } });
const refuse = (status: number, reason: string) => json({ error: { code: status, message: "words of Google's own", errors: [{ reason }] } }, status);
const denied = (error: string, description: string) => json({ error, error_description: description }, error === "invalid_client" ? 401 : 400);
const headerIn = (mime: string, name: string) => new RegExp(`^${name}:\\s*([^\\r\\n]*(?:\\r?\\n[ \\t][^\\r\\n]*)*)`, "im").exec(mime.split(/\r?\n\r?\n/)[0])?.[1].replace(/\r?\n\s+/g, " ") ?? "";

/** An email's parts, as `format=full` shows them. */
function partOf(source: string): object {
  const cut = /\r?\n\r?\n/.exec(source), body = cut ? source.slice(cut.index + cut[0].length) : "";
  const type = headerIn(source, "Content-Type") || "text/plain", boundary = /boundary="?([^";]+)"?/i.exec(type)?.[1];
  const names = ["Content-Disposition", "Content-ID"].flatMap((name) => { const value = headerIn(source, name); return value ? [{ name, value }] : []; });
  const parts = boundary ? body.split(`--${boundary}`).slice(1, -1).map((p) => partOf(p.replace(/^\r?\n/, ""))) : [];
  return { mimeType: type.split(";")[0].trim().toLowerCase(), filename: /name="?([^";]+)"?/i.exec(headerIn(source, "Content-Disposition"))?.[1] ?? "", headers: names, ...(boundary ? { parts } : {}) };
}

export function googleStandIn({ address = "riley@acme.example", now = Date.now }: { address?: string; now?: () => number } = {}) {
  const codes = new Map<string, { challenge: string; returnTo: string; scope: string }>();
  const changes: Change[] = [];
  let historyId = 5_000;
  const box = {
    clientId: CLIENT, secret: SECRET, address, mails: [] as StoredMail[],
    /** Each request to a mailbox, as "POST /messages/send". */
    asked: [] as string[],
    access: new Set<string>(), refresh: new Set<string>(), lifeSeconds: 3599,
    /** Their calendar's title, and its events as the API gives them, expanded. */
    title: address, events: [] as any[],
    /** Events a page holds at most. */
    page: Infinity,
    /** Every request to the calendar is refused like this. */
    calendarStopped: null as null | { status: number; reason: string },
    /** What the person ticked, and how long an app in testing keeps them signed in. */
    scopes: SCOPES, endsIn: null as number | null,
    /** Google may give an email its own Message-ID as it goes. */
    renames: false,
    /** What the next send does: go and say so, go and say nothing, or be refused with this status. */
    sending: "ok" as "ok" | "silent" | number,
    /** Every request to the mailbox is refused like this. */
    stopped: null as null | { status: number; reason: string },
    /** How many reads are turned away for coming too fast. */
    limited: 0,
    /** Google knows no change before this one any more. */
    forgets: 0,
    deliver(from: string, subject: string, text: string, more: { inReplyTo?: string; at?: number; to?: string; label?: Label } = {}): StoredMail {
      const messageId = `${randomUUID()}@buyer.example`;
      const headers = [`From: ${from}`, `To: ${more.to ?? address}`, `Subject: ${subject}`, `Message-ID: <${messageId}>`, ...(more.inReplyTo ? [`In-Reply-To: <${more.inReplyTo}>`, `References: <${more.inReplyTo}>`] : [])];
      const answered = this.mails.find((m) => m.messageId === more.inReplyTo);
      return this.file([more.label ?? "INBOX"], `${headers.join("\r\n")}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${text}\r\n`, messageId, { at: more.at, threadId: answered?.threadId });
    },
    file(labels: Label[], mime: string, messageId: string, { at = now(), threadId }: { at?: number; threadId?: string } = {}): StoredMail {
      const id = randomUUID().replaceAll("-", "").slice(0, 16);
      const mail = { id, threadId: threadId ?? id, labels, at, mime, messageId };
      this.mails.push(mail);
      changes.push({ id: historyId += 7, mail, kind: "messageAdded", labels });
      return mail;
    },
    /** Its owner moves an email, out of spam for example. */
    move(mail: StoredMail, labels: Label[]) {
      mail.labels = labels;
      changes.push({ id: historyId += 7, mail, kind: "labelAdded", labels });
    },
    /** Several emails that came in one change. */
    together<T>(deliver: () => T): T {
      const start = changes.length, out = deliver();
      for (const change of changes.slice(start)) change.id = historyId;
      return out;
    },
    /** The person accepted at the sign-in page: the code it returns them with. */
    accept(url: URL): string {
      const code = `4/${randomUUID()}`;
      codes.set(code, { challenge: url.searchParams.get("code_challenge")!, returnTo: url.searchParams.get("redirect_uri")!, scope: url.searchParams.get("scope")! });
      return code;
    },
    async answer(url: string, init: RequestInit = {}): Promise<Response> {
      const at = new URL(url);
      if (at.hostname === "oauth2.googleapis.com") return token(new URLSearchParams(String(init.body)));
      if (at.hostname === "www.googleapis.com") return calendar(at, init);
      if (at.hostname !== "gmail.googleapis.com") throw new Error(`Nothing here answers for ${at.hostname}`);
      return gmail(at, init);
    },
  };

  function token(form: URLSearchParams): Response {
    if (form.get("client_id") !== CLIENT) return denied("invalid_client", "The OAuth client was not found.");
    if (form.get("client_secret") !== box.secret) return denied("invalid_client", "Unauthorized");
    const given = (refresh: boolean, scope: string) => {
      // A token opens what it was asked for and nothing else.
      const forCalendar = scope === EVENTS, access = `ya29.${forCalendar ? "calendar" : "mail"}-${randomUUID()}`, next = `1//${forCalendar ? "calendar" : "mail"}-${randomUUID()}`;
      box.access.add(access);
      if (refresh) box.refresh.add(next);
      return json({ access_token: access, expires_in: box.lifeSeconds, token_type: "Bearer", scope: forCalendar && box.scopes === SCOPES ? EVENTS : box.scopes.join(" "), ...(refresh ? { refresh_token: next, ...(box.endsIn === null ? {} : { refresh_token_expires_in: box.endsIn }) } : {}) });
    };
    // Unlike Microsoft, Google keeps the way back in: a renewal brings none.
    if (form.get("grant_type") === "refresh_token") return box.refresh.has(form.get("refresh_token")!) ? given(false, form.get("refresh_token")!.startsWith("1//calendar") ? EVENTS : "") : denied("invalid_grant", "Token has been expired or revoked.");
    const code = codes.get(form.get("code") ?? "");
    codes.delete(form.get("code") ?? "");
    if (!code || code.returnTo !== form.get("redirect_uri") || code.challenge !== createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url")) return denied("invalid_grant", "Malformed auth code.");
    return given(true, code.scope);
  }

  const holds = (init: RequestInit, what: string) => { const token = (new Headers(init.headers).get("authorization") ?? "").replace("Bearer ", ""); return !box.access.has(token) ? 401 : token.startsWith(`ya29.${what}`) || token === "t" ? 200 : 403; };
  function calendar(at: URL, init: RequestInit): Response {
    box.asked.push(`${init.method ?? "GET"} ${at.pathname}`);
    const may = holds(init, "calendar");
    if (may !== 200) return refuse(may, may === 401 ? "authError" : "insufficientPermissions");
    if (box.calendarStopped) return refuse(box.calendarStopped.status, box.calendarStopped.reason);
    if (at.pathname !== "/calendar/v3/calendars/primary/events") return refuse(404, "notFound");
    const time = (t: any) => Date.parse(t.dateTime ?? `${t.date}T00:00:00Z`), given = (name: string, or: number) => (at.searchParams.has(name) ? Date.parse(at.searchParams.get(name)!) : or);
    const all = box.events.filter((e) => (e.status !== "cancelled" || at.searchParams.get("showDeleted") === "true") && time(e.end) > given("timeMin", -Infinity) && time(e.start) < given("timeMax", Infinity));
    const from = Number(at.searchParams.get("pageToken") ?? 0), to = from + Math.min(box.page, Number(at.searchParams.get("maxResults") ?? 250));
    return json({ summary: box.title, items: all.slice(from, to), ...(to < all.length ? { nextPageToken: String(to) } : {}) });
  }

  const named = (m: StoredMail) => ({ id: m.id, threadId: m.threadId });
  /** Newest first, as Google lists. */
  function listed(at: URL): Response {
    const q = at.searchParams.get("q") ?? "", label = at.searchParams.get("labelIds") as Label | null;
    const id = /rfc822msgid:(\S+)/.exec(q)?.[1], after = Number(/after:(\d+)/.exec(q)?.[1] ?? 0) * 1000;
    const all = box.mails.filter((m) => (label ? m.labels.includes(label) : !m.labels.some((l) => l === "SPAM" || l === "TRASH")) && (!id || m.messageId === id) && m.at >= after)
      .map((m, i) => ({ m, i })).sort((a, b) => b.m.at - a.m.at || b.i - a.i).map(({ m }) => m);
    const from = Number(at.searchParams.get("pageToken") ?? 0), to = from + Number(at.searchParams.get("maxResults") ?? 100);
    return json({ ...(all.length ? { messages: all.slice(from, to).map(named) } : {}), ...(to < all.length ? { nextPageToken: String(to) } : {}), resultSizeEstimate: all.length });
  }
  function history(at: URL): Response {
    const start = Number(at.searchParams.get("startHistoryId")), label = at.searchParams.get("labelId") as Label, kinds = at.searchParams.getAll("historyTypes");
    if (start < box.forgets) return refuse(404, "notFound");
    const all = [...Map.groupBy(changes.filter((c) => c.id > start && kinds.includes(c.kind) && c.mail.labels.includes(label)), (c) => c.id)];
    const from = Number(at.searchParams.get("pageToken") ?? 0), to = from + Number(at.searchParams.get("maxResults") ?? 100);
    const shown = (of: Change[], kind: Change["kind"]) => of.filter((c) => c.kind === kind).map((c) => ({ message: { ...named(c.mail), labelIds: c.mail.labels }, ...(kind === "labelAdded" ? { labelIds: c.labels } : {}) }));
    const records = all.slice(from, to).map(([id, of]) => {
      const [messagesAdded, labelsAdded] = [shown(of, "messageAdded"), shown(of, "labelAdded")];
      return { id: String(id), messages: of.map((c) => named(c.mail)), ...(messagesAdded.length ? { messagesAdded } : {}), ...(labelsAdded.length ? { labelsAdded } : {}) };
    });
    return json({ ...(records.length ? { history: records } : {}), ...(to < all.length ? { nextPageToken: String(to) } : {}), historyId: String(historyId) });
  }

  /** An upload's two parts: what Gmail is told, and the email's source. */
  async function parcel(init: RequestInit): Promise<{ about: any; mime: string } | null> {
    const boundary = /^multipart\/related; boundary="([^"]+)"$/.exec(new Headers(init.headers).get("content-type") ?? "")?.[1];
    if (!boundary) return null;
    const [, first, second] = Buffer.from(await new Response(init.body).arrayBuffer()).toString("latin1").split(`--${boundary}`);
    const after = (part: string) => part.slice(part.indexOf("\r\n\r\n") + 4).replace(/\r\n$/, "");
    return { about: JSON.parse(after(first)), mime: after(second) };
  }

  async function gmail(at: URL, init: RequestInit): Promise<Response> {
    const method = init.method ?? "GET", path = at.pathname.replace(/^(\/upload)?\/gmail\/v1\/users\/me/, "");
    box.asked.push(`${method} ${path}`);
    const may = holds(init, "mail");
    if (may !== 200) return refuse(may, may === 401 ? "authError" : "insufficientPermissions");
    if (box.stopped) return refuse(box.stopped.status, box.stopped.reason);
    if (method === "GET" && box.limited > 0) { box.limited--; return refuse(403, "rateLimitExceeded"); }
    if (path === "/profile") return json({ emailAddress: box.address, historyId: String(historyId) });
    if (path === "/history") return history(at);
    if (method === "POST" && (path === "/messages/send" || path === "/drafts")) {
      const sent = await parcel(init);
      if (!sent) return refuse(400, "invalidArgument");
      const draft = path === "/drafts", { threadId } = draft ? sent.about.message : sent.about;
      if (threadId && !box.mails.some((m) => m.threadId === threadId)) return refuse(404, "notFound");
      if (!draft && typeof box.sending === "number") return refuse(box.sending, "forbidden");
      const messageId = !draft && box.renames ? `${randomUUID()}@mail.gmail.com` : headerIn(sent.mime, "Message-ID").replace(/[<>]/g, "");
      const mail = box.file([draft ? "DRAFT" : "SENT"], sent.mime.replace(/^(Message-ID:\s*)<[^>]+>/im, `$1<${messageId}>`), messageId, { threadId });
      if (!draft && box.sending === "silent") throw new TypeError("fetch failed");
      return json(draft ? { id: `r${mail.id}`, message: named(mail) } : named(mail));
    }
    if (path === "/messages") return listed(at);
    const mail = box.mails.find((m) => path === `/messages/${m.id}`);
    if (!mail || method !== "GET") return refuse(404, "notFound");
    const format = at.searchParams.get("format");
    if (format === "metadata") return json({ ...named(mail), payload: { headers: [{ name: "Message-ID", value: `<${mail.messageId}>` }] } });
    if (format === "full") return json({ payload: partOf(mail.mime) });
    return json({ labelIds: mail.labels, internalDate: String(mail.at), raw: Buffer.from(mail.mime, "latin1").toString("base64url") });
  }
  return box;
}
