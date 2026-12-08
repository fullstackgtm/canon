import { v, type Infer } from "convex/values";
import type { Icp } from "../../engine/src/icp.ts";
import { briefValidator, type OnboardingBrief } from "./onboardingBrief.ts";
import { normalizeDomain, type EstimatedMarketSegments, type Segment } from "./researchPipeline.ts";
import { marketSegmentsValidator } from "./segments/validator.ts";
import { startingPlanValidator, teamShapeValidator, type StartingPlan, type TeamShape } from "./startingPlan.ts";

export const DEFAULT_LEAD_COUNT = 5;
export const MAX_LEAD_COUNT = 25;
export const X_MAX_LEAD_COUNT = 10;
export const X_MAX_TWEET_CHARS = 280;

export const onboardingRunSourceValidator = v.union(
  v.literal("extension"),
  v.literal("api"),
  v.literal("internal"),
  v.literal("x_mention"),
  v.literal("grokbot"),
);
export type OnboardingRunSource = Infer<typeof onboardingRunSourceValidator>;

export const onboardingRunStatusValidator = v.union(
  v.literal("running"),
  v.literal("completed"),
  v.literal("failed"),
);
export type OnboardingRunStatus = Infer<typeof onboardingRunStatusValidator>;

export const onboardingReplyStatusValidator = v.union(
  v.literal("none"),
  v.literal("pending"),
  v.literal("draft"),
  v.literal("sent"),
  v.literal("failed"),
);
export type OnboardingReplyStatus = Infer<typeof onboardingReplyStatusValidator>;

export const onboardingLeadValidator = v.object({
  name: v.string(),
  domain: v.string(),
  industry: v.optional(v.string()),
  employees: v.optional(v.number()),
  country: v.optional(v.string()),
  linkedinUrl: v.optional(v.string()),
  fit: v.number(),
  segment: v.optional(v.string()),
  persona: v.optional(v.string()),
  painHypothesis: v.optional(v.string()),
  outreachSubject: v.optional(v.string()),
  outreachBody: v.optional(v.string()),
});
export type OnboardingLead = Infer<typeof onboardingLeadValidator>;

export const onboardingTriggerMetaValidator = v.object({
  handle: v.optional(v.string()),
  postUrl: v.optional(v.string()),
  evidence: v.optional(v.string()),
  authorHandle: v.optional(v.string()),
  authorId: v.optional(v.string()),
  promptText: v.optional(v.string()),
  intent: v.optional(v.union(v.literal("research_leads"), v.literal("onboard"))),
  includeLinkInReply: v.optional(v.boolean()),
});
export type OnboardingTriggerMeta = Infer<typeof onboardingTriggerMetaValidator>;

export const onboardingRunResultValidator = v.object({
  company: v.optional(
    v.object({
      name: v.string(),
      summary: v.string(),
      evidenceCount: v.number(),
    }),
  ),
  icp: v.optional(v.any()),
  tamTotal: v.number(),
  tamSaturated: v.boolean(),
  segments: v.array(v.object({ id: v.string(), name: v.string(), count: v.number() })),
  leads: v.array(onboardingLeadValidator),
  teamShape: v.optional(teamShapeValidator),
  startingPlan: v.optional(startingPlanValidator),
  briefStatus: v.optional(v.union(v.literal("pending"), v.literal("ready"), v.literal("unavailable"))),
  brief: v.optional(briefValidator),
  marketSegments: v.optional(marketSegmentsValidator),
  replyText: v.string(),
  replyThread: v.array(v.string()),
});
export type OnboardingRunResult = Infer<typeof onboardingRunResultValidator>;

export const PROGRAMMATIC_RATE_LIMITS = {
  api: { limit: 120, windowMs: 60 * 60 * 1000 },
  xAuthor: { limit: 3, windowMs: 60 * 60 * 1000 },
  xGlobal: { limit: 100, windowMs: 24 * 60 * 60 * 1000 },
} as const;

export function clampLeadCount(raw: number | undefined, max = MAX_LEAD_COUNT): number {
  if (raw === undefined || !Number.isFinite(raw)) return DEFAULT_LEAD_COUNT;
  return Math.min(Math.max(Math.trunc(raw), 1), max);
}

function personaLabel(icp: unknown): string | undefined {
  if (!icp || typeof icp !== "object") return undefined;
  const persona = (icp as Partial<Icp>).persona;
  if (!persona) return undefined;
  const titles = (persona.titleKeywords ?? []).map((t) => t.trim()).filter(Boolean);
  if (titles.length) return titles.slice(0, 2).join(" / ");
  const parts = [...(persona.jobLevels ?? []), ...(persona.departments ?? [])].map((t) => t.trim()).filter(Boolean);
  return parts.length ? parts.slice(0, 3).join(" ") : undefined;
}

type RawAccount = {
  name?: unknown;
  domain?: unknown;
  industry?: unknown;
  employees?: unknown;
  country?: unknown;
  linkedinUrl?: unknown;
  fit?: unknown;
  segmentIds?: unknown;
};

function toLead(
  raw: RawAccount,
  segmentNames: Map<string, string>,
  defaultPersona: string | undefined,
  draftsByDomain: Map<string, OnboardingBrief["drafts"][number]>,
): OnboardingLead | null {
  const domain = typeof raw.domain === "string" ? raw.domain.trim().toLowerCase() : "";
  const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : domain;
  if (!domain || !name) return null;
  const firstSegmentId = Array.isArray(raw.segmentIds) && typeof raw.segmentIds[0] === "string" ? raw.segmentIds[0] : undefined;
  const draft = draftsByDomain.get(domain);
  return {
    name,
    domain,
    ...(typeof raw.industry === "string" && raw.industry.trim() ? { industry: raw.industry.trim() } : {}),
    ...(typeof raw.employees === "number" && Number.isFinite(raw.employees) ? { employees: raw.employees } : {}),
    ...(typeof raw.country === "string" && raw.country.trim() ? { country: raw.country.trim() } : {}),
    ...(typeof raw.linkedinUrl === "string" && raw.linkedinUrl.trim() ? { linkedinUrl: raw.linkedinUrl.trim() } : {}),
    fit: typeof raw.fit === "number" && Number.isFinite(raw.fit) ? Number(raw.fit.toFixed(3)) : 0,
    ...(firstSegmentId && segmentNames.get(firstSegmentId) ? { segment: segmentNames.get(firstSegmentId) } : draft?.segment ? { segment: draft.segment } : {}),
    ...(draft?.persona ? { persona: draft.persona } : defaultPersona ? { persona: defaultPersona } : {}),
    ...(draft?.pain ? { painHypothesis: draft.pain } : {}),
    ...(draft?.subject ? { outreachSubject: draft.subject } : {}),
    ...(draft?.body ? { outreachBody: draft.body } : {}),
  };
}

function compactSize(employees: number | undefined): string {
  if (!employees || !Number.isFinite(employees)) return "";
  if (employees >= 1000) return `${(employees / 1000).toFixed(employees >= 10000 ? 0 : 1)}k`;
  return String(employees);
}

function truncateLine(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(1, max - 1)).trimEnd()}…`;
}

/**
 * Formats a concise X reply (<= 280 chars) and optional 2-tweet thread.
 * When `includeLink` is false, the primary reply stays link-free so callers
 * using X API pay-per-use avoid the higher URL-post rate ($0.20 vs $0.015).
 */
export function formatOnboardingXReply(opts: {
  domain: string;
  companyName?: string;
  tamTotal: number;
  tamSaturated?: boolean;
  leads: OnboardingLead[];
  shareUrl?: string | null;
  includeLink?: boolean;
}): { replyText: string; replyThread: string[] } {
  const label = opts.companyName?.trim() || opts.domain;
  const tamPart = opts.tamTotal > 0 ? ` (${opts.tamTotal.toLocaleString()}${opts.tamSaturated ? "+" : ""} TAM)` : "";
  const header =
    opts.leads.length > 0
      ? `Top ${opts.leads.length} leads for ${label}${tamPart}:`
      : `Researched ${label}${tamPart}, no matching company leads found yet.`;

  const lines = opts.leads.map((lead, index) => {
    const meta = [lead.domain, compactSize(lead.employees)].filter(Boolean).join(", ");
    return `${index + 1}. ${lead.name}${meta ? ` (${meta})` : ""}`;
  });

  const linkFooter = opts.includeLink && opts.shareUrl ? `\nFull ICP + outreach: ${opts.shareUrl}` : "";

  const assemble = (leadLines: string[], footer: string) =>
    [header, ...leadLines].join("\n") + footer;

  let replyText = assemble(lines, linkFooter);
  if (replyText.length > X_MAX_TWEET_CHARS) {
    // Shrink each lead line to name + domain, then drop size/trailing items if needed.
    const compactLines = opts.leads.map((lead, index) => `${index + 1}. ${truncateLine(lead.name, 26)} (${lead.domain})`);
    replyText = assemble(compactLines, linkFooter);
  }
  if (replyText.length > X_MAX_TWEET_CHARS) {
    const fitted: string[] = [];
    for (const line of opts.leads.map((lead, index) => `${index + 1}. ${truncateLine(lead.name, 22)}`)) {
      const candidate = assemble([...fitted, line], linkFooter);
      if (candidate.length <= X_MAX_TWEET_CHARS) fitted.push(line);
      else break;
    }
    replyText = fitted.length ? assemble(fitted, linkFooter) : truncateLine(`${header}${linkFooter}`, X_MAX_TWEET_CHARS);
  }

  const thread: string[] = [replyText];
  const overflowed = opts.leads.some((lead) => !replyText.includes(lead.name.slice(0, 14)));
  const followParts: string[] = [];
  if (overflowed) {
    const rest = opts.leads
      .map((lead, index) => `${index + 1}. ${lead.name} (${lead.domain})`)
      .join("\n");
    followParts.push(truncateLine(rest, 200));
  }
  if (opts.shareUrl && !replyText.includes(opts.shareUrl)) {
    followParts.push(`Full ICP, segments & outreach brief: ${opts.shareUrl}`);
  }
  if (followParts.length) {
    thread.push(truncateLine(followParts.join("\n"), X_MAX_TWEET_CHARS));
  }

  return { replyText, replyThread: thread };
}

export function buildOnboardingResultSnapshot(opts: {
  session: {
    domain: string;
    companyFinding?: { name: string; summary: string; evidence: Array<{ url: string; quote: string }> };
    icp?: unknown;
    filter?: unknown;
    tamTotal?: number;
    segments?: Segment[];
    preview?: unknown[];
    tam?: unknown[];
    teamShape?: TeamShape;
    startingPlan?: StartingPlan;
    briefStatus?: "pending" | "ready" | "unavailable";
    brief?: OnboardingBrief;
    marketSegments?: EstimatedMarketSegments;
  };
  requestedLeadCount: number;
  shareUrl?: string | null;
  includeLinkInReply?: boolean;
}): OnboardingRunResult {
  const segments = opts.session.segments ?? [];
  const segmentNames = new Map(segments.map((segment) => [segment.id, segment.name]));
  const defaultPersona = personaLabel(opts.session.icp);
  const draftsByDomain = new Map(
    (opts.session.brief?.drafts ?? []).map((draft) => [draft.account.domain.trim().toLowerCase(), draft]),
  );

  const sourceRows = (
    Array.isArray(opts.session.preview) && opts.session.preview.length > 0
      ? opts.session.preview
      : Array.isArray(opts.session.tam)
        ? opts.session.tam
        : []
  ) as RawAccount[];

  const leads: OnboardingLead[] = [];
  const seenDomains = new Set<string>();
  const targetCount = clampLeadCount(opts.requestedLeadCount, MAX_LEAD_COUNT);
  for (const row of sourceRows) {
    const lead = toLead(row, segmentNames, defaultPersona, draftsByDomain);
    if (!lead || seenDomains.has(lead.domain)) continue;
    seenDomains.add(lead.domain);
    leads.push(lead);
    if (leads.length >= targetCount) break;
  }

  const tamTotal = opts.session.tamTotal ?? leads.length;
  const tamSaturated = Boolean((opts.session.filter as { saturated?: boolean } | undefined)?.saturated);
  const { replyText, replyThread } = formatOnboardingXReply({
    domain: opts.session.domain,
    companyName: opts.session.companyFinding?.name,
    tamTotal,
    tamSaturated,
    leads,
    shareUrl: opts.shareUrl,
    includeLink: opts.includeLinkInReply ?? true,
  });

  return {
    ...(opts.session.companyFinding
      ? {
          company: {
            name: opts.session.companyFinding.name,
            summary: opts.session.companyFinding.summary,
            evidenceCount: opts.session.companyFinding.evidence.length,
          },
        }
      : {}),
    ...(opts.session.icp !== undefined ? { icp: opts.session.icp } : {}),
    tamTotal,
    tamSaturated,
    segments,
    leads,
    ...(opts.session.teamShape ? { teamShape: opts.session.teamShape } : {}),
    ...(opts.session.startingPlan ? { startingPlan: opts.session.startingPlan } : {}),
    ...(opts.session.briefStatus ? { briefStatus: opts.session.briefStatus } : {}),
    ...(opts.session.brief ? { brief: opts.session.brief } : {}),
    ...(opts.session.marketSegments ? { marketSegments: opts.session.marketSegments } : {}),
    replyText,
    replyThread,
  };
}

// ───────────────────────── X Mention Parsing ─────────────────────────

const IGNORED_MENTION_DOMAINS = new Set([
  "x.com",
  "twitter.com",
  "t.co",
  "pic.twitter.com",
  "mobile.twitter.com",
]);

export type ParsedXMention =
  | {
      ok: true;
      domain: string;
      leadCount: number;
      intent: "research_leads" | "onboard";
    }
  | {
      ok: false;
      reason:
        | "empty_text"
        | "retweet"
        | "self_mention"
        | "missing_bot_mention"
        | "missing_domain"
        | "invalid_domain";
    };

export function normalizeHandle(handle: string | undefined): string {
  return (handle ?? "").trim().replace(/^@+/, "").toLowerCase();
}

/**
 * Parses an X mention such as:
 *   "hey @canoncrm research 5 leads for vendor.example"
 *   "@canoncrm find 3 leads for https://www.stripe.com/pricing"
 *   "@canoncrm onboard linear.app"
 * Rejects retweets, self-mentions (preventing reply loops), and non-public domains.
 */
export function parseXMention(opts: {
  text: string;
  authorHandle?: string;
  botHandle?: string;
  requireBotMention?: boolean;
}): ParsedXMention {
  const text = opts.text.trim();
  if (!text) return { ok: false, reason: "empty_text" };
  if (/^rt\s+@/i.test(text)) return { ok: false, reason: "retweet" };

  const bot = normalizeHandle(opts.botHandle || "canoncrm");
  const author = normalizeHandle(opts.authorHandle);
  if (bot && author && author === bot) {
    return { ok: false, reason: "self_mention" };
  }

  if (opts.requireBotMention !== false && bot) {
    const mentionRegex = new RegExp(`(^|[^a-z0-9_])@${bot.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=$|[^a-z0-9_])`, "i");
    if (!mentionRegex.test(text)) return { ok: false, reason: "missing_bot_mention" };
  }

  // Strip @handles and emails so we don't confuse email domains with target domains.
  const withoutEmails = text.replace(/\b[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}\b/gi, " ");
  const withoutHandles = withoutEmails.replace(/(^|[^a-z0-9_])@[a-z0-9_]{1,30}\b/gi, " ");

  const countMatch =
    withoutHandles.match(/\b(?:research|find|get|pull|give|show|top)\s+(\d{1,2})\s+(?:leads?|accounts?|companies|prospects?)\b/i) ??
    withoutHandles.match(/\b(\d{1,2})\s+(?:leads?|accounts?|companies|prospects?)\b/i);
  const leadCount = clampLeadCount(countMatch ? Number(countMatch[1]) : DEFAULT_LEAD_COUNT, X_MAX_LEAD_COUNT);

  const intent: "research_leads" | "onboard" = /\bonboard(?:ing)?\b/i.test(withoutHandles) && !/\bleads?\b/i.test(withoutHandles)
    ? "onboard"
    : "research_leads";

  // Find URLs or bare domains in the message.
  const candidates = withoutHandles.match(/(?:https?:\/\/[^\s<>()]+|\b(?:[a-z0-9-]+\.)+[a-z]{2,24}(?:\/[^\s<>()]*)?)/gi) ?? [];
  let sawInvalidCandidate = false;
  for (const rawCandidate of candidates) {
    const cleaned = rawCandidate.replace(/[.,!?;:)"'\]]+$/g, "");
    try {
      const normalized = normalizeDomain(cleaned);
      if (IGNORED_MENTION_DOMAINS.has(normalized)) continue;
      return { ok: true, domain: normalized, leadCount, intent };
    } catch {
      sawInvalidCandidate = true;
    }
  }

  return { ok: false, reason: sawInvalidCandidate ? "invalid_domain" : "missing_domain" };
}

export type IncomingXMention = {
  tweetId: string;
  text: string;
  authorHandle: string;
  authorId?: string;
};

export type XUrlEntity = {
  url?: string;
  expanded_url?: string;
  unwound_url?: string;
  display_url?: string;
};

/**
 * Replaces X's `https://t.co/...` shortened links in tweet text with the
 * expanded URLs supplied by X's `entities.urls` metadata so domain extraction
 * sees real company domains instead of `t.co`.
 */
export function expandXTextUrls(text: string, urls: readonly XUrlEntity[] | undefined): string {
  if (!urls?.length) return text;
  let expanded = text;
  for (const entity of urls) {
    const target = entity.unwound_url?.trim() || entity.expanded_url?.trim() || entity.display_url?.trim();
    if (!target) continue;
    const short = entity.url?.trim();
    if (short && expanded.includes(short)) {
      expanded = expanded.split(short).join(target);
    } else if (!expanded.includes(target)) {
      expanded = `${expanded} ${target}`;
    }
  }
  return expanded;
}

function readUrlEntities(value: unknown): XUrlEntity[] | undefined {
  if (!value || typeof value !== "object") return undefined;
  const urls = (value as { urls?: unknown }).urls;
  if (!Array.isArray(urls)) return undefined;
  return urls.filter((entry): entry is XUrlEntity => Boolean(entry && typeof entry === "object"));
}

/**
 * Extracts mention events from either X Activity API v2 webhooks or legacy
 * Account Activity `tweet_create_events` webhooks.
 */
export function extractXMentionEventsFromWebhook(payload: unknown): IncomingXMention[] {
  if (!payload || typeof payload !== "object") return [];
  const root = payload as Record<string, unknown>;
  const out: IncomingXMention[] = [];

  // Legacy Account Activity API shape: { tweet_create_events: [...] }
  if (Array.isArray(root.tweet_create_events)) {
    for (const item of root.tweet_create_events) {
      if (!item || typeof item !== "object") continue;
      const ev = item as Record<string, unknown>;
      const tweetId = typeof ev.id_str === "string" ? ev.id_str : typeof ev.id === "string" ? ev.id : "";
      const extended = (ev.extended_tweet && typeof ev.extended_tweet === "object"
        ? ev.extended_tweet
        : undefined) as Record<string, unknown> | undefined;
      const rawText =
        (typeof extended?.full_text === "string" ? extended.full_text : undefined) ??
        (typeof ev.full_text === "string" ? ev.full_text : undefined) ??
        (typeof ev.text === "string" ? ev.text : "");
      const urlEntities = readUrlEntities(extended?.entities) ?? readUrlEntities(ev.entities);
      const text = expandXTextUrls(rawText, urlEntities);
      const user = (ev.user && typeof ev.user === "object" ? ev.user : {}) as Record<string, unknown>;
      const authorHandle = typeof user.screen_name === "string" ? user.screen_name : typeof user.username === "string" ? user.username : "";
      const authorId = typeof user.id_str === "string" ? user.id_str : typeof user.id === "string" ? user.id : undefined;
      if (tweetId && text) out.push({ tweetId, text, authorHandle, authorId });
    }
  }

  // X Activity API v2 / custom webhook shape: { data: { id, text, author_id, entities? }, includes?: { users: [...] } }
  const dataItems = Array.isArray(root.data) ? root.data : root.data && typeof root.data === "object" ? [root.data] : [];
  const usersById = new Map<string, string>();
  const includes = root.includes as { users?: Array<{ id?: string; username?: string }> } | undefined;
  if (Array.isArray(includes?.users)) {
    for (const u of includes.users) {
      if (typeof u.id === "string" && typeof u.username === "string") usersById.set(u.id, u.username);
    }
  }
  for (const item of dataItems) {
    if (!item || typeof item !== "object") continue;
    const ev = item as Record<string, unknown>;
    const tweetId = typeof ev.id === "string" ? ev.id : "";
    const rawText = typeof ev.text === "string" ? ev.text : "";
    const text = expandXTextUrls(rawText, readUrlEntities(ev.entities));
    const authorId = typeof ev.author_id === "string" ? ev.author_id : undefined;
    const authorHandle =
      (typeof ev.author_username === "string" ? ev.author_username : undefined) ??
      (authorId ? usersById.get(authorId) : undefined) ??
      "";
    if (tweetId && text) out.push({ tweetId, text, authorHandle, authorId });
  }

  return out;
}
