/**
 * The replies that come first in Home's Today: the buyers who answered the caller's linked inbox and still wait (lib/buyerReplies.ts), with what
 * the caller may see of the person, their company and its open deals. It needs no AI plan and holds no message text.
 */
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { action, internalQuery, mutation, query, type ActionCtx, type QueryCtx } from "./_generated/server";
import { peopleByEmail, rowsById } from "./associations";
import { currentContact } from "./dealCommittee";
import { getCurrentUser, requireUser } from "./lib";
import { hiddenFields, may, type Access } from "./lib/access";
import { finishReply, waitingNotices, waitingReplies } from "./lib/buyerReplies";
import { contactRules, waysToWrite } from "./lib/contactRules";
import { emailMessageKey, emailReceivedKey } from "./lib/conversations/intake";
import { ownerThreadWith } from "./lib/conversations/store";
import { colleagueName, sameColleague, writerOf, type Colleague } from "./lib/email/colleagues";
import type { ReplyClass } from "./lib/email/replies";
import { nextMeetings } from "./lib/meetings";
import { accessFor, readAs, readerOf } from "./permissions";
import type { ProjectedThrough, RegisterListRow } from "./lib/objects/listSpec";
import type { RecordClient } from "./lib/recordClient";
import { appendObservations } from "./observations";
import { callerClient, requireCaller, type ActionCaller } from "./records";

/** People listed at once. */
const PEOPLE_MAX = 20;
/** Open deals offered per person. */
const DEALS_MAX = 3;

/** Someone at the buyer's company a reply leads to: who `wrote` it in place of the person emailed, or whom it copied in or named. */
export type WaitingColleague = Pick<Colleague, "how" | "address" | "class" | "backOn"> & {
  /** The notice it is on, for colleagues.add. */
  id: Id<"notifications">; name: string; subject: string; receivedAt: number;
};
export type HomeColleague = WaitingColleague & {
  /** Who they are in Canon, where the caller sees them. */
  contactId: string | null;
  /** The caller may not email them: they asked not to be written to, or their address failed. */
  barred: boolean;
};
export type WaitingReply = {
  /** The person's waiting notices, for `done`: a reply that arrives later stays. */
  ids: Id<"notifications">[];
  /** False when only a colleague wrote: `subject`, `receivedAt` and `inbox` are of that email, and the person said nothing. */
  wrote: boolean;
  colleagues: WaitingColleague[];
  contactId: string; subject: string; class: ReplyClass | null; receivedAt: number; inbox: string;
  /** It answers nothing of the member's: they wrote first. */
  first?: true;
  /** The day (YYYY-MM-DD) they asked to hear from the member again, when they named one. */
  backOn: string | null;
  /** When Canon told the member of the latest of them, for suppressions.release. */
  toldAt: number;
};
export type HomeReply = Omit<WaitingReply, "colleagues"> & {
  colleagues: HomeColleague[];
  person: { name: string; title: string | null };
  /** `customer`: they buy from us already (lib/customers.ts). */
  company: { id: string; name: string; customer?: true } | null;
  /** Their number, unless the workspace may not call it. */
  phone: string | null;
  /** Their number may be texted. */
  mayText?: true;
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
async function waitingFor(ctx: QueryCtx, reader: Awaited<ReturnType<typeof readerOf>>): Promise<WaitingReply[]> {
  if (!reader) return [];
  const { user, access: { userId } } = reader;
  const people = new Map<string, WaitingReply>();
  for (const { notice, reply, contactId } of await waitingReplies(ctx, user.orgId, userId as Id<"users">)) {
    const wrote = !writerOf(reply), held = people.get(contactId);
    const said = { wrote, subject: reply.subject, class: reply.class ?? null, receivedAt: reply.receivedAt, inbox: reply.inbox, ...(reply.first ? { first: true as const } : {}), backOn: reply.backOn ?? null, toldAt: notice.at };
    const row = held ?? { ids: [], contactId, colleagues: [], ...said };
    // What they said themselves goes before what a colleague did, whichever came last.
    const theirs = held && wrote && !held.wrote;
    if (theirs) Object.assign(held, said);
    // The reply `class` is of comes first, for `say`.
    if (theirs) row.ids.unshift(notice._id); else row.ids.push(notice._id);
    for (const c of reply.colleagues ?? []) {
      const at = row.colleagues.findIndex((k) => sameColleague(k, { ...c, name: colleagueName(c) }));
      const them = { ...c, id: notice._id, name: colleagueName(c), subject: reply.subject, receivedAt: reply.receivedAt };
      if (at < 0) row.colleagues.push(them);
      else if (c.how === "wrote" && row.colleagues[at].how !== "wrote") row.colleagues[at] = them;
    }
    people.set(contactId, row);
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
  handler: async (ctx, args): Promise<Array<{ id: Id<"notifications">; contactId: string; name: string; company: string | null; class: ReplyClass | null; /** They wrote first. */ first?: true; /** Who answered in their place. */ writer?: string }>> => {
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
  handler: async (ctx, args): Promise<Array<{ id: Id<"notifications">; contactId: string; class: ReplyClass | null; first?: true; writer?: string }>> => {
    const user = await getCurrentUser(ctx);
    if (!user) return [];
    const { userId } = await accessFor(ctx, user);
    const rows = await Promise.all(args.ids.slice(0, 100).map((id) => ctx.db.get(id)));
    return Promise.all(rows.flatMap((n) => (n?.reply && n.orgId === user.orgId && n.userId === userId ? [{ id: n._id, reply: n.reply }] : []))
      .map(async ({ id, reply }) => {
        const writer = writerOf(reply);
        return { id, contactId: await currentContact(ctx, user.orgId, reply.contactId) ?? reply.contactId, class: (writer ?? reply).class ?? null, ...(reply.first ? { first: true as const } : {}), ...(writer ? { writer: colleagueName(writer) } : {}) };
      }));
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

export const waitingInFull = internalQuery({ args: { as: v.optional(readAs) }, handler: async (ctx, { as }) => waitingFor(ctx, await readerOf(ctx, as)) });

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
    const latest = (await waitingReplies(ctx, user.orgId, user._id)).find((r) => r.contactId === contactId && !writerOf(r.reply))?.reply;
    if (!latest || latest.class === "unsubscribe") return null;
    const thread = await ownerThreadWith(ctx, user.orgId, user._id, latest.messageId, ANSWER_FROM);
    return { subject: latest.subject, receivedAt: latest.receivedAt, inbox: latest.inbox, messages: thread.sort((a, b) => a.at - b.at).map(({ from, direction, text }) => ({ from, direction, text })) };
  },
});

/** What Home says of a person it lists, as the caller may see it. */
export type HomePerson = Pick<HomeReply, "person" | "company" | "phone" | "mayText" | "personMayCall" | "deals"> & {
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
  const [rules, ways] = await Promise.all([
    contactRules(ctx, orgId, "phone", phones, seen),
    phones.some(Boolean) ? waysToWrite(ctx, orgId, seen.map((id) => ({ id, values: contacts.get(id)!.values })), false) : [],
  ]);
  return new Map(await Promise.all(seen.map(async (contactId, i): Promise<[string, HomePerson]> => {
    const company = companyOf(contactId);
    const { own, deals } = await openDealsOf(ctx, caller, contactId, company);
    return [contactId, {
      person: { name: contacts.get(contactId)!.title || "This person", title: textOf(contactId, "title") },
      company: company ? { id: company.id, name: company.title || company.id, ...(company.values.isCustomer === true && { customer: true as const }) } : null,
      phone: rules[i] === "open" ? phones[i] : null,
      ...(phones[i] && rules[i] === "open" && ways[i]!.text ? { mayText: true } : {}),
      ...(phones[i] && rules[i] === "person" ? { personMayCall: true } : {}),
      deals: deals.slice(0, DEALS_MAX),
      onDeals: own ? deals.map((d) => d.id) : [],
      companyRef: company ? companyRef(company) : null,
      email: textOf(contactId, "email"),
    }];
  })));
}

/** The colleagues on these rows, by address: who of them is in Canon as the caller sees it, and whom they may not email. */
async function knownColleagues(ctx: ActionCtx, caller: Awaited<ReturnType<typeof requireCaller>>, colleagues: readonly WaitingColleague[]): Promise<HomeColleague[]> {
  const addresses = [...new Set(colleagues.flatMap((c) => c.address ?? []))];
  const people = addresses.length && !hiddenFields(caller.access, "contact").includes("email") ? await peopleByEmail(callerClient(ctx, caller), caller.orgId, addresses) : new Map<string, RegisterListRow[]>();
  const rules = await contactRules(ctx, caller.orgId as Id<"organizations">, "email", addresses, addresses.map((a) => people.get(a)?.[0]?.id ?? null));
  return colleagues.map((c) => {
    const row = c.address ? people.get(c.address)?.[0] : undefined;
    return { ...c, name: row?.title || c.name, contactId: row?.id ?? null, barred: c.class === "unsubscribe" || (c.address !== undefined && rules[addresses.indexOf(c.address)] !== "open") };
  });
}

export const forHome = action({
  /** One person's, for their page. */
  args: { contactId: v.optional(v.string()) },
  handler: async (ctx, args): Promise<HomeReplies> => repliesOnHome(ctx, await requireCaller(ctx, { read: true }), args),
});

/** The same as `forHome` for a caller already known: the morning email reads it as its member (homeMorningRead.ts). */
export async function repliesOnHome(ctx: ActionCtx, caller: ActionCaller, args: { contactId?: string }): Promise<HomeReplies> {
  const rows = (await ctx.runQuery(internal.buyerReplies.waitingInFull, { as: caller.as })).filter((r: WaitingReply) => !args.contactId || r.contactId === args.contactId);
  const people = await homePeople(ctx, caller, rows.map((r) => r.contactId));
  const { next: meetings, projectedThrough } = await nextMeetings(callerClient(ctx, caller), caller.access, caller.orgId, [...people.keys()], Date.now());
  const colleagues = await knownColleagues(ctx, caller, rows.flatMap((r) => (people.has(r.contactId) ? r.colleagues : [])));
  return { projectedThrough, rows: rows.flatMap((r) => {
    const p = people.get(r.contactId);
    return p ? [{ ...r, colleagues: colleagues.splice(0, r.colleagues.length), person: p.person, company: p.company, phone: p.phone, ...(p.mayText && { mayText: true as const }), ...(p.personMayCall && { personMayCall: true as const }), deals: p.deals, meetingAt: meetings.get(r.contactId) ?? null }] : [];
  }) };
}

/**
 * What a reply of the caller's says, in their own words for it: where Canon couldn't tell, or read it wrong. Home, the
 * person's page and What gets answers then go by it. A stop isn't said here: suppressions.record holds the person back.
 * Nor is a colleague's answer, which says nothing of the person it is kept on.
 */
export const say = mutation({
  args: { id: v.id("notifications"), class: v.union(v.literal("interested"), v.literal("not_now"), v.literal("not_interested")) },
  handler: async (ctx, args): Promise<boolean> => {
    const user = await requireUser(ctx);
    const notice = await ctx.db.get(args.id);
    if (!notice?.reply || notice.userId !== user._id || notice.orgId !== user.orgId || notice.reply.class === "unsubscribe" || writerOf(notice.reply)) return false;
    const { backOn, ...reply } = notice.reply;
    await ctx.db.patch(notice._id, { reply: { ...reply, class: args.class, ...(backOn && args.class === "not_now" ? { backOn } : {}) } });
    const lines = await Promise.all([emailReceivedKey(reply.messageId), emailMessageKey(reply.messageId)].map((key) => ctx.db.query("observations")
      .withIndex("by_orgId_subjectContactId_bodyKey", (q) => q.eq("orgId", user.orgId).eq("subject.contactId", reply.contactId).eq("body.key", key)).first()));
    const line = lines.find((l) => l);
    // Their timeline says it too. A teammate's copy of the same email is theirs to read.
    if (line?.body.type === "email" && (line.body.event.kind === "received" || line.body.event.kind === "message") && line.body.event.userId === user._id && line.body.event.class !== "unsubscribe") {
      await ctx.db.patch(line._id, { body: { ...line.body, event: { ...line.body.event, class: args.class } } });
      const lead = `gmail:${reply.messageId}`;
      if (args.class === "interested" && !(await ctx.db.query("observations").withIndex("by_orgId_subjectContactId_bodyKey", (q) => q.eq("orgId", user.orgId).eq("subject.contactId", reply.contactId).eq("body.key", lead)).first())) {
        await appendObservations(ctx, user.orgId, { object: "contact", contactId: reply.contactId }, { kind: "pipeline", ref: "email" }, [
          { observedAt: Date.now(), occurredAt: line.occurredAt, body: { type: "hot_lead", key: lead, provider: "gmail", userId: user._id, reply: "" } },
        ]);
      }
    }
    return true;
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
