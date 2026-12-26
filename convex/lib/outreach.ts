/**
 * Whether outreach is getting answers (docs/gmail-sending.md, "What gets answers"): what came of everyone written to or
 * called in a period, and which kinds of people or first emails got answers. It counts people, never messages, and
 * what came of an email is Home's own rule (lib/email/silence.ts). Pure: no database access, no Node-only imports.
 */
import type { WriteBy } from "./contactRules.ts";
import type { Unread } from "./connectionStops.ts";
import { couldAnswer } from "./mailGap.ts";
import { readSilence, SAME_EMAIL_MS, SILENT_DAYS, type Logged } from "./email/silence.ts";
import type { ReplyClass } from "./email/replies.ts";
import { seniorityLabel } from "./committee.ts";
import { touchesFromLog } from "./plays/model.ts";
import type { MeetingState } from "./meetings.ts";

const DAY = 86_400_000;

/** One line of a person's log. `by`: the member who wrote it, or whose inbox it came to; null when Canon can't tell. */
export type Line = Logged & { by: string | null };
export type Call = { at: number; by: string | null; outcome: string | null; inbound: boolean };
export type Meeting = { at: number; state: MeetingState | "off" };
/** What a reply said, and the member who was told of it. */
export type Told = { at: number; class: ReplyClass; by: string };

/** Each person is in exactly one. `failed`: their last email came back, or the number is wrong. `recent`: too early to say, or they are away. `unseen`: an answer could be where Canon doesn't look. */
export const STATUSES = ["answered", "silent", "recent", "unseen", "failed"] as const;
export type Status = (typeof STATUSES)[number];
/** What an answer came to. `yes`: interested, or a meeting. `other`: they answered, and Canon can't tell what they said. */
export const ANSWERS = ["yes", "not_now", "no", "other"] as const;
export type Answer = (typeof ANSWERS)[number];
/** Why an answer could be missing: sent from the member's own mail program, phone or on LinkedIn themselves, a mailbox Canon could not read, a call or a past meeting with no outcome. */
export type Unseen = "own" | "gap" | "call";

export type Outcome = {
  status: Status; answer: Answer | null; unseen: Unseen | null;
  /** The first and the latest time they were written to or called in the period. */
  first: number; last: number;
  /** How, the latest time. */
  channel: WriteBy | "call";
  /** The first email's subject; null when none was sent. */
  subject: string | null;
  /** The mail Canon has not read, for one that is `unseen` for that. */
  gap: Unread | null;
  /** They asked not to be written to, or not now, or it was a colleague they answered. */
  refused: boolean;
  /** The day (YYYY-MM-DD) their auto-reply says they are back, while it is ahead. */
  backOn: string | null;
};

export type Rules = {
  /** Whose outreach counts; null: everyone's. */
  owners: ReadonlySet<string> | null;
  from: number; now: number;
  /** By member: the mailboxes Canon reads, and the mail in them it could not. */
  mail: ReadonlyMap<string, { addresses: readonly string[]; gaps: readonly Unread[] }>;
  /** The mailboxes a CRM logs what comes in to, as `crmOf`, so an email it logged from one has a visible answer. */
  crmReplies: ReadonlySet<string>;
};

/** Accepting an invite is not an answer. */
const isAnswerLine = ({ body }: Line) => !(body.type === "linkedin" && body.event.kind === "invite_accepted");
const went = (line: Line, way: "in" | "out") => touchesFromLog(null, [{ observedAt: line.at, body: line.body }]).some((t) => t.direction === way);
/** A bounce or an out-of-office is about the address or the person, whoever wrote. */
const isNotice = ({ body }: Line) => body.type === "email" && body.event.kind === "received" && (body.event.reply ?? "reply") !== "reply";
const wayOf = ({ body }: Line): WriteBy => (body.type === "linkedin" || body.type === "text" ? body.type : "email");
export const crmOf = (provider: string, address: string) => `${provider}:${address}`;
export const addressesIn = (text: string) => text.toLowerCase().match(/[^\s<>,;"]+@[^\s<>,;"]+/g) ?? [];

function unseenBy(line: Line, log: readonly Line[], { mail, crmReplies }: Rules): { why: Unseen; gap: Unread | null } | null {
  const own = { why: "own" as const, gap: null };
  // What a member did on LinkedIn themselves is seen only when Canon reads their messages with this person.
  if (line.body.type === "linkedin" && line.body.event.kind === "sent") return log.some((l) => l.by === line.by && l.body.type === "linkedin" && l.body.event.kind === "message") ? null : own;
  // Nor does Canon see the member's own phone.
  if (line.body.type === "text") return own;
  if (line.body.type !== "email") return null;
  const { event } = line.body;
  const from = event.from.toLowerCase(), box = mail.get(line.by ?? "");
  // `message`: read from a mailbox, or forwarded to Canon from one it doesn't read.
  if (event.kind === "logged" ? !addressesIn(from).some((a) => crmReplies.has(crmOf(event.provider, a))) : event.kind === "message" ? !box?.addresses.some((a) => a.toLowerCase() === from) : event.kind === "sent" && event.own) return own;
  const gap = box?.gaps.find((g) => (!g.address || g.address.toLowerCase() === from) && couldAnswer(g, line.at));
  return gap ? { why: "gap", gap } : null;
}

/** What came of reaching out to one person, or null when nobody asked about did. `told`: classes of replies the log lacks (readSilence). */
export function outcomeOf(person: { log: readonly Line[]; calls: readonly Call[]; meetings: readonly Meeting[] }, rules: Rules, told: readonly Told[] = []): Outcome | null {
  const { owners, from, now } = rules;
  const counts = (x: { at: number; by: string | null }) => x.at >= from && x.at <= now && (!owners || (x.by !== null && owners.has(x.by)));
  const written = person.log.filter((line) => counts(line) && went(line, "out")).sort((a, b) => a.at - b.at);
  const called = person.calls.filter((c) => !c.inbound && counts(c));
  const times = [...written, ...called].map((x) => x.at);
  if (!times.length) return null;
  const first = times.reduce((a, b) => Math.min(a, b)), last = times.reduce((a, b) => Math.max(a, b));
  const all = person.log.filter(isAnswerLine);
  // What someone answered a colleague is no answer to these members; where it came is not always known.
  const theirs = (by: string | null) => !owners || by === null || owners.has(by);
  const log = all.filter((line) => theirs(line.by) || isNotice(line) || !went(line, "in"));
  const sinceIn = (lines: readonly Line[], at: number, says: readonly Told[], to?: string) => readSilence(lines, { key: "", at, subject: "", userId: "", to }, says);
  const since = (at: number, to?: string) => sinceIn(log, at, told.filter((t) => theirs(t.by)), to);
  const { answered, said, backOn } = since(first);
  const anyone = sinceIn(all, first, told);
  const refused = anyone.refused || (anyone.answered && !answered);
  const emails = written.filter((line) => line.body.type === "email");
  const event = emails[0]?.body.type === "email" ? emails[0].body.event : null;
  const meeting = (...states: Meeting["state"][]) => person.meetings.some((m) => m.at >= first && states.includes(m.state));
  const met = meeting("settled");
  const spoke = person.calls.some((c) => c.at >= first && (c.outcome === "connected" || (c.inbound && !c.outcome)));
  const channel = called.some((c) => c.at === last) ? "call" as const : wayOf(written.at(-1)!);
  const out = { first, last, channel, subject: event ? event.subject : null, refused, answer: null, unseen: null, gap: null, backOn: null };
  if (answered || spoke || met) {
    const answer: Answer = said === "not_interested" || said === "unsubscribe" ? "no" : met || said === "interested" ? "yes" : said === "not_now" ? "not_now" : "other";
    return { ...out, status: "answered", answer };
  }
  // Wrong only when every way tried was: a second email to a new address that did not fail still waits.
  const lastEmail = emails.at(-1), to = lastEmail?.body.type === "email" ? lastEmail.body.event.to : "";
  // One to several people names them all: which address is this person's isn't known.
  const back = lastEmail ? since(lastEmail.at, to.includes(",") ? "" : to) : null;
  const badAddress = back !== null && (back.failed || back.returned);
  if (written.length === (badAddress ? emails.length : 0) && called.every((c) => c.outcome === "wrong_number")) return { ...out, status: "failed" };
  const away = backOn !== null && backOn > new Date(now).toISOString().slice(0, 10) ? backOn : null;
  // One planned is not an answer yet: they may not have agreed to it.
  if (away || meeting("ahead", "now") || now - last < SILENT_DAYS * DAY) return { ...out, status: "recent", backOn: away };
  const sight = written.map((line) => ({ line, blind: unseenBy(line, all, rules) }));
  // A CRM's or a forwarded copy of an email Canon saw go hides nothing.
  const subjectOf = ({ body }: Line) => (body.type === "email" ? body.event.subject : null);
  const copy = (line: Line) => line.body.type === "email" && sight.some((s) => !s.blind && s.line.body.type === "email" && subjectOf(s.line) === subjectOf(line) && Math.abs(s.line.at - line.at) < SAME_EMAIL_MS);
  const blind = sight.find((s) => s.blind && !(s.blind.why === "own" && copy(s.line)))?.blind;
  if (blind) return { ...out, status: "unseen", unseen: blind.why, gap: blind.gap };
  return called.some((c) => c.outcome === null) || meeting("ask") ? { ...out, status: "unseen", unseen: "call" } : { ...out, status: "silent" };
}

export type Kind = "title" | "industry" | "subject";
export type Group = { label: string; answered: number; of: number };
export type Grouped = {
  by: Kind; groups: Group[];
  /** `early`: too few people to say. `even`: enough, and no kind stands out. `best`: the first `best` groups do. */
  verdict: "early" | "even" | "best"; best: number;
};

/** Fewer people than this in all are too few to compare. A group needs some too, and the rest as many, before it can be named the best. */
const ENOUGH = 20;
const ENOUGH_EACH = 5;
const ENOUGH_ANSWERS = 3;
const GROUPS_SHOWN = 6;

/** How likely `a` of `n` or more would be by chance when `k` of all `total` answered (Fisher's exact test, one side). */
export function chanceOf(a: number, n: number, k: number, total: number): number {
  const logs = [0];
  for (let i = 1; i <= total; i++) logs.push(logs[i - 1] + Math.log(i));
  const choose = (x: number, y: number) => (y < 0 || y > x ? -Infinity : logs[x] - logs[y] - logs[x - y]);
  let p = 0;
  for (let i = a; i <= Math.min(n, k); i++) p += Math.exp(choose(k, i) + choose(total - k, n - i) - choose(total, n));
  return Math.min(1, p);
}

/** The same first email, whoever it named: "Re:" goes, and the person's own name and company become "…". */
export function subjectLabel(subject: string, named: ReadonlyArray<string | null>): string {
  let out = subject.replace(/^(\s*(re|fwd?|aw)\s*:)+/i, "").replace(/\s+/g, " ").trim();
  for (const name of named) {
    // Making the pattern is slow, and most subjects name nobody.
    if (name && name.length > 1 && out.toLowerCase().includes(name.toLowerCase())) out = out.replace(new RegExp(`(?<![\\p{L}\\p{N}])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}])`, "giu"), "…");
  }
  return out;
}

/** The level a title names ("VP"), else the title itself. */
export const titleLabel = (title: string) => seniorityLabel(title) || title;

export type Placed = { answered: boolean; name: string; title: string | null; company: string | null; industry: string | null; subject: string | null };

/** Where answers came from, among people who answered or had time to and did not. The caller says which answers count. */
export function groupsOf(people: readonly Placed[]): Grouped[] {
  const labels: Record<Kind, (p: Placed) => string> = {
    title: (p) => titleLabel(p.title ?? ""),
    industry: (p) => p.industry ?? "",
    subject: (p) => (p.subject ? subjectLabel(p.subject, [p.name, p.name.split(" ")[0], p.company]) : ""),
  };
  return (Object.keys(labels) as Kind[]).flatMap((by): Grouped[] => {
    const all = new Map<string, Group>();
    for (const p of people) {
      const label = labels[by](p);
      if (!label) continue;
      const group = all.get(label.toLowerCase()) ?? { label, answered: 0, of: 0 };
      group.of++;
      if (p.answered) group.answered++;
      all.set(label.toLowerCase(), group);
    }
    const known = [...all.values()];
    // One group says nothing about where answers come from.
    if (known.length < 2) return [];
    const total = known.reduce((n, g) => n + g.of, 0), answers = known.reduce((n, g) => n + g.answered, 0);
    const testable = total < ENOUGH ? [] : known.filter((g) => g.of >= ENOUGH_EACH && total - g.of >= ENOUGH_EACH);
    const best = testable.filter((g) => g.answered >= ENOUGH_ANSWERS && chanceOf(g.answered, g.of, answers, total) < 0.1 / testable.length)
      .sort((a, b) => b.answered / b.of - a.answered / a.of).slice(0, GROUPS_SHOWN);
    const groups = [...best, ...known.filter((g) => g.of > 1 && !best.includes(g)).sort((a, b) => b.answered - a.answered || b.of - a.of)].slice(0, GROUPS_SHOWN);
    return groups.length ? [{ by, groups, best: best.length, verdict: best.length ? "best" : testable.length ? "even" : "early" }] : [];
  });
}
