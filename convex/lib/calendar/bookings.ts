/**
 * What a booking link offers and what a visitor may send it (docs/calendar-meetings.md, "The booking link"). Pure: no
 * database access, no Node-only imports.
 */
import { inboundMatchInput } from "../../../modules/kernel/inboundMatchInput.ts";
import { validTimezone, wallIn, localTime } from "../timeZone.ts";
import type { Busy, Hours } from "./free.ts";
import { OFFER_MINUTES } from "./offers.ts";

export const PUBLIC_ID = /^[A-Za-z0-9_-]{22}$/;
/** Meetings one link takes for a day of the member's, so that nobody can fill their week. */
export const PER_DAY_MAX = 5;
const DAY = 86_400_000;
export const LOCATION_MAX = 500, NOTE_MAX = 1000;

export type LinkSettings = Hours & { minutes: number; zone: string; location?: string };
/** Why a link can't offer these hours, or null. */
export function hoursProblem({ minutes, zone, days, opensAt, closesAt }: LinkSettings): string | null {
  if (!OFFER_MINUTES.includes(minutes)) return `A meeting lasts ${OFFER_MINUTES.join(", ")} minutes.`;
  if (!validTimezone(zone)) return "That time zone isn't one Canon knows.";
  if (!days.length) return "Choose at least one day.";
  if (new Set(days).size !== days.length || days.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) return "A day is 0 (Sunday) to 6 (Saturday), each once.";
  if (![opensAt, closesAt].every((m) => Number.isInteger(m) && m >= 0 && m <= 1440 && m % 30 === 0)) return "Hours begin and end on the hour or half past.";
  if (closesAt - opensAt < minutes) return "The hours are shorter than one meeting.";
  return null;
}

/** The days that have as many meetings as a link takes, whole. */
export function fullDays(booked: readonly Busy[], zone: string): Busy[] {
  const days = new Map<string, number>();
  for (const { from } of booked) { const { date } = localTime(from, zone); days.set(date, (days.get(date) ?? 0) + 1); }
  return [...days].filter(([, count]) => count >= PER_DAY_MAX).map(([date]) => {
    const start = Date.parse(`${date}T00:00:00Z`);
    return { from: wallIn(zone, start), to: wallIn(zone, start + DAY) };
  });
}

export type Visitor = { name: string; email: string; company: string; note: string; zone: string };
/** One line of what someone typed. Control and formatting characters could hide or turn round what stands next to them. */
const line = (text: string) => text.replace(/[\s\p{Cc}\p{Cf}]+/gu, " ").trim();
/** What the visitor gave, cleaned, or what is wrong with it in words for them. */
export function visitorOf(raw: Visitor): Visitor | { problem: string } {
  const name = line(raw.name), company = line(raw.company);
  if (!name) return { problem: "Enter your name." };
  if (name.length > 100) return { problem: "That name is too long." };
  if (company.length > 120) return { problem: "That company name is too long." };
  const note = raw.note.replace(/[^\S\n]+/g, " ").replace(/(?!\n)[\p{Cc}\p{Cf}]+/gu, "").replace(/\n{3,}/g, "\n\n").trim();
  if (note.length > NOTE_MAX) return { problem: `Keep the note under ${NOTE_MAX} characters.` };
  let email: string;
  try { email = inboundMatchInput({ email: line(raw.email) }).email; } catch { return { problem: "Enter a valid email address." }; }
  return { name, email, company, note, zone: raw.zone.length < 100 && validTimezone(raw.zone) ? raw.zone : "" };
}

/** What the member reads on the meeting: all the visitor said, in case they can't be put on it. */
export const bookingNotes = ({ name, email, company, note, zone }: Visitor) => [
  `Booked from your link by ${name}${company ? `, ${company}` : ""} (${email}).${zone ? ` Their time zone: ${zone.replace(/_/g, " ")}.` : ""}`,
  ...(note ? [`They wrote: ${note}`] : []),
].join("\n");
