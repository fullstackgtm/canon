/**
 * When a person is free, from their own calendar (docs/calendar-meetings.md, "Offering times"). It says only the times;
 * what fills the others never leaves it. Pure: no database access, no Node-only imports.
 */
import { DEFAULT_MINUTES } from "../meetings.ts";
import { localTime, wallIn } from "../timeZone.ts";
import type { CalendarRead } from "./ics.ts";

export type Busy = { from: number; to: number };

const MINUTE = 60_000, DAY = 86_400_000;
/** Hours of a week: weekdays (0 is Sunday), from one minute of the day to another. */
export type Hours = { days: readonly number[]; opensAt: number; closesAt: number };
export const WEEKDAYS: readonly number[] = [1, 2, 3, 4, 5];
/** The person's working day, and the hours a buyer elsewhere can be asked for. */
export const OWN_HOURS: Hours = { days: WEEKDAYS, opensAt: 9 * 60, closesAt: 17 * 60 };
const THEIR_HOURS: Hours = { days: WEEKDAYS, opensAt: 8 * 60, closesAt: 18 * 60 };
const STEP = 30;
/** No time sooner than this: the buyer has to read the email first. */
export const NOTICE_MS = 3 * 60 * MINUTE;
export const OFFER_DAYS = 14;
/** Times offered for one day, spread over it. */
const PER_DAY = 4;

/** Google saves an all-day event as free unless its owner says otherwise, also the ones that say they are away. */
const AWAY = /\b(ooo|out of (the )?office|away|vacation|holidays?|(annual|sick|parental|maternity|paternity) leave|on leave|pto|day off|off sick|off work)\b/i;

/**
 * What keeps the calendar's owner busy, or null when that can't be known: part of it could not be read. Everything
 * counts, private, team-only and all-day too, unless its owner marked it free (and it doesn't say they are away), turned it down, or it was called off.
 */
export function busyIn(read: CalendarRead, memberEmail: string, zone: string): Busy[] | null {
  if (!read.whole || read.unreadable.length) return null;
  return read.events.flatMap((e) => {
    if (e.cancelled || (e.free && !(e.allDay && AWAY.test(e.title))) || e.attendees.some((a) => a.email.toLowerCase() === memberEmail.toLowerCase() && a.response === "declined")) return [];
    // An all-day event is a day where its owner is, not in UTC.
    if (e.allDay) return [{ from: wallIn(zone, e.startAt), to: wallIn(zone, e.endAt !== null && e.endAt > e.startAt ? e.endAt : e.startAt + DAY) }];
    return [{ from: e.startAt, to: e.endAt !== null && e.endAt > e.startAt ? e.endAt : e.startAt + DEFAULT_MINUTES * MINUTE }];
  });
}

const within = (from: number, to: number, zone: string, { days, opensAt, closesAt }: Hours) => {
  const start = localTime(from, zone), end = localTime(to - 1, zone);
  return days.includes(start.weekday) && start.date === end.date && start.minute >= opensAt && end.minute < closesAt;
};

export const overlaps = (a: Busy, b: Busy) => a.from < b.to && a.to > b.from;

type Asked = { busy: readonly Busy[]; now: number; minutes: number; zone: string };
/** Every free start for a meeting of `minutes` in the coming days, day by day: in the person's hours, and also in the buyer's where they are. */
export function openTimes({ busy, now, minutes, zone, hours, theirZone }: Asked & { hours: Hours; theirZone?: string }): number[][] {
  const length = minutes * MINUTE;
  const first = Date.parse(`${localTime(now, zone).date}T00:00:00Z`);
  return Array.from({ length: OFFER_DAYS }, (_, day) => {
    const open: number[] = [];
    for (let minute = hours.opensAt; minute + minutes <= hours.closesAt; minute += STEP) {
      const from = wallIn(zone, first + day * DAY + minute * MINUTE), to = from + length;
      if (from >= now + NOTICE_MS && within(from, to, zone, hours) && (!theirZone || within(from, to, theirZone, THEIR_HOURS)) && !busy.some((b) => overlaps(b, { from, to }))) open.push(from);
    }
    // Where the clock skips an hour, two starts of the day are the same moment.
    return [...new Set(open)];
  });
}

/** Free starts to offer in an email, in the person's working hours: a few for each day, spread over it. */
export const freeTimes = (asked: Asked & { theirZone?: string }): number[] => openTimes({ ...asked, hours: OWN_HOURS })
  .flatMap((open) => (open.length <= PER_DAY ? open : Array.from({ length: PER_DAY }, (_, i) => open[Math.round((i * (open.length - 1)) / (PER_DAY - 1))])));
