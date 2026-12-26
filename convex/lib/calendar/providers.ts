/**
 * What the Google Calendar API and Microsoft Graph say about a calendar, as the instances the core reads (events.ts),
 * for someone who signed in to theirs (docs/calendar-meetings.md, "Signing in"). Both send repeats already expanded.
 * An instance gets the same UID and first start a private link gives it, so a meeting stays one when its calendar
 * comes the other way.
 *
 * Pure: no database access, no Node-only imports.
 */
import { validAddress } from "../email/compose.ts";
import type { CalendarAttendee, CalendarEvent } from "./events.ts";
import { guestList } from "./guests.ts";
import type { CalendarRead, ReadEvent } from "./ics.ts";

const DAY_MS = 86_400_000;
const UID_MAX = 500;
/** Instances one read keeps; a calendar with more is not whole. */
const INSTANCES_MAX = 4000;

type Json = Record<string, unknown>;
const obj = (value: unknown): Json => (value && typeof value === "object" ? value as Json : {});
const text = (value: unknown, most = 500) => (typeof value === "string" ? value.trim().slice(0, most) : "");
const list = (value: unknown): Json[] => (Array.isArray(value) ? value.map(obj) : []);

/** The days a read covers: `from` and `far` are what the provider was asked for; unchanged occurrences of a repeat are kept up to `to`. */
export type Days = { from: number; to: number; far: number };
/** An event that can't be read is its UID, or null when it hasn't even that. */
export type Mapped = ReadEvent | { unreadable: string | null };

/** The events of one read as a calendar. `complete`: the provider sent all of them. `any`: it has events, if none in these days. */
export function calendarOf(mapped: readonly Mapped[], days: Days, { complete, any }: { complete: boolean; any: boolean }): CalendarRead {
  const unreadable = new Set<string>();
  const events: ReadEvent[] = [];
  let whole = complete;
  for (const e of mapped) {
    if ("unreadable" in e) {
      if (e.unreadable === null) whole = false;
      else unreadable.add(e.unreadable);
    } else if (e.single || e.startAt <= days.to || e.startAt !== e.instanceStart) {
      if (events.length < INSTANCES_MAX) events.push(e);
      else whole = false;
    }
  }
  // Both providers say who is invited, so an event that names nobody is the member's own.
  return { events, total: mapped.length || Number(any), unreadable: [...unreadable], whole, namesGuests: true };
}

// ───────────────────────────── Google ─────────────────────────────

/** What Google is asked for: never a description or an attachment. */
export const GOOGLE_FIELDS = "nextPageToken,summary,items(iCalUID,status,summary,location,start,end,endTimeUnspecified,originalStartTime,recurringEventId,transparency,visibility,eventType,attendees(email,displayName,self,resource,responseStatus),organizer(email,displayName,self),creator(email,self))";

const GOOGLE_ANSWER: Record<string, CalendarAttendee["response"]> = { accepted: "accepted", declined: "declined", tentative: "tentative" };
/** A day (`date`, as the UTC midnight ics.ts gives one) or an instant. */
const googleTime = (value: unknown) => { const { date, dateTime } = obj(value); return Date.parse(text(date) ? `${text(date)}T00:00:00Z` : text(dateTime)); };

/** Whose primary calendar it is. Its title is their address until they change it; its events say "self" beside theirs. */
export function googleOwner(title: unknown, items: readonly unknown[]): string | null {
  const address = (value: unknown) => { const email = text(value).toLowerCase(); return validAddress(email) && !/calendar\.google\.com$/.test(email) ? email : null; };
  const self = (of: (item: Json) => Json[]) => { for (const item of items) for (const who of of(obj(item))) if (who.self === true && address(who.email)) return address(who.email); return null; };
  return address(title) ?? self((i) => [obj(i.organizer), obj(i.creator)]) ?? self((i) => list(i.attendees));
}

/** One item of Google's list. `me`: the member's address, which stands for whichever of theirs was invited. */
export function googleEvent(value: unknown, me: string): Mapped {
  const item = obj(value), icalUid = text(item.iCalUID, UID_MAX + 1);
  if (!icalUid || icalUid.length > UID_MAX) return { unreadable: null };
  const single = !item.recurringEventId;
  const startAt = googleTime(item.start), endAt = item.endTimeUnspecified === true ? null : googleTime(item.end), instanceStart = single ? startAt : googleTime(item.originalStartTime);
  if (![startAt, instanceStart, endAt ?? 0].every(Number.isFinite)) return { unreadable: icalUid };
  const guests = guestList(), location = text(item.location), organizer = obj(item.organizer);
  const invited = list(item.attendees).filter((a) => a.resource !== true);
  // The member first: their own answer counts however many are invited.
  for (const a of [...invited.filter((a) => a.self === true), ...invited.filter((a) => a.self !== true)]) guests.invite([a.self === true ? me : a.email], a.displayName, GOOGLE_ANSWER[text(a.responseStatus)] ?? "pending");
  guests.invite([organizer.self === true ? me : organizer.email], organizer.displayName, "accepted");
  const visibility = text(item.visibility);
  return {
    icalUid, instanceStart, startAt, endAt, single, title: text(item.summary), allDay: Boolean(text(obj(item.start).date)), cancelled: item.status === "cancelled",
    // One Google may add later is treated as private.
    visibility: !visibility || visibility === "default" || visibility === "public" ? "default" : visibility === "confidential" ? "confidential" : "private",
    eventType: text(item.eventType) || "default", free: item.transparency === "transparent", attendees: guests.people(), ...(location ? { location } : {}),
  };
}

// ───────────────────────────── Microsoft ─────────────────────────────

/** What Microsoft is asked for: Calendars.ReadBasic gives no body or attachment anyway. */
export const GRAPH_FIELDS = "iCalUId,type,seriesMasterId,subject,location,start,end,originalStart,isAllDay,isCancelled,showAs,sensitivity,responseStatus,attendees,organizer";

/** An Outlook UID in hex (MS-OXCICAL, "Property: UID"): 16 bytes that name the format, 4 for the day of one occurrence, 20 for when it was made and how long the rest is, and the rest. */
const OUTLOOK_UID = /^040000008200E00074C5B7101A82E008([0-9A-F]{8})[0-9A-F]{40}/i;
/** What the rest begins with when another calendar gave the event its UID: "vCal-Uid", then 1 in four bytes. */
const FOREIGN = "7643616C2D55696401000000";

/**
 * The UID all of a series shares, as a private link shows it, from the one Microsoft gives each occurrence. `dated`: it
 * was for one occurrence. Null when it isn't in Outlook's format, so it doesn't tell.
 */
export function seriesUid(iCalUId: string): { uid: string; dated: boolean } | null {
  const day = iCalUId.length % 2 || !/^[0-9A-F]+$/i.test(iCalUId) ? null : OUTLOOK_UID.exec(iCalUId)?.[1];
  if (!day) return null;
  const hex = iCalUId.toUpperCase(), rest = hex.slice(80), dated = day !== "00000000";
  if (!rest.startsWith(FOREIGN)) return { uid: `${hex.slice(0, 32)}00000000${hex.slice(40)}`, dated };
  const bytes = Uint8Array.from(rest.slice(FOREIGN.length).match(/../g) ?? [], (b) => parseInt(b, 16)), end = bytes.indexOf(0);
  const uid = new TextDecoder().decode(end < 0 ? bytes : bytes.subarray(0, end)).trim();
  return uid ? { uid, dated } : null;
}

const GRAPH_ANSWER: Record<string, CalendarAttendee["response"]> = { accepted: "accepted", organizer: "accepted", declined: "declined", tentativelyAccepted: "tentative" };
/** Times come in UTC, as they were asked for, with seven decimals and no zone behind them. */
const graphTime = (value: unknown) => { const { dateTime, timeZone } = obj(value); return timeZone === "UTC" ? Date.parse(`${text(dateTime).slice(0, 19)}Z`) : NaN; };
const graphEmail = (person: Json) => obj(person.emailAddress);

/** The series of an occurrence whose own UID doesn't tell which it is: ask its first event (`masterUid`). */
export function graphMasterOf(value: unknown): string | null {
  const item = obj(value);
  return typeof item.seriesMasterId === "string" && item.seriesMasterId && !seriesUid(text(item.iCalUId, UID_MAX)) ? item.seriesMasterId : null;
}

/** One item of Microsoft's calendar view. `masterUid`: its series' UID, where `graphMasterOf` asked. */
export function graphEvent(value: unknown, me: string, masterUid?: string): Mapped {
  const item = obj(value), given = text(item.iCalUId, UID_MAX + 1);
  if (!given || given.length > UID_MAX) return { unreadable: null };
  const known = seriesUid(given), repeats = item.type === "occurrence" || item.type === "exception" || Boolean(item.seriesMasterId);
  const master = masterUid && (seriesUid(masterUid)?.uid ?? masterUid);
  const icalUid = known?.uid ?? (repeats ? master : given);
  // An occurrence of a series nobody can name could be any meeting's.
  if (!icalUid) return { unreadable: null };
  const allDay = item.isAllDay === true;
  // A day as the UTC midnight ics.ts gives one, wherever its own midnight is.
  const at = (time: number) => (allDay ? Math.round(time / DAY_MS) * DAY_MS : time);
  const startAt = at(graphTime(item.start)), endAt = at(graphTime(item.end)), original = Date.parse(text(item.originalStart));
  // Only a changed occurrence is at another time than it first was.
  const instanceStart = Number.isFinite(original) ? at(original) : item.type === "exception" ? NaN : startAt;
  if (![startAt, endAt, instanceStart].every(Number.isFinite)) return { unreadable: icalUid };
  const guests = guestList(), answer = text(obj(item.responseStatus).response), location = text(obj(item.location).displayName);
  const invited = list(item.attendees).filter((a) => a.type !== "resource");
  // The member's own answer is beside the guests, also when they were invited at another of their addresses.
  if (GRAPH_ANSWER[answer] || answer === "notResponded" || invited.some((a) => text(graphEmail(a).address).toLowerCase() === me)) guests.invite([me], null, GRAPH_ANSWER[answer] ?? "pending");
  for (const a of invited) guests.invite([graphEmail(a).address], graphEmail(a).name, GRAPH_ANSWER[text(obj(a.status).response)] ?? "pending");
  guests.invite([graphEmail(obj(item.organizer)).address], graphEmail(obj(item.organizer)).name, "accepted");
  const sensitivity = text(item.sensitivity), showAs = text(item.showAs);
  const visibility: CalendarEvent["visibility"] = !sensitivity || sensitivity === "normal" ? "default" : sensitivity === "confidential" ? "confidential" : "private";
  return {
    icalUid, instanceStart, startAt, endAt, single: !repeats && !known?.dated, title: text(item.subject), allDay, cancelled: item.isCancelled === true, visibility,
    eventType: showAs === "oof" ? "outofoffice" : showAs === "workingElsewhere" ? "workinglocation" : "default", free: showAs === "free" || showAs === "workingElsewhere",
    attendees: guests.people(), ...(location ? { location } : {}),
  };
}
