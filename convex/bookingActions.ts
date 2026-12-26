"use node";
/**
 * A visitor on a member's booking link (convex/bookings.ts): when the member is free, read from their calendar at that
 * moment, and taking one of the times. Only the app's own server calls these (src/lib/bookingHttp.ts). The visitor has
 * their answer before Canon looks for who they are, so neither what it says nor how long it takes tells whether they were
 * in Canon.
 */
import { ConvexError, v } from "convex/values";
import { action, internalAction, type ActionCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { addPersonAs } from "./addPerson";
import { rowsById } from "./associations";
import type { Booked, Unbooked } from "./bookings";
import { openDealsOf } from "./buyerReplies";
import { busyFor } from "./calendarFeedActions";
import { requireAuthBroker } from "./cliAuth";
import { convertAs, personOfLead } from "./leadConversion";
import { visitorOf } from "./lib/calendar/bookings";
import { NOTICE_MS, openTimes, overlaps, type Busy, type Hours } from "./lib/calendar/free";
import { isOurSide, teamOf } from "./lib/calls/suggestions";
import type { InboundMatch } from "./lib/objects/inboundMatch";
import { domainOfEmail } from "./lib/objects/leadConversion";
import { nameFromDomain } from "./lib/peopleSources";
import { callerClient, clientFor, type ActionCaller } from "./records";

type Reading = { orgId: Id<"organizations">; userId: Id<"users">; minutes: number; zone: string; setAt: number; hours: Hours; taken: Busy[] };
/** What fills the member's days and the free starts left, or null when that can't be known now. */
async function freeNow(ctx: ActionCtx, { taken, minutes, zone, hours, orgId, userId }: Reading): Promise<{ at: number; busy: Busy[]; times: number[] } | null> {
  const now = Date.now();
  const read = await busyFor(ctx, { orgId, userId }, zone, now).catch(() => null);
  if (read?.state !== "read") return null;
  const busy = [...read.busy, ...taken];
  return { at: now, busy, times: openTimes({ busy, now, minutes, zone, hours }).flat() };
}

/** `closed`: no such link, or it is off. `unreadable`: the calendar can't be read, so nothing is offered. */
export type Times = { state: "open"; times: number[] } | { state: "closed" | "busy" | "unreadable" };
export const times = action({
  args: { publicId: v.string() },
  handler: async (ctx, { publicId }): Promise<Times> => {
    await requireAuthBroker(ctx);
    const seen = await ctx.runMutation(internal.bookings.look, { publicId });
    if (!seen) return { state: "closed" };
    if (seen.state === "busy") return seen;
    if (seen.state === "known") return { state: "open", times: seen.times.filter((at) => at >= Date.now() + NOTICE_MS) };
    const free = await freeNow(ctx, seen);
    if (!free) return { state: "unreadable" };
    await ctx.runMutation(internal.bookings.looked, { publicId, at: free.at, times: free.times });
    return { state: "open", times: free.times };
  },
});

export type Answer = { state: "booked"; meeting: Booked } | { state: "taken"; times: number[] } | { state: "invalid"; problem: string } | { state: "closed" | "limited" | "full" | "unreadable" | "refused" };
export const book = action({
  args: { publicId: v.string(), nonce: v.string(), ipHash: v.string(), startAt: v.number(), name: v.string(), email: v.string(), company: v.string(), note: v.string(), zone: v.string() },
  handler: async (ctx, { publicId, nonce, ipHash, startAt, ...typed }): Promise<Answer> => {
    await requireAuthBroker(ctx);
    const visitor = visitorOf(typed);
    if ("problem" in visitor) return { state: "invalid", problem: visitor.problem };
    const on = { publicId, nonce, ipHash };
    const admitted = await ctx.runMutation(internal.bookings.admit, { ...on, name: visitor.name });
    if (admitted.state !== "read") return admitted;
    // Read again: they may have looked at these times for an hour.
    const free = await freeNow(ctx, admitted);
    if (!free) return { state: "unreadable" };
    const { minutes, setAt } = admitted;
    if (!free.times.includes(startAt)) return { state: "taken", times: free.times };
    try {
      return { state: "booked", meeting: await ctx.runMutation(internal.bookings.hold, { ...on, startAt, setAt, busy: free.busy, visitor }) };
    } catch (cause) {
      const why = cause instanceof ConvexError ? cause.data as Partial<Unbooked> | string : null;
      if (!why) throw cause;
      if (typeof why === "object" && why.unbooked === "taken") return { state: "taken", times: free.times.filter((at) => !overlaps({ from: at, to: at + minutes * 60_000 }, { from: startAt, to: startAt + minutes * 60_000 })) };
      if (typeof why === "object" && (why.unbooked === "closed" || why.unbooked === "full")) return { state: why.unbooked };
      await ctx.runMutation(internal.bookings.refused, { publicId, said: typeof why === "string" ? why : why.said ?? "The meeting could not be saved." });
      return { state: "refused" };
    }
  },
});

/** Waits before looking again for who booked: a record made a moment ago may not be listed yet, and the register can be down. */
const AGAIN_AFTER = [30_000, 2 * 60_000, 10 * 60_000];

/** Put whoever booked on their meeting: the person Canon has, or a new one with their company. When it can't, the meeting stays with nobody and its notes say who booked. */
export const land = internalAction({
  args: { bookingId: v.id("bookings"), tries: v.number() },
  handler: async (ctx, { bookingId, tries }): Promise<null> => {
    const booking = await ctx.runQuery(internal.bookings.toLand, { bookingId });
    if (!booking) return null;
    const { orgId, userId, asked } = booking;
    try {
      const caller = await ctx.runQuery(internal.dealPlays.principalCaller, { orgId, userId });
      await ctx.runMutation(internal.bookings.landed, { bookingId, ...(caller ? await whoBooked(ctx, caller, asked, `booking:${bookingId}`) : {}) });
    } catch (cause) {
      const wait = AGAIN_AFTER[tries];
      if (wait !== undefined) await ctx.scheduler.runAfter(wait, internal.bookingActions.land, { bookingId, tries: tries + 1 });
      else {
        // The words can name a record: they stay out of the log.
        console.warn(`Booking ${bookingId}: nobody was put on the meeting (${cause instanceof ConvexError ? "refused" : "failed"})`);
        await ctx.runMutation(internal.bookings.landed, { bookingId });
      }
    }
    return null;
  },
});

type Found = { contactId?: string; accountId?: string; dealId?: string };
/** Who this is, as the member the meeting is with sees them. Nobody, where Canon can't tell or they can't. */
async function whoBooked(ctx: ActionCtx, caller: ActionCaller, { name, email, company }: { name: string; email: string; company: string }, key: string): Promise<Found> {
  const orgId = caller.orgId as Id<"organizations">;
  const { memberEmails, ourTeam } = await ctx.runQuery(internal.conversations.emailTeam, { orgId });
  // A colleague trying the link out is no buyer.
  if (isOurSide(teamOf(memberEmails, ourTeam), email)) return {};
  const match: InboundMatch = await ctx.runQuery(internal.bookings.matched, { orgId, email, match: await clientFor(ctx).matchInbound(orgId, { email, companyName: company }) });
  const domain = domainOfEmail(email);
  const personId = "personId" in match ? match.personId
    : "leadId" in match ? (domain ? (await convertAs(ctx, caller, { leadId: match.leadId, domain, ...(company ? { companyName: company } : {}) })).person.id : (await personOfLead(ctx, caller, match.leadId)).id)
    // Two records have this address: only a person can say which one it is.
    : match.candidates.some((c) => c.reason === "email") ? null
    : (await addPersonAs(ctx, caller, { person: { fullName: name, email }, ...companyFor(match, domain, company), idempotencyKey: key })).id;
  const client = callerClient(ctx, caller);
  const person = personId ? (await rowsById(client, orgId, "contact", [personId])).get(personId) : undefined;
  if (!person) return {};
  const at = person.accountId ? (await rowsById(client, orgId, "account", [person.accountId])).get(person.accountId) : undefined;
  const { deals } = await openDealsOf(ctx, caller, person.id, at);
  return { contactId: person.id, ...(at ? { accountId: at.id } : {}), ...(deals.length === 1 ? { dealId: deals[0].id } : {}) };
}

/** Where a new person works: the company at their address, or one of the name they gave that Canon doesn't have. A name alone never puts a stranger at a company Canon knows. */
function companyFor(match: InboundMatch, domain: string | null, name: string) {
  if ("companyId" in match && match.companyId) return { company: { id: match.companyId } };
  if (match.by === "ambiguous") return {};
  if (domain) return { company: { domain, name: name || nameFromDomain(domain) } };
  return name && !match.candidates.length ? { company: { name } } : {};
}
