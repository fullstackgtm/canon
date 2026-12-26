/**
 * Who is on a calendar event, the same whether a private link says it (ics.ts) or Google or Microsoft does
 * (providers.ts). Pure: no database access, no Node-only imports.
 */
import { ATTENDEES_MAX, type CalendarAttendee } from "./events.ts";

const EMAIL = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/;
/** Rooms, equipment and groups are invited like people. */
const NOT_A_PERSON = /(^unknownorganizer@|@(resource|group)\.)calendar\.google\.com$/;

/** Collect an event's people, each once: the first that is an address in `emails`. One more than the most a meeting has says that it is too many. */
export function guestList() {
  const people = new Map<string, CalendarAttendee>();
  return {
    invite(emails: readonly unknown[], name: unknown, response: CalendarAttendee["response"]): void {
      const email = emails.map((e) => String(e ?? "").trim().toLowerCase()).find((e) => EMAIL.test(e) && e.length <= 254);
      if (!email || NOT_A_PERSON.test(email) || people.has(email) || people.size > ATTENDEES_MAX) return;
      const called = String(name ?? "").trim().slice(0, 200);
      people.set(email, { email, ...(called && !called.includes("@") ? { name: called } : {}), response });
    },
    people: () => [...people.values()],
  };
}
