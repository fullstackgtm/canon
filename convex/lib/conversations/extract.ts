/**
 * Extraction from an email thread or LinkedIn conversation (docs/conversation-intake.md, CI3b): which messages one
 * pass reads, who the counterpart is to the prompt, and what an unmatched counterpart suggests adding. The worker is
 * convex/conversationExtract.ts; the extractor itself is facts.ts.
 *
 * Pure: no database access, no Node-only imports.
 */
import { FREE_EMAIL_DOMAINS } from "../../../engine/src/freeEmailDomains.ts";
import { domainOfEmail } from "../calls/granola.ts";
import { planSuggestions, type PlannedSuggestion, type ReadForSuggestions } from "../calls/suggestions.ts";
import { autoReplyOf } from "../email/replies.ts";
import { publicIdentifierOf } from "../linkedin/cadence.ts";
import { CONVERSATION_TEXT_MAX, threadText, type ThreadMessage } from "./facts.ts";

/** Why a pass read nothing, kept on the conversation: the ones a person can do something about (conversationExtract.ts). */
export const SKIP = {
  noPlan: "no ChatGPT plan connected", modelFailed: "the model call failed", off: "intake is off",
  /** No plan looked through it, and its people were listed without one (conversationPeople.ts): both sides wrote. */
  listed: "its people are listed",
  /** The same, but only one side ever wrote. */
  oneWay: "only one side wrote",
} as const;

/** When someone was last in touch and who wrote last: they, the mailbox's owner, or someone else on their team. */
export type Spoke = { at: number; by: "them" | "you" | "team" };
/** Who wrote a stored email to whom, without its text. */
export type MessageHead = { id: string; at: number; direction: "in" | "out"; from: string; to: string[]; subject: string };
/** The latest email each way between a person and the team; null where there is none. */
export type Exchange = { theirs: MessageHead | null; ours: MessageHead | null };

/** The latest email from this address and the latest to it. An automatic reply is nobody writing. */
export function exchangeWith(email: string, messages: readonly MessageHead[]): Exchange {
  const latest = (of: (m: MessageHead) => boolean) => messages.reduce<MessageHead | null>((held, m) => (of(m) && (!held || m.at > held.at) && !autoReplyOf(m.subject, "", 0, null) ? m : held), null);
  return {
    theirs: latest((m) => m.direction === "in" && m.from.toLowerCase() === email),
    ours: latest((m) => m.direction === "out" && m.to.includes(email)),
  };
}

/** Where a two-way exchange stands, or null when one side never wrote. `inbox`: the owner's own address. */
export function spokeOf({ theirs, ours }: Exchange, inbox: string): Spoke | null {
  if (!theirs || !ours) return null;
  return theirs.at > ours.at ? { at: theirs.at, by: "them" } : { at: ours.at, by: ours.from.toLowerCase() === inbox.toLowerCase() ? "you" : "team" };
}

/** The waits after each failed model call; past the last one the thread waits for its owner, or for a new message. */
export const RETRY_AFTER_MS = [15, 60, 4 * 60, 24 * 60, 72 * 60].map((minutes) => minutes * 60_000);

/** A pass reads at most this many of a conversation's latest messages. */
export const THREAD_READ_MAX = 200;
/** Messages before the new ones a re-extraction reads again, so a reply is read with what it answers. */
export const CONTEXT_MESSAGES = 10;

/** A stored message with when it was stored (`_creationTime`): a backfilled old message is still new to the extractor. */
export type StoredMessage = ThreadMessage & { stored: number };

/**
 * What one pass reads: every message stored since the last pass (`extractedAt`; all of them on the first pass), and
 * up to CONTEXT_MESSAGES before the earliest of them, oldest first. Over CONVERSATION_TEXT_MAX the newest are kept.
 * Nothing when no message is new.
 */
export function messagesToRead(messages: readonly StoredMessage[], extractedAt: number | undefined): ThreadMessage[] {
  const sorted = [...messages].sort((a, b) => a.at - b.at);
  const first = sorted.findIndex((m) => extractedAt === undefined || m.stored > extractedAt);
  if (first < 0) return [];
  const window = sorted.slice(Math.max(0, first - CONTEXT_MESSAGES));
  // The newest message is always read; older ones while the thread's text (one line each) still fits.
  let kept = 0;
  let size = -1;
  for (let i = window.length - 1; i >= 0; i--) {
    const line = threadText([window[i]!]).length + 1;
    if (kept && size + line > CONVERSATION_TEXT_MAX) break;
    size += line;
    kept++;
  }
  return window.slice(window.length - kept).map(({ at, from, direction, text }) => ({ at, from, direction, text }));
}

export type Counterpart = { name?: string; email?: string; publicIdentifier?: string; profileUrl?: string };

/** The counterpart's LinkedIn vanity slug, lowercased. */
export const slugOfCounterpart = (c: Counterpart) => (c.publicIdentifier?.trim() || publicIdentifierOf(c.profileUrl))?.toLowerCase() ?? null;

/**
 * How the prompt and the facts name a person: their email, else their LinkedIn profile (`linkedin.com/in/<slug>`).
 * The model's `titles[].email` answers with the same key.
 */
export function personKey(p: { email?: string | null; linkedinUrl?: string | null }): string | null {
  if (p.email) return p.email.toLowerCase();
  const slug = publicIdentifierOf(p.linkedinUrl);
  return slug ? `linkedin.com/in/${slug.toLowerCase()}` : null;
}

/** The counterpart as the prompt lists someone not in the CRM yet, with their company's domain on business email. */
export function unknownCounterpart(channel: "email" | "linkedin", c: Counterpart): { key: string; name: string | null; domain: string | null } | null {
  if (channel === "email") {
    const email = c.email?.trim().toLowerCase();
    if (!email || !email.includes("@")) return null;
    const domain = domainOfEmail(email);
    return { key: email, name: c.name?.trim() || null, domain: FREE_EMAIL_DOMAINS.has(domain) ? null : domain };
  }
  const slug = slugOfCounterpart(c);
  return slug ? { key: `linkedin.com/in/${slug}`, name: c.name?.trim() || null, domain: null } : null;
}

/**
 * What one conversation suggests adding. An email counterpart not in the CRM is a person (with a name) and their
 * company by domain, as a meeting's attendee is. A LinkedIn one is a person with their profile link. A deal is
 * suggested when no open deal matched and the conversation quotes an opportunity. Nothing is created here.
 */
export function conversationSuggestions(a: {
  conversationId: string;
  channel: "email" | "linkedin";
  /** The counterpart when the CRM has no record of them; null when it does. */
  unknown: { key: string; name: string | null; domain: string | null } | null;
  /** The counterpart's email, known or not (email only). */
  email: string | null;
  domainKnown: boolean;
  hasDeal: boolean;
  read: ReadForSuggestions;
  /** A LinkedIn person's employer, named in the conversation and placed through public sources. */
  employer?: { companyName: string; companyDomain: string; quote: string; sourceUrl: string; at: number } | null;
}): PlannedSuggestion[] {
  const out: PlannedSuggestion[] = [];
  if (a.channel === "email" && a.email) {
    const email = a.email.toLowerCase();
    const domain = domainOfEmail(email);
    out.push(...planSuggestions({
      callKey: a.conversationId, attendees: [{ email, name: a.unknown?.name ?? null }],
      knownEmails: new Set(a.unknown ? [] : [email]), knownDomains: new Set(a.domainKnown ? [domain] : []),
      meetingDomains: FREE_EMAIL_DOMAINS.has(domain) ? [] : [domain], hasDeal: true, recent: true, read: a.read,
    }));
  }
  if (a.channel === "linkedin" && a.unknown?.name) {
    const title = a.read.titles[a.unknown.key];
    out.push({
      kind: "contact", key: `linkedin:${a.unknown.key.replace("linkedin.com/in/", "")}`,
      values: {
        name: a.unknown.name, linkedinUrl: `https://www.${a.unknown.key}`, ...(title ? { title: title.value } : {}),
        ...(a.employer ? { domain: a.employer.companyDomain, companyName: a.employer.companyName } : {}),
      },
      ...(title ? { evidence: title.evidence } : a.read.mentioned?.company ? { evidence: a.read.mentioned.company.evidence } : {}),
      ...(a.employer ? { research: { status: "found" as const, at: a.employer.at, quote: a.employer.quote, sourceUrl: a.employer.sourceUrl } } : {}),
    });
  }
  const o = a.read.opportunity;
  if (o && !a.hasDeal) {
    out.push({
      kind: "deal", key: `conversation:${a.conversationId}`,
      values: { name: o.name, ...(o.amount !== undefined ? { amount: o.amount } : {}), ...(o.closeDate ? { closeDate: o.closeDate } : {}), ...(o.nextStep ? { nextStep: o.nextStep } : {}) },
      evidence: o.evidence,
    });
  }
  return out;
}
