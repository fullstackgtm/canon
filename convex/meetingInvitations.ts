/**
 * Telling a buyer of a planned meeting from the member's own linked mailbox (docs/calendar-meetings.md, "The
 * invitation"): the invitation, its update when the meeting moved, and its cancellation. `look` says what is due and
 * shows exactly what would go; `send` sends that and nothing else, and only when someone presses it. The meeting is
 * read here, never taken from the client. What each buyer was told is on `emailSends` (lib/calendar/invitations.ts).
 */
import { ConvexError, v, type ObjectType } from "convex/values";
import { action, internalMutation, internalQuery, type ActionCtx, type QueryCtx } from "./_generated/server";
import { rehearseArg, trialCtx } from "./lib/rehearsal";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { rowsById } from "./associations";
import { contactNames, currentContact } from "./dealCommittee";
import { invitationsOf } from "./emailAccounts";
import { deliver } from "./emailActions";
import { hiddenFields, may } from "./lib/access";
import { calendarFile } from "./lib/calendar/file";
import { accepts, guestOf, invitationDue, invitationText, type Due, type SentInvitation } from "./lib/calendar/invitations";
import { timeLine, zoneOfNumbers } from "./lib/calendar/offers";
import { composeProblem, signed } from "./lib/email/compose";
import { mayWithholdWords, UNNAMED_MEETING } from "./lib/meetingWords";
import { meetingEnd, meetingStands } from "./lib/meetings";
import { admitThenRead } from "./lib/scopedRecordClient";
import { validTimezone } from "./lib/timeZone";
import { callerClient, clientFor, requireCaller } from "./records";

/** What the browser and Home ask of many meetings at once. */
const MEETINGS_MAX = 40;

export type InvitationStep = {
  kind: Due["kind"]; to: string; name: string; subject: string; body: string;
  /** The mailbox it goes from: for a change, the one that sent the invitation. Null with a `problem` that says why it can't go. */
  from: { accountId: Id<"emailAccounts">; address: string } | null; problem: string | null;
};
export type InvitationLook = {
  /** Whose calendar has it, as last told, and whether they accepted. */
  held: Array<{ to: string; name: string; at: number; accepted: boolean }>;
  /** Who was told it is canceled, and nothing since. */
  off: Array<{ to: string; name: string; at: number }>;
  /** An email about it whose end is not known: still going out, or never confirmed by the mailbox. */
  unsettled: { sendId: Id<"emailSends">; to: string; subject: string; at: number; sending: boolean; mine: boolean } | null;
  steps: InvitationStep[];
  /** The caller's mailboxes an invitation can go from. */
  accounts: Array<{ id: Id<"emailAccounts">; address: string }>;
  /** Where the meeting is. Null: whoever is invited won't know where to join. */
  place: string | null;
};

async function sentOf(ctx: QueryCtx, orgId: Id<"organizations">, meetingId: string): Promise<SentInvitation[]> {
  const rows = (await invitationsOf(ctx, orgId, meetingId)).flatMap((s) => (s.state === "failed" || !s.invitation ? [] : [{ ...s, state: s.state, invitation: s.invitation }]));
  const from = new Map(await Promise.all([...new Set(rows.map((s) => s.accountId))].map(async (id) => [id, (await ctx.db.get(id))?.address ?? ""] as const)));
  // A person merged since is who they are now.
  const now = new Map(await Promise.all([...new Set(rows.map((s) => s.contactId))].map(async (id) => [id, await currentContact(ctx, orgId, id) ?? id] as const)));
  return rows.map((s) => ({ sendId: s._id, contactId: now.get(s.contactId)!, to: s.to, userId: s.userId, from: from.get(s.accountId)!, subject: s.subject, at: s.at, state: s.state, invitation: { ...s.invitation, body: undefined } }));
}

/** What went about these meetings, and the caller's own mailboxes. */
export const told = internalQuery({
  args: { orgId: v.id("organizations"), userId: v.id("users"), meetingIds: v.array(v.string()) },
  handler: async (ctx, { orgId, userId, meetingIds }) => {
    const accounts: Doc<"emailAccounts">[] = await ctx.db.query("emailAccounts").withIndex("by_userId", (q) => q.eq("userId", userId)).take(50);
    const user = await ctx.db.get(userId);
    return {
      sent: await Promise.all(meetingIds.slice(0, MEETINGS_MAX).map((id) => sentOf(ctx, orgId, id))),
      accounts: accounts.filter((a) => a.orgId === orgId && a.status !== "disconnected").map((a) => ({ id: a._id, address: a.address, ok: a.status === "ok", name: a.displayName ?? null, signature: a.signature ?? null })),
      me: user?.name || user?.email || "",
    };
  },
});

const lookArgs = { meetingId: v.id("canonEntities"), /** The caller's time zone. */ zone: v.string(), /** The mailbox to invite from, of several. */ accountId: v.optional(v.id("emailAccounts")) };

const NOT_ALL_SHOWN = "Your role doesn't show all of this meeting, so you can't invite anyone to it.";

async function lookFor(ctx: ActionCtx, caller: Awaited<ReturnType<typeof requireCaller>>, { meetingId, zone, accountId }: ObjectType<typeof lookArgs>) {
  if (!validTimezone(zone)) throw new ConvexError("That time zone isn't one Canon knows.");
  const { access } = caller;
  const orgId = caller.orgId as Id<"organizations">, userId = caller.userId as Id<"users">;
  const hidden = hiddenFields(access, "meeting");
  if (!may(access, "meeting", "read") || ["title", "startAt", "endAt", "location", "outcome", "contactId"].some((f) => hidden.includes(f))) throw new ConvexError(NOT_ALL_SHOWN);
  const client = callerClient(ctx, caller);
  const now = Date.now();
  // From its own ledger: a list is still behind when the meeting was planned or moved a moment ago.
  const [{ record: row }] = await admitThenRead(client, orgId, (admitted) => ctx.runQuery(internal.objects.readStreams, { ids: [meetingId], admitted }));
  if (row?.object !== "meeting" || typeof row.values.startAt !== "number") throw new ConvexError("Meeting not found");
  const text = (x: unknown) => (typeof x === "string" && x.trim() ? x.trim() : null);
  const startAt = row.values.startAt;
  const meeting = { version: row.version, title: text(row.values.title) ?? "Meeting", startAt, endAt: meetingEnd(startAt, row.values.endAt), location: text(row.values.location), on: meetingStands(row, now) };
  const { sent: [all], accounts, me } = await ctx.runQuery(internal.meetingInvitations.told, { orgId, userId, meetingIds: [meetingId] });
  const contactId = text(row.values.contactId);
  const ids = [...new Set([...(contactId ? [contactId] : []), ...all.map((s) => s.contactId)])];
  const people = await rowsById(client, orgId, "contact", ids);
  const unseen = ids.filter((id) => !people.has(id));
  const hiddenOnes = await rowsById(clientFor(ctx), orgId, "contact", unseen);
  // Who was told, and where, is the buyer's to be seen only by those who see them. One merely hidden is not one who left the meeting.
  if (!may(access, "contact", "read") || hiddenFields(access, "contact").includes("email") || hiddenOnes.size) {
    throw new ConvexError("Your role doesn't show you everyone this meeting is or was with, so what they were told isn't shown either.");
  }
  if (row.withheld) throw new ConvexError(NOT_ALL_SHOWN);
  // Of someone archived or erased since, only whoever wrote to them hears what they were told, and can still call it off.
  const sent = all.filter((s) => people.has(s.contactId) || s.userId === userId);
  const person = people.get(contactId ?? "");
  const email = text(person?.values.email);
  const [fromCalendar] = await ctx.runQuery(internal.calendarFeeds.inCalendar, { orgId, userId, meetingIds: [meetingId] });
  // One made in their calendar is that calendar's to invite to, unless Canon already invited to it.
  const { held, off, unsettled, due } = invitationDue(meeting, guestOf(contactId, person && { id: person.id, email }, Boolean(fromCalendar) && !sent.length), sent, now);

  // An email holds what the meeting said when it went, of links it may no longer have (lib/meetingWords.ts). Whoever sent it wrote those words.
  const unread = (s: SentInvitation) => s.userId !== userId && mayWithholdWords(access);
  const toldAs = (s: SentInvitation) => ({ ...s.invitation, location: s.invitation.location ?? null, ...(unread(s) ? { title: UNNAMED_MEETING, location: null } : {}) });
  const subjectOf = (s: SentInvitation) => (unread(s) ? invitationText(s.invitation.method === "CANCEL" ? "cancel" : "invite", toldAs(s), "").subject : s.subject);
  const usable = accounts.filter((a) => a.ok);
  const nameOf = (id: string, address: string) => people.get(id)?.title || address;
  const theirs = await ctx.runQuery(internal.meetingOffers.theirZone, { contactId: contactId ?? "" });
  const steps = due.map((d) => {
    const phones = people.get(d.contactId)?.values;
    const theirZone = (d.contactId === contactId ? theirs : null) ?? zoneOfNumbers([phones?.phone, ...(Array.isArray(phones?.additionalPhones) ? phones.additionalPhones : [])].filter((p): p is string => typeof p === "string"));
    // What a cancellation calls off is the event they have, whatever the meeting says now.
    const about = d.kind === "cancel" ? toldAs(d.last!) : meeting;
    const account = d.last ? usable.find((a) => a.address === d.last!.from) : usable.find((a) => a.id === accountId) ?? (accountId ? undefined : usable[0]);
    const when = timeLine(about.startAt, Math.round((about.endAt - about.startAt) / 60_000), zone, theirZone ?? undefined);
    const mail = invitationText(d.kind, about, when);
    const problem = !may(access, "meeting", "edit") ? "Your role can't change meetings, so it can't invite to them."
      : d.last && d.last.userId !== userId ? "A teammate invited them. Only they can send a change, from the same mailbox."
        : !account ? (d.last ? `The invitation went from ${d.last.from}. Link that mailbox again to send this from it: a calendar takes a change only from whoever invited.` : null) : null;
    const step: InvitationStep = { kind: d.kind, to: d.to, name: nameOf(d.contactId, d.to), subject: mail.subject, body: signed(mail.body, account?.signature?.trim() ? account.signature : account?.name ?? me), from: account && !problem ? { accountId: account.id, address: account.address } : null, problem };
    return { step, due: d, about, organizer: account?.name ?? me };
  });
  const look: InvitationLook = {
    held: held.map((s) => ({ to: s.to, name: nameOf(s.contactId, s.to), at: s.at, accepted: s.invitation.accepted === true })),
    off: off.map((s) => ({ to: s.to, name: nameOf(s.contactId, s.to), at: s.at })),
    unsettled: unsettled && { sendId: unsettled.sendId as Id<"emailSends">, to: unsettled.to, subject: subjectOf(unsettled), at: unsettled.at, sending: unsettled.state === "sending", mine: unsettled.userId === userId },
    // With no mailbox linked there is nothing to press: the calendar links do it.
    steps: steps.flatMap(({ step }) => (step.from || step.problem ? [step] : [])), accounts: usable.map(({ id, address }) => ({ id, address })), place: meeting.location,
  };
  return { look, steps, version: row.version, dealId: text(row.values.dealId) };
}

/** What the buyer's calendar has of this meeting, and each email due about it as it would go. Sends nothing. */
export const look = action({
  args: lookArgs,
  handler: async (ctx, args): Promise<InvitationLook> => (await lookFor(ctx, await requireCaller(ctx, { read: true }), args)).look,
});

/** Send one email `look` gave, exactly as it was shown and from the mailbox it named: when either changed since, nothing goes. */
export const send = action({
  args: { ...lookArgs, accountId: v.id("emailAccounts"), to: v.string(), subject: v.string(), body: v.string(), ...rehearseArg },
  handler: async (real, { rehearse, to, subject, body, ...args }): Promise<{ ok: true }> => {
    const ctx = trialCtx(real, rehearse);
    const caller = await requireCaller(ctx);
    const { steps, dealId, version } = await lookFor(ctx, caller, args);
    const found = steps.find((s) => s.step.to === to);
    if (!found || found.step.subject !== subject || found.step.body !== body) throw new ConvexError("This meeting or what they were told has changed since. Look at the email again before you send it. Nothing was sent.");
    const { step, due, about, organizer } = found;
    if (!step.from) throw new ConvexError(step.problem ?? "That mailbox can't send now. Look at the invitation again. Nothing was sent.");
    if (step.from.accountId !== args.accountId) throw new ConvexError(`This has to go from ${step.from.address}: a calendar takes a change only from whoever invited. Nothing was sent.`);
    const problem = composeProblem({ to, subject, body });
    if (problem) throw new ConvexError(problem);
    const method = due.kind === "cancel" ? "CANCEL" as const : "REQUEST" as const;
    const { startAt, endAt, location } = about, title = about.title;
    await deliver(ctx, caller, {
      accountId: step.from.accountId, contactId: due.contactId, name: step.name === to ? null : step.name, to, subject, body, ...(dealId ? { deal: { id: dealId } } : {}),
      invitation: {
        version,
        of: { meetingId: args.meetingId, method, sequence: due.sequence, title, startAt, endAt, ...(location ? { location } : {}) },
        calendar: (address) => calendarFile({ id: args.meetingId, version: due.sequence, title, startAt, endAt, location, guest: { name: step.name, email: to } }, { name: organizer, email: address }, Date.now(), method),
      },
    });
    return { ok: true };
  },
});

/**
 * Whether this email is a calendar's own word that the buyer accepted an invitation the inbox's owner sent. Then it is
 * noted on the invitation, and nobody has to answer it.
 */
export const accepted = internalMutation({
  args: { orgId: v.id("organizations"), userId: v.id("users"), contactId: v.string(), subject: v.string() },
  handler: async (ctx, { orgId, userId, contactId, subject }): Promise<boolean> => {
    const names = await contactNames(ctx, orgId, contactId), now = Date.now();
    const sends = (await Promise.all(names.map((id) => ctx.db.query("emailSends").withIndex("by_orgId_and_contactId", (q) => q.eq("orgId", orgId).eq("contactId", id)).order("desc").take(50)))).flat();
    const theirs = sends.filter((s) => s.userId === userId && s.state === "sent" && s.invitation);
    // Only one that still stands: the last word about its meeting, and not over.
    const its = theirs.find((s) => s.invitation!.method === "REQUEST" && s.invitation!.endAt > now && accepts(subject, { subject: s.subject, title: s.invitation!.title })
      && !theirs.some((o) => o.invitation!.meetingId === s.invitation!.meetingId && o.invitation!.sequence > s.invitation!.sequence));
    if (!its) return false;
    await ctx.db.patch(its._id, { invitation: { ...its.invitation!, accepted: true } });
    return true;
  },
});
