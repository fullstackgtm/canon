import type { IncomingMessage, ServerResponse } from "node:http";

export type TwinCall = {
  service: string;
  method: string;
  path: string;
  query: string;
  status: number;
  at: number;
  /** Redacted request metadata useful for scenario assertions. */
  idempotencyKey?: string;
  bodyPreview?: unknown;
};

export type TwinFault = {
  id?: string;
  service: string;
  /** Exact path or prefix (when ending with `*`). Omit to match any path for the service. */
  path?: string;
  method?: string;
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
  /** Artificial latency in ms before answering. */
  delayMs?: number;
  /** Serve the request first, then answer this: the work is done, but the caller never hears so. */
  after?: boolean;
  /** Number of times this fault fires before expiring; omit for unlimited. */
  remaining?: number;
};

export type TwinBarrierSpec = {
  id: string;
  service: string;
  path: string;
  method?: string;
  /** Number of concurrent arrivals required before all release together. Default 2. */
  count?: number;
  /** Safety timeout so a misconfigured test never hangs forever. Default 10_000 ms. */
  timeoutMs?: number;
};

export type SeedHubSpotRecord = { id?: string; properties: Record<string, string | null> };
export type HubSpotSeed = {
  companies?: SeedHubSpotRecord[];
  contacts?: SeedHubSpotRecord[];
  deals?: SeedHubSpotRecord[];
  notes?: SeedHubSpotRecord[];
  emails?: SeedHubSpotRecord[];
  calls?: SeedHubSpotRecord[];
  meetings?: SeedHubSpotRecord[];
  tasks?: SeedHubSpotRecord[];
  associations?: Record<string, Record<string, string[]>>;
  portalId?: number;
  domain?: string;
  validAuthCodes?: string[];
};

export type SalesforceSeed = {
  seed?: number;
  accounts?: number;
  contacts?: number;
  leads?: number;
  opportunities?: number;
  users?: number;
  userEmails?: string[];
  organizationId?: string;
  domain?: string;
  validAuthCodes?: string[];
  clientId?: string;
  clientSecret?: string;
};

export type StripeCustomerSeed = {
  id?: string;
  email?: string | null;
  name?: string | null;
  created?: number;
  metadata?: Record<string, string>;
};

export type StripeSubscriptionSeed = {
  id?: string;
  customer: string;
  status?: string;
  priceId?: string;
  unitAmount?: number;
  currency?: string;
  interval?: "month" | "year";
  quantity?: number;
  currentPeriodStart?: number;
  currentPeriodEnd?: number;
  created?: number;
  cancelAtPeriodEnd?: boolean;
  metadata?: Record<string, string>;
};

export type StripeInvoiceSeed = {
  id?: string;
  customer: string;
  subscription?: string | null;
  status?: string;
  amountPaid?: number;
  amountDue?: number;
  subtotal?: number;
  total?: number;
  currency?: string;
  created?: number;
  periodStart?: number;
  periodEnd?: number;
  customerEmail?: string | null;
  customerName?: string | null;
  lines?: Array<{
    id?: string;
    amount: number;
    currency?: string;
    description?: string;
    subscription?: string | null;
    periodStart?: number;
    periodEnd?: number;
  }>;
};

export type StripeSeed = {
  customers?: StripeCustomerSeed[];
  subscriptions?: StripeSubscriptionSeed[];
  invoices?: StripeInvoiceSeed[];
  validKeys?: string[];
  invalidKeys?: string[];
  validAuthCodes?: string[];
  webhookSecret?: string;
};

export type SlackSeed = {
  channels?: Array<string | { id: string; name: string }>;
  messages?: Array<{ channel: string; text: string; user?: string; ts?: string; threadTs?: string }>;
  users?: Array<{ id: string; name: string; realName?: string; email?: string }>;
};

export type UnipileAccountSeed = {
  id: string;
  type: "GOOGLE_OAUTH" | "OUTLOOK" | "MAIL" | "LINKEDIN";
  status?: string;
  name?: string;
  email?: string;
  publicIdentifier?: string;
  premiumFeatures?: string[];
  /** What its login asked for, where that wasn't the account's default (the hosted link's scopes). Only one with a calendar scope opens calendars. */
  scopes?: string;
  createdAt?: string;
};
/** One of an account's calendars, and its events as Unipile gives them (`start` and `end` as in its API). */
export type UnipileCalendarSeed = { id: string; name?: string; is_primary?: boolean; is_default?: boolean; is_owned_by_user?: boolean; events: Array<Record<string, unknown> & { id: string }> };

export type UnipileProfileSeed = {
  providerId: string;
  publicIdentifier: string;
  name?: string;
  headline?: string;
  connected?: boolean;
  invitePending?: boolean;
};

export type UnipileSeed = {
  apiKey?: string;
  accounts?: UnipileAccountSeed[];
  profiles?: UnipileProfileSeed[];
  emails?: Array<{
    id?: string;
    accountId: string;
    from: { address: string; name?: string };
    to: Array<{ address: string; name?: string }>;
    subject: string;
    body: string;
    date?: string;
    folder?: "INBOX" | "SENT";
    messageId?: string;
    inReplyTo?: string;
  }>;
};

export type GranolaNoteSeed = {
  id?: string;
  title: string;
  folderId?: string;
  createdAt?: string;
  updatedAt?: string;
  startAt?: string;
  endAt?: string;
  owner?: { name?: string; email: string };
  attendees?: Array<{ name?: string; email: string }>;
  summary?: string;
  webUrl?: string;
  transcript?: Array<{ source: "microphone" | "speaker"; text: string; startTimestamp?: string; endTimestamp?: string }>;
};

export type CallsSeed = {
  granola?: {
    apiKey?: string;
    folders?: Array<{ id: string; name: string; parentId?: string | null }>;
    notes?: GranolaNoteSeed[];
  };
  avoma?: {
    apiKey?: string;
    meetings?: Array<{
      uuid: string;
      subject: string;
      startAt?: string;
      duration?: number;
      attendees?: Array<{ email: string; name?: string }>;
      speakers: Array<{ id: number; email: string; name?: string; isRep: boolean }>;
      transcript: Array<{ speakerId: number; text: string; timestamps?: number[] }>;
      recordingUrl?: string;
    }>;
  };
  providers?: Record<
    string,
    {
      apiKey?: string;
      apiSecret?: string;
      calls?: Array<{
        id: string;
        title: string;
        startedAt?: string;
        durationSeconds?: number;
        recordingUrl?: string;
        participants?: Array<{ name?: string; email?: string; role?: string }>;
        transcript: string;
      }>;
    }
  >;
};

export type TelnyxSeed = {
  apiKey?: string;
  recordings?: Record<string, { downloadUrl: string; status?: string }>;
};

export type OutboundSeed = {
  postmark?: { token?: string };
  resend?: { apiKey?: string };
  instantly?: {
    apiKey?: string;
    campaigns?: Array<{ id: string; name: string; status?: number }>;
    leads?: Array<{ campaignId: string; email: string; firstName?: string; lastName?: string }>;
  };
  smartlead?: {
    apiKey?: string;
    campaigns?: Array<{ id: number | string; name: string; status?: string }>;
    leads?: Array<{ campaignId: string; email: string }>;
  };
  emailbison?: {
    apiKey?: string;
    campaigns?: Array<{ id: number; name: string; status?: string }>;
  };
  explee?: {
    apiKey?: string;
    projects?: Array<{ id: number; domain: string }>;
    hotLeads?: Array<{
      personId: string;
      campaignId: number;
      name?: string;
      email: string;
      jobTitle?: string;
      companyName?: string;
      companyDomain?: string;
      linkedinUrl?: string;
      country?: string;
      phone?: string;
      whyHot: string;
      becameHotAt?: string;
    }>;
  };
};

export type MetronomeSeed = {
  apiKey?: string;
  preseedCatalog?: boolean;
};

export type SignalsSeed = {
  greenhouse?: Record<string, Array<{ id: number | string; title: string; location?: string; absoluteUrl?: string; updatedAt?: string; content?: string }>>;
  lever?: Record<string, Array<{ id: string; text: string; hostedUrl?: string; createdAt?: number; location?: string; descriptionPlain?: string }>>;
  ashby?: Record<string, Array<{ id: string; title: string; jobUrl?: string; publishedAt?: string; location?: string; descriptionPlain?: string }>>;
  treg?: {
    token?: string;
    routes?: Record<string, { status?: number; body: unknown; costMicro?: number }>;
  };
  apollo?: {
    apiKey?: string;
    people?: Array<Record<string, unknown>>;
    organizations?: Array<Record<string, unknown>>;
  };
  exa?: {
    apiKey?: string;
    results?: Array<{ url: string; title: string; text?: string; publishedDate?: string }>;
  };
};

export type LlmRuleSeed = {
  /** Match calls requesting this tool name (forced tool calls). */
  toolName?: string;
  /** Match calls whose combined prompt text includes this substring (case-insensitive). */
  promptIncludes?: string;
  /** Structured JSON arguments returned for a tool call, or plain string for text completion. */
  response: unknown;
  /** Optional number of times this rule matches before expiring. */
  remaining?: number;
};

export type LlmSeed = {
  rules?: LlmRuleSeed[];
  defaultText?: string;
};

export type CalendarSeed = {
  /** iCalendar text by the path of its private link. */
  links?: Record<string, string>;
};

export type ClerkGithubSeed = {
  clerk?: {
    apiKey?: string;
    webhookSecret?: string;
    organizations?: Array<{ id: string; name: string; slug?: string }>;
    users?: Array<{ id: string; email: string; firstName?: string; lastName?: string }>;
  };
  github?: {
    user?: { login: string; id: number; name?: string; email?: string };
    issues?: Array<{ number: number; repo: string; title: string; body?: string; state: "open" | "closed"; labels?: string[] }>;
  };
};

export type TwinSeed = {
  hubspot?: HubSpotSeed | "northwind";
  salesforce?: SalesforceSeed;
  stripe?: StripeSeed;
  slack?: SlackSeed;
  unipile?: UnipileSeed;
  calls?: CallsSeed;
  telnyx?: TelnyxSeed;
  outbound?: OutboundSeed;
  metronome?: MetronomeSeed;
  signals?: SignalsSeed;
  llm?: LlmSeed;
  clerkGithub?: ClerkGithubSeed;
  calendar?: CalendarSeed;
};

export type ParsedRequest = {
  req: IncomingMessage;
  res: ServerResponse;
  method: string;
  service: string;
  path: string;
  url: URL;
  raw: string;
  rawBuffer: Buffer;
  contentType: string;
  headers: IncomingMessage["headers"];
};

export type TwinClock = {
  now(): number;
  nowIso(): string;
  nowUnix(): number;
};

export function sendJson(res: ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string> = {}): number {
  res.writeHead(status, { "content-type": "application/json", ...extraHeaders });
  res.end(JSON.stringify(body));
  return status;
}

export function sendText(res: ServerResponse, status: number, body: string, contentType = "text/plain; charset=utf-8", extraHeaders: Record<string, string> = {}): number {
  res.writeHead(status, { "content-type": contentType, ...extraHeaders });
  res.end(body);
  return status;
}

export function readRawBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer | string) => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

/**
 * Parse JSON, application/x-www-form-urlencoded (supporting Stripe nested bracket notation like
 * `line_items[0][price_data][unit_amount]=2500` and `metadata[pack]=25`), or multipart/form-data
 * (used by Unipile for emails, drafts, chats, and messages).
 */
export function parseRequestBody(raw: string, contentType: string | undefined): Record<string, unknown> {
  if (!raw) return {};
  const ct = (contentType ?? "").toLowerCase();
  if (ct.includes("json")) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : { _value: parsed };
    } catch {
      return {};
    }
  }
  if (ct.includes("multipart/form-data")) {
    return parseMultipartFormData(raw, contentType ?? "");
  }
  return parseFormUrlEncoded(raw);
}

/** Supports nested bracket keys: `a[b][0][c]=val`. */
export function parseFormUrlEncoded(raw: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of new URLSearchParams(raw)) {
    const tokens = key.replace(/\]/g, "").split("[");
    if (tokens.length === 1) {
      out[key] = value;
      continue;
    }
    let cursor: Record<string, unknown> | unknown[] = out;
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]!;
      const last = i === tokens.length - 1;
      const nextIsIndex = !last && /^\d+$/.test(tokens[i + 1]!);
      if (last) {
        if (Array.isArray(cursor)) {
          if (token === "") cursor.push(value);
          else cursor[Number(token)] = value;
        } else {
          cursor[token] = value;
        }
      } else {
        const container = nextIsIndex ? [] : {};
        if (Array.isArray(cursor)) {
          const idx = Number(token);
          if (cursor[idx] === undefined || typeof cursor[idx] !== "object") cursor[idx] = container;
          cursor = cursor[idx] as Record<string, unknown> | unknown[];
        } else {
          if (cursor[token] === undefined || typeof cursor[token] !== "object") cursor[token] = container;
          cursor = cursor[token] as Record<string, unknown> | unknown[];
        }
      }
    }
  }
  return out;
}

/** Minimal RFC 7578 multipart/form-data parser for FormData requests (Unipile). */
export function parseMultipartFormData(raw: string, contentType: string): Record<string, unknown> {
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
  if (!boundaryMatch) return {};
  const boundary = boundaryMatch[1] ?? boundaryMatch[2];
  if (!boundary) return {};
  const out: Record<string, unknown> = {};
  const parts = raw.split(`--${boundary}`);
  for (const part of parts) {
    if (!part || part === "--" || part === "--\r\n" || part === "--\n") continue;
    const sep = part.includes("\r\n\r\n") ? "\r\n\r\n" : "\n\n";
    const idx = part.indexOf(sep);
    if (idx < 0) continue;
    const headerBlock = part.slice(0, idx);
    const value = part.slice(idx + sep.length).replace(/\r?\n$/, "");
    const nameMatch = /name="([^"]+)"/i.exec(headerBlock);
    if (!nameMatch) continue;
    const name = nameMatch[1]!;
    if (name in out) {
      const existing = out[name];
      out[name] = Array.isArray(existing) ? [...existing, value] : [existing, value];
    } else {
      out[name] = value;
    }
  }
  return out;
}
