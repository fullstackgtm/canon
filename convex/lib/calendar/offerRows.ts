/** Keeping the times offered to a buyer (convex/meetingOffers.ts), in the transaction that records the email. */
import { v, type Infer } from "convex/values";
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { contactNames } from "../../dealCommittee";
import { offerProblem, timesIn } from "./offers.ts";

export const offerV = v.object({ times: v.array(v.number()), minutes: v.number(), zone: v.string(), theirZone: v.optional(v.string()), location: v.optional(v.string()) });
export type OfferArgs = Infer<typeof offerV>;
const LOCATION_MAX = 500;

type Whose = { orgId: Id<"organizations">; userId: Id<"users">; contactId: string };
/** All the member's offers to this person, under any id of theirs: people merged into them had offers of their own. */
export async function offersTo(ctx: QueryCtx, { orgId, userId, contactId }: Whose): Promise<Doc<"meetingOffers">[]> {
  const rows = await Promise.all((await contactNames(ctx, orgId, contactId)).map((id) => ctx.db.query("meetingOffers")
    .withIndex("by_orgId_and_contactId_and_userId", (q) => q.eq("orgId", orgId).eq("contactId", id).eq("userId", userId)).take(10)));
  return rows.flat();
}

/**
 * The times this email still offers. One that went takes the place of all the member offered them before; one that only
 * may have (`unsure`: a draft, or a send nobody confirmed) stands beside the last that did, and an unconfirmed one stays until
 * someone says whether it went. An email that offers none
 * leaves those as they are.
 */
export async function keepOffer(ctx: MutationCtx, on: Whose & { dealId?: string }, offer: OfferArgs, body: string, how: { unsure?: true; sendId?: Id<"emailSends"> } = {}): Promise<void> {
  const times = timesIn(body, offer);
  if (!times.length || offerProblem(offer)) return;
  for (const old of await offersTo(ctx, on)) if (!how.unsure || (old.unsure && !old.sendId)) await ctx.db.delete(old._id);
  const { orgId, userId, contactId, dealId } = on;
  const location = offer.location?.trim().slice(0, LOCATION_MAX);
  await ctx.db.insert("meetingOffers", {
    orgId, userId, contactId, ...(dealId ? { dealId } : {}), times, minutes: offer.minutes, zone: offer.zone, ...how,
    ...(offer.theirZone ? { theirZone: offer.theirZone } : {}), ...(location === undefined ? {} : { location }), at: Date.now(),
  });
}

/** Someone said what became of an email that offered times and that nobody had confirmed. */
export async function settleOffer(ctx: MutationCtx, send: Whose & { _id: Id<"emailSends"> }, went: boolean): Promise<void> {
  const rows = await offersTo(ctx, send), its = rows.find((r) => r.sendId === send._id && r.unsure);
  if (!its) return;
  if (!went) return void await ctx.db.delete(its._id);
  await ctx.db.patch(its._id, { unsure: undefined });
  for (const old of rows) if (old._id !== its._id && old.at <= its.at) await ctx.db.delete(old._id);
}
