/**
 * Microsoft's sign-in, mail and calendar as Canon uses them (convex/lib/email/graphWire.ts, convex/lib/calendar/signedIn.ts),
 * in memory: one person's mailbox and calendar, one registered app. It answers what Microsoft's documentation says each call answers. No test proves Microsoft does.
 */
import { createHash, randomUUID } from "node:crypto";

type Folder = "inbox" | "sentitems" | "drafts" | "deleteditems" | "junkemail";
export type StoredMail = { id: string; folder: Folder; at: number; mime: string; messageId: string; conversationId?: string; files: Array<{ name: string; bytes: number }> };
const TENANT = "11111111-1111-1111-1111-111111111111", CLIENT = "22222222-2222-2222-2222-222222222222", SECRET = "stand-in-secret";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const refuse = (status: number, code: string) => json({ error: { code, message: "words of Microsoft's own" } }, status);
const denied = (error: string, number: number) => json({ error, error_description: `AADSTS${number}: words of Microsoft's own`, error_codes: [number] }, error === "invalid_client" ? 401 : 400);

export function microsoftStandIn({ address = "riley@acme.example", now = Date.now }: { address?: string; now?: () => number } = {}) {
  const codes = new Map<string, { challenge: string; returnTo: string }>();
  const uploads = new Map<string, { mail: StoredMail; name: string; size: number; got: number }>();
  const box = {
    tenantId: TENANT, clientId: CLIENT, secret: SECRET, address, mails: [] as StoredMail[],
    /** Each request to a mailbox, as "POST /me/messages/<id>/send". */
    asked: [] as string[],
    access: new Set<string>(), refresh: new Set<string>(), lifeSeconds: 3600,
    /** Their events as the calendar view gives them, expanded, and what a series' first event says of itself, by its id. */
    events: [] as any[], masters: {} as Record<string, { iCalUId: string }>,
    /** Events a page holds at most. */
    page: Infinity,
    /** Every request to the calendar is refused like this. */
    calendarStopped: null as null | { status: number; reason: string },
    /** Exchange may give an email its own Message-ID as it goes. */
    renames: false,
    /** What the next /send does: go and say so, go and say nothing, or be refused with this status. */
    sending: "ok" as "ok" | "silent" | number,
    deliver(from: string, subject: string, text: string, more: { inReplyTo?: string; at?: number; to?: string } = {}): StoredMail {
      const messageId = `${randomUUID()}@buyer.example`;
      const headers = [`From: ${from}`, `To: ${more.to ?? address}`, `Subject: ${subject}`, `Message-ID: <${messageId}>`, ...(more.inReplyTo ? [`In-Reply-To: <${more.inReplyTo}>`, `References: <${more.inReplyTo}>`] : [])];
      return this.file("inbox", `${headers.join("\r\n")}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${text}\r\n`, messageId, more.at);
    },
    file(folder: Folder, mime: string, messageId: string, at = now()): StoredMail {
      const mail = { id: `immutable-${randomUUID()}`, folder, at, mime, messageId, files: [] };
      this.mails.push(mail);
      return mail;
    },
    /** The person accepted at the sign-in page: the code it returns them with. */
    accept(url: URL): string {
      const code = randomUUID();
      codes.set(code, { challenge: url.searchParams.get("code_challenge")!, returnTo: url.searchParams.get("redirect_uri")! });
      return code;
    },
    async answer(url: string, init: RequestInit = {}): Promise<Response> {
      const at = new URL(url);
      if (at.hostname === "login.microsoftonline.com") return token(at, new URLSearchParams(String(init.body)));
      if (at.hostname === "upload.example") return upload(at, init);
      if (at.hostname !== "graph.microsoft.com") throw new Error(`Nothing here answers for ${at.hostname}`);
      return graph(at, init);
    },
  };

  function token(at: URL, form: URLSearchParams): Response {
    if (!at.pathname.startsWith(`/${TENANT}/`) && !at.pathname.startsWith("/common/")) return denied("invalid_request", 90002);
    if (form.get("client_id") !== CLIENT) return denied("unauthorized_client", 700016);
    if (form.get("client_secret") !== box.secret) return denied("invalid_client", 7000215);
    const given = (refresh: boolean) => {
      // A token opens what this request asked for, whatever the way back in was first given for.
      const access = `access-${/Calendars/.test(form.get("scope") ?? "") ? "calendar" : "mail"}-${randomUUID()}`, next = `refresh-${randomUUID()}`;
      box.access.add(access);
      if (refresh) box.refresh.add(next);
      return json({ access_token: access, expires_in: box.lifeSeconds, token_type: "Bearer", ...(refresh ? { refresh_token: next } : {}) });
    };
    if (form.get("grant_type") === "client_credentials") return at.pathname.startsWith("/common/") ? denied("invalid_request", 50059) : given(false);
    if (form.get("grant_type") === "refresh_token") return box.refresh.has(form.get("refresh_token")!) ? given(true) : denied("invalid_grant", 50173);
    const code = codes.get(form.get("code") ?? "");
    codes.delete(form.get("code") ?? "");
    if (!code || code.returnTo !== form.get("redirect_uri") || code.challenge !== createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url")) return denied("invalid_grant", 501481);
    return given(true);
  }

  async function upload(at: URL, init: RequestInit): Promise<Response> {
    const up = uploads.get(at.pathname);
    const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(new Headers(init.headers).get("content-range") ?? "");
    const size = (await new Response(init.body).arrayBuffer()).byteLength;
    if (!up || !range || Number(range[1]) !== up.got || Number(range[2]) - up.got + 1 !== size || Number(range[3]) !== up.size || size > 4 * 1024 * 1024) return refuse(416, "InvalidRange");
    up.got += size;
    if (up.got < up.size) return json({});
    up.mail.files.push({ name: up.name, bytes: up.size });
    return new Response(null, { status: 201 });
  }

  const shown = (m: StoredMail) => ({ id: m.id, receivedDateTime: new Date(m.at).toISOString().replace(/\.\d+/, ""), sentDateTime: new Date(m.at).toISOString().replace(/\.\d+/, ""), internetMessageId: `<${m.messageId}>`, isDraft: m.folder === "drafts", parentFolderId: `folder-${m.folder}`, conversationId: m.conversationId ?? m.id });

  async function graph(at: URL, init: RequestInit): Promise<Response> {
    const method = init.method ?? "GET", path = decodeURIComponent(at.pathname.replace(/^\/v1\.0/, "")), headers = new Headers(init.headers);
    box.asked.push(`${method} ${path}`);
    if (!box.access.has((headers.get("authorization") ?? "").replace("Bearer ", ""))) return refuse(401, "InvalidAuthenticationToken");
    const token = (headers.get("authorization") ?? "").replace("Bearer ", ""), calendar = /^\/me\/(calendar|events)/.test(path);
    if (path !== "/me" && token.startsWith("access-") && token.startsWith("access-calendar") !== calendar) return refuse(403, "ErrorAccessDenied");
    if (calendar) {
      if (box.calendarStopped) return refuse(box.calendarStopped.status, box.calendarStopped.reason);
      if (path.startsWith("/me/events/")) return box.masters[path.slice(11)] ? json(box.masters[path.slice(11)]) : refuse(404, "ErrorItemNotFound");
      const time = (t: any) => Date.parse(`${t.dateTime.slice(0, 19)}Z`), given = (name: string, or: number) => (at.searchParams.has(name) ? Date.parse(at.searchParams.get(name)!) : or);
      const all = box.events.filter((e) => time(e.end) > given("startDateTime", -Infinity) && time(e.start) < given("endDateTime", Infinity));
      const top = Math.min(box.page, Number(at.searchParams.get("$top") ?? 10)), skip = Number(at.searchParams.get("$skip") ?? 0), next = new URL(at);
      next.searchParams.set("$skip", String(skip + top));
      return json({ value: all.slice(skip, skip + top), ...(skip + top < all.length ? { "@odata.nextLink": next.href } : {}) });
    }
    if (headers.get("prefer") !== 'IdType="ImmutableId"' && path !== "/me") return refuse(400, "ErrorInvalidIdMalformed");
    if (path === "/me") return json({ mail: box.address, userPrincipalName: box.address, displayName: "Riley Chen" });
    if (path === "/me/messages" && method === "POST") {
      const body = String(init.body);
      if (body.length > 4 * 1024 * 1024) return refuse(413, "RequestEntityTooLarge");
      const mime = Buffer.from(body, "base64").toString("latin1");
      return json(shown(box.file("drafts", mime, /^Message-ID: <([^>]+)>/im.exec(mime)![1])), 201);
    }
    const listed = /^\/me\/mailFolders\/(\w+)(\/messages)?$/.exec(path);
    const filter = at.searchParams.get("$filter") ?? "";
    if (listed && !listed[2]) return json({ id: `folder-${listed[1]}` });
    if (listed) {
      const bound = (op: string) => { const m = new RegExp(`DateTime ${op} (\\S+)`).exec(filter); return m ? Date.parse(m[1]) : null; };
      const [from, before] = [bound("ge") ?? -Infinity, bound("lt") ?? Infinity];
      const sign = / desc/.test(at.searchParams.get("$orderby") ?? "") ? -1 : 1, top = Number(at.searchParams.get("$top") ?? 10), skip = Number(at.searchParams.get("$skip") ?? 0);
      const all = box.mails.filter((m) => m.folder === listed[1] && m.at >= from && m.at < before).sort((a, b) => sign * (a.at - b.at));
      const next = new URL(at);
      next.searchParams.set("$skip", String(skip + top));
      return json({ value: all.slice(skip, skip + top).map(shown), ...(skip + top < all.length ? { "@odata.nextLink": next.href } : {}) });
    }
    // A search answers the latest first. This one finds every email.
    if (path === "/me/messages" && at.searchParams.has("$search")) return json({ value: [...box.mails].sort((a, b) => b.at - a.at).map(shown) });
    if (path === "/me/messages") {
      const id = /^internetMessageId eq '<(.*)>'$/.exec(filter)?.[1].replaceAll("''", "'");
      return json({ value: box.mails.filter((m) => m.messageId === id).map(shown) });
    }
    const [, id, what] = /^\/me\/messages\/([^/]+)(?:\/(.+))?$/.exec(path) ?? [];
    const mail = box.mails.find((m) => m.id === id);
    if (!mail) return refuse(404, "ErrorItemNotFound");
    if (method === "DELETE") { box.mails.splice(box.mails.indexOf(mail), 1); return new Response(null, { status: 204 }); }
    if (what === "$value") return new Response(Buffer.from(mail.mime, "latin1"));
    if (what === "attachments" && method === "GET") return json({ value: mail.files.map((f) => ({ name: f.name, contentType: "application/pdf", isInline: false })) });
    if (what === "attachments") {
      const file = JSON.parse(String(init.body));
      if (String(init.body).length > 4 * 1024 * 1024) return refuse(413, "RequestEntityTooLarge");
      mail.files.push({ name: file.name, bytes: Buffer.from(file.contentBytes, "base64").length });
      return json({}, 201);
    }
    if (what === "attachments/createUploadSession") {
      const { AttachmentItem: item } = JSON.parse(String(init.body));
      const key = `/${randomUUID()}`;
      uploads.set(key, { mail, name: item.name, size: item.size, got: 0 });
      return json({ uploadUrl: `https://upload.example${key}` }, 201);
    }
    if (what !== "send" || mail.folder !== "drafts") return refuse(400, "ErrorInvalidRequest");
    if (typeof box.sending === "number") return refuse(box.sending, "ErrorAccessDenied");
    Object.assign(mail, { folder: "sentitems", at: now() });
    if (box.renames) {
      mail.messageId = `${randomUUID()}@prod.outlook.example`;
      mail.mime = mail.mime.replace(/^Message-ID: <[^>]+>/im, `Message-ID: <${mail.messageId}>`);
    }
    if (box.sending === "silent") throw new TypeError("fetch failed");
    return new Response(null, { status: 202 });
  }
  return box;
}
