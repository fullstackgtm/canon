/**
 * Mailboxes users link, and the emails they send from them (docs/gmail-sending.md):
 * Gmail, Outlook and others through Unipile's hosted login, or on a self-hosted install
 * their own, with an app password or by signing in with Google or Microsoft (convex/ownMailbox.ts). A user may link several;
 * only the owner sends from an account. The calls are in convex/emailActions.ts.
 */
import { invitationV } from "./lib/calendar/invitations";
import { keepOffer, offerV, settleOffer } from "./lib/calendar/offerRows";
import { integrationEnabled, mailboxEnabled } from "./lib/integrationsAvailable.ts";

import { callerOutreachPurpose, holdAddress, holdPerson, suppressionFor } from "./lib/suppressions/store";
import { can, refusal } from "./lib/capabilities";
import { ConvexError, v, type Infer } from "convex/values";
import { internalMutation, internalQuery, mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { agentAttribution, getCurrentUser, requireUser, userBelongsToOrg } from "./lib";
import { sentByCanon, writtenTo, type Written } from "./lib/email/canonSends";
import { writerOf } from "./lib/email/colleagues";
import { DAILY_SEND_CAP, SIGNATURE_MAX } from "./lib/email/compose";
import { currentContact } from "./dealCommittee";
import { dealPart, giveBackFiles, openToPerson, readFiles, takeFiles, writableDeal } from "./lib/email/dealMail";
import { fixFor, isOwnMailbox, signedInWith, type AdminFix } from "./lib/email/ownMailbox";
import { answerSubject } from "./lib/email/replies";
import { readMailboxDailyCapacity } from "./lib/outbound/mailboxCapacity";
import { isCalendarsAccount, isUsedAccount } from "./lib/unipileAccounts";
import { sha256Hex } from "./lib/webCrypto";
import { statusFromUnipile } from "./lib/linkedin/unipile";
import { receivedEvent, tellBuyerEvents } from "./lib/buyerEvents";
import { appendObservations } from "./observations";
import { markOnboardingStep } from "./onboarding";
import { dayOrder } from "./lib/region";
import { emailMessageKey, emailReceivedKey } from "./lib/conversations/intake";
import { intakeView } from "./lib/conversations/intakeJob";
import { messageIdForms } from "./lib/email/messageIds";
import { answerAddresses, answerReplies, tellReply, waitingReplies, writtenToMember } from "./lib/buyerReplies";
import { forget, restored, stopped } from "./lib/connectionStops";
import { bareMessageId } from "./lib/email/messageIds";
import { awaitAnswer, notDelivered, threadOf, wroteElsewhere } from "./lib/unanswered";
import { colleagueValidator, replyClassValidator } from "./lib/signals/observations";

const ACCOUNTS_MAX = 50;
const SWEEP_MAX = 500;
/** Emails about one meeting's calendar event: it is not moved more often than that. */
const INVITATIONS_MAX = 100;

/** Tell the one record of broken connections (lib/connectionStops.ts) how this mailbox is now. */
async function noteStatus(ctx: MutationCtx, account: Doc<"emailAccounts">) {
  if (account.status === "ok") return restored(ctx, account._id);
  if (account.status === "disconnected") return forget(ctx, account._id);
  return stopped(ctx, { orgId: account.orgId, userId: account.userId, kind: "mailbox", ref: account._id, address: account.address, provider: account.provider }, { since: account.updatedAt, passing: account.status === "paused" });
}

async function ownAccounts(ctx: QueryCtx, userId: Id<"users">, orgId: Id<"organizations">) {
  const rows = await ctx.db.query("emailAccounts").withIndex("by_userId", (q) => q.eq("userId", userId)).take(ACCOUNTS_MAX);
  return rows.filter((r) => r.orgId === orgId);
}

async function signInOf(ctx: QueryCtx, accountId: Id<"emailAccounts">) {
  const credentials = await ctx.db.query("mailboxCredentials").withIndex("by_accountId", (q) => q.eq("accountId", accountId)).unique();
  return credentials && signedInWith(credentials);
}

/** The caller's linked mailboxes in this org. Never the Unipile id. */
export const mine = query({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user) return null;
    const now = Date.now();
    const rows = (await ownAccounts(ctx, user._id, user.orgId)).filter((r) => r.status !== "disconnected");
    const accounts = await Promise.all(rows.map(async (r) => ({
      _id: r._id,
      address: r.address,
      provider: r.provider,
      // Linked directly and not through Unipile, whichever way a new mailbox is linked now.
      own: isOwnMailbox(r.unipileAccountId),
      // Who the owner signed in to it with, on their own install; null for one linked with an app password or through Unipile.
      signIn: isOwnMailbox(r.unipileAccountId) ? await signInOf(ctx, r._id) : null,
      displayName: r.displayName ?? null,
      signature: r.signature ?? null,
      status: r.status,
      statusReason: r.statusReason ?? null,
      /** Who has to act where linking again can't help. */
      fix: fixFor(r, can(user, "integrations.manage")),
      connectedAt: r.connectedAt,
      sentLastDay: (await readMailboxDailyCapacity(ctx, r._id, now)).count,
      // Conversation intake (convex/conversations.ts): whether Canon reads this inbox, and whether any mail is stored.
      intake: await intakeView(ctx, r),
    })));
    // How a mailbox is linked here: through Unipile's hosted login, or directly on the person's own install.
    const link: "hosted" | "own" | null = integrationEnabled("unipile") ? "hosted" : integrationEnabled("ownMailbox") ? "own" : null;
    return { configured: mailboxEnabled(), link, dailyCap: DAILY_SEND_CAP, accounts };
  },
});

/** The caller's own sign-off for one of their mailboxes; blank takes it off. The message box shows it and puts it under what they write. */
export const setSignature = mutation({
  args: { accountId: v.id("emailAccounts"), signature: v.string() },
  handler: async (ctx, args): Promise<null> => {
    const user = await requireUser(ctx);
    const row = await ctx.db.get(args.accountId);
    if (!row || row.orgId !== user.orgId || row.userId !== user._id) throw new ConvexError("Pick one of your own linked email accounts.");
    const signature = args.signature.replace(/\r\n?/g, "\n").trim();
    if (signature.length > SIGNATURE_MAX) throw new ConvexError(`Keep the signature under ${SIGNATURE_MAX.toLocaleString("en-US")} characters.`);
    await ctx.db.patch(row._id, { signature: signature || undefined, updatedAt: Date.now() });
    return null;
  },
});

export const disconnect = mutation({
  args: { accountId: v.id("emailAccounts") },
  handler: async (ctx, args) => {
    const user = await requireUser(ctx);
    const row = await ctx.db.get(args.accountId);
    if (!row || row.orgId !== user.orgId) throw new ConvexError("Email account not found");
    if (row.userId !== user._id && !can(user, "shared.moderate")) throw new ConvexError(refusal("shared.moderate"));
    if (row.status === "disconnected") return;
    await ctx.db.patch(row._id, { status: "disconnected", statusReason: "Unlinked in Canon", updatedAt: Date.now() });
    await forget(ctx, row._id);
    await dropConnection(ctx, row);
  },
});

/** End Canon's way into a mailbox: its account at Unipile, or its stored password. */
export async function dropConnection(ctx: MutationCtx, row: Doc<"emailAccounts">): Promise<void> {
  if (!isOwnMailbox(row.unipileAccountId)) {
    // A calendar has an account of its own; one that shared this would go with it.
    if (await isCalendarsAccount(ctx, row.unipileAccountId)) return;
    await ctx.scheduler.runAfter(0, internal.linkedinActions.deleteRemote, { unipileAccountId: row.unipileAccountId });
    return;
  }
  const credentials = await ctx.db.query("mailboxCredentials").withIndex("by_accountId", (q) => q.eq("accountId", row._id)).unique();
  if (credentials) await ctx.db.delete(credentials._id);
}

// ───────────────────────────── Internal ─────────────────────────────

export const caller = internalQuery({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    return user ? { orgId: user.orgId, userId: user._id } : null;
  },
});

export const connected = internalMutation({
  args: {
    userId: v.id("users"),
    orgId: v.id("organizations"),
    unipileAccountId: v.string(),
    provider: v.optional(v.union(v.literal("google"), v.literal("microsoft"), v.literal("imap"))),
    address: v.string(),
    displayName: v.union(v.string(), v.null()),
    status: v.string(),
  },
  handler: async (ctx, args): Promise<{ ok: boolean }> => ({ ok: (await bindAccount(ctx, args)) !== null }),
});

/**
 * Bind a linked mailbox to the user who started the link (after Unipile's
 * notify callback and Canon's signed state, or a tested mailbox of their own). An
 * account bound to someone else is refused. Linking an address again
 * replaces its old connection, which then ends.
 */
export async function bindAccount(ctx: MutationCtx, args: {
  userId: Id<"users">; orgId: Id<"organizations">; unipileAccountId: string; provider?: Doc<"emailAccounts">["provider"]; address: string; displayName: string | null; status: string;
}): Promise<Id<"emailAccounts"> | null> {
  const user = await ctx.db.get(args.userId);
  if (!user || !(await userBelongsToOrg(ctx, user, args.orgId))) return null;
  const bound = await ctx.db.query("emailAccounts").withIndex("by_unipileAccountId", (q) => q.eq("unipileAccountId", args.unipileAccountId)).first();
  if (bound && (bound.userId !== args.userId || bound.orgId !== args.orgId)) return null;
  if (!bound && await isCalendarsAccount(ctx, args.unipileAccountId)) return null;
  const now = Date.now();
  const fresh = {
    unipileAccountId: args.unipileAccountId,
    provider: args.provider ?? "google",
    address: args.address,
    ...(args.displayName ? { displayName: args.displayName } : {}),
    status: statusFromUnipile(args.status, "ok"),
    statusReason: undefined,
    adminFix: undefined,
    updatedAt: now,
  };
  const existing = bound ?? (await ownAccounts(ctx, args.userId, args.orgId)).find((r) => r.address === args.address);
  if (existing) {
    if (existing.unipileAccountId !== args.unipileAccountId && existing.status !== "disconnected") {
      await dropConnection(ctx, existing);
    }
    await ctx.db.patch(existing._id, {
      ...fresh,
      // Consent to read the inbox was given before it was unlinked: linking it again asks again.
      ...(existing.status === "disconnected"
        ? { connectedAt: now, ingest: undefined, ingestSince: undefined, ingestBackfillCursor: undefined, ingestBackfilledAt: undefined, ingestSyncedAt: undefined }
        : {}),
    });
    await noteStatus(ctx, (await ctx.db.get(existing._id))!);
    if (fresh.status === "ok" && existing.status !== "ok") await ctx.scheduler.runAfter(0, internal.conversations.reread, { accountId: existing._id });
    return existing._id;
  }
  return ctx.db.insert("emailAccounts", { orgId: args.orgId, userId: args.userId, ...fresh, connectedAt: now });
}

/** The email a new one answers: its Message-ID, and who wrote it, which a notice from before Canon kept it doesn't say. `thread`: one of a thread the sender picked, which they may have written themselves. */
export type Answers = { messageId: string; from: string | null; thread?: { subject: string } };
type Parent = { /** The mail service's id of the email it continues. */ replyTo: string | null; /** Without one, the email to look up for its id, which the mailbox alone knows (emailActions.parentIn). */ answers: Answers | null };

/** Which of a buyer's replies an email answers, as the message box shows it, or the email of a thread picked there (convex/emailThreads.ts): null when it shows none. Left out by a caller that shows none, such as an agent, for whom it is the latest that waits. */
export const answering = v.optional(v.union(v.id("notifications"), v.object({ messageId: v.string(), from: v.string() }), v.null()));
/** That reply: the member's own, and written by this person themselves. */
async function replyAnswered(ctx: QueryCtx, next: { orgId: Id<"organizations">; userId: Id<"users">; contactId: string; reply?: Infer<typeof answering> }) {
  if (next.reply === null || typeof next.reply === "object") return null;
  if (!next.reply) return (await waitingReplies(ctx, next.orgId, next.userId)).find((w) => w.contactId === next.contactId && !writerOf(w.reply))?.reply ?? null;
  const notice = await ctx.db.get(next.reply), reply = notice?.reply;
  if (!notice || !reply || notice.orgId !== next.orgId || notice.userId !== next.userId || writerOf(reply)) return null;
  return (await currentContact(ctx, next.orgId, reply.contactId) ?? reply.contactId) === next.contactId ? reply : null;
}

/** The email of the caller's own mailbox that a new one goes on from: the send it follows, else the reply it answers, from the mailbox that came to and under its subject. */
async function parentOf(ctx: QueryCtx, account: Doc<"emailAccounts">, next: Parameters<typeof threadOf>[1] & Parameters<typeof replyAnswered>[1]): Promise<Parent> {
  const parent = await threadOf(ctx, next);
  if (parent) return { replyTo: parent, answers: null };
  if (next.reply && typeof next.reply === "object") {
    const messageId = bareMessageId(next.reply.messageId);
    if (!/^[^\s<>]{1,300}$/.test(messageId) || !next.reply.from.trim()) return { replyTo: null, answers: null };
    return isOwnMailbox(account.unipileAccountId) ? { replyTo: messageId, answers: null } : { replyTo: null, answers: { messageId, from: next.reply.from, thread: { subject: next.subject } } };
  }
  const reply = await replyAnswered(ctx, next);
  if (!reply || reply.inbox !== account.address || ![reply.subject, answerSubject(reply.subject)].includes(next.subject)) return { replyTo: null, answers: null };
  const { messageId, from } = reply;
  // A person's own mail server threads by the Message-ID itself.
  return isOwnMailbox(account.unipileAccountId) ? { replyTo: messageId, answers: null } : { replyTo: null, answers: { messageId, from: from ?? null } };
}

/** Unipile's account-status webhook (shared with LinkedIn): pause, resume or ask for a new login. */
export const applyStatus = internalMutation({
  args: { unipileAccountId: v.string(), message: v.string() },
  handler: async (ctx, args) => {
    const row = await ctx.db.query("emailAccounts").withIndex("by_unipileAccountId", (q) => q.eq("unipileAccountId", args.unipileAccountId)).first();
    if (!row) return;
    const status = statusFromUnipile(args.message, row.status);
    if (status === row.status) return;
    const [host, name] = ({ google: ["Google", "Gmail"], microsoft: ["Microsoft", "Outlook"], imap: ["Your mail host", "Mailbox"] } as const)[row.provider];
    const reason = status === "credentials" ? `${host} needs you to sign in again.` : status === "paused" ? `${name} connection stopped (${args.message.toUpperCase()}).` : undefined;
    await setStatus(ctx, row._id, status, reason);
  },
});

/** A linked mailbox stopped or works again, whoever has word of it: its owner hears of a stop, and what it missed is read. */
export async function setStatus(ctx: MutationCtx, id: Id<"emailAccounts">, status: Doc<"emailAccounts">["status"], statusReason?: string, adminFix?: AdminFix): Promise<void> {
  await ctx.db.patch(id, { status, statusReason, adminFix, updatedAt: Date.now() });
  await noteStatus(ctx, (await ctx.db.get(id))!);
  if (status === "ok") await ctx.scheduler.runAfter(0, internal.conversations.reread, { accountId: id });
}

/** Mailboxes that stopped before Canon told anyone of it, or whose stop was missed. */
export const sweepStopped = internalMutation({
  args: {},
  handler: async (ctx) => {
    for (const status of ["credentials", "paused"] as const) {
      for (const row of await ctx.db.query("emailAccounts").withIndex("by_status", (q) => q.eq("status", status)).take(SWEEP_MAX)) await noteStatus(ctx, row);
    }
  },
});

const dealMail = v.object({ dealId: v.optional(v.string()), cc: v.array(v.string()), files: v.array(v.id("emailFiles")), body: v.string() });
/**
 * Whether everyone an email reaches may be emailed, or a refusal that names who may not. A send and a draft both ask
 * here: the mailbox sends a draft without asking Canon again.
 */
async function mayReach(ctx: QueryCtx, orgId: Id<"organizations">, contactId: string, to: string, cc: readonly string[] = []) {
  const purpose = await callerOutreachPurpose(ctx);
  for (const email of [to, ...cc]) {
    const suppressed = (await suppressionFor(ctx, orgId, { email, ...(email === to ? { contactId } : {}) }, purpose)).email;
    if (suppressed.blocked) throw new ConvexError({ code: suppressed.code, message: email === to ? suppressed.text : `${email} can't be in copy. ${suppressed.text}` });
  }
}
const SEND_LOST_MS = 11 * 60_000;

/**
 * Claim one send before calling Unipile: the account must be the caller's and
 * connected, and under its daily cap. The claimed row counts toward the cap,
 * so two sends at once can't both pass the last slot.
 */
export const claimSend = internalMutation({
  args: {
    userId: v.id("users"),
    orgId: v.id("organizations"),
    accountId: v.id("emailAccounts"),
    contactId: v.string(),
    to: v.string(),
    subject: v.string(),
    body: v.string(),
    after: v.optional(v.id("emailSends")),
    reply: answering,
    /** Who is in copy. */
    cc: v.optional(v.array(v.string())),
    /** The deal it is written on, or none for one that only has files, with who is in copy, its files and its text, and the caller's access to judge it by. */
    onDeal: v.optional(dealMail),
    access: v.optional(v.any()),
    /** It carries the calendar part of a planned meeting (meetingInvitations.send). */
    invitation: v.optional(invitationV),
    /** The version of that meeting the email was written from. */
    meetingVersion: v.optional(v.number()),
  },
  handler: async (ctx, given): Promise<{ sendId: Id<"emailSends">; account: Pick<Doc<"emailAccounts">, "unipileAccountId" | "address">; files: Array<{ storageId: Id<"_storage">; name: string }> } & Parent> => {
    const { invitation } = given;
    // An invitation goes also when the meeting's deal isn't the caller's to write on: then it is on the person's timeline alone.
    const args = invitation && given.onDeal?.dealId && !(await writableDeal(ctx, given, given.onDeal.dealId, given.access).catch(() => null)) ? { ...given, onDeal: undefined } : given;
    const account = await ctx.db.get(args.accountId);
    if (!account || account.orgId !== args.orgId || account.userId !== args.userId || account.status === "disconnected") {
      throw new ConvexError("Pick one of your own linked email accounts.");
    }
    if (account.status !== "ok") throw new ConvexError(account.statusReason ?? `${account.address} can't send right now. Link it again on the Integrations page.`);
    const cc = args.onDeal?.cc ?? args.cc ?? [];
    await mayReach(ctx, args.orgId, args.contactId, args.to, cc);
    const dealId = args.onDeal?.dealId;
    if (dealId) {
      await writableDeal(ctx, args, dealId, args.access);
      // While one email to them may or may not have gone, another could be the same one twice.
      for (const state of ["sending", "unknown"] as const) {
        const earlier = ctx.db.query("emailSends").withIndex("by_orgId_onDeal_dealId_state", (q) => q.eq("orgId", args.orgId).eq("onDeal.dealId", dealId).eq("state", state));
        for await (const s of earlier) if (s.userId === args.userId && s.contactId === args.contactId) {
          throw new ConvexError(state === "sending" ? "Your last email to them from this deal is still going out. Wait until it has." : `Your mailbox never confirmed "${s.subject}" to them. Say on the deal whether it went, then write again. Nothing was sent now.`);
        }
      }
    } else if (!invitation) {
      const [earlier] = await openToPerson(ctx, args, args.contactId);
      if (earlier) throw new ConvexError(earlier.state === "sending" ? "Your last email to them is still going out. Wait until it has." : `Your mailbox never confirmed "${earlier.subject}" to them. Say on their page whether it went, then write again. Nothing was sent now.`);
    }
    if (invitation && args.meetingVersion !== undefined) {
      const stream = ctx.db.normalizeId("canonEntities", invitation.meetingId);
      const last = stream && await ctx.db.query("ledgerEntries").withIndex("by_streamId_version", (q) => q.eq("streamId", stream)).order("desc").first();
      if (last?.version !== args.meetingVersion) throw new ConvexError("This meeting has just changed. Look at the email again before you send it. Nothing was sent.");
    }
    if (invitation) for (const s of await invitationsOf(ctx, args.orgId, invitation.meetingId)) {
      if (s.state === "sending") throw new ConvexError("An email about this meeting is still going out. Wait until it has.");
      if (s.state === "unknown") throw new ConvexError(`${s.userId === args.userId ? `Your mailbox never confirmed "${s.subject}". Say` : "A teammate's mailbox never confirmed an email about this meeting. Ask them to say"} whether it went, then go on. Nothing was sent now.`);
      if (s.state === "sent" && s.to === args.to && s.invitation!.sequence >= invitation.sequence) throw new ConvexError(`${s.to} has already been told. Look at the meeting again.`);
    }
    const now = Date.now();
    // No key makes a mail server drop a second copy, so from a person's own mailbox one email goes once: the page may still
    // offer it long after a send nobody confirmed. Only one known not to have gone can be sent again as it is.
    const textKey = isOwnMailbox(account.unipileAccountId) ? await sha256Hex(JSON.stringify([args.to, args.subject, args.body, cc, args.onDeal?.files ?? [], ...(invitation ? [[invitation.meetingId, invitation.method, invitation.sequence]] : [])])) : undefined;
    if (textKey) for (const state of ["sending", "unknown", "sent"] as const) {
      const same = await ctx.db.query("emailSends").withIndex("by_accountId_textKey_state", (q) => q.eq("accountId", account._id).eq("textKey", textKey).eq("state", state)).order("desc").first();
      if (same) throw new ConvexError(same.state === "sent" ? `This email already went out to ${same.to}. Change its text to send another.`
        : same.state === "sending" && now - same.at < 5 * 60_000 ? "This email is still going out. Wait until it has."
          : `This email to ${same.to} may have gone out. Look in your Sent folder, or ask them. If it didn't arrive, change its text and send it again.`);
    }
    if ((await readMailboxDailyCapacity(ctx, account._id, now)).count >= DAILY_SEND_CAP) {
      throw new ConvexError(`${account.address} has sent ${DAILY_SEND_CAP} emails in the last 24 hours, Canon's cap. Try again later.`);
    }
    // The provider can accept the email before the session ends. Finish from the claim, without authenticating again.
    const agent = await agentAttribution(ctx);
    if (agent && (agent.orgId !== args.orgId || agent.userId !== args.userId)) throw new ConvexError("Not authenticated");
    const sendId = await ctx.db.insert("emailSends", {
      ...(agent && { via: agent.via }),
      orgId: args.orgId, accountId: account._id, userId: args.userId, contactId: args.contactId, to: args.to, subject: args.subject, state: "sending", at: now, ...(textKey ? { textKey } : {}),
      ...(args.onDeal ? { onDeal: { dealId: args.onDeal.dealId, files: args.onDeal.files, body: args.onDeal.body } } : {}), ...(cc.length || args.onDeal ? { cc } : {}),
      ...(invitation ? { invitation: { ...invitation, body: args.body } } : {}),
    });
    const files = args.onDeal ? await takeFiles(ctx, args, { ...args.onDeal, contactId: args.contactId }) : [];
    // Should the send stop without a word, its sender is asked about it: an action ends within ten minutes.
    if (args.onDeal || invitation) await ctx.scheduler.runAfter(SEND_LOST_MS, internal.emailAccounts.finishSend, { sendId, ok: false, unconfirmed: true, body: args.body });
    return {
      sendId, account: { unipileAccountId: account.unipileAccountId, address: account.address }, ...await parentOf(ctx, account, args),
      files: files.map(({ storageId, name }) => ({ storageId, name })),
    };
  },
});

/** One of the caller's own linked inboxes that can take a draft: the same ownership and status rules as a send, no daily cap. */
export const draftAccount = internalQuery({
  args: { userId: v.id("users"), orgId: v.id("organizations"), accountId: v.id("emailAccounts"), contactId: v.string(), to: v.string(), subject: v.string(), after: v.optional(v.id("emailSends")), reply: answering, cc: v.optional(v.array(v.string())), onDeal: v.optional(dealMail), access: v.optional(v.any()) },
  handler: async (ctx, args): Promise<Pick<Doc<"emailAccounts">, "unipileAccountId" | "address"> & { files: Array<{ storageId: Id<"_storage">; name: string }> } & Parent> => {
    const account = await ctx.db.get(args.accountId);
    if (!account || account.orgId !== args.orgId || account.userId !== args.userId || account.status === "disconnected") {
      throw new ConvexError("Pick one of your own linked email accounts.");
    }
    if (account.status !== "ok") throw new ConvexError(account.statusReason ?? `${account.address} can't take drafts right now. Link it again on the Integrations page.`);
    await mayReach(ctx, args.orgId, args.contactId, args.to, args.onDeal?.cc ?? args.cc);
    if (args.onDeal?.dealId) await writableDeal(ctx, args, args.onDeal.dealId, args.access);
    // The mailbox keeps its own copy of a draft's files: here they stay unused, and go in a day.
    const files = args.onDeal ? await readFiles(ctx, args, { ...args.onDeal, contactId: args.contactId }) : [];
    return { unipileAccountId: account.unipileAccountId, address: account.address, ...await parentOf(ctx, account, args), files: files.map(({ storageId, name }) => ({ storageId, name })) };
  },
});

/** Record how a claimed send ended. A sent email goes on the contact's timeline with its exact text. */
export const finishSend = internalMutation({
  args: {
    sendId: v.id("emailSends"),
    ok: v.boolean(),
    error: v.optional(v.string()),
    providerId: v.optional(v.string()),
    body: v.string(),
    /** With `ok` false: the mailbox never said whether it took the email, so it may have gone. */
    unconfirmed: v.optional(v.boolean()),
    /** The times the email offers, kept when it went or may have (meetingOffers.ts). */
    offer: v.optional(offerV),
  },
  handler: async (ctx, args) => {
    const send = await ctx.db.get(args.sendId);
    if (!send || send.state !== "sending" || send.outboxAttempt) return;
    if (args.offer && (args.ok || args.unconfirmed)) await keepOffer(ctx, { ...send, dealId: send.onDeal?.dealId }, args.offer, args.body, { sendId: send._id, ...(args.ok ? {} : { unsure: true }) });
    await endSend(ctx, send, { is: args.ok ? "went" : args.unconfirmed ? "unsure" : "refused", providerId: args.providerId, error: args.error, body: args.body });
  },
});

/**
 * The one place a claimed send ends, whoever has word of it: the mailbox's answer (`went`, `refused`), no answer
 * (`unsure`), or its sender, who looked in their Sent folder (`went`, `denied`). The mailbox's own copy of the email
 * (`messageId`, lib/email/canonSends.ts) outweighs a missing answer and its sender's memory, so an email that went is
 * never handed back to be sent twice. Returns whether it went, or null while nobody knows.
 */
export async function endSend(ctx: MutationCtx, send: Doc<"emailSends">, word: { is: "went" | "refused" | "unsure" | "denied"; providerId?: string; error?: string; body: string }): Promise<boolean | null> {
  if (word.is === "went" || (word.is !== "refused" && send.messageId)) {
    await settleOffer(ctx, send, true);
    await wentOut(ctx, send, word);
    return true;
  }
  const error = word.error ?? "Send failed";
  // One written on a deal or with files keeps its text and files until its sender says what happened (dealEmails.settle). One from a
  // person's own mailbox stays open too: Canon may still find it in their Sent folder (ownMailbox.settle).
  if (word.is === "unsure" && (send.onDeal || send.textKey || send.invitation)) {
    await ctx.db.patch(send._id, { state: "unknown", error });
    return null;
  }
  if (word.is !== "unsure") await settleOffer(ctx, send, false);
  const { onDeal } = send;
  await ctx.db.patch(send._id, { state: "failed", error, onDeal: undefined, ...told(send) });
  if (onDeal) await giveBackFiles(ctx, onDeal.files);
  return false;
}

/** An invitation's row once its end is known: the meeting as told, without the email's text. */
const told = ({ invitation }: Doc<"emailSends">) => (invitation ? { invitation: { ...invitation, body: undefined } } : {});

/** Every email about this meeting's calendar event. */
export const invitationsOf = (ctx: QueryCtx, orgId: Id<"organizations">, meetingId: string) =>
  ctx.db.query("emailSends").withIndex("by_orgId_invitation_meetingId", (q) => q.eq("orgId", orgId).eq("invitation.meetingId", meetingId)).order("desc").take(INVITATIONS_MAX);

/** The email went: its row, the setup step, the replies it answers, and its exact text on the contact's timeline. */
async function wentOut(ctx: MutationCtx, send: Doc<"emailSends">, args: { providerId?: string; body: string }): Promise<void> {
  const { onDeal } = send;
  await ctx.db.patch(send._id, { state: "sent", error: undefined, onDeal: undefined, ...told(send), ...(args.providerId ? { providerId: args.providerId } : {}) });
  await markOnboardingStep(ctx, send.orgId, "send_email");
  await answerReplies(ctx, send);
  await answerAddresses(ctx, { ...send, to: [send.to, ...send.cc ?? []], copied: send.cc });
  const key = `email:${send._id}`;
  // An invitation is answered in the calendar, and a cancellation not at all.
  if (!send.invitation) await awaitAnswer(ctx, { orgId: send.orgId, userId: send.userId, contactId: send.contactId, key, at: send.at });
  const account = await ctx.db.get(send.accountId);
  await appendObservations(ctx, send.orgId, { object: "contact", contactId: send.contactId }, { kind: "user", ref: send.userId }, [{
    observedAt: Date.now(),
    // One its sender or mailbox confirms later went when it was sent, before any reply to it.
    occurredAt: send.at,
    body: {
      type: "email",
      key,
      event: { kind: "sent", userId: send.userId, ...(send.via && { via: send.via }), from: account?.address ?? "", to: send.to, subject: send.subject, body: args.body, ...(send.cc?.length ? { cc: send.cc } : {}), ...await dealPart(ctx, onDeal && { ...onDeal, cc: send.cc ?? [] }) },
    },
  }]);
}

/** The mailbox told Canon of an email whose send it never confirmed: it went, and nobody needs to say so. */
export const heard = internalMutation({
  args: { sendId: v.id("emailSends") },
  handler: async (ctx, { sendId }): Promise<void> => {
    const send = await ctx.db.get(sendId);
    const body = send?.onDeal?.body ?? send?.invitation?.body;
    if (send?.state === "unknown" && body !== undefined) await endSend(ctx, send, { is: "went", body });
  },
});

/** The linked inbox an email landed in or went out from, for the mail webhook, and how its workspace writes 11/01. */
export const byUnipileId = internalQuery({
  args: { unipileAccountId: v.string() },
  handler: async (ctx, args) => {
    const row = await ctx.db.query("emailAccounts").withIndex("by_unipileAccountId", (q) => q.eq("unipileAccountId", args.unipileAccountId)).first();
    return row && row.status !== "disconnected" ? { accountId: row._id, orgId: row.orgId, userId: row.userId, address: row.address, dayOrder: dayOrder(await ctx.db.get(row.orgId)) } : null;
  },
});

/** Whether an account at Unipile is somebody's mailbox, LinkedIn or calendar. */
export const isUsed = internalQuery({ args: { unipileAccountId: v.string() }, handler: (ctx, { unipileAccountId }): Promise<boolean> => isUsedAccount(ctx, unipileAccountId) });

/** The addresses of the mailboxes linked in a workspace: a member may link one that is not the address they sign in with. */
export const addressesOf = internalQuery({
  args: { orgId: v.id("organizations") },
  handler: async (ctx, { orgId }): Promise<string[]> => (await ctx.db.query("emailAccounts").withIndex("by_orgId", (q) => q.eq("orgId", orgId)).take(500)).map((a) => a.address.toLowerCase()),
});

/** Whom in Canon the owner's email that this one answers went to (lib/email/canonSends.ts writtenTo). */
export const answered = internalQuery({
  args: { orgId: v.id("organizations"), userId: v.id("users"), messageIds: v.array(v.string()) },
  handler: (ctx, { messageIds, ...owner }): Promise<Written | null> => writtenTo(ctx, owner, messageIds),
});

/** This inbox already had this email read, so nothing asks its owner's plan about it again. */
export const alreadyReceived = internalQuery({
  args: { orgId: v.id("organizations"), userId: v.id("users"), contactId: v.string(), messageId: v.string() },
  handler: async (ctx, { orgId, userId, contactId, messageId }) => {
    const line = await ctx.db.query("observations")
      .withIndex("by_orgId_subjectContactId_bodyKey", (q) => q.eq("orgId", orgId).eq("subject.contactId", contactId).eq("body.key", emailReceivedKey(messageId))).first();
    // A teammate's inbox may have had the same email first: this one's owner still hears of it.
    if (line?.body.type === "email" && line.body.event.kind === "received" && line.body.event.userId === userId) return true;
    const told = await ctx.db.query("notifications")
      .withIndex("by_orgId_and_userId_and_replyMessageId", (q) => q.eq("orgId", orgId).eq("userId", userId).eq("reply.messageId", messageId)).first();
    return told !== null;
  },
});

/**
 * Log an email received in a user's linked inbox on the contact it is about, once per message: a reply (with its
 * class), an auto-reply (with the day they're back) or a bounce notice for their address. An interested reply is a
 * hot lead too; only a real reply wakes the contact's deal plays. No text is kept here (CI2): conversation intake
 * keeps it for an inbox whose owner turned it on, behind the owner's permission check. An email intake already put
 * on the timeline (`email:msg:<id>`) is not logged again; its reply still wakes the plays. The inbox's owner is told of
 * a reply once (lib/buyerReplies.ts), also when a teammate's inbox logged the same message first.
 */
export const logReceived = internalMutation({
  args: {
    orgId: v.id("organizations"), userId: v.id("users"), contactId: v.string(), from: v.string(), to: v.string(), subject: v.string(), messageId: v.string(), at: v.number(),
    body: v.optional(v.string()), reply: v.optional(v.union(v.literal("reply"), v.literal("auto_reply"), v.literal("bounce"))),
    class: v.optional(replyClassValidator),
    backOn: v.optional(v.string()), returnOn: v.optional(v.string()), bounceStatus: v.optional(v.string()), hardBounce: v.optional(v.boolean()), bounced: v.optional(v.string()), inReplyTo: v.optional(v.string()),
    /** The language they wrote in, where its words say. */
    language: v.optional(v.string()),
    /** Their calendar says they accepted an invitation: nothing for the inbox's owner to answer. */
    accepted: v.optional(v.boolean()),
    /** A colleague (`from`) answered the owner's email to this person. With `colleagues` naming them, the owner is told; without, they are in Canon and have this reply of their own. */
    colleague: v.optional(v.literal(true)),
    /** Whom the reply leads to (lib/email/colleagues.ts). */
    colleagues: v.optional(v.array(colleagueValidator)),
    /** An old one, from before they were added: it waits on Home, and the bell says nothing. */
    quiet: v.optional(v.literal(true)),
    /** It reads as a person's own email, so its owner is told also when it answers nothing (lib/buyerReplies.ts). */
    personal: v.optional(v.literal(true)),
    /** It says what a buyer says: where they wrote first, "unsubscribe" in it is what they ask about ("do you support unsubscribe pages?"). */
    asks: v.optional(v.literal(true)),
  },
  handler: async (ctx, { asks, ...given }) => {
    const args = asks && given.class === "unsubscribe" && await writtenToMember(ctx, given) === "first" ? { ...given, class: undefined } : given;
    const logged = (key: string) => ctx.db.query("observations")
      .withIndex("by_orgId_subjectContactId_bodyKey", (q) => q.eq("orgId", args.orgId).eq("subject.contactId", args.contactId).eq("body.key", key)).first();
    const key = emailReceivedKey(args.messageId);
    const before = await logged(key), known = before !== null;
    /** A copy in another mailbox may have been logged first, unread for what it asks. */
    const unread = !before || (before.body.type === "email" && before.body.event.kind === "received" && !before.body.event.class);
    // A stop holds at once, whoever read it: someone here then confirms it, or says they never asked (suppressions.release). Before the notice, which shows it.
    if (unread && (args.reply ?? "reply") === "reply" && args.class === "unsubscribe" && await writtenToMember(ctx, args)) await holdPerson(ctx, args);
    const writer = writerOf(args);
    if (writer?.class === "unsubscribe" && writer.address) await holdAddress(ctx, { orgId: args.orgId, address: writer.address, messageId: args.messageId });
    if ((args.reply ?? "reply") === "reply" && !args.accepted && (!args.colleague || writer)) await tellReply(ctx, args);
    const said = receivedEvent(args);
    const did = said?.kind === "bounce" && await wroteElsewhere(ctx, args.orgId, args.userId, args.contactId, args.bounced) ? null : said;
    // Before the checks below: conversation intake may have logged this email first, and without its class.
    if (did) await tellBuyerEvents(ctx, args.orgId, args.contactId, [{ ...did, ref: args.messageId, at: args.at }]);
    if (known) return false;
    const { orgId, userId, contactId, from, to, subject, body: _b, messageId: _m, at, backOn: _back, accepted: _accepted, colleagues: _colleagues, quiet: _quiet, personal: _personal, ...detail } = args;
    const occurredAt = Math.min(at, Date.now());
    const intake = await logged(emailMessageKey(args.messageId));
    // Intake's line holds no text to read, so it is told what was read here. A colleague's answer says nothing of this person.
    if (intake?.body.type === "email" && intake.body.event.kind === "message" && intake.body.event.direction === "in" && !args.colleague) {
      const { reply, returnOn, class: cls, language } = args;
      const read = reply === "auto_reply" ? { reply, ...(returnOn ? { returnOn } : {}) } : { ...(cls ? { class: cls } : {}), ...(language ? { language } : {}) };
      if (reply !== "bounce") await ctx.db.patch(intake._id, { body: { ...intake.body, event: { ...intake.body.event, ...read } } });
    }
    if (!intake) {
      if (args.hardBounce || args.bounceStatus?.startsWith("5")) await notDelivered(ctx, orgId, userId, contactId, args.bounced);
      await appendObservations(ctx, orgId, { object: "contact", contactId }, { kind: "pipeline", ref: "email" }, [
        { observedAt: Date.now(), occurredAt, body: { type: "email", key, event: { kind: "received", userId, from, to, subject, body: "", ...detail } } },
        ...(args.class === "interested" ? [{ observedAt: Date.now(), occurredAt, body: { type: "hot_lead" as const, key: `gmail:${args.messageId}`, provider: "gmail" as const, userId, reply: "" } }] : []),
      ]);
    }
    if ((args.reply ?? "reply") === "reply") await ctx.scheduler.runAfter(0, internal.dealPlayKeeper.onReply, { orgId, contactId });
    return true;
  },
});

/**
 * An email that went out from a user's linked mailbox itself, for each person in Canon it was to (emailActions.sent):
 * who, the subject and when, never the text. It goes on their timeline under conversation intake's key, so whichever of
 * the two is first logs it and the other finds it there. It answers their waiting replies, and when it was to one
 * person alone (`awaits`) it waits for theirs, as an email sent from Canon does. Someone only copied gets the line.
 */
export const logSent = internalMutation({
  args: {
    accountId: v.id("emailAccounts"), subject: v.string(), messageId: v.string(), inReplyTo: v.optional(v.string()), at: v.number(),
    to: v.array(v.string()), /** Those of `to` who were only copied. */ copied: v.optional(v.array(v.string())), providerIds: v.array(v.string()),
    people: v.array(v.object({ contactId: v.string(), address: v.string(), addressed: v.boolean() })), awaits: v.boolean(),
    /** Someone outside the team was on it who is not in Canon, or whom the owner can't see. */
    others: v.optional(v.literal(true)),
  },
  handler: async (ctx, args): Promise<void> => {
    const account = await ctx.db.get(args.accountId);
    if (!account || account.status === "disconnected" || await sentByCanon(ctx, account, args)) return;
    const { orgId, userId } = account;
    const now = Date.now();
    const at = Math.min(args.at, now);
    await answerAddresses(ctx, { orgId, userId, at, to: args.to, copied: args.copied });
    for (const { contactId, address, addressed } of args.people) {
      const lines = await Promise.all(messageIdForms(args.messageId).map((id) => ctx.db.query("observations")
        .withIndex("by_orgId_subjectContactId_bodyKey", (q) => q.eq("orgId", orgId).eq("subject.contactId", contactId).eq("body.key", emailMessageKey(id))).first()));
      const key = lines.find((l) => l)?.body.key ?? emailMessageKey(args.messageId);
      if (!lines.some((l) => l)) {
        await appendObservations(ctx, orgId, { object: "contact", contactId }, { kind: "pipeline", ref: "email" }, [
          { observedAt: now, occurredAt: at, body: { type: "email", key, event: { kind: "message", direction: "out", userId, from: account.address, to: address, subject: args.subject, ...(addressed ? { addressed } : {}), ...(args.others ? { others: args.others } : {}) } } },
        ]);
      }
      if (!addressed) continue;
      // Also when intake logged it first, which can't tell whom it was addressed to.
      await tellBuyerEvents(ctx, orgId, contactId, [{ kind: "sent", ref: key, at, member: userId }]);
      await answerReplies(ctx, { orgId, userId, contactId, at }, { inReplyTo: args.inReplyTo });
      if (args.awaits) await awaitAnswer(ctx, { orgId, userId, contactId, key, at });
    }
  },
});
