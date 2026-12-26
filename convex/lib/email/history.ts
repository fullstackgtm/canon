/**
 * What Canon holds about a buyer and a deal, newest first and cut to a fixed size, for the message drafted to them
 * (draft.ts) and the last note shown beside the box: calls, meetings, notes, emails, LinkedIn messages, texts and website
 * enquiries. And from it, which message fits now. Pure: emailHistory.ts reads it as the person asking.
 */
import type { Activity } from "../activities.ts";
import { reachedNobody, touchesFromLog } from "../plays/model.ts";
import { linkedinEchoes, SAME_SEND_MS } from "../signals/linkedinEcho.ts";
import type { Observation } from "../signals/observations.ts";
import { languageOf } from "./languages.ts";
import { MODEL_MIN_CHARS, ownWords } from "./replies.ts";

export type HistoryEntry = {
  /** A call's, meeting's or note's record. */
  id?: string;
  /** An email's, LinkedIn message's or text's place on the person's timeline. */
  key?: string;
  kind: "call" | "meeting" | "note" | "email" | "linkedin" | "text" | "enquiry";
  at: number;
  /** What it was, as the box names it: "Call: pricing", "Email sent: Seats". */
  label: string;
  /** Its text; "" where Canon holds none, or the person asking may not read it. */
  words: string;
  /** Who reached whom. Null when nobody did: a note, a call nobody took, a meeting ahead. */
  direction: "out" | "in" | "both" | null;
  /** Set when this person had no part in it, only the deal: the people it names. */
  others?: string;
  /** Sent by the person asking. */
  mine?: true;
  /** An email's. */
  subject?: string;
  /** The address an email of ours left from, where Canon knows it. */
  from?: string;
  /** A meeting whose own words, its title, notes and recording, can name someone or something the person asking can't see: it carries none of them. */
  withheld?: true;
  /** An enquiry nobody has answered. */
  waiting?: true;
  /** The language it is in, where Canon read it and kept no text. */
  language?: string;
};

/** Which message fits: `answer` is the one to a reply that waits (emailDraftActions.answer). */
export type DraftKind = "first" | "recap" | "again" | "enquiry" | "next" | "answer";

const DAY = 86_400_000;
/** A call or meeting older than this is no longer recapped. */
const RECAP_DAYS = 14;
/** The words one draft reads, the most of one entry, of the entry it is about, and how many entries. */
export const HISTORY_CHARS = 14_000;
const ENTRY_CHARS = 1_500;
const ANCHOR_CHARS = 5_000;
const ENTRIES_MAX = 30;
/** A call can be dated by a clock a little ahead of this one. */
const CLOCK_SLACK_MS = 5 * 60_000;

/** "Call: pricing", and not "Call: Call with Dana". */
const named = (what: string, name: string | null | undefined) => (!name?.trim() ? what : name.trim().toLowerCase().startsWith(what.toLowerCase()) ? name.trim() : `${what}: ${name.trim()}`);

/**
 * The calls, meetings and notes. `theirs` holds the ids of those on the person's own timeline: any other came from the
 * deal's, so they were not part of it, also when it names nobody the person asking may see. `meetingNotes` holds the
 * notes of the meetings whose words the person asking may read, by id, "" where nobody wrote any:
 * a meeting without an entry there is `withheld`.
 */
export function activityEntries(activities: readonly Activity[], theirs: ReadonlySet<string>, meetingNotes: ReadonlyMap<string, string>, now: number): HistoryEntry[] {
  return activities.flatMap((a): HistoryEntry[] => {
    const people = (a.targets ?? []).filter((t) => t.object === "contact");
    const others = theirs.has(a.id) || (a.kind === "note" && !people.length) ? {} : { others: people.map((t) => t.name).join(", ") || "someone not named" };
    if (a.kind === "note") return [{ id: a.id, kind: "note", at: a.at, label: "Note", words: a.body.trim(), direction: null, ...others }];
    if (a.kind !== "call" && a.kind !== "meeting") return [];
    const missed = reachedNobody(a.outcome);
    const ahead = a.at > now + CLOCK_SLACK_MS;
    if (ahead && (a.kind === "call" || (missed && a.outcome !== "scheduled"))) return [];
    const withheld = a.kind === "meeting" && !meetingNotes.has(a.id);
    const label = a.kind === "call" ? named("Call", a.subject) : named(ahead ? "Meeting ahead" : "Meeting", withheld ? null : a.title);
    return [{
      id: a.id, kind: a.kind, at: a.at,
      // Over, and nobody has said how it went: its notes are what was planned, not what was said.
      label: missed && !ahead ? `${label} (${a.outcome === "scheduled" ? "planned" : a.outcome!.replaceAll("_", " ")})` : label,
      words: (a.kind === "call" ? a.notes ?? "" : meetingNotes.get(a.id) ?? "").trim(), direction: ahead || missed ? null : "both", ...others,
      ...(withheld ? { withheld } : {}),
    }];
  });
}

export type LoggedLine = { observedAt: number; occurredAt?: number; body: Observation };

/** The emails, LinkedIn messages and texts. `texts` holds what intake read of them, where the person asking may see it. */
export function messageEntries(log: readonly LoggedLine[], texts: Readonly<Record<string, { text: string } | { hidden: unknown }>>, userId: string): HistoryEntry[] {
  const echoes = linkedinEchoes(log);
  const entries = log.flatMap((line): HistoryEntry[] => {
    const { body } = line;
    if (echoes.has(line) || (body.type !== "email" && body.type !== "linkedin" && body.type !== "text")) return [];
    const { event } = body;
    // A bounce or an out-of-office note is nothing the person said.
    if ("reply" in event && event.reply && event.reply !== "reply") return [];
    const [touch] = touchesFromLog(null, [line]);
    if (!touch) return [];
    const read = texts[body.key];
    const own = "body" in event ? event.body : "note" in event ? event.note ?? "" : "";
    return [{
      key: body.key, kind: body.type, at: touch.at, label: touch.summary, words: (read && "hidden" in read ? "" : own || read?.text || "").trim(), direction: touch.direction,
      ...(touch.direction === "out" && "userId" in event && event.userId === userId ? { mine: true as const } : {}),
      ...("subject" in event ? { subject: event.subject } : {}), ...("language" in event && event.language ? { language: event.language } : {}),
      ...(touch.direction === "out" && "from" in event && event.from ? { from: event.from.toLowerCase() } : {}),
    }];
  });
  // The same email, also logged by a CRM or read from the inbox, is one: the longer text stays, and whose it was.
  return entries.reduce<HistoryEntry[]>((kept, e) => {
    const i = kept.findIndex((x) => sameEmail(x, e));
    if (i < 0) return [...kept, e];
    const [more, less] = e.words.length > kept[i].words.length ? [e, kept[i]] : [kept[i], e];
    return kept.map((x, j) => (j === i ? { ...less, ...more } : x));
  }, []);
}
/** Two emails minutes apart under one subject, not from two mailboxes, are one only when a text is missing or one holds the start of the other. */
const sameEmail = (a: HistoryEntry, b: HistoryEntry) => {
  if (a.kind !== "email" || b.kind !== "email" || a.direction !== b.direction || a.subject !== b.subject || Math.abs(a.at - b.at) >= SAME_SEND_MS || (a.from && b.from && a.from !== b.from)) return false;
  const [short, long] = [a.words, b.words].map((w) => w.replace(/\s+/g, " ")).sort((x, y) => x.length - y.length);
  return long.includes(short.slice(0, 200));
};

export function enquiryEntries(enquiries: ReadonlyArray<{ at: number; form: string; state: string | null; words: ReadonlyArray<{ label: string; value: string }> }>): HistoryEntry[] {
  return enquiries.map((e) => ({ kind: "enquiry", at: e.at, label: named("Website enquiry", e.form), words: e.words.map((w) => `${w.label}: ${w.value}`).join("\n"), direction: "in", subject: e.form, ...(e.state === "waiting" ? { waiting: true as const } : {}) }));
}

/** The message that fits what happened last with this person, and the entry it is about. `about`: the call or meeting they said they write about, whatever came after it. */
export function draftKindOf(entries: readonly HistoryEntry[], now: number, about?: string): { kind: Exclude<DraftKind, "answer">; anchor: HistoryEntry | null } {
  const chosen = about && entries.find((e) => e.id === about && e.direction === "both" && !e.others);
  if (chosen) return { kind: "recap", anchor: chosen };
  const theirs = entries.filter((e) => !e.others).sort((a, b) => b.at - a.at);
  const last = theirs.find((e) => e.direction);
  const enquiry = theirs.find((e) => e.waiting);
  // Once they have spoken, that is what to write about, whether or not anyone marked the enquiry answered.
  if (enquiry && !(last?.direction === "both" && last.at > enquiry.at)) return { kind: "enquiry", anchor: enquiry };
  if (!last) return { kind: "first", anchor: null };
  if (last.direction === "both") return { kind: now - last.at < RECAP_DAYS * DAY ? "recap" : "next", anchor: last };
  return { kind: last.direction === "out" ? "again" : "next", anchor: last };
}

/**
 * The language to write to them in: the one they last wrote in, else the one we last wrote to them in, else English.
 * Null when they wrote in one Canon can't name: the model, which reads their words, is told to match it. `latest`: a
 * message of theirs that isn't among the entries.
 */
export function languageToWrite(entries: readonly HistoryEntry[], latest: { words: string } | null = null): string | null {
  const written = entries.filter((e) => !e.others && (e.kind === "email" || e.kind === "linkedin" || e.kind === "text" || e.kind === "enquiry")).sort((a, b) => b.at - a.at);
  const read = (e: { words: string; language?: string }) => e.language ?? languageOf(ownWords(e.words));
  const theirs = [...(latest ? [latest] : []), ...written.filter((e) => e.direction === "in")];
  for (const e of theirs) {
    const language = read(e);
    if (language || ownWords(e.words).length >= MODEL_MIN_CHARS) return language;
  }
  for (const e of written) { const language = e.direction === "out" && read(e); if (language) return language; }
  return "en";
}

/** The entries a draft reads, newest first: each cut, and in all within HISTORY_CHARS. The one it is about always has its place, `anchorAt` (-1 without one). */
export function capHistory(entries: readonly HistoryEntry[], anchor: HistoryEntry | null): { entries: HistoryEntry[]; anchorAt: number } {
  const newest = [...entries].sort((a, b) => b.at - a.at);
  let left = HISTORY_CHARS;
  const cut = (e: HistoryEntry, most: number): HistoryEntry => {
    const room = Math.max(0, Math.min(most, left));
    const words = e.words.length > room ? (room ? `${e.words.slice(0, room - 1).trimEnd()}…` : "") : e.words;
    left -= words.length;
    return { ...e, words };
  };
  const kept = new Map<HistoryEntry, HistoryEntry>();
  if (anchor) kept.set(anchor, cut(anchor, ANCHOR_CHARS));
  for (const e of newest) {
    if (kept.size >= ENTRIES_MAX || left <= 0) break;
    if (!kept.has(e)) kept.set(e, cut(e, ENTRY_CHARS));
  }
  const read = newest.filter((e) => kept.has(e));
  return { entries: read.map((e) => kept.get(e)!), anchorAt: anchor ? read.indexOf(anchor) : -1 };
}

/** What a draft came from, for the person to check it: the entry, when it was and the start of its words. */
export type DraftSource = { label: string; at: number; words: string };
const SOURCES_MAX = 4;
const EXCERPT = 240;
export const sourceOf = ({ label, others, at, words }: HistoryEntry, chars = EXCERPT): DraftSource => ({ label: others ? `${label} (${others})` : label, at, words: words.length > chars ? `${words.slice(0, chars - 1).trimEnd()}…` : words });

/** The entries the model says it used, by their number in `entries`, after the one the message is about. A number that names none is dropped. */
export function sourcesOf(raw: unknown, entries: readonly HistoryEntry[], anchorAt: number): DraftSource[] {
  const used = raw && typeof raw === "object" && "used" in raw && Array.isArray(raw.used) ? raw.used : [];
  return [...new Set([anchorAt, ...used.map((n) => Number(n) - 1)])].flatMap((i) => (entries[i] ? [sourceOf(entries[i])] : [])).slice(0, SOURCES_MAX);
}
