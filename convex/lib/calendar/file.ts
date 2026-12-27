/**
 * A planned meeting as calendars take it: the file a person downloads, the invitation Canon sends from their mailbox
 * (convex/meetingInvitations.ts), and the links that open it in Google Calendar and Outlook. Pure: no Node-only imports.
 */
import { plannedUid } from "./uid.ts";

/** A planned meeting as a calendar needs it. Nothing private goes in: whoever it is for reads all of it. */
export type CalendarMeeting = {
  id: string;
  /** Its SEQUENCE: the record's version, or a higher one, so a calendar takes a moved meeting's file for the newer one. */
  version: number;
  title: string; startAt: number; endAt: number; location: string | null;
  guest: { name: string; email: string } | null;
  /** Only in the member's own copy. */
  description?: string;
};
/** Who a calendar takes changes from. `sentBy`: the mailbox that writes for them. */
export type Organizer = { name: string; email: string; sentBy?: string };

const stamp = (at: number) => new Date(at).toISOString().replace(/[-:]|\.\d{3}/g, "");
/** Text as RFC 5545 writes it. A line break left as it is would start a property of its own. */
const escaped = (text: string) => text.replace(/[\\;,]/g, "\\$&").replace(/\r\n|[\r\n]/g, "\\n").replace(/[\u0000-\u001f\u007f]/g, " ");
/** A parameter's quoted value, which can hold neither quotes nor control characters. */
const quoted = (text: string) => `"${text.replace(/["\u0000-\u001f\u007f]/g, " ").trim()}"`;
const address = (email: string) => email.replace(/[\s\u0000-\u001f\u007f]/g, "");

/** A line of at most 75 bytes, continued on the next. */
function folded(line: string): string {
  const bytes = new TextEncoder();
  let out = "", room = 75;
  for (const char of line) {
    const size = bytes.encode(char).length;
    if (size > room) { out += "\r\n "; room = 74; }
    out += char;
    room -= size;
  }
  return out;
}

/** What an emailed calendar message does (RFC 5546): invite or bring up to date, or call off. */
export type CalendarMethod = "REQUEST" | "CANCEL";

/**
 * The meeting as a calendar file, in UTC so every calendar shows its own time. With a `method` it is the calendar part
 * of an email: a REQUEST needs a guest, and the organizer is the mailbox that sends it.
 */
export function calendarFile(m: CalendarMeeting, organizer: Organizer, now: number, method?: CalendarMethod): string {
  return [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Canon//Meetings//EN", "CALSCALE:GREGORIAN", ...(method ? [`METHOD:${method}`] : []),
    "BEGIN:VEVENT", `UID:${plannedUid(m.id)}`, `SEQUENCE:${m.version}`, `DTSTAMP:${stamp(now)}`,
    `DTSTART:${stamp(m.startAt)}`, `DTEND:${stamp(m.endAt)}`, `SUMMARY:${escaped(m.title)}`,
    ...(m.location ? [`LOCATION:${escaped(m.location)}`] : []),
    ...(m.description ? [`DESCRIPTION:${escaped(m.description)}`] : []),
    ...(method ? [`STATUS:${method === "CANCEL" ? "CANCELLED" : "CONFIRMED"}`] : []),
    ...(m.guest ? [
      `ORGANIZER;CN=${quoted(organizer.name)}${organizer.sentBy ? `;SENT-BY=${quoted(`mailto:${address(organizer.sentBy)}`)}` : ""}:mailto:${address(organizer.email)}`,
      `ATTENDEE;CN=${quoted(m.guest.name)};ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${address(m.guest.email)}`,
    ] : []),
    "END:VEVENT", "END:VCALENDAR", "",
  ].map(folded).join("\r\n");
}

/** Google Calendar's new event, filled in. It is saved, and the guest asked, only when the person does so there. */
export function googleCalendarUrl(m: CalendarMeeting): string {
  return `https://calendar.google.com/calendar/render?${new URLSearchParams({
    action: "TEMPLATE", text: m.title, dates: `${stamp(m.startAt)}/${stamp(m.endAt)}`,
    ...(m.location ? { location: m.location } : {}), ...(m.guest ? { add: address(m.guest.email) } : {}),
  })}`;
}

/** The same in Outlook on the web, for a work account. */
export function outlookCalendarUrl(m: CalendarMeeting): string {
  return `https://outlook.office.com/calendar/0/deeplink/compose?${new URLSearchParams({
    path: "/calendar/action/compose", rru: "addevent", subject: m.title, startdt: new Date(m.startAt).toISOString(), enddt: new Date(m.endAt).toISOString(),
    ...(m.location ? { location: m.location } : {}), ...(m.guest ? { to: address(m.guest.email) } : {}),
  }).toString().replace(/\+/g, "%20")}`;
}
