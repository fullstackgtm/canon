/**
 * The buyers who never answered an email, LinkedIn message or text the caller sent by hand, for Home's Today
 * (lib/unanswered.ts), and the record of one sent outside Canon: from the caller's own mail program or phone, or by
 * themselves on LinkedIn. It needs no AI plan and no linked account, and sends nothing.
 */
import { offerV } from "./lib/calendar/offerRows";
import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { action, internalMutation, internalQuery, mutation, query, type ActionCtx, type QueryCtx } from "./_generated/server";
import { rowsById } from "./associations";
import { currentContact } from "./dealCommittee";
import { homePeople, type HomePerson } from "./buyerReplies";
import { agentAttribution, getCurrentUser, requireUser } from "./lib";
import { hiddenFields, type Access } from "./lib/access";
import { readableTexts } from "./lib/conversations/store";
import { ACTIVITY_OBJECTS, linkedActivityPages, type LedgerActivity } from "./lib/activities";
import { answerReplies } from "./lib/buyerReplies";
import { overdueFrom } from "./lib/callList";
import { identifiersOf, leftAlone, type WriteBy } from "./lib/contactRules";
import { BODY_MAX, SUBJECT_MAX, validAddress } from "./lib/email/compose";
import { readCc } from "./lib/email/deal";
import { dealPart, takeFiles, writableDeal } from "./lib/email/dealMail";
import { SILENT_DAYS } from "./lib/email/silence";
import { dialable } from "./contactHistory";
import { publicIdentifierOf } from "./lib/linkedin/cadence";
import type { ProjectedThrough } from "./lib/objects/listSpec";
import { lowestThrough } from "./lib/collections";
import { didNotHappen } from "./lib/plays/model";
import { unreadMail, type Unread } from "./lib/connectionStops";
import { textAppValidator, type Observation } from "./lib/signals/observations";
import type { TextApp } from "./lib/textNumbers";
import { normalizeSuppression } from "./lib/suppressions/domain";
import { suppressionRow } from "./lib/suppressions/store";
import { awaitAnswer, namesNoEmail, ownKey, rowOf, sentEmail, unansweredBy, waitingRows, type SentEmail } from "./lib/unanswered";
import { asListError } from "./objects";
import { markOnboardingStep } from "./onboarding";
import { appendObservations } from "./observations";
import { accessFor, readAs, readerOf } from "./permissions";
import { callerClient, clientFor, requireCaller, type ActionCaller } from "./records";

const DAY = 86_400_000;
/** Waiting emails a page watches. */
const WAITING_READ = 1000;
/** People whose activities one read covers, so a busy one can't crowd out the rest. */
const PEOPLE_PER_READ = 10;
/** The same message, said to be sent or received once more this soon, was one. */
const SAID_TWICE_MS = 5 * 60_000;
/** Activities read from the people's own links. */
const EDGE_ACTIVITIES = 200;

type Email = {
  id: Id<"unansweredEmails">; /** A LinkedIn message or a text has no subject. */ channel: WriteBy; /** The app a text went out of. */ app?: TextApp; contactId: string; subject: string | null; sentAt: number;
  /** Sent from the caller's own mail program, phone or on LinkedIn, as they recorded: Canon sees no reply to it. */
  own: boolean;
  /** The address it went to failed, and nobody has said since that it works. */
  failed: boolean;
  /** When the follow-ups the caller planned to them ended without an answer. A `subject` of null: Canon saw no email of them. */
  endedAt: number | null;
  /** This one email was turned away, for a full mailbox or a policy, say, or nothing proved that its address is dead. */
  returned: boolean;
  /** Their auto-reply said they are back on this day (YYYY-MM-DD). */
  backOn: string | null;
  /** The mailbox it went out of has mail Canon has not read, so an answer may be there: since when, and until when (null: still). */
  unread: Unread | null;
};
export type HomeUnanswered = Email & Pick<HomePerson, "person" | "company" | "phone" | "mayText" | "personMayCall" | "deals"> & {
  /** They have an address other than the one that failed. */
  newAddress: boolean;
  /** The address they have now is one an email failed at, whoever sent it: Canon won't write there (convex/failedEmails.ts). */
  addressFailed: boolean;
};
export type Unanswered = { rows: HomeUnanswered[]; projectedThrough: ProjectedThrough };
/** The caller's latest email, LinkedIn message or text to one person, while they have not answered. */
export type LastEmail = Email & { subject: string; /** "" for one sent from the mailbox itself, whose text Canon has only when it reads that mailbox. */ body: string; to: string; /** The mailbox and send a new email in the same thread follows; null for one sent elsewhere. */ sent: { id: Id<"emailSends">; accountId: Id<"emailAccounts"> } | null };

/**
 * Each email that waits, when Home may bring it up and the mail Canon has not read since, and nothing else, so a page
 * notices one sent, put off or done, and a mailbox that stopped or was caught up on.
 * The page compares the times itself: a query runs again when its data changes, not when time passes. Who they are
 * comes from forHome, with the caller's access as it is then.
 */
export const waiting = query({
  args: {},
  handler: async (ctx): Promise<Array<{ id: Id<"unansweredEmails">; showAt: number; unread: string | null }>> => {
    const user = await getCurrentUser(ctx);
    if (!user) return [];
    const { userId } = await accessFor(ctx, user);
    const unread = await unreadMail(ctx, user.orgId, userId as Id<"users">);
    return (await waitingRows(ctx, user.orgId, userId as Id<"users">, Date.now()).take(WAITING_READ)).map((r) => {
      const gap = unread({ sentAt: r.at, accountId: null });
      return { id: r._id, showAt: r.showAt, unread: gap && `${gap.from}-${gap.until ?? ""}` };
    });
  },
});

/** Whether the caller has an email to anyone on record, whatever came of it. */
export const everSent = query({
  args: {},
  handler: async (ctx): Promise<boolean> => {
    const user = await getCurrentUser(ctx);
    if (!user) return false;
    const { userId } = await accessFor(ctx, user);
    return await ctx.db.query("unansweredEmails").withIndex("by_orgId_and_userId_and_contactId", (q) => q.eq("orgId", user.orgId).eq("userId", userId as Id<"users">)).first() !== null;
  },
});

const emailV = v.object({
  id: v.id("unansweredEmails"), channel: v.union(v.literal("email"), v.literal("linkedin"), v.literal("text")), app: v.optional(textAppValidator), contactId: v.string(), subject: v.union(v.string(), v.null()), sentAt: v.number(), endedAt: v.union(v.number(), v.null()), own: v.boolean(), failed: v.boolean(), returned: v.boolean(), backOn: v.union(v.string(), v.null()), to: v.string(),
  unread: v.union(v.null(), v.object({ address: v.string(), from: v.number(), until: v.union(v.number(), v.null()) })),
});

/**
 * What came of an email's delivery. It failed for good only while its address is marked (failedEmails.ts): a hard bounce
 * without a mark is one Canon can't tie to that address, or one from before it kept marks, or a person said the address
 * works. Whoever sent it can still say that it came back.
 */
async function delivery(ctx: QueryCtx, orgId: Id<"organizations">, { silence, to }: SentEmail): Promise<{ failed: boolean; returned: boolean }> {
  const value = silence.failed && to ? normalizeSuppression("email", to) : null;
  const mark = value ? await suppressionRow(ctx, orgId, "email", value, "bounce") : null;
  const failed = mark?.state === "active";
  return { failed, returned: !failed && (silence.failed || silence.returned) };
}

export const unanswered = internalQuery({
  // The caller's clock, so an answer kept from an earlier moment is not used again.
  args: { now: v.number(), as: v.optional(readAs) },
  returns: v.array(emailV),
  handler: async (ctx, { now, as }) => {
    const reader = await readerOf(ctx, as);
    if (!reader) return [];
    const { user, access: { userId } } = reader;
    return Promise.all((await unansweredBy(ctx, user.orgId, userId as Id<"users">, now)).map(async (e) => ({
      id: e.row._id, channel: e.channel, ...(e.app && { app: e.app }), contactId: e.contactId, subject: namesNoEmail(e.row.key) ? null : e.subject, sentAt: e.row.at, endedAt: e.row.endedAt ?? null, own: e.own, ...await delivery(ctx, user.orgId, e), backOn: e.silence.backOn, to: e.to, unread: e.unread,
    })));
  },
});


/** Everyone the caller should hear is silent, minus those called or met since, or with a follow-up planned. */
export const forHome = action({
  args: {},
  handler: async (ctx): Promise<Unanswered> => unansweredOnHome(ctx, await requireCaller(ctx, { read: true })),
});

/** The same as `forHome` for a caller already known: the morning email reads it as its member (homeMorningRead.ts). */
export async function unansweredOnHome(ctx: ActionCtx, caller: ActionCaller): Promise<Unanswered> {
  const emails = await ctx.runQuery(internal.unanswered.unanswered, { now: Date.now(), as: caller.as });
  const orgId = caller.orgId as Id<"organizations">;
  const people = await homePeople(ctx, caller, emails.map((e) => e.contactId));
  const known = [...people].map(([contactId, p]) => ({ contactId, ...(p.companyRef ? { company: p.companyRef } : {}) }));
  const lostAt = known.length ? await ctx.runQuery(internal.dealCommittee.lostAtOf, { orgId, people: known, access: caller.access }) : [];
  const lost = new Map(known.map((k, i) => [k.contactId, lostAt[i] ?? 0]));
  // An email about a deal lost since no longer waits for an answer. One sent after the loss does.
  const seen = emails.filter((e) => people.has(e.contactId) && lost.get(e.contactId)! <= e.sentAt);
  if (!seen.length) return { rows: [], projectedThrough: {} };
  // Everything on file, also what the caller's role hides: it only decides who is left out, and is never returned.
  const onFile = await rowsById(clientFor(ctx), orgId, "contact", seen.map((e) => e.contactId));
  const [followed, held] = await Promise.all([
    followedUp(ctx, caller, seen, people),
    ctx.runQuery(internal.suppressions.checkIdentifiers, {
      // Writing again unasked is outreach: unsubscribes count, whoever asks.
      orgId, purpose: "automated_outreach",
      // Under the address they have now, and the one the email went to.
      identifiers: seen.flatMap((e) => [{ contactId: e.contactId, ...identifiersOf(onFile.get(e.contactId)?.values) }, e.to ? { email: e.to } : {}]),
    }),
  ]);
  return {
    projectedThrough: followed.through,
    rows: seen.flatMap(({ to, ...e }, i) => {
      const { person, company, phone, mayText, personMayCall, deals, email } = people.get(e.contactId)!;
      // On any do-not-contact list. A failed address is what the row says, not a reason to hide it.
      const barred = leftAlone(held[2 * i]) || leftAlone(held[2 * i + 1]);
      return barred || followed.ids.has(e.contactId) ? [] : [{ ...e, person, company, phone, ...(mayText && { mayText }), ...(personMayCall && { personMayCall }), deals, newAddress: Boolean(email && to && email.toLowerCase() !== to.toLowerCase()),
        addressFailed: e.channel === "email" && held[2 * i]!.email.reasons.some((r) => r.code === "suppression.bounce") }];
    }),
  };
}

/** Which of these people were called or met since their email, or have a meeting or a dated task ahead, on them or on a deal they are on. */
async function followedUp(ctx: ActionCtx, caller: Awaited<ReturnType<typeof requireCaller>>, emails: ReadonlyArray<{ contactId: string; sentAt: number; endedAt: number | null }>, people: ReadonlyMap<string, HomePerson>) {
  const orgId = caller.orgId as Id<"organizations">;
  const client = callerClient(ctx, caller);
  const contactIds = emails.map((e) => e.contactId);
  const batches = Array.from({ length: Math.ceil(contactIds.length / PEOPLE_PER_READ) }, (_, i) => contactIds.slice(i * PEOPLE_PER_READ, (i + 1) * PEOPLE_PER_READ));
  const dealIds = [...new Set(contactIds.flatMap((id) => people.get(id)!.onDeals))];
  const edgeIds = await ctx.runQuery(internal.activityTargets.aboutRecords, { orgId, toIds: contactIds, limit: EDGE_ACTIVITIES });
  // A list may not filter on a field the caller's role hides.
  const reads = (field: "contactId" | "dealId") => !ACTIVITY_OBJECTS.some((object) => hiddenFields(caller.access, object).includes(field));
  const pages = await asListError(() => linkedActivityPages(client, orgId, [
    ...(reads("contactId") ? batches.map((id) => ({ field: "contactId" as const, id })) : []),
    ...(reads("dealId") ? [{ field: "dealId" as const, id: dealIds }] : []),
    { field: "id", id: edgeIds },
  ]));
  const activities = [...new Map(pages.flatMap((p) => p.activities).map((a) => [a.id, a])).values()];
  const named: Record<string, string[]> = Object.assign({}, ...pages.map((p) => p.lookups));
  const linked = await ctx.runQuery(internal.activityTargets.targetsOf, { orgId, activityIds: activities.map((a) => a.id) });
  const about = new Map(activities.map((a) => [a.id, new Set([...(named[a.id] ?? []), ...(linked[a.id] ?? [])])]));
  const planned = overdueFrom(Date.now());
  const follows = (a: LedgerActivity, sentAt: number) => a.kind === "call" ? a.at >= sentAt
    : a.kind === "meeting" ? a.startAt >= sentAt && !didNotHappen(a.outcome)
      : a.kind === "task" && a.status !== "completed" && a.dueDate !== null && a.dueDate >= planned;
  const ids = new Set(emails.filter(({ contactId, sentAt, endedAt }) => activities.some((a) => {
    // Calls that were part of their follow-ups don't count as one since.
    if (!follows(a, endedAt ?? sentAt)) return false;
    const on = about.get(a.id)!;
    // What is planned on their deal is about them, unless it names someone else on it.
    return on.has(contactId) || (a.kind === "task" && people.get(contactId)!.onDeals.some((id) => on.has(id)) && ![...on].some((id) => id.startsWith("con_")));
  })).map((e) => e.contactId));
  return { ids, through: lowestThrough(pages.map((p) => p.projectedThrough).filter((p) => Object.keys(p).length > 0)) };
}

export const lastOf = internalQuery({
  args: { contactId: v.string() },
  handler: async (ctx, { contactId }): Promise<LastEmail | null> => {
    const user = await getCurrentUser(ctx);
    if (!user) return null;
    const access = await accessFor(ctx, user);
    const { userId } = access;
    const row = await ctx.db.query("unansweredEmails").withIndex("by_orgId_and_userId_and_contactId", (q) => q.eq("orgId", user.orgId).eq("userId", userId as Id<"users">).eq("contactId", contactId)).first();
    const email = row && !namesNoEmail(row.key) && await sentEmail(ctx, row);
    if (!email || email.silence.answered || email.silence.refused) return null;
    const sendId = email.own ? null : ctx.db.normalizeId("emailSends", row.key.slice("email:".length));
    const send = sendId && await ctx.db.get(sendId);
    // The text of one sent from the mailbox itself is there only when conversation intake read it.
    const read = email.body ? undefined : (await readableTexts(ctx, access, user.orgId, [row.key]))[row.key];
    return {
      id: row._id, channel: email.channel, ...(email.app && { app: email.app }), contactId, subject: email.subject, sentAt: row.at, endedAt: row.endedAt ?? null, own: email.own, ...await delivery(ctx, user.orgId, email), backOn: email.silence.backOn, body: read && "text" in read ? read.text : email.body, to: email.to, unread: email.unread,
      sent: send ? { id: send._id, accountId: send.accountId } : null,
    };
  },
});

/** The caller's latest unanswered email to a person, to have in view while they write again. */
export const last = action({
  args: { contactId: v.string() },
  handler: async (ctx, args): Promise<LastEmail | null> => {
    const caller = await requireCaller(ctx, { read: true });
    return (await sees(ctx, caller, args.contactId)) ? await ctx.runQuery(internal.unanswered.lastOf, args) : null;
  },
});

const sees = async (ctx: ActionCtx, caller: { orgId: string; access: Access }, contactId: string) => (await rowsById(callerClient(ctx, caller), caller.orgId, "contact", [contactId])).has(contactId);

/** One of the caller's own emails that wait for an answer. */
export async function ownRow(ctx: Parameters<typeof requireUser>[0], id: Id<"unansweredEmails">): Promise<Doc<"unansweredEmails">> {
  const user = await requireUser(ctx);
  const row = await ctx.db.get(id);
  if (!row || row.orgId !== user.orgId || row.userId !== user._id) throw new ConvexError("That email isn't on your list.");
  return row;
}

/** Ask again in a few days. */
export const putOff = mutation({
  args: { id: v.id("unansweredEmails") },
  handler: async (ctx, { id }): Promise<null> => {
    await ctx.db.patch((await ownRow(ctx, id))._id, { showAt: Date.now() + SILENT_DAYS * DAY });
    return null;
  },
});

/** The caller is done with this person: Home stays quiet until they email them again. */
export const done = mutation({
  args: { id: v.id("unansweredEmails") },
  handler: async (ctx, { id }): Promise<null> => {
    await ctx.db.patch((await ownRow(ctx, id))._id, { state: "done", showAt: Date.now() });
    return null;
  },
});

/**
 * The caller says this person wrote back on LinkedIn or their phone, or accepted their invitation, where Canon can't
 * see it: it goes on the timeline as their answer, and Home stops asking. An email's answer is seen, or the caller presses Done.
 */
export const answered = action({
  /** `sentAt`: which message, since the next one to them waits under the same id. `body`: what they wrote in answer to a text, as the caller has it. */
  args: { id: v.id("unansweredEmails"), sentAt: v.number(), body: v.optional(v.string()) },
  handler: async (ctx, args): Promise<null> => {
    const caller = await requireCaller(ctx);
    const contactId = await ctx.runQuery(internal.unanswered.writtenTo, { id: args.id });
    // They may have been handed to someone else since the caller wrote.
    if (!await sees(ctx, caller, contactId)) throw new ConvexError("Contact not found");
    return ctx.runMutation(internal.unanswered.saveAnswered, { ...args, ...(args.body !== undefined && { body: wordsOf(args.body) }) });
  },
});

/** A message as it is kept: its line ends made one kind, within what a message may hold. */
function wordsOf(raw: string): string {
  const body = raw.replace(/\r\n?/g, "\n").trim();
  if (body.length > BODY_MAX) throw new ConvexError("That message is too long to record.");
  return body;
}

/** Who the caller's own waiting message is about now. */
export const writtenTo = internalQuery({
  args: { id: v.id("unansweredEmails") },
  handler: async (ctx, { id }): Promise<string> => {
    const row = await ownRow(ctx, id);
    return (await currentContact(ctx, row.orgId, row.contactId)) ?? row.contactId;
  },
});

export const saveAnswered = internalMutation({
  args: { id: v.id("unansweredEmails"), sentAt: v.number(), body: v.optional(v.string()) },
  handler: async (ctx, { id, sentAt, body }): Promise<null> => {
    const row = await ownRow(ctx, id);
    if (row.at !== sentAt) throw new ConvexError("You wrote to them again since. Reload to see where it stands.");
    const message = await sentEmail(ctx, row);
    if (!message || message.channel === "email") throw new ConvexError("That was an email. Use Done when they answered it somewhere else.");
    if (body && message.channel !== "text") throw new ConvexError("Only what someone texted can be kept with their answer. Log a note with what they said on LinkedIn.");
    await ctx.db.patch(row._id, { state: "done", showAt: Date.now() });
    const said = `${ownKey(message.channel, row.at)}:answered`;
    // Told twice, or already read from a linked account: one answer. What they texted is kept beside another they gave.
    if (message.silence.answered && (!body || await ctx.db.query("observations").withIndex("by_orgId_subjectContactId_bodyKey", (q) => q.eq("orgId", row.orgId).eq("subject.contactId", message.contactId).eq("body.key", said)).first())) return null;
    const agent = await agentAttribution(ctx);
    const key = said, by = { userId: row.userId, ...(agent && { via: agent.via }) };
    await appendObservations(ctx, row.orgId, { object: "contact", contactId: message.contactId }, { kind: "user", ref: row.userId }, [{
      observedAt: Date.now(), body: message.app ? { type: "text", key, event: { kind: "received", app: message.app, ...by, body: body ?? "" } } : { type: "linkedin", key, event: { kind: "answered", ...by } },
    }]);
    return null;
  },
});

/**
 * The caller says they sent this themselves, an email from their own mail program, a message on LinkedIn or a text
 * from their phone: it goes on the person's timeline and waits for an answer like an email sent from Canon.
 */
export const recordSent = action({
  /** `deal`: the deal it was written on, who was in copy, and the files the caller says they attached there. */
  args: { contactId: v.string(), /** `linkedin`: a message, or an invitation's note, to the profile on their record. `text`: one to their number, out of `app`. Neither has an address, a subject or a deal. */ channel: v.optional(v.union(v.literal("email"), v.literal("linkedin"), v.literal("text"))), app: v.optional(textAppValidator), /** The address it was written to, should the person's have changed since. */ to: v.optional(v.string()), subject: v.optional(v.string()), body: v.string(), deal: v.optional(v.object({ id: v.string(), cc: v.optional(v.array(v.string())), files: v.optional(v.array(v.id("emailFiles"))) })), /** Who was in copy on one not written on a deal, and its files. */ cc: v.optional(v.array(v.string())), files: v.optional(v.array(v.id("emailFiles"))), offer: v.optional(offerV) },
  handler: async (ctx, args): Promise<{ ok: true }> => {
    const caller = await requireCaller(ctx);
    const contact = await callerClient(ctx, caller).getContact(caller.orgId, args.contactId);
    if (!contact) throw new ConvexError("Contact not found");
    const subject = (args.subject ?? "").replace(/\s+/g, " ").trim();
    const body = args.body.replace(/\r\n?/g, "\n").trim();
    if (!body) throw new ConvexError("Write a message.");
    if (args.app && args.channel !== "text") throw new ConvexError("Only a text has an app. Set channel to text.");
    if (args.channel === "linkedin" || args.channel === "text") {
      const linkedin = args.channel === "linkedin";
      if (subject || args.to || args.deal || args.cc || args.files?.length) throw new ConvexError(`A ${linkedin ? "LinkedIn message" : "text"} has no address, subject, files or deal.`);
      if (linkedin && !publicIdentifierOf(contact.linkedinUrl)) throw new ConvexError("They have no LinkedIn profile on their record. Add it first.");
      if (!linkedin && !dialable(contact.phone ?? null)) throw new ConvexError("They have no phone number on their record. Add it first.");
      await ctx.runMutation(internal.unanswered.saveSentByHand, { contactId: args.contactId, body: wordsOf(body), ...(linkedin ? {} : { app: args.app ?? "sms" }) });
      if (args.offer) await ctx.runMutation(internal.meetingOffers.keep, { contactId: args.contactId, body: wordsOf(body), offer: args.offer });
      return { ok: true };
    }
    if (subject.length > SUBJECT_MAX || body.length > BODY_MAX) throw new ConvexError("That email is too long to record.");
    const to = (args.to ?? contact.email ?? "").trim().toLowerCase();
    if (args.to !== undefined && !validAddress(to)) throw new ConvexError("That isn't an email address.");
    const { cc = [], problem } = readCc((args.deal ? args.deal.cc : args.cc) ?? [], to);
    if (problem) throw new ConvexError(problem);
    await ctx.runMutation(internal.unanswered.saveSent, {
      contactId: args.contactId, to, subject, body, ...(cc.length ? { cc } : {}), ...(args.deal ? { onDeal: { dealId: args.deal.id, cc, files: args.deal.files ?? [] }, access: caller.access } : args.files?.length ? { onDeal: { cc, files: args.files } } : {}),
    });
    if (args.offer) await ctx.runMutation(internal.meetingOffers.keep, { contactId: args.contactId, body, ...(args.deal ? { dealId: args.deal.id } : {}), offer: args.offer });
    return { ok: true };
  },
});

/** Whether this person's log already has this line of the caller's: a button pressed twice, or tried again after a lost answer. */
async function saidTwice(ctx: QueryCtx, orgId: Id<"organizations">, userId: Id<"users">, contactId: string, line: ByHandLine): Promise<boolean> {
  const recent = await ctx.db.query("observations").withIndex("by_orgId_subjectContactId_observedAt", (q) => q.eq("orgId", orgId).eq("subject.contactId", contactId).gt("observedAt", Date.now() - SAID_TWICE_MS)).order("desc").take(50);
  return recent.some(({ body }) => body.type === line.type && body.event.kind === line.event.kind && "body" in body.event && body.event.body === line.event.body && "userId" in body.event && body.event.userId === userId
    && (body.type !== "text" || line.type !== "text" || body.event.app === line.event.app));
}
type ByHandLine = Extract<Observation, { type: "linkedin" | "text" }> & { event: { kind: "sent" | "received"; body: string } };

export const saveSentByHand = internalMutation({
  args: { contactId: v.string(), body: v.string(), /** The app of a text; none for a LinkedIn message. */ app: v.optional(textAppValidator) },
  handler: async (ctx, { contactId, body, app }): Promise<void> => {
    const user = await requireUser(ctx);
    const at = Date.now();
    const agent = await agentAttribution(ctx);
    const event = { kind: "sent" as const, userId: user._id, ...(agent && { via: agent.via }), body };
    const key = ownKey(app ? "text" : "linkedin", at);
    const line: ByHandLine = app ? { type: "text", key, event: { ...event, app } } : { type: "linkedin", key, event };
    if (await saidTwice(ctx, user.orgId, user._id, contactId, line)) return;
    await appendObservations(ctx, user.orgId, { object: "contact", contactId }, { kind: "user", ref: user._id }, [{ observedAt: at, body: line }]);
    // One message per person waits: this one now, in place of an earlier email.
    await awaitAnswer(ctx, { orgId: user.orgId, userId: user._id, contactId, key, at });
    await markOnboardingStep(ctx, user.orgId, "send_email");
  },
});

/** The caller says this person texted them, without a text of the caller's that waits: it goes on their timeline, and whatever the caller waited on is answered. */
export const recordReceived = action({
  args: { contactId: v.string(), app: textAppValidator, /** What they wrote. */ body: v.string() },
  handler: async (ctx, args): Promise<{ ok: true }> => {
    const caller = await requireCaller(ctx);
    if (!await sees(ctx, caller, args.contactId)) throw new ConvexError("Contact not found");
    const body = wordsOf(args.body);
    if (!body) throw new ConvexError("Write what they said.");
    await ctx.runMutation(internal.unanswered.saveReceived, { ...args, body });
    return { ok: true };
  },
});

export const saveReceived = internalMutation({
  args: { contactId: v.string(), app: textAppValidator, body: v.string() },
  handler: async (ctx, { contactId, app, body }): Promise<void> => {
    const user = await requireUser(ctx);
    const at = Date.now();
    const agent = await agentAttribution(ctx);
    const line: ByHandLine = { type: "text", key: `${ownKey("text", at)}:in`, event: { kind: "received", app, userId: user._id, ...(agent && { via: agent.via }), body } };
    if (await saidTwice(ctx, user.orgId, user._id, contactId, line)) return;
    await appendObservations(ctx, user.orgId, { object: "contact", contactId }, { kind: "user", ref: user._id }, [{ observedAt: at, body: line }]);
    const held = await rowOf(ctx, user.orgId, user._id, contactId);
    if (held?.state === "waiting") await ctx.db.patch(held._id, { state: "done", showAt: at });
  },
});

export const saveSent = internalMutation({
  args: { contactId: v.string(), to: v.string(), subject: v.string(), body: v.string(), cc: v.optional(v.array(v.string())), onDeal: v.optional(v.object({ dealId: v.optional(v.string()), cc: v.array(v.string()), files: v.array(v.id("emailFiles")) })), access: v.optional(v.any()) },
  handler: async (ctx, { contactId, onDeal, access, ...email }): Promise<void> => {
    const user = await requireUser(ctx);
    if (onDeal) {
      const who = { orgId: user.orgId, userId: user._id };
      if (onDeal.dealId) await writableDeal(ctx, who, onDeal.dealId, access);
      await takeFiles(ctx, who, { ...onDeal, contactId });
    }
    const agent = await agentAttribution(ctx);
    const at = Date.now();
    const sent = { orgId: user.orgId, userId: user._id, contactId, key: `email:own:${at}`, at };
    await appendObservations(ctx, user.orgId, { object: "contact", contactId }, { kind: "user", ref: user._id }, [{
      observedAt: at, body: { type: "email", key: sent.key, event: { kind: "sent", userId: user._id, ...(agent && { via: agent.via }), own: true, from: "", ...email, ...await dealPart(ctx, onDeal) } },
    }]);
    await answerReplies(ctx, sent);
    await awaitAnswer(ctx, sent);
    await markOnboardingStep(ctx, user.orgId, "send_email");
  },
});
