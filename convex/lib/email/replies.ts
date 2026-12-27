/**
 * What an email that landed in a linked Gmail inbox is (docs/gmail-sending.md, G2): a bounce notice, an
 * auto-reply, or a person's reply, and for a reply what it says (interested, not now, not interested,
 * unsubscribe). Headers and keywords decide first; only a reply they can't place, with a body of at least
 * `MODEL_MIN_CHARS`, goes to the inbox owner's model (convex/emailReplyActions.ts).
 *
 * Pure: no database access, no Node-only imports.
 */
import type { DayOrder } from "../region.ts";
import { refersOn } from "./colleagues.ts";
import { SUBJECT_MAX } from "./compose.ts";
import {
  AUTO_SAID, AUTO_SUBJECT, BACK_WORDS, CALENDAR_ANSWER, DELETES, DIVIDER, FAILED_SUBJECT, fold, FOR_NOW, FROM_LABEL, GREETING, inEnglishTimes, languageOf, NEGATES, NEXT_LABEL, ONLY_STOP,
  OTHER_LANGUAGES, REACH_AGAIN, SAYS, SMALL_PRINT, STOP_UNTIL, SUPPOSES, THIS_TIME, WRITE_INSTEAD, WROTE,
} from "./languages.ts";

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

/** "3. November 2026 um 10:15", "03/11/2026 10.15": a date with its year and a time, in any language. */
const DAY_AND_TIME = /(?<!\d)(20\d\d|\d{1,2}[./-]\d{1,2}[./-]\d\d)(?!\d).{0,40}?(?<!\d)\d{1,2}[:.h]\d\d(?!\d)|(?<!\d)\d{1,2}[:.h]\d\d(?!\d).{0,40}?(?<!\d)20\d\d(?!\d)/;
const ADDRESS_THEN_COLON = /[^\s@]@[^\s@.]+\.[^\s@]+(\s+[^\s@:]+){0,3}\s*:$/;
const ENDS_IN_ADDRESS = /[<([][^\s@<([]+@[^\s@]+[>)\]]$/;
const LABEL = /^\*?[^\s:][^:@\d]{0,24}:\*?\s*\S/;

/**
 * The line where a quoted email may start: an attribution that ends in ":", a divider, a header block or ">". With
 * `sure`, only a line in words Canon knows, or one it has always cut at; without, also one that only has the look of it, in any language.
 */
function quoteAt(lines: readonly string[], sure: boolean): number {
  const text = lines.map((l) => fold(l).trim().replace(/^[\u200e\u200f]+/, "").replace(/：/g, ":"));
  for (let i = 0; i < text.length; i++) {
    const t = text[i];
    if (!t) continue;
    if (t.startsWith(">") || /^on\b.{0,200}\bwrote:?$/.test(t) || DIVIDER.test(t)) return i;
    if (/^from:\s.+/.test(t) && (i > 0 || !sure)) return i;
    const next = text.slice(i + 1, i + 7).filter(Boolean);
    if (FROM_LABEL.test(t) && next.filter((l) => NEXT_LABEL.test(l)).length >= 2) return above(text, i);
    if (t.endsWith(":")) {
      const from = attributionStart(text, i);
      const line = text.slice(from, i + 1).join(" ");
      const looks = DAY_AND_TIME.test(line) || ADDRESS_THEN_COLON.test(line);
      if (looks && (!sure || WROTE.test(line))) return from;
    }
    if (sure) continue;
    if (/^[-_=*]{2,}\s*[a-z][a-z' .]{3,40}\s*[-_=*]{2,}$/.test(t)) return i;
    if (LABEL.test(t) && [t, ...next].filter((l) => LABEL.test(l)).length >= 3 && [t, ...next.slice(0, 4)].some((l) => LABEL.test(l) && DAY_AND_TIME.test(l))) return i;
  }
  return lines.length;
}
/** Where the attribution that ends on line `end` starts: a long one wraps, with its day, its address and "wrote:" each on their own line. */
function attributionStart(text: readonly string[], end: number): number {
  if (DAY_AND_TIME.test(text[end])) return end;
  let from = end;
  for (let i = end - 1; i >= 0 && end - i <= 3 && text[i]; i--) {
    const line = text.slice(i, end + 1).join(" ");
    if (DAY_AND_TIME.test(text[i]) && (i === end - 1 || WROTE.test(line) || ADDRESS_THEN_COLON.test(line))) return i;
    if (from === i + 1 && (WROTE.test(text[i]) || ENDS_IN_ADDRESS.test(text[i]))) from = i;
  }
  return from;
}
/** A header block's own dividing line goes with it. */
const above = (text: readonly string[], at: number): number => {
  let i = at - 1;
  while (i >= 0 && !text[i]) i--;
  return i >= 0 && /^[-_]{5,}$/.test(text[i]) ? i : at;
};
const cut = (text: string, sure: boolean): string => {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  return lines.slice(0, quoteAt(lines, sure)).join("\n").trim().slice(0, BODY_MAX);
};

/** The reply above the quoted thread, which Canon keeps and shows: cut where the quoted email starts in words Canon knows. */
export const stripQuoted = (text: string): string => cut(text, true);

/**
 * What only the buyer can have written, which is all Canon judges: cut where a quoted email may start, whatever the
 * language. The quoted one can be the seller's own "reply unsubscribe and I won't write again".
 */
export const ownWords = (text: string): string => cut(text, false);
/** What stands under it: the email they answer, from the line that says who wrote it. */
export const quotedPart = (text: string): string => {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  return lines.slice(quoteAt(lines, false)).join("\n");
};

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
  const daemon = /^(mailer-daemon|postmaster|mail-daemon|microsoftexchange[0-9a-f]+)@/i.test(from);
  const failed = /(undeliver|delivery status notification|mail delivery (failed|subsystem)|returned mail|delivery (has )?failed|failure notice|could not be delivered)/i.test(subject) || FAILED_SUBJECT.test(fold(subject));
  // The report itself says so in every language, above anything it quotes.
  const reports = () => /^final-recipient:/im.test(stripQuoted(body)) && /^action:\s*(failed|delayed)/im.test(body);
  if (!daemon && !failed && !reports()) return null;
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
const startOf = (now: number) => new Date(new Date(now).toISOString().slice(0, 10) + "T00:00:00Z");
/** The day a date names, or null for one that isn't in the calendar. */
const dayAt = (y: number, m: number, d: number): Date | null => {
  const date = new Date(Date.UTC(y, m, d));
  return m >= 0 && m <= 11 && d >= 1 && date.getUTCDate() === d ? date : null;
};

/** A text as the date rules read it: folded, its months and spans in English. One that doesn't say its language is read in each. */
function readings(text: string): Array<{ text: string; english: boolean }> {
  const folded = fold(text), language = languageOf(text);
  if (language) return [{ text: inEnglishTimes(folded, language), english: language === "en" }];
  const line = folded.replace(/\s+/g, " ");
  return [{ text: line, english: false }, ...OTHER_LANGUAGES.map((l) => inEnglishTimes(folded, l)).filter((t) => t !== line).map((t) => ({ text: t, english: false }))];
}

type Dated = { on: Date; at: number };
/**
 * The dates in a text of `readings`, in the order Canon trusts them: "2026-11-09", "November 9", "9 Nov", "9.11.", "11/9".
 * 11/01 is read as `order` says, and not at all without one. A day with no year that passed over `past` days ago is next year's.
 */
function datesIn(t: string, now: number, order: DayOrder | null, english: boolean, past = 0): Dated[] {
  const today = startOf(now), year = today.getUTCFullYear();
  const found: Dated[] = [];
  const add = (at: number, y: string | undefined, m: number, d: number) => {
    const given = y ? (y.length === 2 ? 2000 + +y : +y) : year;
    let on = dayAt(given, m, d);
    if (on && !y && on.getTime() < today.getTime() - past * 86_400_000) on = dayAt(year + 1, m, d);
    if (on) found.push({ on, at });
  };
  for (const m of t.matchAll(/\b(20\d\d)-(\d\d)-(\d\d)\b/g)) add(m.index, m[1], +m[2] - 1, +m[3]);
  // Whole words: "decided 2 weeks ago" names no December.
  const monthName = "(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)(?:uary|ruary|ch|il|e|y|ust|t|tember|ober|ember)?\\b\\.?";
  const dayFirst = [...t.matchAll(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?${monthName}(?:,?\\s+(20\\d\\d)\\b)?`, "g"))];
  // In "9 Nov 10:15" the day is the 9th.
  const taken = (from: number, to: number) => dayFirst.some((d) => d.index < from && d.index + d[0].length >= from && d.index + d[0].length <= to);
  for (const m of t.matchAll(new RegExp(`\\b${monthName}\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b(?:,?\\s+(20\\d\\d)\\b)?`, "g")))
    if (m[3] || !taken(m.index, m.index + m[0].length)) add(m.index, m[3], MONTHS.indexOf(m[1]), +m[2]);
  for (const m of dayFirst) add(m.index, m[3], MONTHS.indexOf(m[2]), +m[1]);
  // "9.11." is a date where English isn't written; in English it can be a section.
  for (const m of t.matchAll(/(?<![\w.])(\d{1,2})\.\s?(\d{1,2})\.(?:\s?(20\d\d)|(\d\d))?(?![\w.])/g)) if (!english || m[3] || m[4]) add(m.index, m[3] ?? m[4], +m[2] - 1, +m[1]);
  for (const m of t.matchAll(/(?<![\w/.-])(\d{1,2})([/-])(\d{1,2})(?:\2(20\d\d|\d\d))?(?![\w/-])/g)) {
    const [a, b] = [+m[1], +m[3]];
    if (m[2] === "-" ? !m[4] : m[0] === "24/7") continue;
    const reads = a > 12 ? "day" : b > 12 || a === b ? "month" : order;
    if (reads) add(m.index, m[4], (reads === "day" ? b : a) - 1, reads === "day" ? a : b);
  }
  return found;
}
/**
 * How a text writes 11/01, where that is certain. Outside English the day comes first, so a workspace that writes the
 * month first settles nothing about it: neither is guessed.
 */
const orderIn = (text: string, order: DayOrder | null): DayOrder | null => (order === "month" && (languageOf(text) ?? "en") !== "en" ? null : order);

/**
 * A date written in an email, on or after `now`'s day: "November 9", "9. November", "9.11.", "2026-11-09", and "11/9" as
 * the workspace's country writes it (`order`, lib/region.ts dayOrder).
 */
export function returnDateIn(text: string, now: number, order: DayOrder | null): string | null {
  for (const r of readings(text)) {
    const [first] = datesIn(r.text, now, orderIn(text, order), r.english);
    if (first) return iso(first.on);
  }
  return null;
}

const COUNTS: Record<string, number> = { a: 1, an: 1, one: 1, two: 2, "a couple of": 2, "a couple": 2, three: 3, "a few": 3, few: 3, four: 4, five: 5, six: 6, nine: 9, twelve: 12 };

/**
 * The day a "not now" asks to hear from us again, after `now`: a date as in returnDateIn, just as they gave it, else a
 * working day: a month
 * ("try me in March", "after the summer" says none), a quarter, "next week", "in six months". Null when no words name one.
 */
export function comeBackOn(text: string, now: number, order: DayOrder | null): string | null {
  const dated = returnDateIn(text, now, order);
  if (dated) return dated > iso(startOf(now)) ? dated : null;
  for (const r of readings(text)) {
    const on = spanIn(r.text, now);
    if (on) return on;
  }
  return null;
}

function spanIn(t: string, now: number): string | null {
  const today = startOf(now);
  const [year, month, day] = [today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()];
  const later = (y: number, m: number, d: number): string | null => {
    const date = new Date(Date.UTC(y, m, d));
    if (date <= today) return null;
    const weekday = date.getUTCDay();
    date.setUTCDate(date.getUTCDate() + (weekday === 6 ? 2 : weekday === 0 ? 1 : 0));
    return iso(date);
  };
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

/** Whether an email's headers say a machine answered for the person: an out-of-office, a "we got your message". A newsletter's don't. */
export function sentByMachine(headers: ReadonlyMap<string, string>): boolean {
  if (headers.has("list-unsubscribe") || headers.has("list-id")) return false;
  return /^\s*auto-(replied|generated)/i.test(headers.get("auto-submitted") ?? "") || /^\s*(yes|true)/i.test(headers.get("x-autoreply") ?? "") || headers.has("x-autorespond") || /^\s*auto_reply/i.test(headers.get("precedence") ?? "");
}

const REPLIES = new RegExp(`^\\s*${REPLY_PREFIX}`, "i");
/**
 * An automatic reply (out of office, on leave): its headers say so (`automatic`: sentByMachine), its
 * subject does, or its text. The subject of an answer ("Re: Out of office cover") is the first email's own words. It
 * holds until the day it names after "back", "return" or "until", else 7 days.
 */
export function autoReplyOf(subject: string, body: string, now: number, order: DayOrder | null, automatic = false): AutoReply | null {
  const own = ownWords(body), title = REPLIES.test(subject) ? "" : fold(subject).trim(), words = fold(own).replace(/\s+/g, " ");
  const auto = /(automatic reply|auto-?reply|autoreply|out of (the )?office|\booo\b|away from (the )?office|on (annual |parental |maternity |paternity )?leave)/;
  const said = /(i am|i'm|i will be) (currently )?(out of (the )?office|away|on leave|travell?ing|on vacation|on holiday)|limited access to (my )?email/;
  // A person can say in their own language that they're away and still answer: a question or an answer in it makes it theirs.
  const away = () => AUTO_SAID.test(words) && !words.includes("?") && classifyByRules(own) === null;
  if (!(automatic && !CALENDAR_ANSWER.test(title)) && !auto.test(title) && !AUTO_SUBJECT.test(title) && !said.test(words) && !away()) return null;
  const language = languageOf(own), reads = orderIn(own, order);
  const day = (t: string, english: boolean) => datesIn(t, now, reads, english, 120);
  if (language === null || language === "en") {
    const after = own.match(/(back|return(ing)?|until|through|till)\b[^.\n]{0,60}/i)?.[0];
    const [on] = after ? day(fold(after), true) : [];
    if (on) return { returnOn: iso(on.on) };
  }
  const latest = (dates: readonly Dated[]) => dates.reduce<Date | null>((a, d) => (!a || d.on > a ? d.on : a), null);
  for (const r of readings(own)) {
    const dates = day(r.text, r.english), backs = [...r.text.matchAll(BACK_WORDS)].map((m) => m.index + m[0].length);
    const back = latest(dates.filter((d) => backs.some((b) => d.at >= b && d.at - b <= 60)));
    if (back) return { returnOn: iso(back) };
    const named = r.english || language === null ? null : latest(dates);
    if (named && named >= startOf(now)) return { returnOn: iso(named) };
  }
  return { returnOn: iso(new Date(startOf(now).getTime() + OOO_DEFAULT_DAYS * 86_400_000)) };
}

const RULES: ReadonlyArray<[ReplyClass, RegExp]> = [
  ["unsubscribe", /\b(unsubscribe|remove me|take me off|stop (emailing|contacting|sending)|do not (contact|email) me|don'?t (contact|email) me|opt(ed)? out)\b/i],
  ["not_interested", /\b(not interested|no thanks|no thank you|we'?re (all )?set|not a (good )?fit|no need|already have a (solution|vendor|provider)|please don'?t follow up)\b/i],
  ["not_now", /\b(not (right )?now|not a priority|maybe later|circle back|reach out (again )?(in|next)|next (quarter|year)|timing (isn'?t|is not) right|check back|revisit (this )?(in|next|later)|in a few months)\b/i],
  ["interested", /\b(i'?m interested|we'?re interested|sounds (good|great|interesting)|let'?s (talk|chat|connect|set up|find a time)|set up a (call|meeting|time)|book a (call|time|meeting)|happy to (chat|talk|connect)|send (me )?(more|over)|what times?|my calendar|calendly|tell me more)\b/i],
];

/** A time to come back that isn't a day: "in march", "in 3 months", "next quarter", "q2". */
const SOMETIME = new RegExp(`\\b(in|early|mid|late|after|from|next|until) (\\d{1,2} (week|month|quarter|year)s|week|month|quarter|year|the new year|january|february|march|april|may|june|july|august|september|october|november|december)\\b|\\bq[1-4]\\b`);

/** What the sentences of a reply that isn't in English say. "unsure" for a stop that is only supposed, or that names a time or another way to reach them. */
function saidIn(body: string): Set<ReplyClass | "unsure"> {
  const says = new Set<ReplyClass | "unsure">(), language = languageOf(body);
  if (language === "en") return says;
  let comeBack = false;
  const supposes = (s: string) => (language ? SUPPOSES[language].test(s) : Object.values(SUPPOSES).some((re) => re.test(s)));
  for (const sentence of fold(body).split(/\n\s*\n|[.!?;](?=\s|$)/)) {
    const s = sentence.replace(/\s+/g, " ").trim();
    if (!s || SMALL_PRINT.test(s)) continue;
    const later = language ? inEnglishTimes(s, language) : s;
    const again = SOMETIME.test(later) && (REACH_AGAIN.test(s) || /\bnot until\b/.test(later));
    const word = SAYS.find(([, re]) => re.test(s))?.[0] ?? null;
    comeBack ||= again;
    if (word === "unsubscribe") {
      const limited = !DELETES.test(s) && (again || STOP_UNTIL.test(later) || FOR_NOW.test(s) || THIS_TIME.test(s) || WRITE_INSTEAD.test(s));
      says.add(supposes(s) || limited ? "unsure" : word);
    }
    else if (word === "not_interested") says.add(again || FOR_NOW.test(s) ? "not_now" : word);
    else if (word === "not_now" || again) says.add("not_now");
    else if (word === "interested" && !NEGATES.test(language === "pt" ? s.replace(/(?<![a-z])no(?![a-z])/g, "") : s) && !supposes(s)) says.add(word);
  }
  // "No need. Ask me next year" is a no for now.
  if (comeBack && says.delete("not_interested")) says.add("not_now");
  return says;
}

/** A reply's class by its words alone, strongest first (an opt-out beats a polite "sounds good"); null when none says for certain. */
export function classifyByRules(body: string): ReplyClass | null {
  const plain = body.replace(/[’‘]/g, "'"), says = saidIn(body);
  const lines = fold(body).split("\n").map((l) => l.trim()).filter(Boolean);
  if (ONLY_STOP.test(lines[GREETING.test(lines[0] ?? "") ? 1 : 0] ?? "")) return "unsubscribe";
  // A sentence that leaves a stop open says nothing against one that asks for it plainly.
  for (const [cls, re] of RULES) if (re.test(plain) || (says.has(cls) && (cls === "unsubscribe" || !says.has("unsure")))) return cls;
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
    "A prospect replied to a sales email. Classify the reply by what the prospect means. It may be in any language.",
    "interested: wants to talk, learn more or meet. not_now: open to it later. not_interested: declines.",
    "unsubscribe: asks not to be contacted again. unclear: the reply says none of these; never guess.",
    "If the writer points to someone else at their company to talk to, give that person's name and email address exactly as the reply writes them; leave both empty otherwise. Never the writer, and never whoever the reply is addressed to.",
    `Subject: ${subject.slice(0, 300)}`,
    `Reply:\n${body.slice(0, 4000)}`,
  ].join("\n");
}
export const CLASSIFY_SCHEMA = {
  type: "object",
  properties: { class: { type: "string", enum: [...REPLY_CLASSES, "unclear"] }, colleague_name: { type: "string" }, colleague_email: { type: "string" } },
  required: ["class", "colleague_name", "colleague_email"],
  additionalProperties: false,
} as const;

export type Received =
  | { kind: "bounce"; bounce: Bounce }
  | { kind: "auto_reply"; auto: AutoReply; body: string }
  /** `body` is what Canon keeps and shows, `said` the part of it that is surely the buyer's. */
  | { kind: "reply"; body: string; said: string; class: ReplyClass | null; askModel: boolean };

/**
 * What one received email is, before any model: a bounce, an auto-reply, or a reply with its class if words say.
 * `automatic`: its headers say a machine sent it. `order`: how the workspace's country writes 11/01.
 */
export function readReceived(m: { from: string; subject: string; body: string; inbox: string; now: number; automatic?: boolean; order: DayOrder | null }): Received {
  const bounce = bounceOf(m.from, m.subject, m.body, m.inbox);
  if (bounce) return { kind: "bounce", bounce };
  const body = stripQuoted(m.body), said = ownWords(m.body);
  const auto = autoReplyOf(m.subject, m.body, m.now, m.order, m.automatic);
  if (auto) return { kind: "auto_reply", auto, body };
  const cls = classifyByRules(said);
  return { kind: "reply", body: body || m.body.trim().slice(0, BODY_MAX), said, class: cls, askModel: (cls === null || refersOn(said)) && said.length >= MODEL_MIN_CHARS };
}
