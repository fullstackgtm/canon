import { localDay } from "./my-tasks.ts";

const onCalendar = (year: number, month: number, day: number): Date | undefined => {
  const date = new Date(year, month - 1, day);
  return date.getMonth() === month - 1 && date.getDate() === day ? date : undefined;
};

/** `YYYY-MM-DD` as that day at midnight here; nothing for a day no calendar has, or a year before 1000. */
export function toDate(day: string | null | undefined): Date | undefined {
  const [, y, m, d] = day?.match(/^([1-9]\d{3})-(\d\d?)-(\d\d?)$/) ?? [];
  return y ? onCalendar(+y, +m, +d) : undefined;
}

/** `YYYY-MM-DD` as a date box shows it: MM/DD/YYYY. Text that isn't a day stays as it is. */
export function shownDay(day: string): string {
  const date = toDate(day);
  if (!date) return day;
  const [y, m, d] = localDay(date).split("-");
  return `${m}/${d}/${y}`;
}

/** What someone typed as `YYYY-MM-DD`: 12/31/2025, 12-31-2025, 1/1/25, 12312025, 1312025, 123125 or 2025-12-31. Two-digit years from 50 up are 19xx. */
export function typedDay(text: string): string | null {
  const typed = text.trim();
  const [, m, d, y] = typed.match(/^(\d\d?)\/(\d\d?)\/(\d{4}|\d\d)$/) ?? typed.match(/^(\d\d?)-(\d\d?)-(\d{4}|\d\d)$/) ?? typed.match(/^(?=\d{6,8}$)(\d\d?)(\d\d)(\d{4}|\d\d)$/) ?? [];
  const year = y?.length === 2 ? +y + (+y >= 50 ? 1900 : 2000) : +y;
  const date = y ? year >= 1000 ? onCalendar(year, +m, +d) : undefined : toDate(typed);
  return date ? localDay(date) : null;
}
