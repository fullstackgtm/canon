/**
 * A calendar its owner brought in on the hosted app through Unipile's Google or Microsoft login (docs/calendar-meetings.md,
 * "On the hosted app"): what Unipile's answers mean, and one read of it. The account is the calendar's alone, never the
 * mailbox's. Nothing here can change a calendar.
 *
 * What Unipile's documentation leaves open is read the careful way: a part that can't be told makes the calendar not
 * whole, so no time is offered from it and no meeting is called off.
 *
 * Pure: the client is given, no database access, no Node-only imports.
 */
import { validAddress } from "../email/compose.ts";
import { UnipileError, type UnipileCalendarAccount, type UnipileClient } from "../linkedin/unipile.ts";
import { validTimezone, wallIn, wallOf } from "../timeZone.ts";
import type { CalendarAttendee } from "./events.ts";
import { guestList } from "./guests.ts";
import type { CalendarRead } from "./ics.ts";
import type { SignInProblem } from "./problems.ts";
import { calendarOf, seriesUid, type Days, type Mapped } from "./providers.ts";

const DAY = 86_400_000, UID_MAX = 500;
/** Unipile says it returns events "starting after" and "ending before" the days asked for, so one that runs across an end is asked for this far around them. */
const AROUND = 62 * DAY;
const PAGE = 250, PAGES = 40;
/** Counts a page is commonly cut at: one of these, with no way to ask for more, may not be all. Only then is it asked again: for one fewer, where a cursor means that none before was the end, or by a count for the last one, which shows that nothing after it is the end too. */
const CUTS = new Set([10, 20, 25, 50, 100, 200, PAGE, 500, 1000]);
/** For all of one read; someone may be waiting for their free times. */
const READ_MS = 60_000;
/** Series whose UID has to be asked for by itself. */
const MASTERS_MAX = 100;

type Json = Record<string, unknown>;
const obj = (value: unknown): Json => (value && typeof value === "object" ? value as Json : {});
const text = (value: unknown, most = 500) => (typeof value === "string" ? value.trim().slice(0, most) : "");

/** Which calendar of an account is read: `calendar` is chosen once, so a new default there never looks like meetings that are gone. */
export type HostedCalendar = { account: string; calendar: string };
export class HostedCalendarError extends Error {
  readonly problem: SignInProblem;
  constructor(problem: SignInProblem) {
    super(`Calendar: ${problem}`);
    this.problem = problem;
  }
}

/** Google's or Microsoft's refusal, as Unipile passes it on (developer.unipile.com/reference/calendarscontroller_listcalendareventsbycalendar). */
export function hostedProblemOf({ status, type }: Pick<UnipileError, "status" | "type">): SignInProblem {
  const what = (type ?? "").replace(/^errors\//, "");
  if (/^insufficient_|^resource_access_restricted$/.test(what)) return "blocked";
  if (/^(disconnected_|expired_|invalid_credentials$|missing_credentials$|checkpoint)/.test(what)) return "signin";
  // The account is gone, or Canon's own key or plan doesn't cover calendars.
  if (status === 404) return "signin";
  return status === 401 || status === 403 || status === 501 ? "api_off" : "unreachable";
}

/** What an account that isn't well means (developer.unipile.com/docs/account-lifecycle). `CREDENTIALS` also stands for a box that wasn't ticked. */
export const hostedStatusProblem = (status: string): SignInProblem | null => ({ OK: null, CREDENTIALS: "signin", PERMISSIONS: "blocked" } as const)[status.toUpperCase() as "OK"] ?? (status.toUpperCase() === "OK" ? null : "unreachable");

/** A day, as the UTC midnight ics.ts gives one, or an instant: with its own offset, or by the clock of the zone beside it. */
export function hostedTime(value: unknown): number {
  const { date, date_time, time_zone } = obj(value), day = text(date), at = text(date_time), zone = text(time_zone, 80);
  if (day) return /^\d{4}-\d{2}-\d{2}$/.test(day) ? Date.parse(`${day}T00:00:00Z`) : NaN;
  if (/(Z|[+-]\d{2}:?\d{2})$/i.test(at)) return Date.parse(at);
  const wall = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?)(\.\d+)?$/.exec(at)?.[1], shown = wall ? Date.parse(`${wall}Z`) : NaN;
  return Number.isFinite(shown) && zone && validTimezone(zone) ? wallIn(zone, shown) : NaN;
}

/** The day an all-day event's time stands for: the one its own clock shows, however far that is from UTC. */
function hostedDay(value: unknown): number {
  const { date, date_time, time_zone } = obj(value), at = hostedTime(value), given = text(date_time), zone = text(time_zone, 80);
  if (text(date) || !Number.isFinite(at)) return at;
  const wall = !/(Z|[+-]00:?00)$/i.test(given) ? Date.parse(`${given.slice(0, 16)}Z`) : zone && validTimezone(zone) ? wallOf(zone, at) : at;
  return Math.round(wall / DAY) * DAY;
}

const ANSWER: Record<string, CalendarAttendee["response"]> = { yes: "accepted", no: "declined", maybe: "tentative" };

/** The first time of a changed occurrence of Google's, which its id ends with: `<series>_20270105T150000Z`. Null where the id doesn't say. */
function firstTime(id: string, master: string): number | null {
  const [, y, m, d, time] = (master && id.startsWith(`${master}_`) && /^(\d{4})(\d\d)(\d\d)(T\d{6}Z)?$/.exec(id.slice(master.length + 1))) || [];
  const at = y ? Date.parse(`${y}-${m}-${d}T${time ? `${time.slice(1, 3)}:${time.slice(3, 5)}:${time.slice(5, 7)}` : "00:00:00"}Z`) : NaN;
  return Number.isFinite(at) ? at : null;
}

/** The series of an occurrence whose own UID doesn't tell which it is: ask its first event (`masterUid`). Google's occurrences all have the series' UID. */
export function hostedMasterOf(value: unknown, provider: "google" | "microsoft"): string | null {
  const item = obj(value), master = text(item.master_event_id, 2000);
  return provider === "microsoft" && master && !seriesUid(text(item.ical_uid, UID_MAX)) ? master : null;
}

/** One event as Unipile gives it, or null for one that says nothing: called off, with no time left. `me`: whose calendar it is. `masterUid`: its series' UID where `hostedMasterOf` asked, empty when that has none. */
export function hostedEvent(value: unknown, me: string, provider: "google" | "microsoft", masterUid?: string): Mapped | null {
  const item = obj(value), given = text(item.ical_uid, UID_MAX + 1), cancelled = item.is_cancelled === true;
  const id = text(item.id, 2000), master = text(item.master_event_id, 2000);
  const known = provider === "microsoft" ? seriesUid(given) : null, repeats = Boolean(master);
  // Unipile may leave the UID out. Google's is the event's own id; for the others that id stands in for it.
  const own = provider === "google" ? `${master || id}@google.com` : master || id;
  const icalUid = known?.uid ?? (repeats && provider === "microsoft" ? masterUid === undefined ? "" : (seriesUid(masterUid)?.uid ?? masterUid) || own : given || (id && own));
  let startAt = hostedTime(item.start), endAt: number | null = hostedTime(item.end);
  if (cancelled && !Number.isFinite(startAt)) return null;
  // An occurrence of a series nobody can name could be any meeting's.
  if (!icalUid || icalUid.length > UID_MAX) return { unreadable: null };
  const allDay = item.is_all_day === true || Boolean(text(obj(item.start).date));
  if (allDay) { startAt = hostedDay(item.start); endAt = hostedDay(item.end); }
  // Until when an event without an end keeps them busy can't be told. One called off needs none.
  if (cancelled && !Number.isFinite(endAt)) endAt = null;
  if (!Number.isFinite(startAt) || (endAt !== null && !Number.isFinite(endAt))) return { unreadable: icalUid };
  // A series that came as one event: its other times are missing.
  if (!repeats && Array.isArray(item.recurrence) && item.recurrence.length) return { unreadable: icalUid };
  const guests = guestList(), organizer = obj(item.organizer), location = text(item.location);
  const invited = (Array.isArray(item.attendees) ? item.attendees.map(obj) : []).filter((a) => a.is_resource !== true && a.type !== "resource");
  const isMe = (a: Json) => text(a.email).toLowerCase() === me;
  // The member first: their own answer counts however many are invited.
  for (const a of [...invited.filter(isMe), ...invited.filter((a) => !isMe(a))]) guests.invite([a.email], a.display_name, a.is_organizer === true ? "accepted" : ANSWER[text(a.response_status)] ?? "pending");
  guests.invite([organizer.email], organizer.display_name, "accepted");
  const visibility = text(item.visibility), transparency = text(item.transparency);
  return {
    icalUid, instanceStart: (repeats ? firstTime(id, master) : null) ?? startAt, startAt, endAt, single: !repeats && !known?.dated, title: text(item.title), allDay, cancelled,
    // One Unipile may add later is treated as private.
    visibility: !visibility || visibility === "public" || visibility === "default" ? "default" : "private",
    eventType: text(item.event_type) || "default", free: transparency === "transparent", attendees: guests.people(), ...(location ? { location } : {}),
  };
}

type Client = Pick<UnipileClient, "getCalendarAccount" | "listCalendars" | "listCalendarEvents" | "getCalendarEvent">;
export type HostedOpened = { read: CalendarRead; address: string | null; hosted: HostedCalendar };

/** The one calendar Canon reads: the person's own main one. */
function mainOf(calendars: readonly unknown[]): string | null {
  const own = calendars.map(obj).filter((c) => c.is_owned_by_user !== false && text(c.id, 2000));
  const main = own.find((c) => c.is_primary === true) ?? own.find((c) => c.is_default === true) ?? (own.length === 1 ? own[0] : undefined);
  return main ? text(main.id, 2000) : null;
}

/** Every event of the calendar in those days, or what came of them (`complete` false). */
async function eventsIn(client: Client, { account, calendar }: HostedCalendar, days: { from: number; to: number }, until: number): Promise<{ items: unknown[]; complete: boolean }> {
  const items: unknown[] = [], seen = new Set<string>();
  let next: { cursor: string } | { offset: number } | null = null, byCursor = false;
  const list = (more: { limit: number; cursor?: string; offset?: number }) => client.listCalendarEvents(account, calendar, { from: days.from, to: days.to, ...more });
  const idOf = (item: unknown) => text(obj(item).id, 2000);
  /** `counted`: it took an offset, and gave nothing there. */
  const ended = async (counted = false) => ({ items, complete: !CUTS.has(items.length)
    || (counted && idOf(items.at(-1)) !== "" && idOf((await list({ limit: PAGE, offset: items.length - 1 })).items[0]) === idOf(items.at(-1)))
    || Boolean((await list({ limit: items.length - 1 })).cursor) });
  for (let page = 0; page < PAGES && Date.now() < until; page++) {
    let got: { items: unknown[]; cursor: string | null };
    try {
      got = await list({ limit: PAGE, ...(next ?? {}) });
    } catch (cause) {
      // A calendar that isn't paged by a count gives a cursor when there is more, and it gave none.
      if (next && "offset" in next && cause instanceof UnipileError && [400, 422, 501].includes(cause.status)) return ended();
      throw cause;
    }
    const fresh = got.items.filter((item) => { const id = idOf(item); if (id && seen.has(id)) return false; seen.add(id); return true; });
    items.push(...fresh);
    if (got.cursor) { if (!fresh.length) return { items, complete: false }; byCursor = true; next = { cursor: got.cursor }; continue; }
    // Unipile pages some calendars by a cursor and some by a count, and doesn't say which.
    if (byCursor || (!got.items.length && !items.length)) return { items, complete: true };
    if (!got.items.length) return ended(true);
    // The same ones again: it doesn't count.
    if (!fresh.length) return ended();
    next = { offset: items.length };
  }
  return { items, complete: false };
}

/**
 * The calendar of `account` over `days`. `calendar`: the one chosen when it was connected; null: choose. `known`: whose it
 * is, when Canon knows; `fallback`: who the member is in Canon otherwise. Throws a HostedCalendarError.
 */
export async function readHosted(client: Client, provider: "google" | "microsoft", { account, calendar }: { account: string; calendar: string | null }, days: Days, known: string | null, fallback: string, given?: UnipileCalendarAccount): Promise<HostedOpened> {
  const until = Date.now() + READ_MS;
  try {
    const now = given ?? await client.getCalendarAccount(account);
    if (!now || now.provider !== provider) throw new HostedCalendarError("signin");
    // What a disconnected account still returns may be old.
    const wrong = hostedStatusProblem(now.status);
    if (wrong) throw new HostedCalendarError(wrong);
    const hosted = { account, calendar: calendar ?? mainOf(await client.listCalendars(account)) ?? "" };
    if (!hosted.calendar) throw new HostedCalendarError("no_calendar");
    const { items, complete } = await eventsIn(client, hosted, { from: days.from - AROUND, to: days.far + AROUND }, until);
    const masters = new Map<string, string>();
    for (const id of [...new Set(items.flatMap((item) => hostedMasterOf(item, provider) ?? []))].slice(0, MASTERS_MAX)) {
      if (Date.now() >= until) break;
      masters.set(id, text(obj(await client.getCalendarEvent(account, hosted.calendar, id)).ical_uid, UID_MAX));
    }
    // Google names a person's main calendar after their address.
    const address = known ?? now.address ?? (validAddress(hosted.calendar) ? hosted.calendar.toLowerCase() : null);
    const mapped = items.flatMap((item) => hostedEvent(item, address ?? fallback, provider, masters.get(hostedMasterOf(item, provider) ?? "")) ?? [])
      .filter((e) => "unreadable" in e || (e.startAt < days.far && Math.max(e.endAt ?? 0, e.startAt + 1) > days.from));
    // One that has events only has none in these days.
    const any = items.length > 0 || (await client.listCalendarEvents(account, hosted.calendar, { limit: 1 })).items.length > 0;
    return { address, hosted, read: calendarOf(mapped, days, { complete, any }) };
  } catch (cause) {
    if (cause instanceof UnipileError) throw new HostedCalendarError(hostedProblemOf(cause));
    throw cause;
  }
}
