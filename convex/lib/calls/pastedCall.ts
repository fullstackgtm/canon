/**
 * The text of a call someone recorded elsewhere, as Canon keeps it: the exports of Zoom, Google Meet, Teams, Fathom,
 * Otter and Fireflies, captions (.vtt, .srt), and plain notes. Speakers' turns become one "Name: text" line each
 * (engine/src/calls.ts parseTranscript reads them back); headers and timestamps are taken for the title, the day and
 * the times. Every word that was said or noted is kept. Text that is something else is refused with what to do.
 *
 * The browser reads it for a preview and the server again for the record, so both see one answer.
 * Pure: no database access, no Node-only imports.
 */
import { normalizeTranscript } from "../../../engine/src/calls.ts";
import { MAX_TRANSCRIPT_CHARS } from "./limits.ts";
import { speakerLabel } from "./granola.ts";

/** Characters one paste or file may hold before it is read at all. */
export const PASTED_TEXT_MAX = 2_000_000;
/** One turn's line, at most: a longer one goes on in the next line, so a long call can be read in parts. */
const TURN_MAX = 1_500;
const TITLE_MAX = 200;
/** Lines before the first turn that can say what the call was. */
const HEADER_LINES = 40;

export type PastedSpeaker = { name: string; email: string | null };
/** When the text says the call was: an instant when it says so exactly, else a day, and a local time of day when it has one. */
export type PastedWhen = { at: number | null; day: string; minutes: number | null };
export type PastedCall = {
  kind: "transcript" | "notes";
  title: string | null;
  when: PastedWhen | null;
  durationSeconds: number | null;
  /** "Name: text" per line for a transcript, the notes as written otherwise; at most MAX_TRANSCRIPT_CHARS. */
  text: string;
  /** The lines' times, one per line of a transcript that has any. */
  times: Array<{ startSeconds: number | null; endSeconds: number | null }>;
  /** Who spoke or is listed, by name, with an address where the text gives one. "Speaker 1" names nobody and is left out. */
  speakers: PastedSpeaker[];
  /** Addresses in the text that no named speaker has. */
  emails: string[];
  /** What the export says above the transcript: a summary, action items. */
  summary: string | null;
  /** Characters the whole text has, and how many are kept. */
  characters: number;
  kept: number;
};
export type PastedRead = { ok: true; call: PastedCall } | { ok: false; reason: string };

const CLOCK = String.raw`\d{1,3}:\d{2}(?::\d{2})?(?:[.,]\d{1,3})?(?:\s?[AaPp]\.?[Mm]\.?)?`;
const RANGE = /^\s*(\d{1,3}:\d{1,2}(?::\d{1,2})?(?:[.,]\d{1,3})?)\s*-->\s*(\d{1,3}:\d{1,2}(?::\d{1,2})?(?:[.,]\d{1,3})?)/;
const ONLY_CLOCK = new RegExp(`^[[(]?(${CLOCK})[\\])]?$`);
const EMAIL = /[A-Z0-9._%+'-]{1,64}@(?:[A-Z0-9-]{1,63}\.){1,6}[A-Z]{2,24}/gi;

/** Seconds into the call, or null for a time of day ("10:02 AM") and for what is no time. */
function secondsOf(clock: string | undefined): number | null {
  if (!clock || /[ap]\.?m/i.test(clock)) return null;
  const parts = clock.replace(",", ".").split(":").map(Number);
  return parts.some((n) => !Number.isFinite(n)) ? null : parts.reduce((total, n) => total * 60 + n, 0);
}

/** Words that head a part of someone's notes, not a person who speaks. */
const NOT_NAMES = new Set([
  "summary", "overview", "notes", "note", "meeting notes", "call notes", "ai notes", "next steps", "next step", "action items", "action item", "actions", "to do", "todo", "todos", "follow up", "follow ups", "followup", "follow-up", "follow-ups",
  "date", "time", "when", "where", "duration", "length", "title", "subject", "topic", "topics", "meeting", "meeting title", "call", "attendees", "participants", "people", "present", "invitees", "host", "organizer", "location", "recording", "transcript", "transcription", "agenda",
  "decisions", "decision", "key takeaways", "takeaways", "key points", "highlights", "background", "context", "goals", "goal", "outcome", "outcomes", "questions", "open questions", "question", "answer", "budget", "timeline", "pricing", "price", "pain", "pain points", "pains", "problem", "problems", "risks", "risk", "objections",
  "competitors", "competition", "company", "customer", "deal", "deal size", "stage", "status", "owner", "source", "link", "url", "http", "https", "tool", "tools", "team", "current state", "requirements", "authority", "need", "needs", "champion", "decision maker", "decision criteria", "example", "ps", "fyi", "re", "from", "to", "cc", "sent",
]);
const PARTICLES = new Set(["de", "da", "di", "del", "della", "van", "von", "der", "den", "bin", "al", "la", "le", "du", "dos", "e", "y", "of", "and", "at"]);

/** "Dec 23, 2026" or "Wednesday" beside a time is when the call was, not who spoke. */
const A_DAY = new RegExp(String.raw`^(?:(?:mon|tues|wednes|thurs|fri|satur|sun)day\b|(?:mon|tue|wed|thu|fri|sat|sun)[.,]?\s)?[\s,]*(?:$|(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+\d|\d{1,2}(?:st|nd|rd|th)?\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)|\d{1,4}[-/.]\d{1,2}[-/.]\d)`, "i");

/** A label that reads as someone's name (or "Speaker 1"): a few words, each capitalized where its script has capitals. */
function nameLike(raw: string): string | null {
  const name = raw.replace(/^\*+|\*+$/g, "").replace(/\s+/g, " ").trim();
  if (!name || name.length > 60 || !/\p{L}/u.test(name) || /[.!?;]$/.test(name) && !/\b(jr|sr|dr|mr|ms|[a-z])\.$/i.test(name) || /[<>{}|=/\\"]/.test(name)) return null;
  // "Date: Dec 23, 2026" is a heading with what it says.
  if (NOT_NAMES.has(name.split(":")[0].toLowerCase()) || A_DAY.test(name)) return null;
  const words = name.replace(/\([^)]*\)/g, " ").trim().split(" ").filter(Boolean);
  if (!words.length || words.length > 6) return null;
  return words.every((w, i) => (i > 0 && PARTICLES.has(w.toLowerCase())) || !/^\p{Ll}/u.test(w) || /^[a-z0-9._-]+$/i.test(name)) ? name : null;
}

/** A label for whoever was not told apart: no one to look for or to add. */
export const namesNobody = (name: string): boolean =>
  /^(unknown( speaker)?|speaker|them|they|me|you|i|guest|user|participant|caller|customer|prospect|buyer|client|rep|sales|seller|host|interviewer|interviewee|conference room.*|meeting room.*|\+?[\d\s()-]{5,}|(speaker|guest|participant|user|caller|person)[\s_#-]*[\da-z]{1,3})$/i.test(name.trim());

type Turn = { speaker: string | null; text: string[]; start: number | null; end: number | null };
/** How sure a line is a speaker's: `timed` beside a time, `said` with their words after a colon. */
type Head = { name: string; start: number | null; rest: string; sure: boolean };

const BRACKET_NAME = new RegExp(`^\\[([^\\]]{1,60})\\]\\s*:?\\s*(${CLOCK})?\\s*(.*)$`);
const TIME_NAME = new RegExp(`^[[(]?(${CLOCK})[\\])]?\\s*[-–—|]?\\s*(.{1,80})$`);
const NAME_TIME = new RegExp(`^(.{1,60}?)\\s*[,|·-]?\\s*[[(]?(${CLOCK})[\\])]?\\s*:?\\s*$`);
const NAME_TIME_SAID = new RegExp(`^(.{1,60}?)\\s*[[(](${CLOCK})[\\])]\\s*:\\s*(.+)$`);
const NAME_SAID = /^([^:]{1,80}):\s*(.*)$/;

/** Whose turn a line starts, if it starts one. */
function headOf(raw: string): Head | null {
  const line = raw.replace(/\*\*/g, "").trim();
  if (!line || line.length > 4_000 && !line.slice(0, 82).includes(":")) return null;
  const bracket = BRACKET_NAME.exec(line);
  // "[Name] 10:02:33" (Zoom captions) and "[Name]: text"; "[00:12] ..." is a time.
  if (bracket && !ONLY_CLOCK.test(bracket[1])) {
    const name = nameLike(bracket[1]);
    if (name) return { name, start: secondsOf(bracket[2]), rest: bracket[3], sure: true };
  }
  const said = NAME_TIME_SAID.exec(line);
  if (said) { const name = nameLike(said[1]); if (name) return { name, start: secondsOf(said[2]), rest: said[3], sure: true }; }
  const after = NAME_TIME.exec(line);
  if (after && after[1].trim()) { const name = nameLike(after[1]); if (name) return { name, start: secondsOf(after[2]), rest: "", sure: true }; }
  const before = TIME_NAME.exec(line.slice(0, 200)) && new RegExp(`^[[(]?(${CLOCK})[\\])]?\\s*[-–—|]?\\s*(.*)$`).exec(line);
  if (before) {
    const spoke = NAME_SAID.exec(before[2]);
    if (spoke) { const name = nameLike(spoke[1]); if (name) return { name, start: secondsOf(before[1]), rest: spoke[2], sure: true }; }
    // "0:00 - Priya Shah (Northwind)" (Fathom), but not a timed line of speech.
    const name = /[-–—|]\s*\S/.test(line.slice(before[1].length, before[1].length + 5)) || /\([^)]+\)$/.test(before[2]) ? nameLike(before[2]) : null;
    if (name) return { name, start: secondsOf(before[1]), rest: "", sure: true };
    return null;
  }
  const colon = NAME_SAID.exec(line);
  const name = colon && !/^\/\//.test(colon[2]) ? nameLike(colon[1]) : null;
  return name ? { name, start: null, rest: colon![2], sure: false } : null;
}

const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'" };
const plainCue = (s: string) => s.replace(/<[^>]*>/g, "").replace(/&(amp|lt|gt|quot|apos|nbsp|#39);/g, (_, e: string) => entities[e]);

/** Captions: cues of a time range and the words under it, named by `<v Name>` (Teams) or "Name:" (Zoom). */
function captions(lines: readonly string[]): { turns: Turn[]; intro: string[] } {
  const turns: Turn[] = [];
  const intro: string[] = [];
  let cue: { start: number | null; end: number | null; body: string[] } | null = null;
  const close = () => {
    if (!cue) return;
    const { start, end, body } = cue;
    cue = null;
    for (const raw of body) {
      const voice = /^\s*<v(?:\.[^\s>]*)?\s+([^>]+)>/.exec(raw);
      const text = plainCue(raw).trim();
      if (!text) continue;
      const colon = voice ? null : NAME_SAID.exec(text);
      const name = voice ? plainCue(voice[1]).trim() || null : colon ? nameLike(colon[1]) : null;
      const said = colon && name ? colon[2] : text;
      const last = turns[turns.length - 1];
      // A cue's second line, and a cue that names nobody after one that does, go on with whoever was speaking.
      if (!name && last && (raw !== body[0] || last.speaker)) { last.text.push(said); last.end = end; continue; }
      turns.push({ speaker: name, text: [said], start, end });
    }
  };
  for (let i = 0; i < lines.length; i++) {
    const range = RANGE.exec(lines[i]);
    if (range) { close(); cue = { start: secondsOf(range[1]), end: secondsOf(range[2]), body: [] }; continue; }
    if (!lines[i].trim()) { close(); continue; }
    if (cue) { cue.body.push(lines[i]); continue; }
    // A cue's number or id stands right above its times.
    if (lines[i + 1] && RANGE.test(lines[i + 1])) continue;
    if (/^(WEBVTT|NOTE|STYLE|REGION)\b/.test(lines[i])) { if (!/^WEBVTT/.test(lines[i])) while (lines[i + 1]?.trim()) i++; continue; }
    intro.push(lines[i]);
  }
  close();
  return { turns, intro };
}

/** What an export says of itself under the words. */
const FOOTER = /^(transcri(bed by|ption ended)\b.{0,80}|this editable transcript was .*|people can also change the text .*)$/i;

/** Speakers' turns in plain text, with what stands above the first; null when it reads as notes. */
function spoken(lines: readonly string[]): { turns: Turn[]; intro: string[] } | null {
  const heads = lines.map(headOf);
  const count = new Map<string, number>();
  for (const h of heads) if (h) count.set(h.name, (count.get(h.name) ?? 0) + 1);
  const sure = heads.filter((h) => h?.sure).length;
  const said = heads.filter((h) => h && !h.sure).length;
  // The transcript's own heading: what stands above it is about the call.
  const heading = lines.findIndex((l, i) => i < lines.length - 1 && /^[#*\s]*(full\s+)?transcript(ion)?[*:\s]*$/i.test(l));
  const filled = lines.filter((l, i) => i > heading && l.trim() && !ONLY_CLOCK.test(l.trim())).length;
  // Without times, "Name: text" is a call when names come back, or two people make up most of it; else it is someone's notes.
  const repeats = [...count.values()].some((n) => n > 1);
  if (!sure && !(said >= 2 && (repeats ? said * 3 >= filled : count.size === 2 && said === filled))) return null;
  const turns: Turn[] = [];
  const intro: string[] = [];
  let clock: number | null = null;
  for (const [i, line] of lines.entries()) {
    const text = line.trim();
    if (!text || FOOTER.test(text)) continue;
    if (i <= heading) { intro.push(line); continue; }
    const only = ONLY_CLOCK.exec(text);
    if (only) { clock = secondsOf(only[1]); continue; }
    // A line with no time among lines that have one is speech: "The thing is: ..." starts no turn.
    // Neither does one right under a speaker who has said nothing yet: "Ok 12:30" is what they said.
    const known = (count.get(heads[i]?.name ?? "") ?? 0) > 1;
    const waiting = turns.length > 0 && !turns[turns.length - 1].text.length;
    const head = heads[i] && (known || (heads[i]!.sure ? heads[i]!.rest || !waiting : !sure)) ? heads[i] : null;
    if (head) {
      turns.push({ speaker: head.name, text: head.rest.trim() ? [head.rest.trim()] : [], start: head.start ?? clock, end: null });
      clock = null;
    } else if (turns.length) turns[turns.length - 1].text.push(text);
    else intro.push(line);
  }
  return { turns, intro };
}

/** The turns as lines, one speaker's turns in a row joined, none longer than TURN_MAX. */
function linesOf(turns: readonly Turn[]) {
  const joined: Array<{ speaker: string | null; text: string; start: number | null; end: number | null }> = [];
  for (const t of turns) {
    const text = t.text.join(" ").replace(/\s+/g, " ").trim();
    if (!text) continue;
    const speaker = t.speaker === null ? null : speakerLabel(t.speaker);
    const last = joined[joined.length - 1];
    if (last && last.speaker === speaker && last.text.length + text.length < (speaker === null ? 400 : TURN_MAX)) { last.text += ` ${text}`; last.end = t.end ?? last.end; }
    else joined.push({ speaker, text, start: t.start, end: t.end });
  }
  return joined.flatMap(({ speaker, text, start, end }) => {
    const parts: string[] = [];
    for (let rest = text; rest;) {
      const cut = rest.length <= TURN_MAX ? rest.length : Math.max(rest.lastIndexOf(" ", TURN_MAX), 0) || TURN_MAX;
      parts.push(rest.slice(0, cut).trim());
      rest = rest.slice(cut).trim();
    }
    return parts.map((part, i) => ({ speaker, line: speaker === null ? part : `${speaker}: ${part}`, start: i ? null : start, end: i === parts.length - 1 ? end : null }));
  });
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const MONTH = "(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\\.?";
const pad = (n: number) => String(n).padStart(2, "0");
const realDay = (y: number, m: number, d: number): string | null => {
  const date = new Date(Date.UTC(y, m - 1, d));
  return y >= 2000 && y < 2100 && date.getUTCMonth() === m - 1 && date.getUTCDate() === d ? `${y}-${pad(m)}-${pad(d)}` : null;
};

/** The day (and time of day) a header or a file's name gives. 03/04/2026 can be two days, so it is neither. */
export function whenIn(text: string, now: number): PastedWhen | null {
  // Zoom's file names carry the start in UTC.
  const gmt = /GMT(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})/.exec(text);
  if (gmt) {
    const [, y, m, d, h, min, s] = gmt.map(Number);
    const day = realDay(y, m, d);
    return day && h < 24 ? { at: Date.UTC(y, m - 1, d, h, min, s), day, minutes: h * 60 + min } : null;
  }
  const latest = new Date(now + 36 * 3_600_000).toISOString().slice(0, 10);
  let day: string | null = null, end = 0;
  const iso = /\b(20\d{2})[-/._ ](\d{1,2})[-/._ ](\d{1,2})(?!\d)/.exec(text);
  const words = new RegExp(`\\b${MONTH}\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(20\\d{2}))?\\b`, "i").exec(text);
  const dayFirst = new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+${MONTH},?(?:\\s+(20\\d{2}))?\\b`, "i").exec(text);
  const slashed = /\b(\d{1,2})[/.](\d{1,2})[/.](20\d{2})\b/.exec(text);
  const named = words ? [words[1], words[2], words[3], words] as const : dayFirst ? [dayFirst[2], dayFirst[1], dayFirst[3], dayFirst] as const : null;
  if (iso) { day = realDay(+iso[1], +iso[2], +iso[3]); end = iso.index + iso[0].length; }
  else if (named) {
    const month = MONTHS.indexOf(named[0].slice(0, 3).toLowerCase()) + 1;
    end = named[3].index + named[3][0].length;
    if (named[2]) day = realDay(+named[2], month, +named[1]);
    else {
      // No year: the last time that day came round.
      const year = new Date(now).getUTCFullYear();
      day = [realDay(year, month, +named[1]), realDay(year - 1, month, +named[1])].find((d) => d !== null && d <= latest) ?? null;
    }
  } else if (slashed) {
    const [a, b, y] = [+slashed[1], +slashed[2], +slashed[3]];
    day = a > 12 ? realDay(y, b, a) : b > 12 || a === b ? realDay(y, a, b) : null;
    end = slashed.index + slashed[0].length;
  }
  if (!day || day > latest) return null;
  const clock = /^[\s,Tat()@·|-]{0,6}(\d{1,2})[:_.](\d{2})(?::\d{2})?\s*(?:([AaPp])(?:\.?[Mm]\b\.?|(?![\p{L}.])))?\s*(?:\(?(?:GMT|UTC)\s*([+-−]\d{1,2})(?::?(\d{2}))?|(Z)\b)?/u.exec(text.slice(end));
  if (!clock) return { at: null, day, minutes: null };
  const hour = clock[3] ? (+clock[1] % 12) + (/p/i.test(clock[3]) ? 12 : 0) : +clock[1];
  if (hour > 23 || +clock[2] > 59) return { at: null, day, minutes: null };
  const minutes = hour * 60 + +clock[2];
  const zone = clock[6] ? 0 : clock[4] ? Number(clock[4].replace("−", "-")) * 60 + (/^[-−]/.test(clock[4]) ? -1 : 1) * Number(clock[5] ?? 0) : null;
  return { at: zone === null ? null : Date.parse(`${day}T00:00:00Z`) + (minutes - zone) * 60_000, day, minutes };
}

/** A header line that says how the file was made or when, not what the call was about. */
const BOILERPLATE = /^(webvtt|kind:|language:|view recording|transcribed by|recorded (by|with|on)|https?:\/\/|\d+ (mins?|minutes|hours?)\b|(full )?transcript(ion)?\b.*$|this editable transcript|people can also|meeting (started|ended)|started transcription|stopped transcription|-{3,}|={3,}|_{3,})/i;
const LISTED = /^[#*\s]*(attendees|participants|people|present|invitees|speakers)[*\s]*:?[*\s]*(.*)$/i;

function headerOf(intro: readonly string[], fileName: string | undefined, now: number) {
  const top = intro.slice(0, HEADER_LINES).map((l) => l.replace(/^[#*\s]+|[*\s]+$/g, "")).filter(Boolean);
  const listed: string[] = [];
  let title: string | null = null;
  const rest: string[] = [];
  for (let i = 0; i < top.length; i++) {
    const people = LISTED.exec(top[i]);
    if (people) {
      // "Attendees" alone has them on the next line, as Google Meet writes it.
      const names = people[2] || (top[i + 1] && !LISTED.test(top[i + 1]) && !BOILERPLATE.test(top[i + 1]) ? top[++i] : "");
      listed.push(...names.split(/[,;]|\s+and\s+/).map((n) => n.trim()).filter(Boolean));
      continue;
    }
    const given = /^(?:meeting |call )?(?:title|topic|subject|meeting):\s*(.+)$/i.exec(top[i]);
    if (given) { title = given[1]; continue; }
    if (BOILERPLATE.test(top[i])) continue;
    if (/^(date|time|when|duration|length|start(ed)?( time)?|recorded)\s*:/i.test(top[i])) continue;
    rest.push(top[i]);
  }
  const file = fileName?.replace(/\.[a-z0-9]{2,5}$/i, "").replace(/\.(transcript|cc|captions)$/i, "").replace(/GMT[\d-]+/g, "").replace(/[_]+/g, " ").trim();
  const clean = (t: string | null | undefined) => {
    const s = t?.replace(/\s*[-–—|(]*\s*(20\d{2}[-/._ ]\d{1,2}[-/._ ]\d{1,2}.*|transcript(ion)?|recording|notes by gemini)\s*$/i, "").replace(/\s*[-–—|(,]+\s*$/, "").trim();
    return s && s.length <= TITLE_MAX && /\p{L}{2}/u.test(s) && !/^(recording|transcript|untitled|meeting|audio|captions?|notes?|new recording|download|call|zoom|document)[\s\d()-]*$/i.test(s) ? s : null;
  };
  const first = rest[0] && rest[0].length <= 120 && !/[.!?]$/.test(rest[0]) && !whenOnly(rest[0], now) ? rest[0] : null;
  const from = clean(title) ?? clean(first && new RegExp(`\\s[-–—]\\s*${MONTH}\\s+\\d{1,2}.*$`, "i").test(first) ? first.replace(new RegExp(`\\s[-–—]\\s*${MONTH}\\s+\\d{1,2}.*$`, "i"), "") : first) ?? clean(file);
  const duration = /\b(\d{1,3}) ?(mins?|minutes)\b/i.exec(top.join("\n"));
  return {
    title: from, listed,
    when: [...top, fileName ?? ""].reduce<PastedWhen | null>((held, l) => held ?? whenIn(l, now), null),
    durationSeconds: duration ? Number(duration[1]) * 60 : null,
    first,
  };
}
const whenOnly = (line: string, now: number) => whenIn(line, now) !== null && line.replace(new RegExp(MONTH, "gi"), "").replace(/\b(mon|tue|wed|thu|fri|sat|sun)[a-z]*\b|gmt|utc|[ap]\.?m\b|\bat\b/gi, "").replace(/[^\p{L}]/gu, "").length < 4;

/** The name an address belongs to among `names`: priya.shah@, pshah@ and priya@ are all Priya Shah's, when only one name fits. */
function ownerOf(email: string, names: readonly string[]): string | null {
  const local = email.slice(0, email.indexOf("@")).toLowerCase().replace(/[^a-z]/g, "");
  const fits = names.filter((n) => {
    const words = n.toLowerCase().normalize("NFKD").replace(/[^a-z\s]/g, "").split(/\s+/).filter(Boolean);
    const [first, last] = [words[0], words.length > 1 ? words[words.length - 1] : ""];
    return Boolean(first) && [first + last, last + first, ...(last ? [first, first[0] + last, first + last[0]] : [])].includes(local);
  });
  return fits.length === 1 ? fits[0] : null;
}

/** What a text is when it is no call and no notes, in words that say what to do; null when it may be one. */
function notACall(raw: string): string | null {
  const text = raw.trim();
  if (text.startsWith("%PDF")) return "That is a PDF file. Open it, copy its text, and paste that.";
  if (text.startsWith("{\\rtf")) return "That is an RTF file. Open it, copy its text, and paste that.";
  const head = text.slice(0, 20_000);
  const odd = [...head].filter((c) => { const n = c.codePointAt(0)!; return n === 0xfffd || (n < 32 && n !== 9 && n !== 10 && n !== 13); }).length;
  if (head.includes("\0") || odd > head.length / 50) return "That file isn't text Canon can read. Export the transcript as .txt, .vtt, .srt or .docx.";
  if (/^\s*(<!doctype html|<html|<\?xml|<!--)/i.test(head)) return "That is a web page's code. Open the page, copy the transcript itself, and paste that.";
  if (/^\s*[[{]/.test(head) && isJson(text)) return "That is a data file, not a transcript. Export the transcript as text (.txt, .vtt or .srt).";
  const lines = head.split("\n").map((l) => l.trim()).filter(Boolean);
  const rows = lines.slice(0, 50);
  for (const separator of ["\t", ",", ";"]) {
    const cells = rows.map((l) => l.split(separator).length);
    if (rows.length >= 3 && cells[0] >= 3 && cells.every((n) => n === cells[0]) && rows[0].split(separator).every((c) => c.trim().length <= 40)) return "That is a table, not a transcript. To bring in a list of companies or people, use Import.";
  }
  const words = text.match(/[\p{L}\p{N}]+/gu) ?? [];
  if (words.length < 5 && text.length < 40) return "That is too short to be a call. Paste the whole transcript or your notes.";
  return null;
}

const isJson = (text: string) => { try { JSON.parse(text); return true; } catch { return false; } };
/** Only JSON goes through the engine's dialects: it takes "[00:12] Name: text" for a speaker called 00:12. */
const fromJson = (text: string) => (/^\s*[[{]/.test(text) && isJson(text) ? normalizeTranscript(text) : text);

/** Read a pasted or dropped text. `now` dates a day given without its year. */
export function readPastedCall(raw: string, opts: { fileName?: string; now: number }): PastedRead {
  if (raw.length > PASTED_TEXT_MAX) return { ok: false, reason: `That is more than ${PASTED_TEXT_MAX.toLocaleString("en-US")} characters. Paste one call at a time.` };
  // A notetaker's own JSON (Granola's utterances) reads as lines; anything else comes back as it was.
  const source = fromJson(raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").replace(/[\u00A0\u202F\u2009]/g, " "));
  if (!source.trim()) return { ok: false, reason: "There is no text in it." };
  const refusal = notACall(source);
  if (refusal) return { ok: false, reason: refusal };
  const lines = source.split("\n");
  const cues = lines.filter((l) => RANGE.test(l)).length;
  const read = cues && (/^\s*WEBVTT/.test(source) || cues * 2 <= lines.length + 1) ? captions(lines) : spoken(lines);
  const turns = linesOf(read?.turns ?? []);
  if (cues && !turns.length) return { ok: false, reason: "Those captions have no words in them." };
  const transcript = read && turns.length ? turns : null;
  const header = headerOf(transcript ? read!.intro : lines.slice(0, 6), opts.fileName, opts.now);

  const names = [...new Map([...(transcript ?? []).flatMap((t) => (t.speaker ? [t.speaker] : [])), ...header.listed.map((l) => speakerLabel(l.replace(EMAIL, "").replace(/[<>()]/g, " ")))]
    // "Priya Shah (Northwind)" is Priya Shah.
    .map((n) => n.replace(/\s*\([^)]*\)\s*/g, " ").trim()).filter((n) => n && nameLike(n) && !namesNobody(n) && !n.includes("@")).map((n) => [n.toLowerCase(), n])).values()];
  const emails = [...new Set((source.match(EMAIL) ?? []).map((e) => e.toLowerCase()))].slice(0, 50);
  const byName = new Map<string, string>();
  for (const e of emails) { const owner = ownerOf(e, names); if (owner && !byName.has(owner)) byName.set(owner, e); }
  const taken = new Set(byName.values());

  const whole = transcript ? transcript.map((t) => t.line).join("\n") : source.replace(/\n{3,}/g, "\n\n").trim();
  // Cut at a line, so what is kept is whole turns.
  let text = whole;
  if (whole.length > MAX_TRANSCRIPT_CHARS) {
    const cut = whole.lastIndexOf("\n", MAX_TRANSCRIPT_CHARS);
    text = whole.slice(0, cut > MAX_TRANSCRIPT_CHARS / 2 ? cut : MAX_TRANSCRIPT_CHARS).trimEnd();
  }
  const kept = transcript ? transcript.slice(0, text.split("\n").length) : [];
  const above = transcript ? read!.intro.filter((l) => { const s = l.replace(/^[#*\s]+|[*\s]+$/g, ""); return !BOILERPLATE.test(s) && s !== header.first; }).join("\n").trim() : "";
  const last = transcript ? Math.max(0, ...transcript.map((t) => t.end ?? t.start ?? 0)) : 0;
  return {
    ok: true,
    call: {
      kind: transcript ? "transcript" : "notes", title: header.title, when: header.when,
      durationSeconds: last >= 60 && last < 86_400 ? Math.round(last) : header.durationSeconds,
      text, times: kept.some((t) => t.start !== null) ? kept.map((t) => ({ startSeconds: t.start, endSeconds: t.end })) : [],
      speakers: names.map((name) => ({ name, email: byName.get(name) ?? null })),
      emails: emails.filter((e) => !taken.has(e)),
      // A line or two of header is no summary.
      summary: above.length >= 80 ? above.slice(0, 20_000) : null,
      characters: whole.length, kept: text.length,
    },
  };
}
