/**
 * What a member's own calendar holds of a meeting planned in Canon, and what it should be sent next
 * (docs/calendar-meetings.md, "In the member's own calendar"). It is worked out from what it was sent and the meeting as
 * it is now, like the buyer's invitation (invitations.ts). Pure: no database access, no Node-only imports.
 */
import { v, type Infer } from "convex/values";

/** One thing the calendar was sent, or did itself (then without an `email`). It names no title: `digest` only tells whether the words changed. */
export const copyEntryV = v.object({
  method: v.union(v.literal("REQUEST"), v.literal("CANCEL")), sequence: v.number(), startAt: v.number(), endAt: v.number(), digest: v.string(),
  at: v.number(), email: v.optional(v.id("outboundMessages")), to: v.optional(v.string()),
});
export type CopyEntry = Infer<typeof copyEntryV>;
/** `failed`: it surely never arrived. */
export type SentEntry = CopyEntry & { state: "sending" | "sent" | "unsure" | "failed" };

/** Entries kept: what a calendar can still show is one of the latest. */
export const TOLD_MAX = 20;
/** How long a calendar can go on showing what Canon sent before: Google and Outlook take hours to bring a private link up to date. */
export const ECHO_MS = 2 * 86_400_000;

/** What became of the email an entry went with. One that is gone went long ago. */
export const sentState = (state: string | undefined): SentEntry["state"] =>
  state === "queued" || state === "held" || state === "sending" || state === "awaiting_approval" ? "sending"
    : state === "unknown" ? "unsure" : state === undefined || state === "sent" ? "sent" : "failed";

/** The meeting for one member. `on`: it stands, was called off, or is over with (null). `theirs`: it is that member's now. */
export type CopiedMeeting = { version: number; startAt: number; endAt: number; digest: string; on: boolean | null; theirs: boolean };
export type CopyDue = Omit<CopyEntry, "at" | "email" | "to">;

/** What this member's calendar should be sent now, or null. `again`: they asked, so it goes also when nothing changed. */
export function copyDue(meeting: CopiedMeeting, told: readonly SentEntry[], now: number, again = false): CopyDue | null {
  const has = told.filter((e) => e.state !== "failed").at(-1);
  const sequence = Math.max(meeting.version, (told.at(-1)?.sequence ?? -1) + 1);
  if (has?.method === "REQUEST" && (meeting.on === false || !meeting.theirs)) return has.endAt > now ? { method: "CANCEL", sequence, startAt: has.startAt, endAt: has.endAt, digest: has.digest } : null;
  if (!meeting.on || !meeting.theirs || meeting.startAt <= now) return null;
  const { startAt, endAt, digest } = meeting;
  if (!again && has?.method === "REQUEST" && has.startAt === startAt && has.endAt === endAt && has.digest === digest) return null;
  return { method: "REQUEST", sequence, startAt, endAt, digest };
}

/**
 * Whether what a calendar shows (`startAt` null: it called the event off, or has it no more) is how it was at some moment
 * of the last days, sent by Canon or set there. Then it moves nothing: a private link can show the new time and then an old
 * copy again, and that looks the same as a member who takes a change back.
 */
export function isOldWord(told: readonly CopyEntry[], startAt: number | null, now: number): boolean {
  const last = told.at(-1);
  return last !== undefined && now - last.at <= ECHO_MS && told.some((e) => (startAt === null ? e.method === "CANCEL" : e.method === "REQUEST" && e.startAt === startAt));
}

/** The first web address in a meeting's place: the link to join. */
export const joinLink = (location: string | null | undefined): string | null => /https?:\/\/[^\s<>"]+[^\s<>".,;:!?)\]]/i.exec(location ?? "")?.[0] ?? null;

/** The title of a meeting a stranger booked, always: its own can hold what the stranger typed. */
export const BOOKED_TITLE = "Meeting booked from your link";

const CAUSE = "own-calendar:";
export const copyCause = (copyId: string, sequence: number) => `${CAUSE}${copyId}:${sequence}`;
/** Which entry this email of the outbox brings, if it is one of these. */
export function copyRef(cause: string): { copyId: string; sequence: number } | null {
  if (!cause.startsWith(CAUSE)) return null;
  const [copyId, sequence] = cause.slice(CAUSE.length).split(":");
  return { copyId, sequence: Number(sequence) };
}

/** The address inside a From header, which may carry a name. */
export const addressIn = (from: string) => (/<([^<>]+)>/.exec(from)?.[1] ?? from).trim();
/** Another address of the same mailbox. A calendar doesn't take an invitation whose organizer is its reader. */
export const besides = (address: string) => { const at = address.lastIndexOf("@"); return `${address.slice(0, at).split("+")[0]}+canon${address.slice(at)}`; };
