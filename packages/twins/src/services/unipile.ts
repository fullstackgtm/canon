// Unipile Digital Twin: stateful Gmail / Outlook mailbox + LinkedIn messaging & invites + Hosted Auth
// links with real callback delivery (eliminating flaky Google/Microsoft/LinkedIn OAuth in tests) +
// webhook registration and inbound reply delivery.
import {
  parseRequestBody,
  sendJson,
  type ParsedRequest,
  type TwinClock,
  type UnipileAccountSeed,
  type UnipileCalendarSeed,
  type UnipileProfileSeed,
  type UnipileSeed,
} from "../types.ts";

type HostedLink = {
  id: string;
  url: string;
  name: string;
  providers: string[];
  notifyUrl: string;
  successUrl: string;
  failureUrl: string;
  reconnectAccountId?: string;
  scopes?: string;
  createdAt: number;
};

type StoredEmail = {
  id: string;
  provider_id: string;
  account_id: string;
  from_attendee: { identifier: string; display_name?: string };
  to_attendees: Array<{ identifier: string; display_name?: string }>;
  cc_attendees?: Array<{ identifier: string; display_name?: string }>;
  subject: string;
  body: string;
  body_plain: string;
  date: string;
  folders: string[];
  message_id: string;
  in_reply_to?: { message_id: string };
  /** The email whose thread it is in started it. */
  thread_id: string;
  headers: Array<{ name: string; value: string }>;
  /** What each file on a sent email holds, as text; on a received one, what Unipile lists of it. */
  attachments?: Array<string | { name: string; mime: string }>;
  idempotencyKey?: string;
};

type StoredDraft = {
  draft_id: string;
  account_id: string;
  to: Array<{ identifier: string; display_name?: string }>;
  subject: string;
  body: string;
  in_reply_to?: { message_id: string };
  thread_id?: string;
  attachments?: string[];
  created_at: string;
};

/** The subject without what a mail program puts before an answer's. */
const bareSubject = (subject: string) => subject.replace(/^(\s*(re|aw|sv|fwd?)\s*:)+/i, "").trim();

type StoredInvite = {
  id: string;
  account_id: string;
  invited_user_id: string;
  invited_user_public_id?: string;
  message?: string;
  created_at: string;
};

type StoredChat = {
  id: string;
  account_id: string;
  attendee_provider_id: string;
  attendee_name?: string;
  timestamp: string;
  messages: Array<{
    id: string;
    sender_id: string;
    is_sender: number;
    text: string;
    timestamp: string;
  }>;
};

type StoredWebhook = {
  id: string;
  source: string;
  request_url: string;
  name: string;
  events: string[];
};

export class UnipileTwin {
  apiKey: string | null = null;
  accounts = new Map<string, UnipileAccountSeed & { status: string }>();
  hostedLinks: HostedLink[] = [];
  profiles = new Map<string, UnipileProfileSeed>();
  emails: StoredEmail[] = [];
  drafts: StoredDraft[] = [];
  invites: StoredInvite[] = [];
  chats: StoredChat[] = [];
  webhooks: StoredWebhook[] = [];
  /** By account. How many events one page holds, and whether pages go on by a cursor or by a count: Unipile does either, by the calendar's provider. */
  calendars = new Map<string, UnipileCalendarSeed[]>();
  calendarPages: { max: number; by: "cursor" | "offset" } = { max: 250, by: "cursor" };
  private idempotency = new Map<string, StoredEmail>();
  private seq = 0;
  private clock: TwinClock;

  constructor(clock: TwinClock, seed?: UnipileSeed) {
    this.clock = clock;
    this.reset(seed);
  }

  reset(seed?: UnipileSeed) {
    this.seq = 0;
    this.apiKey = seed?.apiKey ?? null;
    this.accounts.clear();
    this.hostedLinks = [];
    this.profiles.clear();
    this.emails = [];
    this.drafts = [];
    this.invites = [];
    this.chats = [];
    this.webhooks = [];
    this.calendars.clear();
    this.calendarPages = { max: 250, by: "cursor" };
    this.idempotency.clear();

    for (const acc of seed?.accounts ?? []) {
      this.accounts.set(acc.id, { ...acc, status: acc.status ?? "OK" });
    }
    for (const p of seed?.profiles ?? []) {
      const copy = { ...p };
      this.profiles.set(p.providerId, copy);
      if (p.publicIdentifier) this.profiles.set(p.publicIdentifier.toLowerCase(), copy);
    }
    for (const e of seed?.emails ?? []) {
      const id = e.id ?? this.nextId("mail");
      this.emails.push({
        id,
        provider_id: `prov_${id}`,
        account_id: e.accountId,
        from_attendee: { identifier: e.from.address, ...(e.from.name ? { display_name: e.from.name } : {}) },
        to_attendees: e.to.map((t) => ({ identifier: t.address, ...(t.name ? { display_name: t.name } : {}) })),
        subject: e.subject,
        body: e.body,
        body_plain: e.body.replace(/<[^>]+>/g, ""),
        date: e.date ?? this.clock.nowIso(),
        folders: [e.folder ?? "INBOX"],
        message_id: e.messageId ?? `<${id}@twin.example>`,
        thread_id: this.threadOf(e.inReplyTo) ?? id,
        ...(e.inReplyTo ? { in_reply_to: { message_id: e.inReplyTo } } : {}),
        headers: e.inReplyTo ? [{ name: "In-Reply-To", value: e.inReplyTo }] : [],
      });
    }
  }

  private nextId(prefix: string) {
    this.seq += 1;
    return `${prefix}_twin_${this.seq}`;
  }

  private threadOf(messageId?: string) {
    return messageId === undefined ? undefined : this.emails.find((e) => e.message_id === messageId)?.thread_id;
  }

  /** What `reply_to` continues, as Unipile takes it: its own or the provider's id of an email in that account, never a Message-ID, and under the same subject. */
  private parentOf(accountId: string, body: Record<string, unknown>): { refused: string } | { in_reply_to?: { message_id: string }; thread_id?: string } {
    if (typeof body.reply_to !== "string" || !body.reply_to) return {};
    const parent = this.emails.find((e) => e.account_id === accountId && (e.id === body.reply_to || e.provider_id === body.reply_to));
    if (!parent) return { refused: "errors/parent_mail_not_found" };
    if (bareSubject(parent.subject) !== bareSubject(String(body.subject ?? ""))) return { refused: "errors/invalid_reply_subject" };
    return { in_reply_to: { message_id: parent.message_id }, thread_id: parent.thread_id };
  }

  private serializeAccount(acc: UnipileAccountSeed & { status: string }) {
    if (acc.type === "LINKEDIN") {
      return {
        id: acc.id,
        type: "LINKEDIN",
        name: acc.name ?? "Twin Rep",
        sources: [{ status: acc.status }],
        connection_params: {
          im: {
            publicIdentifier: acc.publicIdentifier ?? "twin-rep",
            username: acc.publicIdentifier ?? "twin-rep",
            premiumFeatures: acc.premiumFeatures ?? ["premium"],
          },
        },
      };
    }
    if (acc.type === "MAIL") {
      // The incoming login need not be an address, as iCloud's is not.
      const mail = { imap_host: "imap.twin.example", imap_port: 993, imap_user: acc.email?.split("@")[0] ?? "rep", smtp_host: "smtp.twin.example", smtp_port: 465, smtp_user: acc.email ?? "rep" };
      return { id: acc.id, type: "MAIL", name: acc.name ?? "Twin mailbox", sources: [{ status: acc.status }], connection_params: { mail } };
    }
    const whose = { id: acc.email ?? "rep@twin.example", username: acc.email ?? "rep@twin.example" };
    return {
      id: acc.id,
      type: acc.type,
      name: acc.name ?? acc.email ?? "rep@twin.example",
      created_at: acc.createdAt ?? this.clock.nowIso(),
      sources: [{ status: acc.status }],
      connection_params: this.opensCalendars(acc) ? { calendar: whose } : { mail: whose },
    };
  }

  private opensCalendars = (acc: UnipileAccountSeed) => /calendar/i.test(acc.scopes ?? "");

  /** Give an account its calendars, or take them away (null). */
  setCalendars(opts: { accountId: string; calendars: UnipileCalendarSeed[] | null; status?: string; pages?: { max: number; by: "cursor" | "offset" } }) {
    if (opts.calendars) this.calendars.set(opts.accountId, opts.calendars);
    else this.calendars.delete(opts.accountId);
    const acc = this.accounts.get(opts.accountId);
    if (acc && opts.status) acc.status = opts.status;
    if (opts.pages) this.calendarPages = opts.pages;
    return { ok: Boolean(acc) };
  }

  /** `/calendars` as documented (developer.unipile.com/reference/calendarscontroller_listcalendars and the events beside it): only for an account whose login asked for calendars. */
  private calendarAnswer(path: string, query: URLSearchParams): { status: number; body: unknown } {
    const acc = this.accounts.get(query.get("account_id") ?? "");
    if (!acc) return { status: 404, body: { type: "errors/resource_not_found" } };
    if (!this.opensCalendars(acc)) return { status: 401, body: { type: "errors/insufficient_privileges" } };
    const all = this.calendars.get(acc.id) ?? [{ id: acc.email ?? "rep@twin.example", is_primary: true, is_owned_by_user: true, events: [] }];
    const [, calendarId, events, eventId] = path.slice("/api/v1/calendars".length).split("/").map(decodeURIComponent);
    if (!calendarId) return { status: 200, body: { object: "CalendarList", data: all.map(({ events: _, ...calendar }) => ({ object: "Calendar", name: "Calendar", is_read_only: true, is_owned_by_user: true, ...calendar })) } };
    const calendar = all.find((c) => c.id === calendarId);
    if (!calendar || events !== "events") return { status: 404, body: { type: "errors/resource_not_found" } };
    if (eventId) {
      const event = calendar.events.find((e) => e.id === eventId);
      return event ? { status: 200, body: event } : { status: 404, body: { type: "errors/resource_not_found" } };
    }
    const at = (time: unknown) => { const { date, date_time } = (time ?? {}) as { date?: string; date_time?: string }; return Date.parse(date ? `${date}T00:00:00Z` : /(Z|[+-]\d\d:\d\d)$/.test(date_time ?? "") ? date_time! : `${date_time}Z`); };
    const from = Date.parse(query.get("start") ?? "") || -Infinity, to = Date.parse(query.get("end") ?? "") || Infinity;
    // As documented: events that start after the one and end before the other. The first event of a series isn't one of its repeats.
    const within = calendar.events.filter((e) => !e.series_only && (e.is_cancelled || (at(e.start) >= from && at(e.end) <= to)));
    const begin = Number(query.get("cursor") ?? query.get("offset") ?? 0), most = Math.min(Number(query.get("limit") ?? 50), this.calendarPages.max);
    if (query.has("offset") && this.calendarPages.by === "cursor") return { status: 400, body: { type: "errors/invalid_parameters" } };
    const more = begin + most < within.length;
    return { status: 200, body: { object: "CalendarEventList", data: within.slice(begin, begin + most), ...(more && this.calendarPages.by === "cursor" ? { next_cursor: String(begin + most) } : {}) } };
  }

  /**
   * Simulate the user finishing Google / Microsoft / LinkedIn login on Unipile's hosted page:
   * creates (or updates) the account in Unipile and POSTs the real notify callback to Canon.
   */
  async completeHostedLink(opts: {
    linkId?: string;
    accountId?: string;
    email?: string;
    name?: string;
    publicIdentifier?: string;
    provider?: UnipileAccountSeed["type"];
    status?: string;
    /** What the account's calendars hold, for a calendar's login. */
    calendars?: UnipileCalendarSeed[];
  }) {
    const link = opts.linkId
      ? this.hostedLinks.find((l) => l.id === opts.linkId)
      : this.hostedLinks.at(-1);
    if (!link) throw new Error("No pending Unipile hosted link to complete");
    const inferredType: UnipileAccountSeed["type"] =
      opts.provider ??
      (link.providers.includes("GOOGLE")
        ? "GOOGLE_OAUTH"
        : link.providers.includes("OUTLOOK")
          ? "OUTLOOK"
          : link.providers.includes("MAIL")
            ? "MAIL"
            : "LINKEDIN");
    const accountId = opts.accountId ?? link.reconnectAccountId ?? this.nextId("uni_acc");
    const calendar = /calendar/i.test(link.scopes ?? "");
    this.accounts.set(accountId, {
      id: accountId,
      ...(link.scopes ? { scopes: link.scopes } : {}),
      createdAt: this.accounts.get(accountId)?.createdAt ?? this.clock.nowIso(),
      type: inferredType,
      status: opts.status ?? "OK",
      name: opts.name ?? (inferredType === "LINKEDIN" ? "Twin LinkedIn Rep" : "Twin Gmail Rep"),
      email: opts.email ?? "rep@twin.example",
      publicIdentifier: opts.publicIdentifier ?? "twin-rep",
    });
    if (calendar && opts.calendars) this.calendars.set(accountId, opts.calendars);
    const response = await fetch(link.notifyUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        status: link.reconnectAccountId ? "RECONNECTED" : "CREATION_SUCCESS",
        account_id: accountId,
        name: link.name,
      }),
    });
    return { accountId, notifyStatus: response.status, notifyBody: await response.text() };
  }

  /** Store an inbound email in the twin mailbox AND optionally fire Unipile's `mail_received` webhook. */
  async deliverMail(opts: {
    accountId: string;
    from: { address: string; name?: string };
    to?: { address: string; name?: string };
    cc?: Array<{ address: string; name?: string }>;
    /** The names of its PDFs. */
    files?: string[];
    subject: string;
    body: string;
    inReplyTo?: string;
    /** Its Message-ID, where the test needs one of its own. */
    messageId?: string;
    webhookUrl?: string;
  }) {
    const acc = this.accounts.get(opts.accountId);
    const id = this.nextId("mail_in");
    const messageId = opts.messageId ?? `<${id}@external.example>`;
    const nowIso = this.clock.nowIso();
    const rec: StoredEmail = {
      id,
      provider_id: `prov_${id}`,
      account_id: opts.accountId,
      from_attendee: { identifier: opts.from.address, ...(opts.from.name ? { display_name: opts.from.name } : {}) },
      to_attendees: [{ identifier: opts.to?.address ?? acc?.email ?? "rep@twin.example" }],
      cc_attendees: (opts.cc ?? []).map((c) => ({ identifier: c.address, ...(c.name ? { display_name: c.name } : {}) })),
      ...(opts.files ? { attachments: opts.files.map((name) => ({ name, mime: "application/pdf" })) } : {}),
      subject: opts.subject,
      body: opts.body,
      body_plain: opts.body.replace(/<[^>]+>/g, ""),
      date: nowIso,
      folders: ["INBOX"],
      message_id: messageId,
      ...(opts.inReplyTo ? { in_reply_to: { message_id: opts.inReplyTo } } : {}),
      thread_id: this.threadOf(opts.inReplyTo) ?? id,
      headers: opts.inReplyTo ? [{ name: "In-Reply-To", value: opts.inReplyTo }] : [],
    };
    this.emails.push(rec);
    const target = opts.webhookUrl ?? this.webhooks.find((w) => w.source === "email" && w.events.includes("mail_received"))?.request_url;
    if (!target) return { email: rec, webhookStatus: null };
    const response = await fetch(target, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        event: "mail_received",
        account_id: opts.accountId,
        email_id: id,
        message_id: messageId,
        subject: opts.subject,
        body: opts.body,
        body_plain: rec.body_plain,
        date: nowIso,
        from_attendee: rec.from_attendee,
        to_attendees: rec.to_attendees,
        cc_attendees: rec.cc_attendees,
        ...(opts.inReplyTo ? { in_reply_to: { message_id: opts.inReplyTo } } : {}),
      }),
    });
    return { email: rec, webhookStatus: response.status, webhookBody: await response.text() };
  }

  /** Store an inbound LinkedIn message AND fire `message_received` webhook if registered/given. */
  async deliverLinkedinMessage(opts: {
    accountId: string;
    senderProviderId: string;
    senderName?: string;
    chatId?: string;
    text: string;
    webhookUrl?: string;
  }) {
    let chat = opts.chatId
      ? this.chats.find((c) => c.id === opts.chatId)
      : this.chats.find((c) => c.account_id === opts.accountId && c.attendee_provider_id === opts.senderProviderId);
    const nowIso = this.clock.nowIso();
    if (!chat) {
      chat = {
        id: opts.chatId ?? this.nextId("chat"),
        account_id: opts.accountId,
        attendee_provider_id: opts.senderProviderId,
        attendee_name: opts.senderName ?? "Prospect",
        timestamp: nowIso,
        messages: [],
      };
      this.chats.push(chat);
    }
    const messageId = this.nextId("li_msg");
    chat.timestamp = nowIso;
    chat.messages.push({ id: messageId, sender_id: opts.senderProviderId, is_sender: 0, text: opts.text, timestamp: nowIso });
    const target = opts.webhookUrl ?? this.webhooks.find((w) => w.source === "messaging")?.request_url;
    if (!target) return { chatId: chat.id, messageId, webhookStatus: null };
    const response = await fetch(target, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        event: "message_received",
        account_id: opts.accountId,
        chat_id: chat.id,
        message_id: messageId,
        message: opts.text,
        timestamp: nowIso,
        sender: { attendee_provider_id: opts.senderProviderId, attendee_name: opts.senderName ?? "Prospect" },
        attendees: [{ attendee_provider_id: opts.senderProviderId, attendee_name: opts.senderName ?? "Prospect" }],
      }),
    });
    return { chatId: chat.id, messageId, webhookStatus: response.status, webhookBody: await response.text() };
  }

  handle(req: ParsedRequest): number {
    const { method, path, url, raw, res } = req;
    const key = typeof req.headers["x-api-key"] === "string" ? req.headers["x-api-key"] : "";
    if (!key || (this.apiKey && key !== this.apiKey)) {
      return sendJson(res, 401, { type: "errors/unauthorized", title: "Unauthorized" });
    }
    const body = parseRequestBody(raw, req.contentType);

    // Hosted Auth link creation
    if (path === "/api/v1/hosted/accounts/link" && method === "POST") {
      const id = this.nextId("hl");
      const link: HostedLink = {
        id,
        url: `https://account.unipile.com/twin-hosted/${id}`,
        name: String(body.name ?? ""),
        providers: Array.isArray(body.providers) ? body.providers.map(String) : ["LINKEDIN"],
        notifyUrl: String(body.notify_url ?? ""),
        successUrl: String(body.success_redirect_url ?? ""),
        failureUrl: String(body.failure_redirect_url ?? ""),
        ...(typeof body.reconnect_account === "string" ? { reconnectAccountId: body.reconnect_account } : {}),
        ...(typeof body.google_scopes === "string" ? { scopes: body.google_scopes } : typeof body.microsoft_scopes === "string" ? { scopes: body.microsoft_scopes } : {}),
        createdAt: this.clock.now(),
      };
      this.hostedLinks.push(link);
      return sendJson(res, 200, { object: "HostedAuthURL", url: link.url });
    }

    // Accounts
    if (path === "/api/v1/accounts" && method === "GET") {
      return sendJson(res, 200, { items: [...this.accounts.values()].map((a) => this.serializeAccount(a)) });
    }
    const accMatch = /^\/api\/v1\/accounts\/([^/]+)$/.exec(path);
    if (accMatch) {
      const id = decodeURIComponent(accMatch[1]!);
      if (method === "GET") {
        const acc = this.accounts.get(id);
        return acc ? sendJson(res, 200, this.serializeAccount(acc)) : sendJson(res, 404, { type: "errors/not_found" });
      }
      if (method === "DELETE") {
        this.accounts.delete(id);
        this.calendars.delete(id);
        return sendJson(res, 200, { object: "AccountDeleted", id });
      }
    }

    if (/^\/api\/v1\/calendars(\/|$)/.test(path) && method === "GET") {
      const { status, body: answer } = this.calendarAnswer(path, url.searchParams);
      return sendJson(res, status, answer);
    }

    // Emails: send + list + get
    if (path === "/api/v1/emails" && method === "POST") {
      const idemKey = typeof req.headers["idempotency-key"] === "string" ? req.headers["idempotency-key"] : undefined;
      if (idemKey && this.idempotency.has(idemKey)) {
        const existing = this.idempotency.get(idemKey)!;
        return sendJson(res, 200, { object: "EmailSent", tracking_id: existing.id, provider_id: existing.provider_id });
      }
      const accountId = String(body.account_id ?? "");
      const acc = this.accounts.get(accountId);
      if (!acc) return sendJson(res, 422, { type: "errors/invalid_account" });
      const parent = this.parentOf(accountId, body);
      if ("refused" in parent) return sendJson(res, 422, { type: parent.refused, status: 422 });
      const people = (given: unknown): Array<{ identifier: string; display_name?: string }> => {
        if (Array.isArray(given)) return given as Array<{ identifier: string; display_name?: string }>;
        if (typeof given !== "string") return [];
        try {
          return JSON.parse(given) as Array<{ identifier: string; display_name?: string }>;
        } catch {
          return [{ identifier: given }];
        }
      };
      const toList = people(body.to);
      let customHeaders: Array<{ name: string; value: string }> = [];
      if (typeof body.custom_headers === "string") {
        try {
          customHeaders = JSON.parse(body.custom_headers) as Array<{ name: string; value: string }>;
        } catch {
          customHeaders = [];
        }
      }
      const id = this.nextId("mail_sent");
      const rec: StoredEmail = {
        id,
        provider_id: `prov_${id}`,
        account_id: accountId,
        from_attendee: { identifier: acc.email ?? "rep@twin.example", ...(acc.name ? { display_name: acc.name } : {}) },
        to_attendees: toList,
        cc_attendees: people(body.cc),
        subject: String(body.subject ?? ""),
        body: String(body.body ?? ""),
        body_plain: String(body.body ?? "").replace(/<[^>]+>/g, ""),
        date: this.clock.nowIso(),
        folders: ["SENT"],
        message_id: `<${id}@twin.example>`,
        thread_id: id,
        ...parent,
        headers: customHeaders,
        ...(body.attachments ? { attachments: [body.attachments].flat().map(String) } : {}),
        ...(idemKey ? { idempotencyKey: idemKey } : {}),
      };
      this.emails.push(rec);
      if (idemKey) this.idempotency.set(idemKey, rec);
      return sendJson(res, 200, { object: "EmailSent", tracking_id: rec.id, provider_id: rec.provider_id });
    }
    if (path === "/api/v1/emails" && method === "GET") {
      const accountId = url.searchParams.get("account_id");
      const after = url.searchParams.get("after");
      const afterMs = after ? Date.parse(after) : 0;
      const messageId = url.searchParams.get("message_id");
      const people = url.searchParams.get("any_email")?.toLowerCase().split(",");
      const on = (e: (typeof this.emails)[number]) => !people || [e.from_attendee, ...e.to_attendees, ...e.cc_attendees ?? []].some((p) => p && people.includes(p.identifier.toLowerCase()));
      const items = this.emails.filter((e) => on(e) && (!messageId || e.message_id === messageId) && (!accountId || e.account_id === accountId) && (!afterMs || Date.parse(e.date) >= afterMs));
      return sendJson(res, 200, { items, cursor: null });
    }
    const emailMatch = /^\/api\/v1\/emails\/([^/]+)$/.exec(path);
    if (emailMatch && method === "GET") {
      const id = decodeURIComponent(emailMatch[1]!);
      const found = this.emails.find((e) => e.id === id || e.provider_id === id);
      return found ? sendJson(res, 200, found) : sendJson(res, 404, { type: "errors/not_found" });
    }

    // Drafts
    if (path === "/api/v1/drafts" && method === "POST") {
      const accountId = String(body.account_id ?? "");
      if (!this.accounts.has(accountId)) return sendJson(res, 422, { type: "errors/invalid_account" });
      const parent = this.parentOf(accountId, body);
      if ("refused" in parent) return sendJson(res, 422, { type: parent.refused, status: 422 });
      let toList: Array<{ identifier: string; display_name?: string }> = [];
      if (typeof body.to === "string") {
        try {
          toList = JSON.parse(body.to) as Array<{ identifier: string; display_name?: string }>;
        } catch {
          toList = [{ identifier: body.to }];
        }
      }
      const draft: StoredDraft = {
        draft_id: this.nextId("draft"),
        account_id: accountId,
        to: toList,
        subject: String(body.subject ?? ""),
        body: String(body.body ?? ""),
        ...parent,
        ...(body.attachments ? { attachments: [body.attachments].flat().map(String) } : {}),
        created_at: this.clock.nowIso(),
      };
      this.drafts.push(draft);
      return sendJson(res, 200, { object: "DraftCreated", draft_id: draft.draft_id });
    }
    if (path === "/api/v1/drafts" && method === "GET") {
      const accountId = url.searchParams.get("account_id");
      return sendJson(res, 200, { items: this.drafts.filter((d) => !accountId || d.account_id === accountId) });
    }

    // Webhooks
    if (path === "/api/v1/webhooks" && method === "GET") {
      return sendJson(res, 200, { items: this.webhooks });
    }
    if (path === "/api/v1/webhooks" && method === "POST") {
      const wh: StoredWebhook = {
        id: this.nextId("wh"),
        source: String(body.source ?? ""),
        request_url: String(body.request_url ?? ""),
        name: String(body.name ?? ""),
        events: Array.isArray(body.events) ? body.events.map(String) : [],
      };
      this.webhooks.push(wh);
      return sendJson(res, 200, { object: "WebhookCreated", webhook_id: wh.id });
    }
    const whDel = /^\/api\/v1\/webhooks\/([^/]+)$/.exec(path);
    if (whDel && method === "DELETE") {
      this.webhooks = this.webhooks.filter((w) => w.id !== decodeURIComponent(whDel[1]!));
      return sendJson(res, 200, { object: "WebhookDeleted" });
    }

    // LinkedIn: invites, relations, profiles, chats
    if (path === "/api/v1/users/invite" && method === "POST") {
      const accountId = String(body.account_id ?? "");
      const providerId = String(body.provider_id ?? "");
      const profile = this.profiles.get(providerId);
      if (profile) profile.invitePending = true;
      const invite: StoredInvite = {
        id: this.nextId("inv"),
        account_id: accountId,
        invited_user_id: providerId,
        invited_user_public_id: profile?.publicIdentifier,
        ...(typeof body.message === "string" ? { message: body.message } : {}),
        created_at: this.clock.nowIso(),
      };
      this.invites.push(invite);
      return sendJson(res, 200, { object: "UserInvitationSent", invitation_id: invite.id });
    }
    if (path === "/api/v1/users/invite/sent" && method === "GET") {
      const accountId = url.searchParams.get("account_id");
      return sendJson(res, 200, { items: this.invites.filter((i) => !accountId || i.account_id === accountId), cursor: null });
    }
    const invDel = /^\/api\/v1\/users\/invite\/sent\/([^/]+)$/.exec(path);
    if (invDel && method === "DELETE") {
      const id = decodeURIComponent(invDel[1]!);
      const found = this.invites.find((i) => i.id === id);
      if (found) {
        const p = this.profiles.get(found.invited_user_id);
        if (p) p.invitePending = false;
      }
      this.invites = this.invites.filter((i) => i.id !== id);
      return sendJson(res, 200, { object: "InvitationCanceled" });
    }
    if (path === "/api/v1/users/relations" && method === "GET") {
      const seen = new Set<string>();
      const items = [...this.profiles.values()]
        .filter((p) => {
          if (!p.connected || seen.has(p.providerId)) return false;
          seen.add(p.providerId);
          return true;
        })
        .map((p) => ({
          member_id: p.providerId,
          public_identifier: p.publicIdentifier,
          headline: p.headline ?? "Executive",
          created_at: this.clock.now(),
        }));
      return sendJson(res, 200, { items, cursor: null });
    }
    if (path === "/api/v1/users/me" && method === "GET") {
      const accountId = url.searchParams.get("account_id") ?? "";
      const acc = this.accounts.get(accountId);
      return sendJson(res, 200, {
        provider_id: `me_${accountId || "twin"}`,
        public_identifier: acc?.publicIdentifier ?? "twin-rep",
        name: acc?.name ?? "Twin Rep",
      });
    }
    const postsMatch = /^\/api\/v1\/users\/([^/]+)\/(posts|comments)$/.exec(path);
    if (postsMatch && method === "GET") {
      return sendJson(res, 200, { items: [] });
    }
    const userMatch = /^\/api\/v1\/users\/([^/]+)$/.exec(path);
    if (userMatch && method === "GET") {
      const keyId = decodeURIComponent(userMatch[1]!);
      const p = this.profiles.get(keyId) ?? this.profiles.get(keyId.toLowerCase());
      if (!p) return sendJson(res, 404, { type: "errors/not_found" });
      return sendJson(res, 200, {
        provider_id: p.providerId,
        public_identifier: p.publicIdentifier,
        is_relationship: Boolean(p.connected),
        network_distance: p.connected ? "FIRST_DEGREE" : "SECOND_DEGREE",
        ...(p.invitePending ? { invitation: { type: "SENT", status: "PENDING" } } : {}),
      });
    }

    // Chats
    if (path === "/api/v1/chats" && method === "POST") {
      const accountId = String(body.account_id ?? "");
      const attendeeId = String(body.attendees_ids ?? "");
      const text = String(body.text ?? "");
      const nowIso = this.clock.nowIso();
      const chat: StoredChat = {
        id: this.nextId("chat"),
        account_id: accountId,
        attendee_provider_id: attendeeId,
        timestamp: nowIso,
        messages: [{ id: this.nextId("li_msg"), sender_id: `me_${accountId}`, is_sender: 1, text, timestamp: nowIso }],
      };
      this.chats.push(chat);
      return sendJson(res, 200, { object: "ChatStarted", chat_id: chat.id, message_id: chat.messages[0]!.id });
    }
    if (path === "/api/v1/chats" && method === "GET") {
      const accountId = url.searchParams.get("account_id");
      const items = this.chats
        .filter((c) => !accountId || c.account_id === accountId)
        .map((c) => ({ id: c.id, account_id: c.account_id, attendee_provider_id: c.attendee_provider_id, timestamp: c.timestamp }));
      return sendJson(res, 200, { items, cursor: null });
    }
    const chatMsgMatch = /^\/api\/v1\/chats\/([^/]+)\/messages$/.exec(path);
    if (chatMsgMatch) {
      const chatId = decodeURIComponent(chatMsgMatch[1]!);
      const chat = this.chats.find((c) => c.id === chatId);
      if (!chat) return sendJson(res, 404, { type: "errors/not_found" });
      if (method === "GET") {
        return sendJson(res, 200, { items: chat.messages, cursor: null });
      }
      if (method === "POST") {
        const nowIso = this.clock.nowIso();
        const msg = {
          id: this.nextId("li_msg"),
          sender_id: `me_${chat.account_id}`,
          is_sender: 1,
          text: String(body.text ?? ""),
          timestamp: nowIso,
        };
        chat.timestamp = nowIso;
        chat.messages.push(msg);
        return sendJson(res, 200, { object: "MessageSent", message_id: msg.id });
      }
    }
    const chatAttMatch = /^\/api\/v1\/chats\/([^/]+)\/attendees$/.exec(path);
    if (chatAttMatch && method === "GET") {
      const chat = this.chats.find((c) => c.id === decodeURIComponent(chatAttMatch[1]!));
      if (!chat) return sendJson(res, 404, { type: "errors/not_found" });
      return sendJson(res, 200, { items: [{ provider_id: chat.attendee_provider_id, name: chat.attendee_name ?? "Prospect", is_self: 0 }] });
    }
    const attChats = /^\/api\/v1\/chat_attendees\/([^/]+)\/chats$/.exec(path);
    if (attChats && method === "GET") {
      const pid = decodeURIComponent(attChats[1]!);
      const accountId = url.searchParams.get("account_id");
      const items = this.chats
        .filter((c) => c.attendee_provider_id === pid && (!accountId || c.account_id === accountId))
        .map((c) => ({ id: c.id }));
      return sendJson(res, 200, { items });
    }

    return sendJson(res, 404, { type: "errors/not_found", detail: `Unrecognized Unipile path ${method} ${path}` });
  }

  state() {
    return {
      accounts: [...this.accounts.values()],
      hostedLinks: this.hostedLinks,
      emails: this.emails,
      drafts: this.drafts,
      invites: this.invites,
      chats: this.chats,
      webhooks: this.webhooks,
    };
  }
}
