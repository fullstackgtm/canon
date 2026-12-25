/**
 * What in Canon says someone worked on a person, by the person's register id. Two readers: the automatic merge, which
 * leaves a worked person alone (lib/automaticMergeFacts.ts), and undoing an import, which keeps one (lib/importUndo.ts).
 */
import type { Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { contactHasShare } from "./modules/visitors";

export const ON_DEAL = "It is on a deal";
export const IN_AUDIENCE = "It is in an audience";
export const REACHED = "It has calls, emails or other outreach";
export const DO_NOT_CONTACT = "It is marked do not contact";

/** One read per place a person can be worked in, with the reason it gives. */
export function contactWork(ctx: QueryCtx, orgId: Id<"organizations">, id: string): Array<{ reason: string; found: Promise<unknown> }> {
  const db = ctx.db;
  const by = (reason: string, ...reads: Promise<unknown>[]) => reads.map((found) => ({ reason, found }));
  return [
    ...by(DO_NOT_CONTACT,
      db.query("suppressions").withIndex("by_orgId_and_contactId_and_state", q => q.eq("orgId", orgId).eq("contactId", id)).first(),
      db.query("dialerDoNotCall").withIndex("by_orgId_contactId", q => q.eq("orgId", orgId).eq("contactId", id)).first()),
    ...by(ON_DEAL,
      db.query("dealContacts").withIndex("by_orgId_contactId", q => q.eq("orgId", orgId).eq("contactId", id)).first(),
      db.query("dealPlayPeople").withIndex("by_orgId_contactId", q => q.eq("orgId", orgId).eq("contactId", id)).first(),
      db.query("dealPlayPeople").withIndex("by_orgId_reportsTo", q => q.eq("orgId", orgId).eq("reportsTo", id)).first(),
      db.query("dealPlaySteps").withIndex("by_orgId_and_contactId_and_state", q => q.eq("orgId", orgId).eq("contactId", id)).first(),
      db.query("dealPlaySteps").withIndex("by_orgId_draft_contactId", q => q.eq("orgId", orgId).eq("draft.contactId", id)).first()),
    ...by(IN_AUDIENCE,
      db.query("audienceMembers").withIndex("by_orgId_contactId", q => q.eq("orgId", orgId).eq("contactId", id)).first(),
      db.query("audienceAdditions").withIndex("by_orgId_contactId", q => q.eq("orgId", orgId).eq("contactId", id)).first()),
    ...by(REACHED,
      db.query("sequenceRecipientChecks").withIndex("by_orgId_contactId", q => q.eq("orgId", orgId).eq("contactId", id)).first(),
      db.query("dialerQueueItems").withIndex("by_orgId_contactId", q => q.eq("orgId", orgId).eq("contactId", id)).first(),
      db.query("dialerCalls").withIndex("by_orgId_and_contactId", q => q.eq("orgId", orgId).eq("contactId", id)).first(),
      db.query("emailSends").withIndex("by_orgId_and_contactId", q => q.eq("orgId", orgId).eq("contactId", id)).first(),
      db.query("linkedinEnrollments").withIndex("by_orgId_and_contactId", q => q.eq("orgId", orgId).eq("contactId", id)).first(),
      db.query("conversationContacts").withIndex("by_orgId_and_contactId", q => q.eq("orgId", orgId).eq("contactId", id)).first(),
      db.query("sequenceEnrollments").withIndex("by_orgId_and_contactId_and_state", q => q.eq("orgId", orgId).eq("contactId", id)).first(),
      contactHasShare(ctx, orgId, id),
      db.query("outboundMessages").withIndex("by_orgId_mailboxContact", q => q.eq("orgId", orgId).eq("mailbox.prepared.recipient.contactId", id)).first(),
      db.query("outboundMessages").withIndex("by_orgId_refusedContact", q => q.eq("orgId", orgId).eq("mailboxRefusal.recipient.contactId", id)).first(),
      db.query("outboxRequests").withIndex("by_orgId_frozen_contactId", q => q.eq("orgId", orgId).eq("frozen.contactId", id)).first()),
  ];
}
