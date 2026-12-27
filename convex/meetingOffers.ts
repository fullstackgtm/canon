/**
 * Times a member offered a buyer in an email (docs/calendar-meetings.md, "Offering times"): kept with the send, shown
 * where the buyer's answer is dealt with, and planned as a meeting by choosing one. Free times are read in
 * calendarFeedActions.free; the words and the buyer's time zone come from lib/calendar/offers.ts.
 */
import { ConvexError, v } from "convex/values";
import { action, internalMutation, internalQuery, query, type QueryCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { logFor } from "./activityTargets";
import { rowsById } from "./associations";
import { openDealsOf } from "./buyerReplies";
import { currentContact } from "./dealCommittee";
import { getCurrentUser, requireUser } from "./lib";
import { fieldLevel } from "./lib/access";
import { placeOf } from "./lib/calendar/copies";
import { keepOffer, offersTo, offerV } from "./lib/calendar/offerRows";
import { callerClient, requireCaller } from "./records";

export type OpenOffer = Pick<Doc<"meetingOffers">, "_id" | "contactId" | "times" | "minutes" | "zone" | "at"> & { theirZone: string | null; location: string | null; /** In a draft, or an email the mailbox never confirmed. */ unsure: boolean };

/** People asked about at once: those on a deal. */
const PEOPLE_MAX = 25;
/** The times the caller last offered each of these people, or anyone on this deal, until one is planned. `times` may have passed since. */
export const open = query({
  args: { contactIds: v.optional(v.array(v.string())), dealId: v.optional(v.string()) },
  handler: async (ctx, { contactIds = [], dealId }): Promise<OpenOffer[]> => {
    const user = await getCurrentUser(ctx);
    if (!user) return [];
    const offers = dealId === undefined ? (await Promise.all([...new Set(contactIds)].slice(0, PEOPLE_MAX).map((contactId) => offersTo(ctx, { orgId: user.orgId, userId: user._id, contactId })))).flat()
      : await ctx.db.query("meetingOffers").withIndex("by_orgId_and_userId_and_dealId", (q) => q.eq("orgId", user.orgId).eq("userId", user._id).eq("dealId", dealId)).order("desc").take(PEOPLE_MAX);
    const current = await Promise.all(offers.map((offer) => currentContact(ctx, user.orgId, offer.contactId)));
    return offers.flatMap((offer, i) => {
      const contactId = current[i];
      if (offer.meetingId || !contactId) return [];
      const { _id, times, minutes, zone, at } = offer;
      return [{ _id, contactId, times, minutes, zone, at, theirZone: offer.theirZone ?? null, location: offer.location ?? null, unsure: offer.unsure === true }];
    }).sort((a, b) => b.at - a.at);
  },
});

/** The time zone the caller last wrote this person's times in, once it was known. */
export const theirZone = internalQuery({
  args: { contactId: v.string() },
  handler: async (ctx, { contactId }): Promise<string | null> => {
    const user = await getCurrentUser(ctx);
    const offers = user && contactId ? await offersTo(ctx, { orgId: user.orgId, userId: user._id, contactId }) : [];
    return offers.sort((a, b) => b.at - a.at)[0]?.theirZone ?? null;
  },
});

/** Keep the times of an email Canon does not send itself: a draft, or one from the member's own mail program. */
export const keep = internalMutation({
  args: { contactId: v.string(), dealId: v.optional(v.string()), offer: offerV, body: v.string(), draft: v.optional(v.boolean()) },
  handler: async (ctx, { offer, body, draft, ...on }): Promise<null> => {
    const user = await requireUser(ctx);
    await keepOffer(ctx, { orgId: user.orgId, userId: user._id, ...on }, offer, body, draft ? { unsure: true } : {});
    return null;
  },
});

export const own = internalQuery({
  args: { offerId: v.id("meetingOffers") },
  handler: async (ctx, { offerId }): Promise<Doc<"meetingOffers"> | null> => {
    const user = await getCurrentUser(ctx);
    const offer = await ctx.db.get(offerId);
    if (!user || offer?.orgId !== user.orgId || offer.userId !== user._id) return null;
    const contactId = await currentContact(ctx, user.orgId, offer.contactId);
    return contactId ? { ...offer, contactId } : null;
  },
});

/**
 * Take this time of the offer, and no other: two tabs, or an agent beside its person, could each press one. What stays
 * taken after a failure is planned by pressing the same time again, which is the same meeting.
 */
export const take = internalMutation({
  args: { offerId: v.id("meetingOffers"), startAt: v.number() },
  handler: async (ctx, { offerId, startAt }): Promise<null> => {
    const user = await requireUser(ctx);
    const offer = await ctx.db.get(offerId);
    const rows = offer && offer.userId === user._id ? await offersTo(ctx, offer) : [];
    if (!offer || !rows.length) throw new ConvexError("Those times aren't on offer any more. Plan the meeting by hand.");
    if (rows.some((r) => r.taken !== undefined && (r._id === offerId ? r.taken !== startAt : !r.meetingId))) throw new ConvexError("Another of these times was already taken for this meeting. Move that meeting, or plan one by hand.");
    await ctx.db.patch(offerId, { taken: startAt });
    return null;
  },
});

/** The time became this meeting, and everything else offered to them is off the table; or, with none, it was refused and is free again. */
export const planned = internalMutation({
  args: { offerId: v.id("meetingOffers"), meetingId: v.union(v.string(), v.null()) },
  handler: async (ctx, { offerId, meetingId }): Promise<null> => {
    const offer = await ctx.db.get(offerId);
    if (!offer) return null;
    await ctx.db.patch(offerId, meetingId === null ? { taken: undefined } : { meetingId });
    if (meetingId !== null) for (const other of await offersTo(ctx, offer)) if (other._id !== offerId) await ctx.db.delete(other._id);
    return null;
  },
});

export type PlannedMeeting = { id: string; version: number; title: string; startAt: number; endAt: number; location: string | null; person: { name: string; email: string | null }; shard: number; seq: number };

/** The buyer agreed to one of the offered times: plan that meeting with them, their company and the deal. Nobody is told. */
export const plan = action({
  args: { offerId: v.id("meetingOffers"), startAt: v.number() },
  handler: async (ctx, { offerId, startAt }): Promise<PlannedMeeting> => {
    const caller = await requireCaller(ctx);
    const offer = await ctx.runQuery(internal.meetingOffers.own, { offerId });
    if (!offer || !offer.times.includes(startAt)) throw new ConvexError("Those times aren't on offer any more. Plan the meeting by hand.");
    if (startAt <= Date.now()) throw new ConvexError("That time has passed. Offer new ones, or plan the meeting by hand.");
    const orgId = caller.orgId as Id<"organizations">;
    const client = callerClient(ctx, caller);
    const person = (await rowsById(client, orgId, "contact", [offer.contactId])).get(offer.contactId);
    if (!person) throw new ConvexError("Person not found");
    const company = person.accountId ? (await rowsById(client, orgId, "account", [person.accountId])).get(person.accountId) : undefined;
    const may = (field: string) => fieldLevel(caller.access, "meeting", field) === "editable";
    // The deal it was offered on, else the only open one it can be about.
    const deals = offer.dealId || !may("dealId") ? [] : (await openDealsOf(ctx, caller, offer.contactId, company)).deals;
    const dealId = may("dealId") ? offer.dealId ?? (deals.length === 1 ? deals[0].id : undefined) : undefined;
    const me = await ctx.runQuery(internal.meetingOffers.callerName, {});
    const name = person.title || "This person";
    const title = `${name} and ${me}`, endAt = startAt + offer.minutes * 60_000, location = (offer.location ?? await ctx.runQuery(internal.meetingOffers.callerPlace, {})) || null;
    await ctx.runMutation(internal.meetingOffers.take, { offerId, startAt });
    const saved = await logFor(ctx, caller, {
      object: "meeting", idempotencyKey: `offer:${offerId}:${startAt}`,
      values: { title, startAt, ...(may("endAt") ? { endAt } : {}), ...(may("location") ? { location } : {}), ...(may("outcome") ? { outcome: "scheduled" } : {}) },
      targets: [{ object: "contact", id: person.id }, ...(company ? [{ object: "account", id: company.id }] : []), ...(dealId ? [{ object: "deal", id: dealId }] : [])],
    });
    if (saved.status === "invalid") await ctx.runMutation(internal.meetingOffers.planned, { offerId, meetingId: null });
    if (saved.status === "invalid") throw new ConvexError(saved.errors.map((e) => e.message).join("; "));
    if (saved.status !== "applied") throw new ConvexError("The meeting was proposed for review. It is planned once someone approves it.");
    await ctx.runMutation(internal.meetingOffers.planned, { offerId, meetingId: saved.streamId });
    const email = person.values.email;
    return { id: saved.streamId, version: saved.version, title, startAt, endAt, location, person: { name, email: typeof email === "string" && email ? email : null }, shard: saved.shard, seq: saved.seq };
  },
});

export const callerPlace = internalQuery({ args: {}, handler: async (ctx): Promise<string> => placeOf(ctx, await requireUser(ctx)) });
export const callerName = internalQuery({ args: {}, handler: async (ctx): Promise<string> => { const user = await requireUser(ctx); return user.name || user.email; } });
