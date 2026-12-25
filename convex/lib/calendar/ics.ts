/**
 * The iCalendar text behind a private calendar link, as the instances the core reads (events.ts): repeats expanded,
 * changed occurrences in place of the ones they name, times as instants. ical.js does the rules and the time zones.
 *
 * The text is anyone's: whoever invites the member writes part of it. So each event is read by itself, one that can't
 * be read is left out and named in `unreadable`, and each rule is expanded under the caller's `bounded` (ical.js loops
 * forever on some, such as FREQ=DAILY;BYMONTH=2;BYMONTHDAY=30).
 *
 * Pure: no database access, no Node-only imports.
 */
import ICAL from "ical.js";
import type { CalendarAttendee, CalendarEvent } from "./events.ts";
import { ATTENDEES_MAX } from "./events.ts";
import { validTimezone, wallIn } from "../timeZone.ts";

const DAY_MS = 86_400_000;
/** Instances one read takes; a calendar with more is not whole. */
const INSTANCES_MAX = 4000;
/** Occurrences walked for one rule: a daily one from 40 years ago. */
const STEPS_MAX = 15_000;
const UID_MAX = 500;
const EMAIL = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/;

/** `single`: it does not repeat, so its UID alone says which event it is, whenever it is. */
/** `free`: it leaves its owner's time open (TRANSP, or Outlook's "free" and "working elsewhere"). */
export type ReadEvent = CalendarEvent & { single: boolean; free: boolean };

export type CalendarRead = {
  events: ReadEvent[];
  /** Events in the file, whenever they are. */
  total: number;
  /** UIDs whose events, or some of them, could not be read: nothing follows from their absence. */
  unreadable: string[];
  /** Everything in the window is in `events`, or named in `unreadable`. */
  whole: boolean;
  /** Some event says who is invited. Outlook's published calendars never do. */
  namesGuests: boolean;
};

type Bounded = <T>(work: () => T) => T;
type Window = { from: number; to: number; /** Single events and changed occurrences are read this far ahead, so one moved there is not taken for gone. */ far: number; /** Single events are read from here on, for one that began long ago and still runs. */ since?: number; /** Where a time that names no zone is, when the calendar doesn't say. */ zone?: string };

const KEPT = /^(UID|DTSTART|DTEND|DURATION|RRULE|RDATE|EXDATE|RECURRENCE-ID|SUMMARY|LOCATION|STATUS|CLASS|SEQUENCE|ATTENDEE|ORGANIZER|TRANSP|X-MICROSOFT-CDO-BUSYSTATUS)[;:]/i;
const blocks = (text: string, name: string) => text.match(new RegExp(`^BEGIN:${name}\\n[\\s\\S]*?^END:${name}$`, "gm")) ?? [];
const lineOf = (block: string, name: string) => new RegExp(`^${name}(?:;[^\\n]*?)?:([^\\n]*)$`, "im").exec(block)?.[1]?.trim();
/** A DATE or DATE-TIME's day as an instant, a day off at most. */
const roughly = (value: string | undefined) => {
  const m = value && /^(\d{4})(\d\d)(\d\d)/.exec(value);
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) : NaN;
};

const RESPONSE = { ACCEPTED: "accepted", DECLINED: "declined", TENTATIVE: "tentative" } as const;

/** The calendar in `text`, or null when it is not one. */
export function readCalendar(text: string, { from, to, far, since = from, zone = "UTC" }: Window, bounded: Bounded = (work) => work()): CalendarRead | null {
  const plain = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").replace(/\n[ \t]/g, "").trim();
  if (!/^BEGIN:VCALENDAR\n/i.test(plain)) return null;
  const unreadable = new Set<string>();
  let whole = /\nEND:VCALENDAR$/i.test(plain);
  let namesGuests = false;

  const root = new ICAL.Component("vcalendar");
  for (const zone of blocks(plain, "VTIMEZONE")) {
    // Clocks change on days of a year.
    if (/^RRULE:(?!.*FREQ=YEARLY)/im.test(zone)) continue;
    try { root.addSubcomponent(new ICAL.Component(ICAL.parse(zone))); } catch { /* its events fall back to the zone's name */ }
  }
  const calendarZone = lineOf(plain, "X-WR-TIMEZONE");
  const instantOf = (time: ICAL.Time, tzid: string | undefined): number => {
    const at = time.toUnixTime() * 1000;
    if (time.isDate || time.zone !== ICAL.Timezone.localTimezone) return at;
    // Read as UTC so far: its zone is not defined in the file. One nobody knows would put the meeting at a wrong time.
    if (tzid && !validTimezone(tzid)) return NaN;
    return wallIn(tzid ?? (calendarZone && validTimezone(calendarZone) ? calendarZone : zone), at);
  };

  type Parsed = { event: ICAL.Component; uid: string; start: number; zone: string | undefined; length: number | null; repeats: boolean; replaces: number | null; sequence: number };
  const parsed = new Map<string, Parsed>();
  /** Occurrences the file changes in a way Canon could not read: the rule's own time for one is wrong. */
  const lost = new Set<string>();
  const all = blocks(plain, "VEVENT");
  for (const raw of all) {
    // An alarm has its own summary and guests.
    const block = raw.replace(/^BEGIN:VALARM\n[\s\S]*?^END:VALARM\n/gm, "");
    const uid = lineOf(block, "UID");
    if (!uid || uid.length > UID_MAX) { whole = false; continue; }
    const rule = lineOf(block, "RRULE"), day = roughly(lineOf(block, "DTSTART"));
    const repeats = rule !== undefined || lineOf(block, "RDATE") !== undefined;
    const named = lineOf(block, "RECURRENCE-ID");
    const inReach = (at: number) => at >= since - 2 * DAY_MS && at <= far + 2 * DAY_MS;
    if (repeats ? day > to + 2 * DAY_MS || (lineOf(block, "RDATE") === undefined && roughly(/UNTIL=([^;]+)/i.exec(rule!)?.[1]) < from - 2 * DAY_MS)
      : !Number.isNaN(day) && !inReach(day) && !(named && inReach(roughly(named)))) continue;
    namesGuests ||= /^ATTENDEE[;:]/im.test(block);
    let replaces: number | null = null;
    try {
      const kept = block.split("\n").filter((line) => KEPT.test(line) || line === "BEGIN:VEVENT" || line === "END:VEVENT").join("\r\n");
      const event = new ICAL.Component(ICAL.parse(kept));
      root.addSubcomponent(event);
      const timeOf = (name: string) => {
        const prop = event.getFirstProperty(name);
        const value = prop?.getFirstValue();
        return value instanceof ICAL.Time ? { value, zone: prop!.getFirstParameter("tzid"), at: instantOf(value, prop!.getFirstParameter("tzid")) } : null;
      };
      if (named !== undefined) replaces = timeOf("recurrence-id")?.at ?? NaN;
      if (Number.isNaN(replaces)) throw new Error("No occurrence");
      const start = timeOf("dtstart");
      if (!start || Number.isNaN(start.at)) throw new Error("No start");
      const lasts = event.getFirstPropertyValue("duration");
      const until = timeOf("dtend");
      // An end nobody can read is not a short meeting.
      if (until ? Number.isNaN(until.at) : lineOf(block, "DTEND") !== undefined) throw new Error("No end");
      const end = until?.at ?? (lasts instanceof ICAL.Duration ? start.at + lasts.toSeconds() * 1000 : null);
      const sequence = Number(lineOf(block, "SEQUENCE") ?? 0) || 0;
      const key = `${replaces ?? ""} ${uid}`;
      const earlier = parsed.get(key);
      if (earlier && earlier.sequence > sequence) continue;
      parsed.set(key, { event, uid, start: start.at, zone: start.zone, length: end === null ? null : end - start.at, repeats: repeats && replaces === null, replaces, sequence });
    } catch {
      unreadable.add(uid);
      if (replaces !== null) lost.add(`${replaces} ${uid}`);
    }
  }

  const events: ReadEvent[] = [];
  const add = (p: Parsed, instanceStart: number, startAt: number, single: boolean) => {
    if (events.length >= INSTANCES_MAX) { whole = false; return; }
    events.push({ ...said(p.event), icalUid: p.uid, instanceStart, startAt, endAt: p.length === null ? null : startAt + p.length, single });
  };
  for (const p of parsed.values()) {
    try {
      if (!p.repeats) {
        const at = p.replaces ?? p.start;
        if ((p.start >= since && p.start <= far) || (at >= from && at <= to)) add(p, at, p.start, p.replaces === null);
        continue;
      }
      if (/FREQ=(SECONDLY|MINUTELY|HOURLY)/i.test(String(p.event.getFirstProperty("rrule")?.toICALString() ?? ""))) throw new Error("Too often");
      const starts = bounded(() => {
        const dtstart = p.event.getFirstPropertyValue("dtstart") as ICAL.Time;
        // In a zone the file does not define, ical.js counts wall-clock times, so an end or a skipped day given in UTC is compared here.
        const inUtc = (time: unknown): time is ICAL.Time => dtstart.zone === ICAL.Timezone.localTimezone && time instanceof ICAL.Time && time.zone === ICAL.Timezone.utcTimezone;
        const rule = p.event.getFirstPropertyValue("rrule");
        let until = Infinity;
        if (rule instanceof ICAL.Recur && inUtc(rule.until)) { until = rule.until.toUnixTime() * 1000; rule.until = null; }
        const skipped = new Set(p.event.getAllProperties("exdate").flatMap((prop) => prop.getValues()).filter(inUtc).map((time) => time.toUnixTime() * 1000));
        const walk = new ICAL.RecurExpansion({ component: p.event, dtstart });
        const out: number[] = [];
        for (let step = 0; ; step++) {
          if (step >= STEPS_MAX) throw new Error("Too many");
          const next = walk.next();
          if (!next) return out;
          const at = instantOf(next, p.zone);
          if (at > to || at > until) return out;
          if (at >= from && !skipped.has(at)) out.push(at);
        }
      });
      for (const at of new Set(starts)) if (!parsed.has(`${at} ${p.uid}`) && !lost.has(`${at} ${p.uid}`)) add(p, at, at, false);
    } catch {
      unreadable.add(p.uid);
    }
  }
  return { events, total: all.length, unreadable: [...unreadable], whole, namesGuests };
}

/** What an event says about itself, the same for each of its instances. */
function said(event: ICAL.Component): Pick<CalendarEvent, "title" | "allDay" | "cancelled" | "visibility" | "eventType" | "attendees" | "location"> & { free: boolean } {
  const text = (name: string) => { const value = event.getFirstPropertyValue(name); return typeof value === "string" ? value.trim() : ""; };
  const attendees = new Map<string, CalendarAttendee>();
  const invite = (prop: ICAL.Property, organizer: boolean) => {
    // Rooms and equipment are invited like people.
    if (/^(ROOM|RESOURCE)$/i.test(prop.getFirstParameter("cutype") ?? "")) return;
    const email = [String(prop.getFirstValue() ?? "").replace(/^mailto:/i, ""), prop.getFirstParameter("email") ?? ""].map((e) => e.trim().toLowerCase()).find((e) => EMAIL.test(e) && e.length <= 254);
    // One more than the most a meeting has says that it is too many.
    if (!email || /(^unknownorganizer@|@(resource|group)\.)calendar\.google\.com$/.test(email) || attendees.has(email) || attendees.size > ATTENDEES_MAX) return;
    const name = (prop.getFirstParameter("cn") ?? "").trim().slice(0, 200);
    const answer = (prop.getFirstParameter("partstat") ?? "").toUpperCase();
    attendees.set(email, { email, ...(name && !name.includes("@") ? { name } : {}), response: organizer ? "accepted" : RESPONSE[answer as keyof typeof RESPONSE] ?? "pending" });
  };
  for (const prop of event.getAllProperties("attendee")) invite(prop, false);
  for (const prop of event.getAllProperties("organizer")) invite(prop, true);
  const visibility = text("class").toLowerCase(), busy = text("x-microsoft-cdo-busystatus").toUpperCase(), location = text("location");
  return {
    title: text("summary").slice(0, 500), allDay: (event.getFirstPropertyValue("dtstart") as ICAL.Time).isDate, cancelled: text("status").toUpperCase() === "CANCELLED",
    // A class the standard doesn't name is to be treated as private.
    visibility: !visibility || visibility === "public" ? "default" : visibility === "confidential" ? "confidential" : "private",
    free: busy !== "OOF" && (text("transp").toUpperCase() === "TRANSPARENT" || busy === "FREE" || busy === "WORKINGELSEWHERE"),
    eventType: busy === "OOF" ? "outofoffice" : busy === "WORKINGELSEWHERE" ? "workinglocation" : "default",
    attendees: [...attendees.values()], ...(location ? { location: location.slice(0, 500) } : {}),
  };
}
