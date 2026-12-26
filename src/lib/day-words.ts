import { localDay } from "./my-tasks.ts";

/** "Dec 13", with the year when it is not this one. */
export function dayOf(day: string): string {
  const date = new Date(`${day.slice(0, 10)}T00:00:00`);
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric", ...(date.getFullYear() === new Date().getFullYear() ? {} : { year: "numeric" }) });
}

/** Whole calendar days from `from` to `to` (YYYY-MM-DD). */
export const daysFrom = (from: string, to: string) => Math.round((Date.parse(`${to.slice(0, 10)}T00:00:00Z`) - Date.parse(`${from.slice(0, 10)}T00:00:00Z`)) / 86_400_000);

/** "today", "yesterday" or "24 days ago", by calendar day. */
export const ago = (at: number, today: string) => agoDay(localDay(new Date(at)), today);
export function agoDay(day: string, today: string): string {
  const days = daysFrom(day, today);
  return days <= 0 ? "today" : days === 1 ? "yesterday" : `${days} days ago`;
}
