/**
 * The replies that come first in Home's Today: the buyers who answered the caller's linked inbox and still wait (lib/buyerReplies.ts), with what
 * the caller may see of the person, their company and its open deals. It needs no AI plan and holds no message text.
 */
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { action, internalQuery, mutation, query, type ActionCtx, type QueryCtx } from "./_generated/server";
import { rowsById } from "./associations";
import { currentContact } from "./dealCommittee";
import { getCurrentUser, requireUser } from "./lib";
import { hiddenFields, may, type Access } from "./lib/access";
import { finishReply, waitingNotices, waitingReplies } from "./lib/buyerReplies";
import { contactRules } from "./lib/contactRules";
import { ownerThreadWith } from "./lib/conversations/store";
import type { ReplyClass } from "./lib/email/replies";
import { nextMeetings } from "./lib/meetings";
import { accessFor } from "./permissions";
import type { ProjectedThrough, RegisterListRow } from "./lib/objects/listSpec";
import type { RecordClient } from "./lib/recordClient";
import { callerClient, requireCaller } from "./records";

/** People listed at once. */
const PEOPLE_MAX = 20;
/** Open deals offered per person. */
const DEALS_MAX = 3;

export type WaitingReply = {
  /** The person's waiting notices, for `done`: a reply that arrives later stays. */
  ids: Id<"notifications">[];
  contactId: string; subject: string; class: ReplyClass | null; receivedAt: number; inbox: string;
  /** The day (YYYY-MM-DD) they asked to hear from the member again, when they named one. */
  backOn: string | null;
  /** When Canon told the member of the latest of them, for suppressions.release. */
  toldAt: number;
};
export type HomeReply = WaitingReply & {
  person: { name: string; title: string | null };
  /** `customer`: they buy from us already (lib/customers.ts). */
  company: { id: string; name: string; customer?: true } | null;
  /** Their number, unless the workspace may not call it. */
  phone: string | null;
  /** The caller is an agent and only its person may call their number, which is on Home. */
  personMayCall?: true;
  /** Open deals they are on, else their company's. */
  deals: Array<{ id: string; name: string }>;
  /** When the next meeting planned with them starts. */
  meetingAt: number | null;
};
/** `projectedThrough` is what `meetingAt` includes, null when no meeting was read. */
export type HomeReplies = { rows: HomeReply[]; projectedThrough: ProjectedThrough | null };

/** One entry per person, as their latest reply reads. In a "view as" preview, the member previewed's, like the bell. */
async function waitingFor(ctx: QueryCtx, user: Doc<"users"> | null): Promise<WaitingReply[]> {
  if (!user) return [];
  const { userId } = await accessFor(ctx, user);
  const people = new Map<string, WaitingReply>();
  for (const { notice, reply, contactId } of await waitingReplies(ctx, user.orgId, userId as Id<"users">)) {
    const held = people.get(contactId);
    if (held) held.ids.push(notice._id);
    else people.set(contactId, { ids: [notice._id], contactId, subject: reply.subject, class: reply.class ?? null, receivedAt: reply.receivedAt, inbox: reply.inbox, backOn: reply.backOn ?? null, toldAt: notice.at });
  }
  return [...people.values()];
}

/**
 * The caller's waiting notices by id and nothing else, so a page notices a new reply by itself. Who replied comes from
 * forHome, which checks that the caller still sees the person: the notice may be older than what they see today.
 */
export const waiting = query({
  args: {},
  handler: async (ctx): Promise<Id<"notifications">[]> => {
    const user = await getCurrentUser(ctx);
    return user ? (await waitingNotices(ctx, user.orgId, (await accessFor(ctx, user)).userId as Id<"users">)).map((n) => n._id) : [];
  },
});
/** The people of these replies whom the caller sees now, and their companies. Someone hidden or archived is in neither. */
async function seenNow(client: RecordClient, access: Access, orgId: string, contactIds: string[]) {
  const contacts = await rowsById(client, orgId, "contact", contactIds);
  const companies = may(access, "account", "read")
    ? await rowsById(client, orgId, "account", [...contacts.values()].flatMap((c) => c.accountId ?? [])) : new Map<string, RegisterListRow>();
  const companyOf = (contactId: string) => companies.get(contacts.get(contactId)?.accountId ?? "");
  return { contacts, companyOf };
}

/** Who the caller's reply notices are about, for the bell. The notices themselves name nobody (lib/buyerReplies.ts). */
export const named = action({
  args: { ids: v.array(v.id("notifications")) },
  handler: async (ctx, args): Promise<Array<{ id: Id<"notifications">; contactId: string; name: string; company: string | null; class: ReplyClass | null }>> => {
    const caller = await requireCaller(ctx, { read: true });
    if (!may(caller.access, "contact", "read")) return [];
    const told = await ctx.runQuery(internal.buyerReplies.toldOf, args);
    if (!told.length) return [];
    const { contacts, companyOf } = await seenNow(callerClient(ctx, caller), caller.access, caller.orgId, told.map((n) => n.contactId));
    return told.flatMap((n) => {
      const contact = contacts.get(n.contactId);
      return contact ? [{ ...n, name: contact.title || "This person", company: companyOf(n.contactId)?.title || null }] : [];
    });
  },
});
/** The caller's own reply notices among `ids`, each under the person it is about now. */
export const toldOf = internalQuery({
  args: { ids: v.array(v.id("notifications")) },
  handler: async (ctx, args): Promise<Array<{ id: Id<"notifications">; contactId: string; class: ReplyClass | null }>> => {
    const user = await getCurrentUser(ctx);
    if (!user) return [];
    const { userId } = await accessFor(ctx, user);
    const rows = await Promise.all(args.ids.slice(0, 100).map((id) => ctx.db.get(id)));
    return Promise.all(rows.flatMap((n) => (n?.reply && n.orgId === user.orgId && n.userId === userId ? [{ id: n._id, reply: n.reply }] : []))
      .map(async ({ id, reply }) => ({ id, contactId: await currentContact(ctx, user.orgId, reply.contactId) ?? reply.contactId, class: reply.class ?? null })));
  },
});

/** How a deals read names a company: its register id, and what finds its CRM accounts. */
export const companyRef = (company: RegisterListRow) => ({
  companyId: company.id, ...(company.stream ? { stream: company.stream } : {}), ...(typeof company.values.domain === "string" && company.values.domain ? { domain: company.values.domain } : {}),
});

/** The open deals the person is on that the caller sees (`own`), else their company's. */
export async function openDealsOf(ctx: ActionCtx, caller: { orgId: string; access: Access }, contactId: string | null, company: RegisterListRow | undefined): Promise<{ own: boolean; deals: Array<{ id: string; name: string }> }> {
  const none = { own: false, deals: [] };
  if (!may(caller.access, "deal", "read")) return none;
  const orgId = caller.orgId as Id<"organizations">;
  const own = contactId ? (await ctx.runQuery(internal.dealCommittee.dealsOfContact, { orgId, contactId, access: caller.access })).filter((d) => d.outcome === "open") : [];
  if (own.length) return { own: true, deals: own.map((d) => ({ id: d.streamId, name: d.name })) };
  if (!company || hiddenFields(caller.access, "deal").includes("companyId")) return none;
  return { own: false, deals: (await ctx.runQuery(internal.deals.forCompanyAdmitted, {
    orgId, ...companyRef(company), access: caller.access,
  })).flatMap((d) => (d.isClosed || !d.streamId ? [] : [{ id: d.streamId as string, name: d.name }])) };
}

export const waitingInFull = internalQuery({ args: {}, handler: async (ctx) => waitingFor(ctx, await getCurrentUser(ctx)) });

/** Messages of the conversation a drafted answer is written from. */
const ANSWER_FROM = 10;
/**
 * The caller's latest waiting reply from this person and the conversation it is in, to draft an answer
 * (emailDraftActions.answer). `messages` is empty when Canon holds no text of it: reading their messages is off.
 */
export const toAnswer = internalQuery({
  args: { contactId: v.string() },
  handler: async (ctx, { contactId }): Promise<{ subject: string; receivedAt: number; inbox: string; messages: Array<{ from: string; direction: "us" | "them"; text: string }> } | null> => {
    const user = await getCurrentUser(ctx);
    if (!user) return null;
    const latest = (await waitingReplies(ctx, user.orgId, user._id)).find((r) => r.contactId === contactId)?.reply;
    if (!latest || latest.class === "unsubscribe") return null;
    const thread = await ownerThreadWith(ctx, user.orgId, user._id, latest.messageId, ANSWER_FROM);
    return { subject: latest.subject, receivedAt: latest.receivedAt, inbox: latest.inbox, messages: thread.sort((a, b) => a.at - b.at).map(({ from, direction, text }) => ({ from, direction, text })) };
  },
});

/** What Home says of a person it lists, as the caller may see it. */
export type HomePerson = Pick<HomeReply, "person" | "company" | "phone" | "personMayCall" | "deals"> & {
  /** Open deals they are on themselves. */
  onDeals: string[];
  /** Their company, for another read of its deals. */
  companyRef: ReturnType<typeof companyRef> | null;
  email: string | null;
};

/** These people as Home lists them, in the order asked for, at most PEOPLE_MAX of them. Someone the caller can't see now is left out. */
export async function homePeople(ctx: ActionCtx, caller: Awaited<ReturnType<typeof requireCaller>>, contactIds: string[]): Promise<Map<string, HomePerson>> {
  if (!contactIds.length || !may(caller.access, "contact", "read")) return new Map();
  const orgId = caller.orgId as Id<"organizations">;
  const client = callerClient(ctx, caller);
  const { contacts, companyOf } = await seenNow(client, caller.access, orgId, contactIds);
  const seen = contactIds.filter((id) => contacts.has(id)).slice(0, PEOPLE_MAX);
  const textOf = (contactId: string, field: string) => { const x = contacts.get(contactId)!.values[field]; return typeof x === "string" && x.trim() ? x.trim() : null; };
  const phones = seen.map((id) => textOf(id, "phone"));
  // The same check as the rest of Home's call list (callList.forHome).
  const rules = await contactRules(ctx, orgId, "phone", phones, seen);
  return new Map(await Promise.all(seen.map(async (contactId, i): Promise<[string, HomePerson]> => {
    const company = companyOf(contactId);
    const { own, deals } = await openDealsOf(ctx, caller, contactId, company);
    return [contactId, {
      person: { name: contacts.get(contactId)!.title || "This person", title: textOf(contactId, "title") },
      company: company ? { id: company.id, name: company.title || company.id, ...(company.values.isCustomer === true && { customer: true as const }) } : null,
      phone: rules[i] === "open" ? phones[i] : null,
      ...(phones[i] && rules[i] === "person" ? { personMayCall: true } : {}),
      deals: deals.slice(0, DEALS_MAX),
      onDeals: own ? deals.map((d) => d.id) : [],
      companyRef: company ? companyRef(company) : null,
      email: textOf(contactId, "email"),
    }];
  })));
}

export const forHome = action({
  /** One person's, for their page. */
  args: { contactId: v.optional(v.string()) },
  handler: async (ctx, args): Promise<HomeReplies> => {
    const caller = await requireCaller(ctx, { read: true });
    const rows = (await ctx.runQuery(internal.buyerReplies.waitingInFull, {})).filter((r: WaitingReply) => !args.contactId || r.contactId === args.contactId);
    const people = await homePeople(ctx, caller, rows.map((r) => r.contactId));
    const { next: meetings, projectedThrough } = await nextMeetings(callerClient(ctx, caller), caller.access, caller.orgId, [...people.keys()], Date.now());
    return { projectedThrough, rows: rows.flatMap((r) => {
      const p = people.get(r.contactId);
      return p ? [{ ...r, person: p.person, company: p.company, phone: p.phone, ...(p.personMayCall && { personMayCall: true as const }), deals: p.deals, meetingAt: meetings.get(r.contactId) ?? null }] : [];
    }) };
  },
});

/** The caller has dealt with these replies. */
export const done = mutation({
  args: { ids: v.array(v.id("notifications")) },
  handler: async (ctx, args): Promise<number> => {
    const user = await requireUser(ctx);
    const rows = (await Promise.all(args.ids.slice(0, 100).map((id) => ctx.db.get(id)))).filter((n) => n?.userId === user._id && n.orgId === user.orgId && n.reply?.state === "waiting");
    for (const n of rows) await finishReply(ctx, n!, Date.now());
    return rows.length;
  },
});
