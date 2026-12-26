/**
 * What an email that landed in a linked Gmail inbox is (docs/gmail-sending.md, G2): a bounce notice, an
 * auto-reply, or a person's reply, and for a reply what it says (interested, not now, not interested,
 * unsubscribe). Headers and keywords decide first; only a reply they can't place, with a body of at least
 * `MODEL_MIN_CHARS`, goes to the inbox owner's model (convex/emailReplyActions.ts).
 *
 * Pure: no database access, no Node-only imports.
 */
import { refersOn } from "./colleagues.ts";
import { SUBJECT_MAX } from "./compose.ts";

export type ReplyClass = "interested" | "not_now" | "not_interested" | "unsubscribe";
export const REPLY_CLASSES: readonly ReplyClass[] = ["interested", "not_now", "not_interested", "unsubscribe"];
/** A reply's class as Canon names it to a person. */
export const REPLY_CLASS_LABEL: Record<ReplyClass, string> = { interested: "Interested", not_now: "Not now", not_interested: "Not interested", unsubscribe: "Asked to unsubscribe" };
/** The subject an answer starts with: one line a send accepts. */
export const answerSubject = (subject: string) => {
  const line = subject.replace(/\s+/g, " ").trim();
  return (/^re:/i.test(line) ? line : `Re: ${line}`).slice(0, SUBJECT_MAX);
};
const REPLY_PREFIX = "(re|aw|sv|antw|rif|res|ynt|odp)\\s*:";
/** What a thread is about, whoever's mail program wrote "RE:", "AW:" or nothing before it. */
export const threadSubject = (subject: string) => subject.replace(/\s+/g, " ").trim().replace(new RegExp(`^(${REPLY_PREFIX}\\s*)+`, "i"), "").toLowerCase();
/** Whether a person's email answers one: it names the message it answers, or its subject says so (Outlook can leave the first out). */
export const answersAnEmail = (m: { inReplyTo?: string; subject: string }) => Boolean(m.inReplyTo) || new RegExp(`^\\s*${REPLY_PREFIX}`, "i").test(m.subject);
/** A body shorter than this ("Thanks!") is never sent to a model. */
export const MODEL_MIN_CHARS = 12;
/** The most of a reply's text Canon keeps. */
export const BODY_MAX = 10_000;
/** An out-of-office reply with no return date holds this long. */
export const OOO_DEFAULT_DAYS = 7;

/** `hard`: the address itself is dead. A full mailbox, a refused message or a delay is a bounce too, and leaves the address as it was. */
export type Bounce = { hard: boolean; status: string | null; recipient: string | null };
export type AutoReply = { returnOn: string };

/** The reply above the quoted thread: cut at "On … wrote:", an "Original Message" or "From:" block, or quoted lines. */
export function stripQuoted(text: string): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  for (const line of lines) {
    const t = line.trim();
    if (/^on\b.{0,200}\bwrote:?$/i.test(t) || /^-{2,}\s*original message\s*-{2,}$/i.test(t) || /^from:\s.+/i.test(t) && out.length > 0 || t.startsWith(">")) break;
    out.push(line);
  }
  return out.join("\n").trim().slice(0, BODY_MAX);
}

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;

/**
 * Statuses that say the address can't receive mail (RFC 3463): no such mailbox or domain, or one switched off.
 * `5.1.7` to `5.1.9` are about the sender's address, and 5.4.1 is how Microsoft 365 refuses an address it doesn't have.
 */
const DEAD_STATUS = /^5\.(1\.(?![789]$)\d+|2\.1|4\.(1|4|310))$/;
/** Statuses that say something else about the message: a full mailbox, its size, its content or a policy. */
const OTHER_STATUS = /^5\.(1\.[789]|2\.[234]|3\.4|6\.\d+|7\.\d+)$/;
const SAYS_OTHER = /mailbox (is )?full|over ?quota|quota exceeded|out of storage|storage space|too large|spam|blocked|will (keep|continue) (trying|to try)|will retry|still being retried/i;
const SAYS_DEAD = /address (was )?not found|address (could ?n[o']t|couldn\W?t) be found|no such (user|mailbox|recipient|address|person)|unknown (user|recipient|mailbox|address)|(user|mailbox|recipient|address|account)( \S+){0,4} (unknown|not found|does(n\W?t| not) exist|is (disabled|inactive|no longer (valid|active|in use)))/i;
/** Whether a failure's status alone says the address is dead; null when the status doesn't say. */
export const deadByStatus = (status: string | null | undefined): boolean | null =>
  !status ? null : DEAD_STATUS.test(status) ? true : !status.startsWith("5") || OTHER_STATUS.test(status) ? false : null;

/**
 * A delivery failure notice: from a mail daemon or with a failure subject. Its status says whether the address is dead,
 * and where the status is missing or general (`5.0.0`) the notice's own words do. The recipient is the report's `Final-Recipient` or
 * `Original-Recipient`, else the first address in the text that isn't the inbox's own.
 */
export function bounceOf(from: string, subject: string, body: string, inbox: string): Bounce | null {
  const daemon = /^(mailer-daemon|postmaster|mail-daemon)@/i.test(from);
  const failed = /(undeliver|delivery status notification|mail delivery (failed|subsystem)|returned mail|delivery (has )?failed|failure notice|could not be delivered)/i.test(subject);
  if (!daemon && !failed) return null;
  // An email to several people has one report with a block for each: what one says holds for its own recipient only.
  const blocks = body.split(/(?=final-recipient:)/i).filter((b) => /^final-recipient:/i.test(b));
  const several = blocks.length > 1;
  const about = several ? blocks.find((b) => /^\s*action:\s*failed/im.test(b)) ?? blocks[0] : body;
  const status = about.match(/(?<![\d.])([245])\.\d{1,3}\.\d{1,3}(?!\.?\d)/)?.[0] ?? null;
  const reported = about.match(/(?:final|original)-recipient:\s*(?:rfc822;\s*)?<?([^\s<>;]+@[^\s<>;]+)>?/i)?.[1] ?? null;
  const own = inbox.toLowerCase();
  const fallback = [...about.matchAll(new RegExp(EMAIL, "g"))].map((m) => m[0].toLowerCase()).find((a) => a !== own && !/^(mailer-daemon|postmaster|mail-daemon)@/.test(a)) ?? null;
  const said = several ? about : `${subject}\n${body}`;
  return { hard: deadByStatus(status) ?? (SAYS_DEAD.test(said) && !SAYS_OTHER.test(said)), status, recipient: (reported ?? fallback)?.toLowerCase() ?? null };
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const iso = (d: Date) => d.toISOString().slice(0, 10);

/** A date written in an auto-reply, on or after `now`'s day: "November 9", "9 Nov", "11/9", "2026-11-09". */
export function returnDateIn(text: string, now: number): string | null {
  const today = new Date(new Date(now).toISOString().slice(0, 10) + "T00:00:00Z");
  const year = today.getUTCFullYear();
  const at = (y: number, m: number, d: number): string | null => {
    if (m < 0 || m > 11 || d < 1 || d > 31) return null;
    let date = new Date(Date.UTC(y, m, d));
    if (date.getUTCDate() !== d) return null;
    // A date with no year that has passed means next year's.
    if (date < today) date = new Date(Date.UTC(y + 1, m, d));
    return iso(date);
  };
  const t = text.toLowerCase();
  const isoMatch = t.match(/\b(20\d\d)-(\d\d)-(\d\d)\b/);
  if (isoMatch) return iso(new Date(Date.UTC(+isoMatch[1], +isoMatch[2] - 1, +isoMatch[3])));
  // Whole words: "decided 2 weeks ago" names no December.
  const monthName = "(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)(?:uary|ruary|ch|il|e|y|ust|t|tember|ober|ember)?\\b\\.?";
  // "March 1, 2028" is that year's, also when it has passed.
  const given = (y: string, m: number, d: number) => iso(new Date(Date.UTC(+y, m, d)));
  const md = t.match(new RegExp(`\\b${monthName}\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b(?:,?\\s+(20\\d\\d)\\b)?`));
  if (md) return md[3] ? given(md[3], MONTHS.indexOf(md[1]), +md[2]) : at(year, MONTHS.indexOf(md[1]), +md[2]);
  const dm = t.match(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?${monthName}(?:,?\\s+(20\\d\\d)\\b)?`));
  if (dm) return dm[3] ? given(dm[3], MONTHS.indexOf(dm[2]), +dm[1]) : at(year, MONTHS.indexOf(dm[2]), +dm[1]);
  const us = t.match(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/);
  if (us) return us[3] ? iso(new Date(Date.UTC(us[3].length === 2 ? 2000 + +us[3] : +us[3], +us[1] - 1, +us[2]))) : at(year, +us[1] - 1, +us[2]);
  return null;
}

const COUNTS: Record<string, number> = { a: 1, an: 1, one: 1, two: 2, "a couple of": 2, "a couple": 2, three: 3, "a few": 3, few: 3, four: 4, five: 5, six: 6, nine: 9, twelve: 12 };

/**
 * The day a "not now" asks to hear from us again, after `now`: a date as in returnDateIn, just as they gave it, else a
 * working day: a month
 * ("try me in March", "after the summer" says none), a quarter, "next week", "in six months". Null when no words name one.
 */
export function comeBackOn(text: string, now: number): string | null {
  const today = new Date(new Date(now).toISOString().slice(0, 10) + "T00:00:00Z");
  const [year, month, day] = [today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()];
  const later = (y: number, m: number, d: number): string | null => {
    const date = new Date(Date.UTC(y, m, d));
    if (date <= today) return null;
    const weekday = date.getUTCDay();
    date.setUTCDate(date.getUTCDate() + (weekday === 6 ? 2 : weekday === 0 ? 1 : 0));
    return iso(date);
  };
  const t = text.toLowerCase().replace(/\s+/g, " ");
  const dated = returnDateIn(t, now);
  if (dated) return dated > iso(today) ? dated : null;
  const amount = t.match(new RegExp(`\\b(?:in|after|give (?:me|us)|for)(?: another| about| around)? (\\d{1,2}|${Object.keys(COUNTS).sort((a, b) => b.length - a.length).join("|")}) (day|week|month|quarter|year)s?\\b`));
  if (amount) {
    const n = Number(amount[1]) || COUNTS[amount[1]];
    if (!n) return null;
    // The same day of a shorter month is its last one.
    const inMonths = (k: number) => later(year, month + k, Math.min(day, new Date(Date.UTC(year, month + k + 1, 0)).getUTCDate()));
    return amount[2] === "day" ? later(year, month, day + n) : amount[2] === "week" ? later(year, month, day + 7 * n) : inMonths(n * (amount[2] === "month" ? 1 : amount[2] === "quarter" ? 3 : 12));
  }
  const named = t.match(new RegExp(`\\b(in|until|till|after|by|around|from|come|next|early|mid|middle of|late|end of|beginning of|start of)[ -](?:the )?(${MONTHS.join("|")})[a-z]*\\b(?:,? (20\\d\\d)\\b)?`));
  // "in mar" is March and "in marketing" is not.
  if (named && new RegExp(`\\b(january|february|march|april|may|june|july|august|september|october|november|december|${MONTHS.join("|")}|sept)\\b`).test(named[0])) {
    const m = MONTHS.indexOf(named[2]) + (named[1] === "after" ? 1 : 0);
    const d = /^mid/.test(named[1]) ? 15 : /^(late|end of)$/.test(named[1]) ? 25 : 1;
    if (named[3]) return later(+named[3], m, d);
    // Said during that month, it means later in it.
    if (m === month && named[1] !== "next") return later(year, m, d) ?? later(year, month, day + 7);
    return later(year, m, d) ?? later(year + 1, m, d);
  }
  const quarter = t.match(/\bq([1-4])\b/);
  if (quarter) return later(year, (+quarter[1] - 1) * 3, 1) ?? later(year + 1, (+quarter[1] - 1) * 3, 1);
  if (/\bnext quarter\b/.test(t)) return later(year, (Math.floor(month / 3) + 1) * 3, 1);
  if (/\b(next year|(in|after) the new year)\b/.test(t)) return later(year + 1, 0, 2);
  if (/\bnext month\b/.test(t)) return later(year, month + 1, 1);
  if (/\bnext week\b/.test(t)) return later(year, month, day + 7);
  return null;
}

/** An automatic reply (out of office, on leave): its return date, read after "back", "return" or "until", else 7 days on. */
export function autoReplyOf(subject: string, body: string, now: number): AutoReply | null {
  const auto = /(automatic reply|auto-?reply|autoreply|out of (the )?office|\booo\b|away from (the )?office|on (annual |parental |maternity |paternity )?leave)/i;
  const said = /(i am|i'm|i will be) (currently )?(out of (the )?office|away|on leave|travell?ing|on vacation|on holiday)|limited access to (my )?email/i;
  if (!auto.test(subject) && !said.test(body)) return null;
  const after = body.match(/(back|return(ing)?|until|through|till)\b[^.\n]{0,60}/i)?.[0] ?? "";
  const fallback = iso(new Date(new Date(new Date(now).toISOString().slice(0, 10) + "T00:00:00Z").getTime() + OOO_DEFAULT_DAYS * 86_400_000));
  return { returnOn: (after && returnDateIn(after, now)) || fallback };
}

/**
 * An out-of-office among emails a CRM or conversation intake logged, which don't say what came in. An answer's "Re:"
 * subject is the first email's own words, and so is what it quotes. `body` is "" where Canon keeps none.
 */
export const loggedAutoReply = (subject: string, body: string, at: number): AutoReply | null =>
  autoReplyOf(/^\s*re:/i.test(subject) ? "" : subject, stripQuoted(body), at);

const RULES: ReadonlyArray<[ReplyClass, RegExp]> = [
  ["unsubscribe", /\b(unsubscribe|remove me|take me off|stop (emailing|contacting|sending)|do not (contact|email) me|don'?t (contact|email) me|opt(ed)? out)\b/i],
  ["not_interested", /\b(not interested|no thanks|no thank you|we'?re (all )?set|not a (good )?fit|no need|already have a (solution|vendor|provider)|please don'?t follow up)\b/i],
  ["not_now", /\b(not (right )?now|not a priority|maybe later|circle back|reach out (again )?(in|next)|next (quarter|year)|timing (isn'?t|is not) right|check back|revisit (this )?(in|next|later)|in a few months)\b/i],
  ["interested", /\b(i'?m interested|we'?re interested|sounds (good|great|interesting)|let'?s (talk|chat|connect|set up|find a time)|set up a (call|meeting|time)|book a (call|time|meeting)|happy to (chat|talk|connect)|send (me )?(more|over)|what times?|my calendar|calendly|tell me more)\b/i],
];

/** A reply's class by its words alone, strongest first (an opt-out beats a polite "sounds good"); null when none says. */
export function classifyByRules(body: string): ReplyClass | null {
  for (const [cls, re] of RULES) if (re.test(body)) return cls;
  return null;
}

const AUTOMATED_LOCAL = /^(no-?reply|do-?not-?reply|donotreply|notifications?|mailer-daemon|postmaster|newsletters?|bounces?)([+._-]|$)/i;

/** Whether headers or the sender's address say a machine or a mailing list sent it. */
export function isAutomated(headers: ReadonlyMap<string, string>, from: string): boolean {
  if (headers.has("list-unsubscribe") || headers.has("list-id")) return true;
  if (/^(bulk|list|junk)$/i.test(headers.get("precedence") ?? "")) return true;
  const auto = headers.get("auto-submitted");
  if (auto && !/^no$/i.test(auto)) return true;
  return AUTOMATED_LOCAL.test(from.slice(0, from.lastIndexOf("@")));
}

/** What the model is asked when the rules can't place a reply, or it points to someone else: one class and that person, from the reply's own words. */
export function classifyPrompt(subject: string, body: string): string {
  return [
    "A prospect replied to a sales email. Classify the reply by what the prospect means.",
    "interested: wants to talk, learn more or meet. not_now: open to it later. not_interested: declines.",
    "unsubscribe: asks not to be contacted again.",
    "If the writer points to someone else at their company to talk to, give that person's name and email address exactly as the reply writes them; leave both empty otherwise. Never the writer, and never whoever the reply is addressed to.",
    `Subject: ${subject.slice(0, 300)}`,
    `Reply:\n${body.slice(0, 4000)}`,
  ].join("\n");
}
export const CLASSIFY_SCHEMA = {
  type: "object",
  properties: { class: { type: "string", enum: [...REPLY_CLASSES] }, colleague_name: { type: "string" }, colleague_email: { type: "string" } },
  required: ["class", "colleague_name", "colleague_email"],
  additionalProperties: false,
} as const;

export type Received =
  | { kind: "bounce"; bounce: Bounce }
  | { kind: "auto_reply"; auto: AutoReply; body: string }
  | { kind: "reply"; body: string; class: ReplyClass | null; askModel: boolean };

/** What one received email is, before any model: a bounce, an auto-reply, or a reply with its class if words say. */
export function readReceived(m: { from: string; subject: string; body: string; inbox: string; now: number }): Received {
  const bounce = bounceOf(m.from, m.subject, m.body, m.inbox);
  if (bounce) return { kind: "bounce", bounce };
  const body = stripQuoted(m.body);
  const auto = autoReplyOf(m.subject, body, m.now);
  if (auto) return { kind: "auto_reply", auto, body };
  const cls = classifyByRules(body);
  return { kind: "reply", body, class: cls, askModel: (cls === null || refersOn(body)) && body.length >= MODEL_MIN_CHARS };
}
