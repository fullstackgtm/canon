/**
 * Emails a CRM holds, on the timelines of the people they were with, as the emails a member sends from Canon are
 * (observations of type `email`). HubSpot and Salesforce alike (convex/crmHistory.ts, the Import pages).
 */
import { v, type Infer } from "convex/values";
import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { appendObservations } from "../observations";
import { awaitAnswer, LISTED_DAYS } from "./unanswered";

const DAY = 86_400_000;

export const crmEmail = v.object({
  id: v.string(), contactIds: v.array(v.string()), occurredAt: v.number(), userId: v.optional(v.id("users")),
  direction: v.union(v.literal("inbound"), v.literal("outbound")), from: v.string(), to: v.string(), subject: v.string(), body: v.string(),
});

/**
 * Log each email on each of its people. One already logged for a person (its key) is not logged twice. An email a
 * member sent one person in the last month waits for an answer on their Home, as one sent from Canon does: only when
 * the CRM names that member's own address as the sender, since its owner can be a colleague of whoever wrote it.
 */
export async function logCrmEmails(ctx: MutationCtx, orgId: Id<"organizations">, provider: "hubspot" | "salesforce", rows: ReadonlyArray<Infer<typeof crmEmail>>): Promise<number> {
  let logged = 0;
  const now = Date.now();
  for (const r of rows) {
    const key = `${provider}:email:${r.id}`;
    const { direction, from, to, subject, body, userId } = r;
    const sender = direction === "outbound" && userId && r.occurredAt > now - LISTED_DAYS * DAY && r.contactIds.length === 1 && !/[,;]/.test(to) ? await ctx.db.get(userId) : null;
    const waits = sender && from.trim().toLowerCase() === sender.email.trim().toLowerCase();
    for (const contactId of r.contactIds) {
      const seen = await ctx.db.query("observations").withIndex("by_orgId_subjectContactId_bodyKey", (q) => q.eq("orgId", orgId).eq("subject.contactId", contactId).eq("body.key", key)).first();
      // One logged before Canon counted these still waits: awaitAnswer leaves a row it already has as it is.
      if (waits) await awaitAnswer(ctx, { orgId, userId: sender._id, contactId, key, at: r.occurredAt, copy: true });
      if (seen) continue;
      const event = { kind: "logged" as const, provider, direction, from, to, subject, body, ...(userId ? { userId } : {}) };
      await appendObservations(ctx, orgId, { object: "contact", contactId }, { kind: "pipeline", ref: provider }, [{ body: { type: "email", key, event }, observedAt: now, occurredAt: r.occurredAt }]);
      logged++;
    }
  }
  return logged;
}
