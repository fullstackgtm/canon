/**
 * What a buyer's calendar holds of a meeting planned in Canon, and what they should be told next
 * (docs/calendar-meetings.md, "The invitation"). It is worked out from the emails that went (`emailSends.invitation`)
 * and the meeting as it is now, so a meeting changed anywhere, or left half told, still shows what is due.
 * Pure: no database access, no Node-only imports.
 */
import { v, type Infer } from "convex/values";

/** The meeting as one email told it. `body` is the email's text, kept only until its end is known. */
export const invitationV = v.object({
  meetingId: v.string(), method: v.union(v.literal("REQUEST"), v.literal("CANCEL")), sequence: v.number(),
  title: v.string(), startAt: v.number(), endAt: v.number(), location: v.optional(v.string()),
  /** They accepted it, by their calendar's own email. */
  accepted: v.optional(v.boolean()), body: v.optional(v.string()),
});
export type Invitation = Infer<typeof invitationV>;

export type SentInvitation = {
  sendId: string; contactId: string; to: string; userId: string; from: string; subject: string; at: number;
  state: "sending" | "sent" | "unknown"; invitation: Invitation;
};
export type InvitedMeeting = { version: number; title: string; startAt: number; endAt: number; location: string | null; /** Still on, called off, or `null`: over with, and nobody needs to be told. */ on: boolean | null };
export type Due = { kind: "invite" | "update" | "cancel"; to: string; contactId: string; sequence: number; /** What they were told last, also that it was off: only that mailbox can change their event. */ last: SentInvitation | null };

/** Who the meeting is with now: a person at an address, nobody any more, or someone Canon can't say, which tells nobody anything. */
export type Guest = { contactId: string; email: string } | "nobody" | "unknown";
/** From the person the meeting names and their record as read. `elsewhere`: it was made in a calendar, which invites to it itself. */
export function guestOf(contactId: string | null, person: { id: string; email: string | null } | undefined, elsewhere: boolean): Guest {
  if (elsewhere) return "unknown";
  if (!contactId) return "nobody";
  return person?.email ? { contactId: person.id, email: person.email } : "unknown";
}

const same = (a: Invitation, m: InvitedMeeting) => a.title === m.title && a.startAt === m.startAt && a.endAt === m.endAt && (a.location ?? null) === m.location;

/**
 * `held`: who has it in their calendar as far as Canon knows, by address. `off`: who was told it is canceled. `unsettled`: an email about it that may or
 * may not have gone, and until someone says so nothing else is due. Everything after the first email to an address
 * carries a higher SEQUENCE than the last, which is what makes a calendar change the event it has.
 * A cancellation takes a fact: the meeting was called off, or it is with somebody else or nobody now. Not knowing who it
 * is with (hidden, archived, no address) is none.
 */
export function invitationDue(meeting: InvitedMeeting, guest: Guest, sent: readonly SentInvitation[], now: number): { held: SentInvitation[]; off: SentInvitation[]; unsettled: SentInvitation | null; due: Due[] } {
  const latest = new Map<string, SentInvitation>();
  for (const s of sent) if (s.state === "sent" && s.invitation.sequence > (latest.get(s.to)?.invitation.sequence ?? -1)) latest.set(s.to, s);
  const held = [...latest.values()].filter((s) => s.invitation.method === "REQUEST");
  const off = [...latest.values()].filter((s) => s.invitation.method === "CANCEL");
  const unsettled = sent.find((s) => s.state !== "sent") ?? null;
  if (unsettled || meeting.on === null) return { held, off, unsettled, due: [] };
  const next = (last: SentInvitation | undefined) => Math.max(meeting.version, last ? last.invitation.sequence + 1 : 0);
  const known = typeof guest === "string" ? null : guest, to = known?.email.trim().toLowerCase();
  const due: Due[] = held.filter((s) => (!meeting.on || (guest !== "unknown" && s.to !== to)) && s.invitation.endAt > now)
    .map((s) => ({ kind: "cancel", to: s.to, contactId: s.contactId, sequence: next(s), last: s }));
  if (meeting.on && meeting.startAt > now && known && to) {
    const has = held.find((s) => s.to === to);
    if (!has || !same(has.invitation, meeting)) due.push({ kind: has ? "update" : "invite", to, contactId: known.contactId, sequence: next(latest.get(to)), last: latest.get(to) ?? null });
  }
  return { held, off, unsettled: null, due };
}

/** The email a person reads around the calendar part. It says everything by itself, for a mail program that shows no invitation. */
export function invitationText(kind: Due["kind"], meeting: { title: string; location: string | null }, when: string): { subject: string; body: string } {
  const title = meeting.title.replace(/\s+/g, " ").trim().slice(0, 150);
  const facts = [`When: ${when}`, ...(meeting.location ? [`Where: ${meeting.location}`] : [])].join("\n");
  switch (kind) {
    case "invite": return { subject: `Invitation: ${title}`, body: `Here is the invitation to our meeting, ${title}.\n\n${facts}\n\nAccept the calendar invitation in this email to put it in your calendar. If the time doesn't work, just reply.` };
    case "update": return { subject: `Updated invitation: ${title}`, body: `Our meeting, ${title}, has changed. This is how it stands now:\n\n${facts}\n\nThe calendar invitation in this email changes the event you have. If this doesn't work, just reply.` };
    case "cancel": return { subject: `Canceled: ${title}`, body: `Our meeting, ${title}, is canceled.\n\nIt was planned for ${when}.\n\nThe cancellation in this email takes it out of your calendar.` };
  }
}

/** The subject of the email a calendar sends when its owner accepts. */
const ACCEPTED = /^\s*accepted:\s*(.+)$/i;
const plain = (text: string) => text.replace(/\s+/g, " ").trim().toLowerCase();
/** Whether this subject accepts that invitation: Outlook answers under the email's subject, Google under the event's title and its time. */
export function accepts(subject: string, invited: { subject: string; title: string }): boolean {
  const said = ACCEPTED.exec(subject)?.[1];
  return said !== undefined && [invited.subject, invited.title].map(plain).some((t) => t !== "" && (plain(said) === t || plain(said).startsWith(`${t} @ `)));
}
/** Whether such an email says nothing besides: no words, or one line of the calendar's own. Anything more may be the buyer's, and waits for an answer. */
export const saysOnlyAccepted = (body: string) => /^([^\n]{1,120} has accepted this (invitation|event)\.?)?$/i.test(body.trim());
