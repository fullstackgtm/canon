import { localDay } from "@/lib/my-tasks";

const clock = (at: number) => new Date(at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });

/** "Today, 2:00 PM to 2:30 PM", in the viewer's time. */
export function meetingTime(startAt: number, endAt?: number): string {
  const now = new Date();
  const day = (offset: number) => localDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset));
  const on = localDay(new Date(startAt));
  const named = on === day(0) ? "Today" : on === day(1) ? "Tomorrow" : on === day(-1) ? "Yesterday"
    : new Date(startAt).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", ...(new Date(startAt).getFullYear() === now.getFullYear() ? {} : { year: "numeric" }) });
  return `${named}, ${clock(startAt)}${endAt ? ` to ${clock(endAt)}` : ""}`;
}
