/**
 * When a person is free, from their own calendar (docs/calendar-meetings.md, "Offering times"). It says only the times;
 * what fills the others never leaves it. Pure: no database access, no Node-only imports.
 */
import { DEFAULT_MINUTES } from "../meetings.ts";
import { localTime, wallIn } from "../timeZone.ts";
import type { CalendarRead } from "./ics.ts";

export type Busy = { from: number; to: number };

const MINUTE = 60_000, DAY = 86_400_000;
/** The person's working day, and the hours a buyer elsewhere can be asked for. */
const OWN_HOURS = [9, 17] as const, THEIR_HOURS = [8, 18] as const;
const STEP = 30;
/** No time sooner than this: the buyer has to read the email first. */
const NOTICE_MS = 3 * 60 * MINUTE;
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

const within = (from: number, to: number, zone: string, [open, close]: readonly [number, number]) => {
  const start = localTime(from, zone), end = localTime(to - 1, zone);
  return start.weekday > 0 && start.weekday < 6 && start.date === end.date && start.minute >= open * 60 && end.minute < close * 60;
};

/**
 * Free starts for a meeting of `minutes` in the coming days: in the person's working hours, and by day where the buyer
 * is when that is known. A few for each day, spread over it.
 */
export function freeTimes({ busy, now, minutes, zone, theirZone }: { busy: readonly Busy[]; now: number; minutes: number; zone: string; theirZone?: string }): number[] {
  const length = minutes * MINUTE;
  const first = Date.parse(`${localTime(now, zone).date}T00:00:00Z`);
  return Array.from({ length: OFFER_DAYS }, (_, day) => {
    const open: number[] = [];
    for (let minute = OWN_HOURS[0] * 60; minute + minutes <= OWN_HOURS[1] * 60; minute += STEP) {
      const from = wallIn(zone, first + day * DAY + minute * MINUTE), to = from + length;
      if (from >= now + NOTICE_MS && within(from, to, zone, OWN_HOURS) && (!theirZone || within(from, to, theirZone, THEIR_HOURS)) && !busy.some((b) => b.from < to && b.to > from)) open.push(from);
    }
    return open.length <= PER_DAY ? open : Array.from({ length: PER_DAY }, (_, i) => open[Math.round((i * (open.length - 1)) / (PER_DAY - 1))]);
  }).flat();
}
