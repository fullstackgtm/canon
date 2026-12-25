/** Writes what buyers did to the workspace feed (lib/buyerEvents.ts), an address put on the do-not-contact list too. */
import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalAction, internalMutation } from "./_generated/server";
import { BUYER_EVENT_KINDS } from "./lib/connectors/buyers";
import { writeBuyerEvents } from "./lib/buyerEvents";
import { clientFor } from "./records";

/** People who share one address. */
const SHARED_MAX = 20;
const kind = v.union(v.literal("unsubscribe"), v.literal("bounce"));
const eventV = v.object({ kind: v.union(...BUYER_EVENT_KINDS.map((k) => v.literal(k))), ref: v.string(), at: v.number(), returnOn: v.optional(v.string()), member: v.optional(v.string()), channel: v.optional(v.union(v.literal("voice"), v.literal("linkedin"))) });

/** The list holds an address alone, and the record service knows who has it. */
export const addressBarred = internalAction({
  args: { orgId: v.id("organizations"), address: v.string(), kind, ref: v.string(), at: v.number() },
  handler: async (ctx, { orgId, address, ...event }): Promise<null> => {
    const { rows } = await clientFor(ctx).listRegister(orgId, "contact", { filter: [{ field: "email", op: "eq", value: address }], limit: SHARED_MAX });
    if (rows.length) await ctx.runMutation(internal.buyerEvents.tell, { orgId, people: rows.map((r) => r.id), events: [event] });
    return null;
  },
});

export const tell = internalMutation({
  args: { orgId: v.id("organizations"), people: v.array(v.string()), events: v.array(eventV) },
  handler: async (ctx, { orgId, people, events }): Promise<null> => {
    for (const person of people) await writeBuyerEvents(ctx, orgId, person, events);
    return null;
  },
});
