/**
 * Gmail and Outlook accounts users link through Unipile's hosted login, and the emails
 * they send from them (docs/gmail-sending.md). A user may link several; only
 * the owner sends from an account. Canon stores only Unipile's account id.
 * The Unipile calls are in convex/emailActions.ts.
 */
import { integrationEnabled } from "./lib/integrationsAvailable.ts";

import { callerOutreachPurpose, suppressionFor } from "./lib/suppressions/store";
import { can, refusal } from "./lib/capabilities";
import { ConvexError, v } from "convex/values";
import { internalMutation, internalQuery, mutation, query, type QueryCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { agentAttribution, getCurrentUser, requireUser, userBelongsToOrg } from "./lib";
import { sentByCanon } from "./lib/email/canonSends";
import { DAILY_SEND_CAP } from "./lib/email/compose";
import { readMailboxDailyCapacity } from "./lib/outbound/mailboxCapacity";
import { statusFromUnipile } from "./lib/linkedin/unipile";
import { appendObservations } from "./observations";
import { markOnboardingStep } from "./onboarding";
import { emailMessageKey, emailReceivedKey } from "./lib/conversations/intake";
import { intakeView } from "./lib/conversations/intakeJob";
import { messageIdForms } from "./lib/email/messageIds";
import { answerReplies, tellReply } from "./lib/buyerReplies";
import { addressFailed, awaitAnswer, threadOf } from "./lib/unanswered";
import { replyClassValidator } from "./lib/signals/observations";

const ACCOUNTS_MAX = 50;

/** Whether Canon's Unipile key is set on this deployment. */
const configured = () => integrationEnabled("unipile");

async function ownAccounts(ctx: QueryCtx, userId: Id<"users">, orgId: Id<"organizations">) {
  const rows = await ctx.db.query("emailAccounts").withIndex("by_userId", (q) => q.eq("userId", userId)).take(ACCOUNTS_MAX);
  return rows.filter((r) => r.orgId === orgId);
}

/** The caller's linked Gmail and Outlook accounts in this org. Never the Unipile id. */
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
      displayName: r.displayName ?? null,
      status: r.status,
      statusReason: r.statusReason ?? null,
      connectedAt: r.connectedAt,
      sentLastDay: (await readMailboxDailyCapacity(ctx, r._id, now)).count,
      // Conversation intake (convex/conversations.ts): whether Canon reads this inbox, and whether any mail is stored.
      intake: await intakeView(ctx, r),
    })));
    return { configured: configured(), dailyCap: DAILY_SEND_CAP, accounts };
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
    await ctx.scheduler.runAfter(0, internal.linkedinActions.deleteRemote, { unipileAccountId: row.unipileAccountId });
  },
});

// ───────────────────────────── Internal ─────────────────────────────

export const caller = internalQuery({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    return user ? { orgId: user.orgId, userId: user._id } : null;
  },
});

/**
 * Unipile's notify callback, after verifying Canon's signed state: bind the
 * account to the user who started the link. An account bound to someone else
 * is refused. Linking an address again replaces its old Unipile account,
 * which is then removed from Unipile.
 */
export const connected = internalMutation({
  args: {
    userId: v.id("users"),
    orgId: v.id("organizations"),
    unipileAccountId: v.string(),
    provider: v.optional(v.union(v.literal("google"), v.literal("microsoft"))),
    address: v.string(),
    displayName: v.union(v.string(), v.null()),
    status: v.string(),
  },
  handler: async (ctx, args): Promise<{ ok: boolean }> => {
    const user = await ctx.db.get(args.userId);
    if (!user || !(await userBelongsToOrg(ctx, user, args.orgId))) return { ok: false };
    const bound = await ctx.db.query("emailAccounts").withIndex("by_unipileAccountId", (q) => q.eq("unipileAccountId", args.unipileAccountId)).first();
    if (bound && (bound.userId !== args.userId || bound.orgId !== args.orgId)) return { ok: false };
    const now = Date.now();
    const fresh = {
      unipileAccountId: args.unipileAccountId,
      provider: args.provider ?? "google",
      address: args.address,
      ...(args.displayName ? { displayName: args.displayName } : {}),
      status: statusFromUnipile(args.status, "ok"),
      statusReason: undefined,
      updatedAt: now,
    };
    const existing = bound ?? (await ownAccounts(ctx, args.userId, args.orgId)).find((r) => r.address === args.address);
    if (existing) {
      if (existing.unipileAccountId !== args.unipileAccountId && existing.status !== "disconnected") {
        await ctx.scheduler.runAfter(0, internal.linkedinActions.deleteRemote, { unipileAccountId: existing.unipileAccountId });
      }
      await ctx.db.patch(existing._id, {
        ...fresh,
        // Consent to read the inbox was given before it was unlinked: linking it again asks again.
        ...(existing.status === "disconnected"
          ? { connectedAt: now, ingest: undefined, ingestSince: undefined, ingestBackfillCursor: undefined, ingestBackfilledAt: undefined, ingestSyncedAt: undefined }
          : {}),
      });
      return { ok: true };
    }
    await ctx.db.insert("emailAccounts", { orgId: args.orgId, userId: args.userId, ...fresh, connectedAt: now });
    return { ok: true };
  },
});

/** Unipile's account-status webhook (shared with LinkedIn): pause, resume or ask for a new login. */
export const applyStatus = internalMutation({
  args: { unipileAccountId: v.string(), message: v.string() },
  handler: async (ctx, args) => {
    const row = await ctx.db.query("emailAccounts").withIndex("by_unipileAccountId", (q) => q.eq("unipileAccountId", args.unipileAccountId)).first();
    if (!row) return;
    const status = statusFromUnipile(args.message, row.status);
    if (status === row.status) return;
    const reason =
      status === "credentials" ? `${row.provider === "microsoft" ? "Microsoft" : "Google"} needs you to sign in again.` : status === "paused" ? `${row.provider === "microsoft" ? "Outlook" : "Gmail"} connection stopped (${args.message.toUpperCase()}).` : undefined;
    await ctx.db.patch(row._id, { status, statusReason: reason, updatedAt: Date.now() });
  },
});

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
    after: v.optional(v.id("emailSends")),
  },
  handler: async (ctx, args): Promise<{ sendId: Id<"emailSends">; account: Pick<Doc<"emailAccounts">, "unipileAccountId" | "address">; replyTo: string | null }> => {
    const account = await ctx.db.get(args.accountId);
    if (!account || account.orgId !== args.orgId || account.userId !== args.userId || account.status === "disconnected") {
      throw new ConvexError("Pick one of your own linked email accounts.");
    }
    if (account.status !== "ok") throw new ConvexError(account.statusReason ?? `${account.address} can't send right now. Link it again on the Integrations page.`);
    const suppressed = (await suppressionFor(ctx, args.orgId, { email: args.to }, await callerOutreachPurpose(ctx))).email;
    if (suppressed.blocked) throw new ConvexError({ code: suppressed.code, message: suppressed.text });
    const now = Date.now();
    if ((await readMailboxDailyCapacity(ctx, account._id, now)).count >= DAILY_SEND_CAP) {
      throw new ConvexError(`${account.address} has sent ${DAILY_SEND_CAP} emails in the last 24 hours, Canon's cap. Try again later.`);
    }
    // The provider can accept the email before the session ends. Finish from the claim, without authenticating again.
    const agent = await agentAttribution(ctx);
    if (agent && (agent.orgId !== args.orgId || agent.userId !== args.userId)) throw new ConvexError("Not authenticated");
    const sendId = await ctx.db.insert("emailSends", {
      ...(agent && { via: agent.via }),
      orgId: args.orgId, accountId: account._id, userId: args.userId, contactId: args.contactId, to: args.to, subject: args.subject, state: "sending", at: now,
    });
    return { sendId, account: { unipileAccountId: account.unipileAccountId, address: account.address }, replyTo: await threadOf(ctx, args) };
  },
});

/** One of the caller's own linked inboxes that can take a draft: the same ownership and status rules as a send, no daily cap. */
export const draftAccount = internalQuery({
  args: { userId: v.id("users"), orgId: v.id("organizations"), accountId: v.id("emailAccounts"), to: v.string(), subject: v.string(), after: v.optional(v.id("emailSends")) },
  handler: async (ctx, args): Promise<Pick<Doc<"emailAccounts">, "unipileAccountId" | "address"> & { replyTo: string | null }> => {
    const account = await ctx.db.get(args.accountId);
    if (!account || account.orgId !== args.orgId || account.userId !== args.userId || account.status === "disconnected") {
      throw new ConvexError("Pick one of your own linked email accounts.");
    }
    if (account.status !== "ok") throw new ConvexError(account.statusReason ?? `${account.address} can't take drafts right now. Link it again on the Integrations page.`);
    return { unipileAccountId: account.unipileAccountId, address: account.address, replyTo: await threadOf(ctx, args) };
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
  },
  handler: async (ctx, args) => {
    const send = await ctx.db.get(args.sendId);
    if (!send || send.state !== "sending" || send.outboxAttempt) return;
    if (!args.ok) {
      await ctx.db.patch(send._id, { state: "failed", error: args.error ?? "Send failed" });
      return;
    }
    await ctx.db.patch(send._id, { state: "sent", ...(args.providerId ? { providerId: args.providerId } : {}) });
    await markOnboardingStep(ctx, send.orgId, "send_email");
    await answerReplies(ctx, send);
    const key = `email:${send._id}`;
    await awaitAnswer(ctx, { orgId: send.orgId, userId: send.userId, contactId: send.contactId, key, at: send.at });
    const account = await ctx.db.get(send.accountId);
    await appendObservations(ctx, send.orgId, { object: "contact", contactId: send.contactId }, { kind: "user", ref: send.userId }, [{
      observedAt: Date.now(),
      body: {
        type: "email",
        key,
        event: { kind: "sent", userId: send.userId, ...(send.via && { via: send.via }), from: account?.address ?? "", to: send.to, subject: send.subject, body: args.body },
      },
    }]);
  },
});

/** The linked inbox an email landed in or went out from, for the mail webhook. */
export const byUnipileId = internalQuery({
  args: { unipileAccountId: v.string() },
  handler: async (ctx, args) => {
    const row = await ctx.db.query("emailAccounts").withIndex("by_unipileAccountId", (q) => q.eq("unipileAccountId", args.unipileAccountId)).first();
    return row && row.status !== "disconnected" ? { accountId: row._id, orgId: row.orgId, userId: row.userId, address: row.address } : null;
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
    returnOn: v.optional(v.string()), bounceStatus: v.optional(v.string()), hardBounce: v.optional(v.boolean()), inReplyTo: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const logged = (key: string) => ctx.db.query("observations")
      .withIndex("by_orgId_subjectContactId_bodyKey", (q) => q.eq("orgId", args.orgId).eq("subject.contactId", args.contactId).eq("body.key", key)).first();
    if ((args.reply ?? "reply") === "reply") await tellReply(ctx, args);
    const key = emailReceivedKey(args.messageId);
    if (await logged(key)) return false;
    const { orgId, userId, contactId, from, to, subject, body: _b, messageId: _m, at, ...detail } = args;
    const occurredAt = Math.min(at, Date.now());
    if (!(await logged(emailMessageKey(args.messageId)))) {
      if (args.hardBounce) await addressFailed(ctx, orgId, userId, contactId);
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
    to: v.array(v.string()), providerIds: v.array(v.string()),
    people: v.array(v.object({ contactId: v.string(), address: v.string(), addressed: v.boolean() })), awaits: v.boolean(),
  },
  handler: async (ctx, args): Promise<void> => {
    const account = await ctx.db.get(args.accountId);
    if (!account || account.status === "disconnected" || await sentByCanon(ctx, account, args)) return;
    const { orgId, userId } = account;
    const now = Date.now();
    const at = Math.min(args.at, now);
    for (const { contactId, address, addressed } of args.people) {
      const lines = await Promise.all(messageIdForms(args.messageId).map((id) => ctx.db.query("observations")
        .withIndex("by_orgId_subjectContactId_bodyKey", (q) => q.eq("orgId", orgId).eq("subject.contactId", contactId).eq("body.key", emailMessageKey(id))).first()));
      const key = lines.find((l) => l)?.body.key ?? emailMessageKey(args.messageId);
      if (!lines.some((l) => l)) {
        await appendObservations(ctx, orgId, { object: "contact", contactId }, { kind: "pipeline", ref: "email" }, [
          { observedAt: now, occurredAt: at, body: { type: "email", key, event: { kind: "message", direction: "out", userId, from: account.address, to: address, subject: args.subject, ...(addressed ? { addressed } : {}) } } },
        ]);
      }
      if (!addressed) continue;
      await answerReplies(ctx, { orgId, userId, contactId, at }, { inReplyTo: args.inReplyTo });
      if (args.awaits) await awaitAnswer(ctx, { orgId, userId, contactId, key, at });
    }
  },
});
