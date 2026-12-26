/**
 * The buyers who never answered (docs/gmail-sending.md, "No reply"): a member's latest email to each person, sent by
 * hand from Canon or their linked mailbox, recorded as sent from their own mail program, phone or on LinkedIn, or logged by their CRM. One `unansweredEmails` row per member and person
 * says which message, when Home may bring it up, and whether the member is done with them. Someone whose planned
 * follow-ups ended unanswered waits here too (`handBack`), also when Canon saw none of the emails.
 *
 * Whether it is still unanswered is never stored: it is read from the person's log each time (readSilence), so a reply,
 * a bounce or a teammate's email counts however it got there.
 */
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import type { WriteBy } from "./contactRules";
import type { TextApp } from "./textNumbers";
import { contactNames, currentContact } from "../dealCommittee";
import { roleIn } from "../permissions";
import { emailReceivedKey } from "./conversations/intake";
import { answerSubject } from "./email/replies";
import { dayOrder } from "./region";
import { unreadMail, type Unread } from "./connectionStops";
import { freedStops } from "./suppressions/store";
import { resolveInterface } from "./modules/interfaceChoices";
import { systemScope } from "./modules/scope";
import { loggedAway, readSilence, SAME_EMAIL_MS, SILENT_DAYS, type Silence } from "./email/silence";

const DAY = 86_400_000;
/** Home stops bringing up an email this long after it first could. */
export const LISTED_DAYS = 30;
/** People one member's Home considers, and rows read to find them. */
const PEOPLE_READ = 40;
const ROWS_READ = 100;
/** Entries on a person's log read since the email. */
const LOG_READ = 100;
/** Their replies read, of any date, for what each said. */
const SAID_READ = 30;

/** What waits for this member with this person. */
export const rowOf = (ctx: QueryCtx, orgId: Id<"organizations">, userId: Id<"users">, contactId: string) => ctx.db.query("unansweredEmails")
  .withIndex("by_orgId_and_userId_and_contactId", (q) => q.eq("orgId", orgId).eq("userId", userId).eq("contactId", contactId)).first();

/**
 * The member emailed this person: from now on it is this email that waits for an answer. `key` is its line on their
 * timeline. `copy`: a CRM's record of it, which can be of an email the member already sent from Canon, put off or was
 * done with, so it never replaces one from about the same time.
 */
export async function awaitAnswer(ctx: MutationCtx, sent: { orgId: Id<"organizations">; userId: Id<"users">; contactId: string; key: string; at: number; copy?: true }): Promise<void> {
  const held = await rowOf(ctx, sent.orgId, sent.userId, sent.contactId);
  const fresh = { key: sent.key, at: sent.at, showAt: sent.at + SILENT_DAYS * DAY, state: "waiting" as const, endedAt: undefined, startedAt: undefined };
  // Two sends can finish out of order: the later one waits. One told twice keeps what the member did about it since.
  if (held && (held.key === sent.key || held.at > sent.at - (sent.copy ? SAME_EMAIL_MS : 0))) return;
  // One of the follow-ups that ended since, read late from their mailbox: it names the email, and the rest stands.
  if (held?.endedAt !== undefined && sent.at <= held.endedAt) await ctx.db.patch(held._id, { key: sent.key, at: sent.at });
  else if (held) await ctx.db.patch(held._id, fresh);
  else await ctx.db.insert("unansweredEmails", { orgId: sent.orgId, userId: sent.userId, contactId: sent.contactId, ...fresh });
}

/** The key of a row that names no email: Canon never saw one, only that the follow-ups ended. */
const ENDED = "ended:";
export const namesNoEmail = (key: string) => key.startsWith(ENDED);

/**
 * The member's planned follow-ups to this person ended and nobody answered: Home brings them up a few days on, as it
 * would after an email. What they said since the follow-ups started counts, also when Canon reads it later, and nothing
 * before does: an email from before then no longer waits.
 */
export async function handBack(ctx: MutationCtx, orgId: Id<"organizations">, rep: string, contactId: string, startedAt?: number): Promise<void> {
  const userId = ctx.db.normalizeId("users", rep);
  if (!userId || !(await roleIn(ctx, { _id: userId }, orgId))) return;
  const now = Date.now(), waits = { endedAt: now, startedAt, showAt: now + SILENT_DAYS * DAY, state: "waiting" as const };
  const held = await rowOf(ctx, orgId, userId, contactId);
  const unseen = { key: `${ENDED}${now}`, at: startedAt ?? now, ...waits };
  if (held) await ctx.db.patch(held._id, held.at < (startedAt ?? 0) ? unseen : waits);
  else await ctx.db.insert("unansweredEmails", { orgId, userId, contactId, ...unseen });
}

/** The member's follow-ups ended because this person answered, which they may have told Canon themselves: nothing of theirs waits. */
export async function heardBack(ctx: MutationCtx, orgId: Id<"organizations">, rep: string, contactId: string): Promise<void> {
  const userId = ctx.db.normalizeId("users", rep);
  if (!userId) return;
  for (const id of await contactNames(ctx, orgId, await currentContact(ctx, orgId, contactId) ?? contactId)) {
    const row = await rowOf(ctx, orgId, userId, id);
    if (row?.state === "waiting") await ctx.db.patch(row._id, { state: "done" });
  }
}
/** The ways the member writes with their own hands, where Canon sees nothing come back. */
export type ByHand = Exclude<WriteBy, "email">;
/** The key of a LinkedIn message or a text the member says they sent themselves (unanswered.ts recordSent). */
export const ownKey = (channel: ByHand, at: number) => `${channel}:own:${at}`;
const byHand = (row: Pick<Doc<"unansweredEmails">, "key">) => /^(?:linkedin|text):/.test(row.key);

/** Whether a notice about `address` is late: the member has written to this person at another one since. */
export async function wroteElsewhere(ctx: QueryCtx, orgId: Id<"organizations">, userId: Id<"users">, contactId: string, address: string | undefined): Promise<boolean> {
  const row = address ? await rowOf(ctx, orgId, userId, contactId) : null;
  const to = row && (await sentEmail(ctx, row))?.to;
  return Boolean(to) && to!.toLowerCase() !== address!.toLowerCase();
}

/** The email was not delivered: that is not silence, so Home says it now rather than in a few days. */
export async function notDelivered(ctx: MutationCtx, orgId: Id<"organizations">, userId: Id<"users">, contactId: string, address?: string): Promise<void> {
  if (await wroteElsewhere(ctx, orgId, userId, contactId, address)) return;
  const row = await rowOf(ctx, orgId, userId, contactId);
  const now = Date.now();
  if (row?.state === "waiting" && row.showAt > now && !byHand(row)) await ctx.db.patch(row._id, { showAt: now });
}

/** The member's waiting emails, latest first: up to `until`, or also those not due yet. */
export const waitingRows = (ctx: QueryCtx, orgId: Id<"organizations">, userId: Id<"users">, now: number, until = Infinity) => ctx.db.query("unansweredEmails")
  .withIndex("by_orgId_and_userId_and_state_and_showAt", (q) => q.eq("orgId", orgId).eq("userId", userId).eq("state", "waiting").gt("showAt", now - LISTED_DAYS * DAY).lte("showAt", until)).order("desc");

export type SentEmail = { row: Doc<"unansweredEmails">; channel: WriteBy; /** The app a text went out of. */ app?: TextApp; contactId: string; to: string; subject: string; body: string; own: boolean; silence: Silence; /** Mail Canon has not read that could hold an answer. */ unread: Unread | null };

/** One row's email with what came of it, under the person it is about now; null when its text was erased. `body` is "" for one sent from the mailbox itself, a LinkedIn message or a text has no `subject` or `to`, and follow-ups Canon saw no email of have none of them. */
export async function sentEmail(ctx: QueryCtx, row: Doc<"unansweredEmails">, unread?: Awaited<ReturnType<typeof unreadMail>>): Promise<SentEmail | null> {
  if (namesNoEmail(row.key)) return { row, channel: "email", to: "", subject: "", body: "", own: false, ...await silenceOf(ctx, { ...row, subject: "" }, unread) };
  const line = await ctx.db.query("observations")
    .withIndex("by_orgId_subjectContactId_bodyKey", (q) => q.eq("orgId", row.orgId).eq("subject.contactId", row.contactId).eq("body.key", row.key)).first();
  if ((line?.body.type === "linkedin" || line?.body.type === "text") && line.body.event.kind === "sent") {
    const { type: channel, event } = line.body;
    const { contactId, silence } = await silenceOf(ctx, { ...row, subject: "" }, unread);
    // An email of theirs that bounced, or a mailbox Canon couldn't read, says nothing about their LinkedIn or their phone.
    return { row, channel, ...("app" in event && { app: event.app }), to: "", subject: "", body: event.body, own: true, contactId, unread: null, silence: { ...silence, failed: false, returned: false } };
  }
  const event = line?.body.type === "email" ? line.body.event : null;
  const out = event?.kind === "sent" || ((event?.kind === "logged" || event?.kind === "message") && (event.direction === "outbound" || event.direction === "out"));
  if (!event || !out) return null;
  const { subject } = event;
  // Conversation intake's line of an email to several people names them all: which one this is about isn't known.
  const to = event.kind === "message" && event.to.includes(",") ? "" : event.to;
  const body = event.kind === "message" ? "" : event.body;
  // One a CRM logged went out of the member's own mail program too.
  const own = event.kind === "logged" || (event.kind === "sent" && event.own === true);
  return { row, channel: "email", to, subject, body, own, ...await silenceOf(ctx, { ...row, subject, to }, unread) };
}

/** What came of one email, under the person it is about now. */
export async function silenceOf(ctx: QueryCtx, row: Pick<Doc<"unansweredEmails">, "orgId" | "userId" | "contactId" | "key" | "at" | "endedAt" | "startedAt"> & { subject: string; to?: string }, unread?: Awaited<ReturnType<typeof unreadMail>>): Promise<Pick<SentEmail, "contactId" | "silence" | "unread">> {
  const contactId = await currentContact(ctx, row.orgId, row.contactId) ?? row.contactId;
  // What was logged on a person before a merge stays under their old id.
  const ids = [...new Set([...await contactNames(ctx, row.orgId, contactId), row.contactId])];
  const told = await Promise.all(ids.map((id) => ctx.db.query("notifications")
    .withIndex("by_orgId_and_replyContactId", (q) => q.eq("orgId", row.orgId).eq("reply.contactId", id)).order("desc").take(SAID_READ)));
  const logs = await Promise.all(ids.flatMap((id) => [
    ctx.db.query("observations").withIndex("by_orgId_subjectContactId_observedAt", (q) => q.eq("orgId", row.orgId).eq("subject.contactId", id).gte("observedAt", Math.min(row.startedAt ?? row.at, row.at))).order("desc").take(LOG_READ),
    ctx.db.query("observations").withIndex("by_orgId_subjectContactId_bodyKey", (q) => q.eq("orgId", row.orgId).eq("subject.contactId", id).gte("body.key", emailReceivedKey("")).lt("body.key", emailReceivedKey("\uffff"))).take(SAID_READ),
  ]));
  const order = dayOrder(await ctx.db.get(row.orgId));
  const log = logs.flat().map((o) => ({ at: o.occurredAt ?? o.observedAt, loggedAt: o.observedAt, body: o.body, away: loggedAway(o.body, o.occurredAt ?? o.observedAt, order) }));
  // Null for one sent outside Canon, whose key names no send.
  const send = ctx.db.normalizeId("emailSends", row.key.slice("email:".length));
  const accountId = (send && await ctx.db.get(send))?.accountId ?? null;
  const gapOf = unread ?? await unreadMail(ctx, row.orgId, row.userId);
  const freed = await freedStops(ctx, row.orgId, contactId);
  return { contactId, unread: gapOf({ sentAt: row.at, accountId }), silence: readSilence(log, { key: row.key, at: row.at, subject: row.subject, userId: row.userId, to: row.to, endedAt: row.endedAt, startedAt: row.startedAt }, told.flat().flatMap(({ reply }) => (reply?.class ? [{ at: reply.receivedAt, class: reply.class }] : [])), freed) };
}

/** Follow-ups of one person, ended ones too: a read past its limit fails. */
const FOLLOW_UPS_READ = 1000;
/** Whether a module plans to follow up with someone (`followUps.v1`), looked up once for all the people asked about. */
export function moduleFollowUps(ctx: QueryCtx, orgId: Id<"organizations">): (contactId: string) => Promise<boolean> {
  let scope: Promise<Awaited<ReturnType<typeof systemScope>> | null> | undefined;
  return async (contactId) => {
    scope ??= resolveInterface(ctx, orgId, "followUps.v1").then((from) => ("moduleId" in from ? systemScope(ctx, orgId, from.moduleId) : null));
    const from = await scope;
    // Follow-ups planned before a merge stay under the person's old id.
    const planned = from && await from.provide("followUps.v1", { contacts: await contactNames(ctx, orgId, contactId) }, FOLLOW_UPS_READ);
    return Array.isArray(planned) && planned.length > 0;
  };
}

/** Whether a sequence, a LinkedIn cadence, a deal's plan or a module's follow-ups write to them next. The step the message or call itself did is not next (plays/model.ts touchDoing). */
export async function writtenByPlan(ctx: QueryCtx, orgId: Id<"organizations">, contactId: string, sent: { channel: WriteBy | "call"; at: number }, followUps: (contactId: string) => Promise<boolean>): Promise<boolean> {
  const enrolled = (state: "pending" | "active") => ctx.db.query("sequenceEnrollments")
    .withIndex("by_orgId_and_contactId_and_state", (q) => q.eq("orgId", orgId).eq("contactId", contactId).eq("state", state)).first();
  const [pending, active, steps, cadences] = await Promise.all([
    enrolled("pending"), enrolled("active"),
    ctx.db.query("dealPlaySteps").withIndex("by_orgId_and_contactId_and_state", (q) => q.eq("orgId", orgId).eq("contactId", contactId).eq("state", "planned")).take(20),
    ctx.db.query("linkedinEnrollments").withIndex("by_orgId_and_contactId", (q) => q.eq("orgId", orgId).eq("contactId", contactId)).order("desc").take(20),
  ]);
  return Boolean(pending || active || steps.some((s) => s.channel !== sent.channel || s.createdAt > sent.at) || cadences.some((c) => c.state === "queued" || c.state === "invited" || c.state === "connected")) || followUps(contactId);
}

/** The member's emails that nobody answered and nothing followed, one per person, latest first. */
export async function unansweredBy(ctx: QueryCtx, orgId: Id<"organizations">, userId: Id<"users">, now: number): Promise<SentEmail[]> {
  const today = new Date(now).toISOString().slice(0, 10);
  const out = new Map<string, SentEmail>();
  let read = 0;
  const unread = await unreadMail(ctx, orgId, userId);
  const followUps = moduleFollowUps(ctx, orgId);
  for await (const row of waitingRows(ctx, orgId, userId, now, now)) {
    if (++read > ROWS_READ || out.size >= PEOPLE_READ) break;
    const email = await sentEmail(ctx, row, unread);
    if (!email || out.has(email.contactId)) continue;
    const { answered, touched, refused, backOn } = email.silence;
    if (answered || touched || refused || (backOn !== null && backOn > today) || await writtenByPlan(ctx, orgId, email.contactId, { channel: email.channel, at: row.at }, followUps)) continue;
    out.set(email.contactId, email);
  }
  return [...out.values()];
}

/** The email service's id of the member's own earlier email, when a new one to the same address with its subject continues that thread. */
export async function threadOf(ctx: QueryCtx, next: { orgId: Id<"organizations">; userId: Id<"users">; accountId: Id<"emailAccounts">; to: string; subject: string; after?: Id<"emailSends"> }): Promise<string | null> {
  const prior = next.after ? await ctx.db.get(next.after) : null;
  if (!prior || prior.orgId !== next.orgId || prior.userId !== next.userId || prior.state !== "sent") return null;
  // A mailbox answers only its own mail, and mail services thread by subject.
  const continues = prior.accountId === next.accountId && prior.to === next.to && (next.subject === prior.subject || next.subject === answerSubject(prior.subject));
  // Microsoft may give an email another Message-ID as it goes: the one in Sent is the one the thread knows.
  return continues ? (prior.draftId && prior.messageId) || (prior.providerId ?? null) : null;
}
