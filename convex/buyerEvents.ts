/** Writes what buyers did to the workspace feed (lib/buyerEvents.ts), an address put on the do-not-contact list too. */
import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalAction, internalMutation } from "./_generated/server";
import { BUYER_EVENT_KINDS } from "./lib/connectors/buyers";
import { ANSWER_LINES, answerOf, RECENT_MS, writeBuyerEvents } from "./lib/buyerEvents";
import { dayOrder } from "./lib/region";
import { wroteElsewhere } from "./lib/unanswered";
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

/** Lines read at once: a bounce asks a mailbox's history whether the member wrote elsewhere since, some hundred reads each. */
const CATCH_UP_PAGE = 20;
/**
 * A module's new version is its first to read the feed (modules/scope.ts servesNewVersion). Who answered while the
 * version before it ran is told now, from `since`, so follow-ups that were already running stop for them too. One kind
 * of line at a time, first those that don't say when they happened, and last the hot leads Explee sent.
 */
export const catchUp = internalMutation({
  args: { orgId: v.id("organizations"), since: v.number(), scan: v.optional(v.number()), cursor: v.optional(v.string()) },
  handler: async (ctx, { orgId, scan = 0, cursor, ...a }): Promise<null> => {
    // Pages of one scan share their bounds, so only the first moves `since`.
    const since = cursor === undefined ? Math.max(a.since, Date.now() - RECENT_MS) : a.since, line = ANSWER_LINES[scan >> 1];
    const org = scan <= ANSWER_LINES.length * 2 && await ctx.db.get(orgId);
    if (!org) return null;
    const lines = ctx.db.query("observations");
    const { page, isDone, continueCursor } = await (line === undefined
      ? lines.withIndex("by_orgId_bodyKey", (q) => q.eq("orgId", orgId).gte("body.key", "explee:").lt("body.key", "explee;"))
      : lines.withIndex("by_orgId_eventKind_occurredAt_observedAt", (q) => {
        const kind = q.eq("orgId", orgId).eq("body.event.kind", line);
        return scan % 2 ? kind.gte("occurredAt", since) : kind.eq("occurredAt", undefined).gte("observedAt", since);
      })).paginate({ cursor: cursor ?? null, numItems: CATCH_UP_PAGE });
    let told = false;
    for (const { subject, body, observedAt, occurredAt } of page) {
      const event = subject.object === "contact" ? answerOf({ body, observedAt, occurredAt }, dayOrder(org)) : null;
      if (!event || event.at < since || subject.object !== "contact") continue;
      if (event.kind === "bounce" && body.type === "email" && body.event.kind === "received" && await wroteElsewhere(ctx, orgId, body.event.userId, subject.contactId, body.event.bounced)) continue;
      await writeBuyerEvents(ctx, orgId, subject.contactId, [event], false);
      told = true;
    }
    if (told) await ctx.scheduler.runAfter(0, internal.moduleJobs.feedItems, { orgId });
    await ctx.scheduler.runAfter(0, internal.buyerEvents.catchUp, { orgId, since, scan: isDone ? scan + 1 : scan, ...(isDone ? {} : { cursor: continueCursor }) });
    return null;
  },
});
