// Shared by every headless scenario: programmatic access to CanonCRM (Convex functions, Convex HTTP
// webhook endpoints, and Next.js HTTP routes, signed in through the local stack's dev auth bypass)
// plus full control over the digital twins server (packages/twins).
import { ConvexHttpClient } from "convex/browser";
import { anyApi } from "convex/server";
import type { TwinBarrierSpec, TwinCall, TwinFault, TwinSeed } from "../../packages/twins/src/index.ts";

export const api = anyApi;

export function convexUrl(): string {
  const url = process.env.E2E_CONVEX_URL;
  if (!url) throw new Error("E2E_CONVEX_URL is unset: run scenarios through `npm run e2e:headless`");
  return url;
}

export function convexSiteUrl(): string {
  const url = process.env.E2E_CONVEX_SITE_URL;
  if (!url) throw new Error("E2E_CONVEX_SITE_URL is unset: run scenarios through `npm run e2e:headless`");
  return url.replace(/\/$/, "");
}

export function nextUrl(): string {
  const url = process.env.E2E_NEXT_URL;
  if (!url) throw new Error("E2E_NEXT_URL is unset: run scenarios through `npm run e2e:headless`");
  return url.replace(/\/$/, "");
}

export function app(): ConvexHttpClient {
  return new ConvexHttpClient(convexUrl());
}

export function twinsUrl(): string {
  const url = process.env.E2E_TWINS_URL;
  if (!url) throw new Error("E2E_TWINS_URL is unset: run scenarios through `npm run e2e:headless`");
  return url.replace(/\/$/, "");
}

async function twinControl<T = unknown>(method: "GET" | "POST" | "PATCH" | "DELETE", path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${twinsUrl()}/_twin${path}`, {
    method,
    ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`twin ${method} ${path} failed (${res.status}): ${text}`);
  return (text ? JSON.parse(text) : null) as T;
}

export const twins = {
  config: () => twinControl<{ telnyxPublicKey: string; stripeWebhookSecret: string; clerkWebhookSecret: string; services: string[] }>("GET", "/config"),
  reset: (seed: TwinSeed = {}) => twinControl<{ ok: true }>("POST", "/reset", seed),
  state: <T = Record<string, any>>(service?: string) => twinControl<T>("GET", service ? `/state/${service}` : "/state"),
  /** A member's own calendar after the emails Canon sent them: one event per UID, as the highest SEQUENCE has it. `text` is that file. */
  ownCalendar: async () => {
    const events = new Map<string, { sequence: number; method: string; title: string; start: string; location: string; text: string; subject: string }>();
    const { postmark } = await twinControl<{ postmark: { sent: Array<{ subject: string; calendar?: string }> } }>("GET", "/state/outbound");
    for (const { subject, calendar } of postmark.sent) {
      if (!calendar) continue;
      const text = calendar.replace(/\r\n /g, ""), at = (name: string) => new RegExp(`^${name}[^:\\r\\n]*:(.*)$`, "m").exec(text)?.[1].trim() ?? "";
      const sequence = Number(at("SEQUENCE")), held = events.get(at("UID"));
      if (!held || sequence > held.sequence) events.set(at("UID"), { sequence, method: at("METHOD"), title: at("SUMMARY"), start: at("DTSTART"), location: at("LOCATION"), text, subject });
    }
    return events;
  },
  calls: (service?: string) => twinControl<TwinCall[]>("GET", service ? `/calls?service=${encodeURIComponent(service)}` : "/calls"),

  injectFault: (fault: TwinFault) => twinControl<{ ok: true; count: number }>("POST", "/faults", fault),
  clearFaults: () => twinControl<{ ok: true }>("DELETE", "/faults"),
  addBarrier: (spec: TwinBarrierSpec) => twinControl<{ ok: true; count: number }>("POST", "/barriers", spec),
  clearBarriers: () => twinControl<{ ok: true }>("DELETE", "/barriers"),

  hubspotUpsert: (object: string, rows: Array<{ id?: string; properties: Record<string, string | null> }>) =>
    twinControl<Array<{ id: string; properties: Record<string, string | null> }>>("POST", `/hubspot/${object}`, rows),
  hubspotExpireTokens: () => twinControl<{ ok: true }>("POST", "/hubspot/expire-tokens", {}),

  salesforceEdit: (object: string, id: string, fields: Record<string, unknown>) =>
    twinControl<Record<string, unknown>>("POST", "/salesforce/edit", { object, id, fields }),
  /** A record made in Salesforce. */
  salesforceMake: (object: string, fields: Record<string, unknown>) => twinControl<Record<string, unknown> & { Id: string }>("POST", "/salesforce/make", { object, fields }),
  /** Whether the connected Salesforce user may read an object. */
  salesforceAllow: (object: string, allowed: boolean) => twinControl("POST", "/salesforce/allow", { object, allowed }),
  salesforceExpireToken: () => twinControl<{ ok: true }>("POST", "/salesforce/expire-token", {}),

  stripePayCheckout: (sessionId: string, opts: { webhookUrl?: string; secret?: string } = {}) =>
    twinControl<{ session: Record<string, any>; delivered: { status: number; body: string; eventId: string } | null }>(
      "POST",
      "/stripe/pay-checkout",
      { sessionId, webhookUrl: opts.webhookUrl ?? `${convexSiteUrl()}/stripe/billing-webhook`, secret: opts.secret },
    ),
  stripeDeliverWebhook: (opts: { type: string; object: Record<string, unknown>; url?: string; secret?: string; eventId?: string; signatureOverride?: string }) =>
    twinControl<{ status: number; body: string; eventId: string }>("POST", "/stripe/deliver-webhook", {
      ...opts,
      url: opts.url ?? `${convexSiteUrl()}/stripe/billing-webhook`,
    }),
  stripeAddSubscription: (sub: Record<string, unknown>) => twinControl<Record<string, any>>("POST", "/stripe/subscriptions", sub),
  stripePatchSubscription: (id: string, patch: { status?: string; cancel_at_period_end?: boolean }) =>
    twinControl<Record<string, any>>("PATCH", `/stripe/subscriptions/${encodeURIComponent(id)}`, patch),

  /** Put iCalendar text behind a private calendar link, by its path, or take the link away. */
  calendarLink: (path: string, text: string | null) => twinControl("POST", "/calendar/links", { path, text }),

  unipileCompleteHostedLink: (opts: {
    linkId?: string;
    accountId?: string;
    email?: string;
    name?: string;
    publicIdentifier?: string;
    provider?: "GOOGLE_OAUTH" | "OUTLOOK" | "LINKEDIN";
    status?: string;
    /** For a calendar's login: its calendars, with events as Unipile gives them. */
    calendars?: Array<{ id: string; is_primary?: boolean; events: Array<{ id: string } & Record<string, unknown>> }>;
  } = {}) => twinControl<{ accountId: string; notifyStatus: number; notifyBody: string }>("POST", "/unipile/complete-hosted-link", opts),
  unipileCalendars: (opts: { accountId: string; calendars: Array<{ id: string; is_primary?: boolean; events: Array<{ id: string } & Record<string, unknown>> }> | null; status?: string }) =>
    twinControl<{ ok: boolean }>("POST", "/unipile/calendars", opts),
  unipileDeliverMail: (opts: {
    accountId: string;
    from: { address: string; name?: string };
    to?: { address: string; name?: string };
    cc?: Array<{ address: string; name?: string }>;
    files?: string[];
    subject: string;
    body: string;
    inReplyTo?: string;
    messageId?: string;
    webhookUrl?: string;
  }) => twinControl<{ email: Record<string, any>; webhookStatus: number | null; webhookBody?: string }>("POST", "/unipile/deliver-mail", opts),
  unipileDeliverLinkedin: (opts: {
    accountId: string;
    senderProviderId: string;
    senderName?: string;
    chatId?: string;
    text: string;
    webhookUrl?: string;
  }) => twinControl<{ chatId: string; messageId: string; webhookStatus: number | null; webhookBody?: string }>("POST", "/unipile/deliver-linkedin", opts),

  telnyxDeliverWebhook: (opts: {
    eventType: string;
    callControlId: string;
    clientState?: string;
    hangupCause?: string;
    recordingId?: string;
    transcript?: string;
    machineResult?: string;
    tamperSignature?: boolean;
    url?: string;
  }) =>
    twinControl<{ status: number; body: string }>("POST", "/telnyx/deliver-webhook", {
      ...opts,
      url: opts.url ?? `${convexSiteUrl()}/telnyx/webhook`,
    }),

  postmarkDeliverInbound: (opts: {
    from: string;
    to: string;
    bcc: string;
    subject: string;
    textBody: string;
    secret?: string;
    url?: string;
  }) =>
    twinControl<{ status: number; body: string; messageId: string }>("POST", "/postmark/deliver-inbound", {
      ...opts,
      secret: opts.secret ?? process.env.E2E_EMAIL_LOG_SECRET ?? "email_log_twin_secret",
      url: opts.url ?? `${convexSiteUrl()}/email-log/postmark`,
    }),

  clerkDeliverWebhook: (opts: { type: string; data: Record<string, unknown>; secret?: string; tamperSignature?: boolean; url?: string }) =>
    twinControl<{ status: number; body: string; msgId: string }>("POST", "/clerk/deliver-webhook", {
      ...opts,
      url: opts.url ?? `${convexSiteUrl()}/clerk-webhook`,
    }),

  granolaAddNote: (note: Record<string, unknown>) => twinControl<Record<string, any>>("POST", "/granola/notes", note),
  expleeAddHotLead: (lead: Record<string, unknown>) => twinControl<Record<string, any>>("POST", "/explee/hot-leads", lead),
  llmAddRule: (rule: { toolName?: string; promptIncludes?: string; response: unknown; remaining?: number }) =>
    twinControl<{ ok: true; count: number }>("POST", "/llm/rules", rule),
};

/** Poll until `check` returns a truthy value, or fail with what it last saw. */
export async function eventually<T>(
  what: string,
  check: () => Promise<T | null | undefined | false>,
  timeoutMs = 60_000,
  intervalMs = 300,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  for (;;) {
    try {
      const v = await check();
      if (v) return v;
      last = v;
    } catch (error) {
      last = error;
    }
    if (Date.now() > deadline) {
      throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}; last: ${last instanceof Error ? last.message : JSON.stringify(last)}`);
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

/** A suffix that keeps this run's records apart from the seed's and earlier runs'. */
export const runId = () => process.env.E2E_RUN_ID ?? String(Date.now());
