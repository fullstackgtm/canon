/**
 * Enquiries from a workspace's own website forms that wait for an answer (docs/modules.md, "Enquiries"). A row says that
 * a submission waits and which lead or person it landed on; the submission alone holds what the person wrote.
 *
 * One rule takes an enquiry off Home: someone in the workspace emails the person, or says it is answered or set aside.
 * Unlike a buyer's reply it is the workspace's, not one member's inbox, so anyone's answer settles it for everyone.
 */
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { contactNames } from "../dealCommittee";

/** The most waiting enquiries read at once, newest first. */
export const ENQUIRIES_READ = 100;

type Opened = Pick<Doc<"enquiries">, "orgId" | "submission" | "formKey" | "receivedAt" | "leadId" | "contactId"> & { assignee?: string };

const memberId = (ctx: QueryCtx, id?: string) => (id ? ctx.db.normalizeId("users", id) ?? undefined : undefined);

export async function openEnquiry(ctx: MutationCtx, { assignee, leadId, contactId, ...row }: Opened): Promise<void> {
  const to = memberId(ctx, assignee);
  await ctx.db.insert("enquiries", { ...row, state: "waiting", ...(leadId ? { leadId } : {}), ...(contactId ? { contactId } : {}), ...(to ? { assignee: to } : {}) });
}

export const waitingEnquiries = (ctx: QueryCtx, orgId: Id<"organizations">) =>
  ctx.db.query("enquiries").withIndex("by_orgId_and_state", (q) => q.eq("orgId", orgId).eq("state", "waiting")).order("desc").take(ENQUIRIES_READ);

/** What one person sent, newest first, a person since merged into them included. */
export async function enquiriesOf(ctx: QueryCtx, orgId: Id<"organizations">, contactId: string, max: number): Promise<Doc<"enquiries">[]> {
  const rows = await Promise.all((await contactNames(ctx, orgId, contactId)).map((name) =>
    ctx.db.query("enquiries").withIndex("by_orgId_and_contactId", (q) => q.eq("orgId", orgId).eq("contactId", name)).order("desc").take(max)));
  return rows.flat().sort((a, b) => b.receivedAt - a.receivedAt).slice(0, max);
}

export async function closeEnquiry(ctx: MutationCtx, row: Doc<"enquiries">, state: "answered" | "set_aside", by: Id<"users">): Promise<void> {
  await ctx.db.patch(row._id, { state, closedAt: Date.now(), closedBy: by });
}

/** Someone decided who a held submission is from, or that it is nothing: its enquiry lands on that record, or is set aside. */
export async function settleEnquiry(ctx: MutationCtx, by: Doc<"users">, submission: string, to: { leadId?: string; personId?: string; assignee?: string }): Promise<void> {
  const row = await ctx.db.query("enquiries").withIndex("by_orgId_and_submission", (q) => q.eq("orgId", by.orgId).eq("submission", submission)).unique();
  if (!row) return;
  if (!to.leadId && !to.personId) return row.state === "waiting" ? closeEnquiry(ctx, row, "set_aside", by._id) : undefined;
  const assignee = memberId(ctx, to.assignee);
  await ctx.db.patch(row._id, { ...(to.leadId ? { leadId: to.leadId } : {}), ...(to.personId ? { contactId: to.personId } : {}), ...(assignee ? { assignee } : {}) });
}

/** A converted lead's enquiries go on to the person it became. */
export async function enquiriesFollow(ctx: MutationCtx, orgId: Id<"organizations">, leadId: string, contactId: string): Promise<void> {
  const rows = await ctx.db.query("enquiries").withIndex("by_orgId_and_leadId", (q) => q.eq("orgId", orgId).eq("leadId", leadId)).take(ENQUIRIES_READ);
  for (const row of rows) await ctx.db.patch(row._id, { contactId });
}

/** A member emailed this person: what they had asked by then is answered. */
export async function answerEnquiries(ctx: MutationCtx, send: Pick<Doc<"emailSends">, "orgId" | "userId" | "contactId" | "at">): Promise<void> {
  for (const row of await enquiriesOf(ctx, send.orgId, send.contactId, ENQUIRIES_READ)) {
    if (row.state === "waiting" && row.receivedAt <= send.at) await closeEnquiry(ctx, row, "answered", send.userId);
  }
}
