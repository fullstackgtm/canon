/**
 * The email that says someone filled in the website form (docs/modules.md, "Enquiries"): to its owner, or to the admins
 * and managers when nobody owns it. It goes through the outbox and its gate. It names nobody and quotes nothing: roles
 * hide people, admins read the outbox, and what a stranger wrote must not leave Canon under its name. Home says who.
 *
 * An enquiry remembers whom it was told to (`emailed`), so nobody is told of one twice. The gap between two emails to a
 * person is kept when one is sent; what arrives meanwhile joins the email that waits.
 */
import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import { mayRead } from "./enquiries";
import { getCurrentUser } from "./lib";
import { ENQUIRY_SOURCE } from "./lib/approvalNotice";
import { narrowsReads } from "./lib/access";
import { awaitsLogin } from "./lib/clerkRoles";
import { ENQUIRIES_READ, enquiriesOf, enquiriesOfLead, enquiriesTo, managerIds, waitingEnquiries } from "./lib/enquiries";
import { formsSetup } from "./lib/modules/intake";
import { integrationEnabled } from "./lib/integrationsAvailable";
import type { Verdict } from "./lib/outbound/gate";
import { noticeRoute } from "./lib/outbound/noticeRoute";
import { noticeMode, queueWorkspaceEmail } from "./lib/outbound/queue";
import { baseRole } from "./lib/roles";
import { appUrl } from "./lib/runtimeConfig";
import { principalAccess, roleBasesOf } from "./permissions";

type Row = Doc<"enquiries">;
type Member = Id<"users">;
const CAUSE = "enquiry:";
const MINUTE = 60_000, DAY = 24 * 60 * MINUTE;
/** The least time between two of these emails to one person, by how many went in the last day: the first few come at once, and a script filling in the form sends at most some 20 a day. */
const gapAfter = (sent: number) => (sent <= 3 ? 2 : sent <= 8 ? 15 : 120) * MINUTE;
/** Someone who writes again this soon is not emailed about twice: Home shows both under one name. */
const AGAIN = 10 * MINUTE;
const SENT_READ = 200;
const WENT: ReadonlySet<string> = new Set(["sending", "sent", "unknown", "failed"]);

/** Whether a member here can sign in and sees this enquiry on Home. Only the register knows who sees a person, so a narrowed role hears only of its own. */
async function sees(ctx: QueryCtx, row: Row, member: Member): Promise<boolean> {
  const user = await ctx.db.get(member);
  if (!user || user.isHidden || awaitsLogin(user.clerkUserId)) return false;
  const access = (await principalAccess(ctx, row.orgId, [member]))?.[0];
  if (!access || (row.contactId && row.assignee !== member && narrowsReads(access))) return false;
  return mayRead(ctx, row.orgId, access, ["admin", "manager"].includes(baseRole(access.role, await roleBasesOf(ctx, row.orgId))), row);
}

/** Whether this member is one of those who should answer: its owner, or whoever runs the workspace when no owner sees it. */
async function answers(ctx: QueryCtx, row: Row, member: Member): Promise<boolean> {
  return (!row.assignee || row.assignee === member || !(await sees(ctx, row, row.assignee))) && sees(ctx, row, member);
}

/** Scheduled when an enquiry opens or gets its owner, on its own, so that no trouble with email can lose what a person sent. */
export const tell = internalMutation({
  args: { id: v.id("enquiries") },
  handler: async (ctx, { id }): Promise<null> => {
    const row = await ctx.db.get(id);
    const org = row && await ctx.db.get(row.orgId);
    if (row?.state !== "waiting" || !org || org.clerkDeletedAt || !(await formsOn(ctx, row.orgId))) return null;
    const owned = row.assignee && await sees(ctx, row, row.assignee);
    const emailed = [...row.emailed ?? []];
    for (const member of owned ? [row.assignee!] : await managerIds(ctx, row.orgId)) {
      if (emailed.some((e) => e.to === member) || await noticeMode(ctx, row.orgId, member, ENQUIRY_SOURCE) === "off" || !(await sees(ctx, row, member)) || (await noticeRoute(ctx, row.orgId, member)).by === null) continue;
      const joined = await unsent(ctx, await waitingFor(ctx, row.orgId, member), member);
      if (!joined && await justTold(ctx, row, member)) continue;
      const email = joined ?? (await queueWorkspaceEmail(ctx, { orgId: row.orgId, to: { member }, ...compose(org.name, [row]), cause: CAUSE + id })).id;
      emailed.push({ to: member, email });
    }
    if (emailed.length > (row.emailed?.length ?? 0)) await ctx.db.patch(id, { emailed });
    return null;
  },
});

/** Whether an email about this same person, who still waits, went to the member moments ago. One that has yet to go is joined instead, so it still goes when the earlier enquiry is set aside. */
async function justTold(ctx: QueryCtx, row: Row, member: Member): Promise<boolean> {
  const theirs = row.contactId ? await enquiriesOf(ctx, row.orgId, row.contactId, ENQUIRIES_READ) : row.leadId ? await enquiriesOfLead(ctx, row.orgId, row.leadId) : [];
  for (const other of theirs) {
    if (other._id === row._id || other.state !== "waiting" || Math.abs(row.receivedAt - other.receivedAt) >= AGAIN) continue;
    const told = other.emailed?.find((e) => e.to === member);
    if (told && (await ctx.db.get(told.email))?.state === "sent") return true;
  }
  return false;
}

/** With Inbound off, Home shows no enquiry and an email about one would lead nowhere. */
const formsOn = async (ctx: QueryCtx, orgId: Id<"organizations">) => (await formsSetup(ctx, orgId)).module === "on";

/** What waits that this member may have been told of: their own, however many newer ones there are, and the workspace's. */
async function waitingFor(ctx: QueryCtx, orgId: Id<"organizations">, member: Member): Promise<Row[]> {
  return [...new Map([...await enquiriesTo(ctx, orgId, member), ...await waitingEnquiries(ctx, orgId)].map((r) => [r._id, r])).values()];
}

/** The member's email that has yet to go. It is written again from what waits when it is sent. */
async function unsent(ctx: QueryCtx, waiting: readonly Row[], member: Member): Promise<Id<"outboundMessages"> | null> {
  for (const id of new Set(waiting.flatMap((r) => (r.emailed ?? []).flatMap((e) => (e.to === member ? [e.email] : []))))) {
    const email = await ctx.db.get(id);
    if (email?.state === "queued" || email?.state === "held") return id;
  }
  return null;
}

function compose(workspace: string, rows: readonly Row[]) {
  const name = workspace.replace(/[\s\p{Cc}\p{Cf}]+/gu, " ").trim();
  const url = appUrl(), one = rows.length === 1;
  const count = rows.length >= ENQUIRIES_READ ? `${ENQUIRIES_READ} or more` : String(rows.length);
  const latest = rows.reduce((a, b) => (b.receivedAt > a.receivedAt ? b : a));
  return {
    subject: one ? `Someone filled in your website form in ${name}` : `${count} new enquiries from your website in ${name}`,
    body: [
      `${one ? "Someone filled in your website form and waits" : `${count} enquiries from your website wait`} for an answer. Home shows who it is and what they wrote.${url ? `\nRead and answer: ${url}/dashboard/home?enquiry=${latest._id}` : ""}`,
      `This is from ${name}. If the enquiry doesn't show, switch to that workspace first.`,
      url ? "To turn these emails off, open that link and use the switch under Today." : "To turn these emails off, open the bell in Canon and look under Email me.",
    ].join("\n\n"),
  };
}

export const isEnquiryEmail = (row: Doc<"outboundMessages">) => row.module === undefined && row.channel === "email" && row.cause.startsWith(CAUSE);

/** Asked again at each send: an enquiry can be answered, get an owner or be erased while the email waits, and a role or a choice can change. */
export async function enquiryEmailVerdict(ctx: MutationCtx, email: Doc<"outboundMessages">): Promise<Verdict | null> {
  const org = await ctx.db.get(email.orgId);
  if (!org || org.clerkDeletedAt || !("member" in email.to)) return { state: "refused", reason: "The workspace is gone." };
  const member = email.to.member;
  if (await noticeMode(ctx, org._id, member, ENQUIRY_SOURCE) === "off") return { state: "refused", reason: "The member turned off emails about enquiries." };
  if (!(await formsOn(ctx, org._id))) return { state: "refused", reason: "Inbound is off." };
  const rows: Row[] = [];
  for (const row of await waitingFor(ctx, org._id, member)) if (row.emailed?.some((e) => e.email === email._id) && await answers(ctx, row, member)) rows.push(row);
  if (!rows.length) return { state: "refused", reason: "Every enquiry it was about is taken care of." };
  const now = Date.now(), next = email.sendNow ? now : await nextAt(ctx, email, now);
  if (next > now) return { state: "held", notBefore: next, reason: "Waits a little, so that many enquiries make few emails." };
  const { subject, body: text } = compose(org.name, rows);
  email.rendered = { subject, text };
  await ctx.db.patch(email._id, { rendered: email.rendered });
  return null;
}

/** When the member may get another one. */
async function nextAt(ctx: QueryCtx, email: Doc<"outboundMessages">, now: number): Promise<number> {
  const sent = (await ctx.db.query("outboundMessages").withIndex("by_orgId_and_target_and_claimedAt", (q) => q.eq("orgId", email.orgId).eq("target", email.target).gte("claimedAt", now - DAY)).order("desc").take(SENT_READ))
    .filter((r) => r._id !== email._id && isEnquiryEmail(r) && WENT.has(r.state));
  return sent.length ? sent[0].claimedAt! + gapAfter(sent.length) : now;
}

/** Whether the caller gets these emails; null where there is nothing to choose: no website forms here, or no way to send email. On an own install the screen says why none can go yet. */
export const emailChoice = query({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user || !(await formsOn(ctx, user.orgId))) return null;
    if (!integrationEnabled("ownMailbox") && (await noticeRoute(ctx, user.orgId, user._id)).by === null) return null;
    return { moduleId: ENQUIRY_SOURCE, on: await noticeMode(ctx, user.orgId, user._id, ENQUIRY_SOURCE) !== "off" };
  },
});
