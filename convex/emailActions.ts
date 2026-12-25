/**
 * Linked mailboxes (docs/gmail-sending.md): link Gmail or Outlook on Unipile's hosted Google or
 * Microsoft login, and send one email to a contact from a linked mailbox, Unipile's or the person's
 * own (lib/email/transport.ts). Canon's Unipile key goes nowhere but the X-API-KEY header
 * (lib/linkedin/unipile.ts).
 *
 * A local stack shares Canon's Unipile key, so it never sends real email: it
 * sends only from the seeded `local-` account (devSeed.seedGmailAccount), and
 * that send never leaves Canon.
 */
import { integrationEnabled } from "./lib/integrationsAvailable.ts";

import { ConvexError, v, type Infer, type ObjectType } from "convex/values";
import { action, internalAction, type ActionCtx } from "./_generated/server";
import { comeBackOn, readReceived } from "./lib/email/replies";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { offerV, type OfferArgs } from "./lib/calendar/offerRows";
import { offerProblem } from "./lib/calendar/offers";
import { saysOnlyAccepted, type Invitation } from "./lib/calendar/invitations";
import { bodyHtml, composeProblem } from "./lib/email/compose";
import { readCc } from "./lib/email/deal";
import { EMAIL_NOTIFY_PATH, EMAIL_STATE_TTL_MS, signEmailState, verifyEmailState } from "./lib/email/state";
import { isOwnMailbox, MailboxError } from "./lib/email/ownMailbox";
import { mailTransport } from "./lib/email/transport";
import { intakeMailOf, sentMailOf, webhookEventOf } from "./lib/conversations/email";
import { emailReplyOf } from "./lib/linkedin/inbound";
import { createUnipileClient, inThread, mailRefused, UnipileError, type UnipileClient } from "./lib/linkedin/unipile";
import { convexSiteUrl, isLoopback, siteUrl } from "./linkedinActions";
import { DSN_SHAPE, unipileEnv } from "./lib/providers/linkedin";
import { twinFetch, twinsE2eMode } from "./lib/twins";
import { contactsByEmail, teamOfOrg } from "./conversationActions";
import { isOurSide } from "./lib/calls/suggestions";
import { BULK_RECIPIENTS } from "./lib/conversations/email";
import { addressBounced } from "./failedEmails";
import { callerClient, principalClient, requireCaller } from "./records";

function clientOrThrow(): { client: UnipileClient; apiKey: string } {
  const env = unipileEnv();
  if (!env) throw new ConvexError("Email isn't set up on this deployment yet (UNIPILE_API_KEY and UNIPILE_DSN).");
  if (!DSN_SHAPE.test(env.dsn)) throw new ConvexError("UNIPILE_DSN must be the host and port from Unipile's dashboard, like api8.unipile.com:13851.");
  return { client: createUnipileClient({ ...env, fetchImpl: twinFetch }), apiKey: env.apiKey };
}

/** A local stack: its Convex site is a loopback address. */
const isLocalStack = () => isLoopback(convexSiteUrl());

/** Unipile's hosted-login provider for each mailbox Canon links (developer.unipile.com/reference/hostedcontroller_requestlink). */
const HOSTED_PROVIDER = { google: "GOOGLE", microsoft: "OUTLOOK" } as const;
const PROVIDER_NAME = { google: "Google", microsoft: "Microsoft" } as const;

/** Start linking a Gmail or Outlook account: returns Unipile's hosted Google or Microsoft login URL. With `contactId` or `dealId`, the login returns to that person's or deal's page, else to the mailbox's own, where reading it is turned on. */
export const startConnect = action({
  args: { provider: v.optional(v.union(v.literal("google"), v.literal("microsoft"))), contactId: v.optional(v.string()), dealId: v.optional(v.string()) },
  handler: async (ctx, args): Promise<{ url: string | null }> => {
    const provider = args.provider ?? "google";
    if (!integrationEnabled("unipile")) return { url: null };
    const caller: { orgId: Id<"organizations">; userId: Id<"users"> } | null = await ctx.runQuery(internal.emailAccounts.caller, {});
    if (!caller) throw new ConvexError("Not authenticated");
    if (isLocalStack() && !twinsE2eMode()) throw new ConvexError("Local stacks never link a real mailbox. Run devSeed:seedGmailAccount for a stand-in.");
    const { client, apiKey } = clientOrThrow();
    const now = Date.now();
    const state = await signEmailState(apiKey, { userId: caller.userId, orgId: caller.orgId, expiresAt: now + EMAIL_STATE_TTL_MS });
    const back = `${siteUrl()}/dashboard/${args.dealId ? `records/deal/${encodeURIComponent(args.dealId)}` : args.contactId ? `records/contact/${encodeURIComponent(args.contactId)}` : "integrations/gmail"}`;
    try {
      const url = await client.hostedLink({
        name: state,
        provider: HOSTED_PROVIDER[provider],
        notifyUrl: `${convexSiteUrl()}${EMAIL_NOTIFY_PATH}`,
        successUrl: `${back}?gmail=connected`,
        failureUrl: `${back}?gmail=failed`,
        expiresAt: new Date(now + EMAIL_STATE_TTL_MS),
      });
      return { url };
    } catch (cause) {
      if (cause instanceof UnipileError) throw new ConvexError(`Couldn't start the ${PROVIDER_NAME[provider]} login: ${cause.message}`);
      throw cause;
    }
  },
});

/**
 * The notify callback's work: verify the state, read the account back from
 * Unipile (so a forged id, or a non-Google account, is refused), bind it, and
 * make sure the account-status webhook is registered.
 */
export async function finishEmailConnect(ctx: ActionCtx, event: { accountId: string; name: string }): Promise<boolean> {
  const { client, apiKey } = clientOrThrow();
  const state = await verifyEmailState(apiKey, event.name, Date.now());
  if (!state) return false;
  const account = await client.getMailAccount(event.accountId);
  if (!account) return false;
  const { ok } = await ctx.runMutation(internal.emailAccounts.connected, {
    userId: state.userId as Id<"users">,
    orgId: state.orgId as Id<"organizations">,
    unipileAccountId: account.id,
    provider: account.provider,
    address: account.address,
    displayName: account.name,
    status: account.status,
  });
  if (ok) await ctx.scheduler.runAfter(0, internal.linkedinActions.ensureWebhooks, {});
  return ok;
}

/** Why Unipile refused a send, in words for the user. Never the response body. */
function sendError(cause: unknown): string {
  if (cause instanceof MailboxError) return cause.message;
  if (!(cause instanceof UnipileError)) return "Couldn't prepare the email. Nothing was sent; try again.";
  if (!mailRefused(cause)) return "Your mailbox didn't confirm this. Look there before you try again.";
  if (cause.status === 413) return "Your mailbox says the files are too large. Nothing was sent. Send them as a link instead.";
  if (cause.status === 401 || cause.status === 403) return "Your mailbox refused the send. Link the account again on the Integrations page.";
  if (cause.status === 429) return "Your mailbox is rate limiting this account. Try again later.";
  if (cause.status === 422) return `Your mailbox rejected the email (${cause.type ?? "invalid"}).`;
  return cause.message;
}

/** The caller's earlier send to this contact that the new email follows (unanswered.last). It joins that email's thread where it can (lib/unanswered.ts threadOf). */
const after = v.optional(v.id("emailSends"));

/** The deal an email is written on (its stream), who is in copy and which of the caller's files go with it (convex/dealEmails.ts). */
const deal = v.optional(v.object({ id: v.string(), cc: v.optional(v.array(v.string())), files: v.optional(v.array(v.id("emailFiles"))) }));

/** The times the email offers, as its lines have them (lib/calendar/offers.ts). They are kept, so the one agreed is planned without typing it again. */
const offer = v.optional(offerV);

/** What the server holds of the deal an email is written on, or a refusal. `to` is never also in copy. */
function onDealOf(args: { deal?: Infer<typeof deal>; body: string }, to: string) {
  if (!args.deal) return {};
  const { cc, problem } = readCc(args.deal.cc ?? [], to);
  if (problem !== undefined) throw new ConvexError(problem);
  return { onDeal: { dealId: args.deal.id, cc, files: [...new Set(args.deal.files ?? [])], body: args.body } };
}

/** The stored files, as an email carries them. */
const load = (ctx: ActionCtx, files: ReadonlyArray<{ storageId: Id<"_storage">; name: string }>) => Promise.all(files.map(async ({ storageId, name }) => {
  const stored = await ctx.storage.get(storageId);
  if (!stored) throw new ConvexError(`${name} is no longer stored. Attach it again. Nothing was sent.`);
  return { storageId, name, blob: new Blob([await stored.arrayBuffer()], { type: "application/pdf" }) };
}));

/**
 * Send one checked email from one of the caller's linked mailboxes: every email a person sends from Canon goes this
 * way, so each is claimed, held back and recorded by the same rules (emailAccounts.claimSend, finishSend).
 */
export async function deliver(ctx: ActionCtx, caller: Awaited<ReturnType<typeof requireCaller>>, mail: {
  accountId: Id<"emailAccounts">; contactId: string; name: string | null; to: string; subject: string; body: string;
  after?: Id<"emailSends">; deal?: Infer<typeof deal>; offer?: OfferArgs;
  /** The meeting it tells of, and its calendar message as the mailbox that sends it writes it. */
  invitation?: { version: number; of: Invitation; calendar: (organizer: string) => string };
}): Promise<{ ok: true; threaded: boolean }> {
  const { to, subject, invitation } = mail;
  const body = mail.body.replace(/\r\n?/g, "\n").trim();
  const { onDeal } = onDealOf({ deal: mail.deal, body }, to);
  const offered = mail.offer ? { offer: mail.offer } : {};
  const { sendId, account, replyTo, files } = await ctx.runMutation(internal.emailAccounts.claimSend, {
    userId: caller.userId as Id<"users">,
    orgId: caller.orgId as Id<"organizations">,
    accountId: mail.accountId,
    contactId: mail.contactId,
    to,
    subject,
    body,
    after: mail.after,
    ...(onDeal ? { onDeal, access: caller.access } : {}),
    ...(invitation ? { invitation: invitation.of, meetingVersion: invitation.version } : {}),
  });
  const calendar = invitation && { method: invitation.of.method, text: invitation.calendar(account.address) };
  let providerId: string | null = null;
  /** From here on, an answer Canon can't read may be to an email that went. */
  let posted = false;
  let threaded = false;
  try {
    const attached = await load(ctx, files);
    if (account.unipileAccountId.startsWith("local-")) {
      // The seeded stand-in: a local stack records the send and nothing leaves Canon.
      if (!isLocalStack()) throw new ConvexError("A stand-in account can't send from a deployed site.");
      providerId = `local-${sendId}`;
      threaded = replyTo !== null;
    } else {
      // A person's own mailbox is theirs to send from wherever Canon runs; a self-hosted install is often on localhost.
      if (!isOwnMailbox(account.unipileAccountId) && isLocalStack() && !twinsE2eMode()) throw new ConvexError("Local stacks never send real email.");
      const client = mailTransport(ctx, account.unipileAccountId, () => clientOrThrow().client);
      posted = true;
      ({ out: { providerId }, threaded } = await inThread(replyTo, (replyTo, attempt) => client.sendEmail(account.unipileAccountId, {
        to: { address: to, ...(mail.name ? { name: mail.name } : {}) },
        subject,
        html: bodyHtml(body),
        idempotencyKey: `${sendId}${attempt}`,
        replyTo,
        cc: onDeal?.cc,
        files: attached,
        ...(calendar ? { calendar } : {}),
      })));
    }
  } catch (cause) {
    const refused = cause instanceof MailboxError ? cause.problem !== "unconfirmed" : !(cause instanceof UnipileError) && !posted || mailRefused(cause);
    const error = cause instanceof ConvexError ? String(cause.data) : refused ? sendError(cause)
      : "Your mailbox didn't confirm this email, so it may have gone out. Look in its Sent folder before you send it again.";
    await ctx.runMutation(internal.emailAccounts.finishSend, { sendId, ok: false, error, body, ...offered, ...(refused ? {} : { unconfirmed: true }) });
    throw new ConvexError(error);
  }
  await ctx.runMutation(internal.emailAccounts.finishSend, { sendId, ok: true, body, ...offered, ...(providerId ? { providerId } : {}) });
  return { ok: true, threaded };
}

/**
 * Send one email to a contact from one of the caller's linked Gmail or Outlook accounts. The contact's address is read
 * from Canon, not taken from the client. `threaded` says whether it went out in the thread of the email it follows.
 */
export const sendToContact = action({
  args: { accountId: v.id("emailAccounts"), contactId: v.string(), subject: v.string(), body: v.string(), after, deal, offer },
  handler: async (ctx, args): Promise<{ ok: true; threaded: boolean }> => {
    const caller = await requireCaller(ctx);
    const contact = await callerClient(ctx, caller).getContact(caller.orgId, args.contactId);
    if (!contact) throw new ConvexError("Contact not found");
    const to = contact.email?.trim().toLowerCase() ?? null;
    const subject = args.subject.trim();
    const problem = composeProblem({ to, subject, body: args.body }) ?? (args.offer ? offerProblem(args.offer) : null);
    if (problem || !to) throw new ConvexError(problem ?? "This contact has no email address.");
    return deliver(ctx, caller, { ...args, name: contact.fullName ?? null, to, subject });
  },
});

/**
 * Save one email to the contact as a draft in the user's linked Gmail, to finish and send from Gmail. Nothing is
 * sent and nothing goes on the timeline until they send it there (`sent` below).
 */
export const draftToContact = action({
  args: { accountId: v.id("emailAccounts"), contactId: v.string(), subject: v.string(), body: v.string(), after, deal, offer },
  handler: async (ctx, args): Promise<{ ok: true; address: string }> => {
    const caller = await requireCaller(ctx);
    const contact = await callerClient(ctx, caller).getContact(caller.orgId, args.contactId);
    if (!contact) throw new ConvexError("Contact not found");
    const to = contact.email?.trim().toLowerCase() ?? null;
    const subject = args.subject.trim();
    const problem = composeProblem({ to, subject, body: args.body }) ?? (args.offer ? offerProblem(args.offer) : null);
    if (problem || !to) throw new ConvexError(problem ?? "This contact has no email address.");
    const { onDeal } = onDealOf(args, to);
    const account = await ctx.runQuery(internal.emailAccounts.draftAccount, {
      userId: caller.userId as Id<"users">, orgId: caller.orgId as Id<"organizations">, accountId: args.accountId, contactId: args.contactId, to, subject, after: args.after,
      ...(onDeal ? { onDeal, access: caller.access } : {}),
    });
    const { offer } = args;
    const kept = async () => { if (offer) await ctx.runMutation(internal.meetingOffers.keep, { contactId: args.contactId, body: args.body, ...(args.deal ? { dealId: args.deal.id } : {}), offer, draft: true }); };
    if (account.unipileAccountId.startsWith("local-")) {
      // The seeded stand-in: a local stack pretends the draft was saved and nothing leaves Canon.
      if (!isLocalStack()) throw new ConvexError("A stand-in account can't save drafts from a deployed site.");
      await kept();
      return { ok: true, address: account.address };
    }
    if (!isOwnMailbox(account.unipileAccountId) && isLocalStack() && !twinsE2eMode()) throw new ConvexError("Local stacks never write to a real mailbox.");
    try {
      const client = mailTransport(ctx, account.unipileAccountId, () => clientOrThrow().client);
      const files = await load(ctx, account.files);
      await inThread(account.replyTo, (replyTo) => client.createDraft(account.unipileAccountId, {
        to: { address: to, ...(contact.fullName ? { name: contact.fullName } : {}) },
        subject,
        html: bodyHtml(args.body.replace(/\r\n?/g, "\n").trim()),
        replyTo,
        cc: onDeal?.cc,
        files,
      }));
    } catch (cause) {
      throw new ConvexError(cause instanceof ConvexError ? String(cause.data) : sendError(cause));
    }
    await kept();
    return { ok: true, address: account.address };
  },
});

/**
 * An email received in a linked inbox (Unipile's webhook, or a read of a person's own; G2 in docs/gmail-sending.md): a reply, an auto-reply or a
 * bounce notice (lib/email/replies.ts). It is logged, without its text, on the one contact the inbox's owner can see
 * whose address sent it, or for a bounce the address that bounced. A reply the words can't place goes to the owner's
 * ChatGPT plan; a deal's play reads a real reply. Anyone else's mail is ignored here; conversation intake
 * (conversationActions.ingestEmail) reads it, with its text, for an inbox whose owner opted in.
 */
const received = {
  unipileAccountId: v.string(), from: v.string(), subject: v.string(), body: v.optional(v.string()), inReplyTo: v.optional(v.string()),
  messageId: v.string(), at: v.optional(v.number()),
};
export const receive = internalAction({ args: received, handler: (ctx, args): Promise<boolean> => receiveMail(ctx, args) });

export async function receiveMail(ctx: ActionCtx, args: ObjectType<typeof received>): Promise<boolean> {
  const inbox = await ctx.runQuery(internal.emailAccounts.byUnipileId, { unipileAccountId: args.unipileAccountId });
  if (!inbox) return false;
  const owner = await ctx.runQuery(internal.dealPlays.principalCaller, { orgId: inbox.orgId, userId: inbox.userId });
  if (!owner) return false;
  const read = readReceived({ from: args.from, subject: args.subject, body: args.body ?? "", inbox: inbox.address, now: Date.now() });
  const address = read.kind === "bounce" ? read.bounce.recipient : args.from;
  if (!address) return false;
  // Read as the inbox's owner (CP14): mail about someone they can't see stays unlogged.
  const at = args.at ?? Date.now();
  const rows = (await principalClient(ctx, inbox.orgId, [owner.access]).listRegister(inbox.orgId, "contact", {
    filter: [{ field: "email", op: "eq", value: address }], limit: 2,
  })).rows;
  // The same mail delivered again marks nothing a person has cleared since.
  if (rows.length === 1 && await ctx.runQuery(internal.emailAccounts.alreadyReceived, { orgId: inbox.orgId, userId: inbox.userId, contactId: rows[0].id, messageId: args.messageId })) return false;
  if (read.kind === "bounce" && read.bounce.hard) {
    await addressBounced(ctx, { ...inbox, access: owner.access }, { address, status: read.bounce.status, at, contactIds: rows.map((r) => r.id) });
  }
  if (rows.length !== 1) return false;
  // Their calendar's own word that they accepted: it goes on the timeline, and unless they wrote something with it there is nothing to answer.
  const accepted = read.kind === "reply" && await ctx.runMutation(internal.meetingInvitations.accepted, { orgId: inbox.orgId, userId: inbox.userId, contactId: rows[0].id, subject: args.subject }) && saysOnlyAccepted(read.body);
  const cls = accepted || read.kind !== "reply" ? null
    : read.askModel ? await ctx.runAction(internal.emailReplyActions.classify, { userId: inbox.userId, subject: args.subject, body: read.body }).catch(() => null) : read.class;
  const backOn = cls === "not_now" && read.kind === "reply" ? comeBackOn(read.body, args.at ?? Date.now()) : null;
  return ctx.runMutation(internal.emailAccounts.logReceived, {
    orgId: inbox.orgId, userId: inbox.userId, contactId: rows[0].id, from: args.from, to: inbox.address,
    subject: args.subject, messageId: args.messageId, at,
    reply: read.kind, ...(accepted ? { accepted } : {}),
    ...(cls ? { class: cls } : {}), ...(backOn ? { backOn } : {}), ...(read.kind === "auto_reply" ? { returnOn: read.auto.returnOn } : {}),
    ...(read.kind === "bounce" ? { hardBounce: read.bounce.hard, bounced: address, ...(read.bounce.status ? { bounceStatus: read.bounce.status } : {}) } : {}),
    ...(args.inReplyTo ? { inReplyTo: args.inReplyTo } : {}),
  });
}

/** Mail read per step of a catch-up, and the wait between steps. */
const CATCH_UP_PAGE = 50;
const CATCH_UP_GAP_MS = 5_000;
/** The furthest back a catch-up goes, from the day the mailbox came back. */
const CATCH_UP_DAYS = 30;
/** Mail from just before the stop, in case its webhook was the first one lost. */
const CATCH_UP_OVERLAP_MS = 3_600_000;
/** The email service fills in its own copy over a while, so the gap is read a second time before it counts as read. */
const SECOND_PASS_MS = 3_600_000;
const CATCH_UP_RETRIES_MS = [10 * 60_000, 3_600_000, 6 * 3_600_000];

/**
 * Read the mail that came and went while a mailbox was stopped (lib/connectionStops.ts `restored`), as `receive` and
 * `sent` would have read each email then: a buyer its owner answered from the mailbox does not wait on Home. An email
 * read twice is logged once. What can't be read stays on record as missing.
 */
export const catchUp = internalAction({
  args: { ref: v.string(), endedAt: v.number(), cursor: v.optional(v.string()), second: v.optional(v.boolean()), failures: v.optional(v.number()) },
  handler: async (ctx, args): Promise<null> => {
    const { ref, endedAt, failures = 0 } = args;
    const gap = await ctx.runQuery(internal.connectionStops.gap, { ref, endedAt });
    if (!gap) return null;
    const oldest = endedAt - CATCH_UP_DAYS * 86_400_000;
    const again = (delayMs: number, next: Partial<typeof args>) => ctx.scheduler.runAfter(delayMs, internal.emailActions.catchUp, { ref, endedAt, ...next });
    const env = unipileEnv();
    const own = isOwnMailbox(gap.unipileAccountId);
    const client = gap.unipileAccountId.startsWith("local-") ? null : mailTransport(ctx, gap.unipileAccountId, () => (env ? createUnipileClient({ ...env, fetchImpl: twinFetch }) : null));
    let page: { items: unknown[]; cursor: string | null };
    try {
      if (!client) throw new Error("No mailbox to read here");
      page = await client.listEmails(gap.unipileAccountId, {
        afterMs: Math.max(gap.from - CATCH_UP_OVERLAP_MS, oldest), limit: CATCH_UP_PAGE, ...(args.cursor ? { cursor: args.cursor } : {}),
      });
      for (const raw of page.items) {
        // Null for drafts, spam and trash.
        const seen = intakeMailOf(raw, gap.address);
        if (!seen || seen.at > gap.to) continue;
        const event = webhookEventOf(raw, seen, gap.unipileAccountId);
        const out = sentMailOf(event);
        if (out) await sentMail(ctx, out);
        const mail = emailReplyOf(event);
        if (mail) await receiveMail(ctx, {
          unipileAccountId: gap.unipileAccountId, from: mail.from, subject: mail.subject, body: mail.body, messageId: mail.messageId,
          ...(mail.inReplyTo ? { inReplyTo: mail.inReplyTo } : {}), ...(mail.at ? { at: mail.at } : {}),
        });
      }
    } catch (cause) {
      const retry = client ? CATCH_UP_RETRIES_MS[failures] : undefined;
      if (retry !== undefined) await again(retry, { cursor: args.cursor, second: args.second, failures: failures + 1 });
      else {
        console.warn(`Reading the mail a mailbox missed stopped: ${cause instanceof Error ? cause.message : "unknown error"}`);
        await ctx.runMutation(internal.connectionStops.gapDone, { ref, endedAt, missingUntil: gap.to });
      }
      return null;
    }
    if (page.cursor) await again(CATCH_UP_GAP_MS, { cursor: page.cursor, second: args.second });
    // A person's own mailbox answers from the mailbox itself: one pass has it all.
    else if (!args.second && !own) await again(SECOND_PASS_MS, { second: true });
    else await ctx.runMutation(internal.connectionStops.gapDone, { ref, endedAt, ...(gap.from < oldest ? { missingUntil: oldest } : {}) });
    return null;
  },
});

/**
 * An email that went out from a linked mailbox (Unipile webhook `mail_sent`), whether its owner wrote it in Gmail or
 * Outlook, sent a draft Canon saved there, or sent it from Canon, which emailAccounts.logSent leaves out. It is logged,
 * without its text, on each person it was to whom the mailbox's owner can see in Canon, as a received one is. Mail to
 * the team, to more people than a conversation has, and to anyone not in Canon leaves nothing here.
 */
const sentArgs = {
  accountId: v.string(), messageId: v.string(), inReplyTo: v.union(v.string(), v.null()), subject: v.string(), at: v.number(),
  to: v.array(v.string()), cc: v.array(v.string()), providerIds: v.array(v.string()),
};
export const sent = internalAction({ args: sentArgs, handler: (ctx, args): Promise<void> => sentMail(ctx, args) });

async function sentMail(ctx: ActionCtx, { accountId, inReplyTo, to, cc, ...mail }: ObjectType<typeof sentArgs>): Promise<void> {
  const inbox = await ctx.runQuery(internal.emailAccounts.byUnipileId, { unipileAccountId: accountId });
  if (!inbox) return;
  const team = await teamOfOrg(ctx, inbox.orgId);
  const outside = (list: string[]) => list.filter((email) => email !== inbox.address.toLowerCase() && !isOurSide(team, email));
  const [addressed, copied] = [outside(to), outside(cc)];
  if (addressed.length + copied.length > BULK_RECIPIENTS) return;
  const contacts = await contactsByEmail(ctx, inbox, [...addressed, ...copied]);
  const people = [...contacts].map(([address, contactId]) => ({ address, contactId, addressed: addressed.includes(address) }));
  if (!people.length) return;
  await ctx.runMutation(internal.emailAccounts.logSent, {
    ...mail, accountId: inbox.accountId, to: [...to, ...cc], people, awaits: addressed.length === 1 && !copied.length, ...(inReplyTo ? { inReplyTo } : {}),
  });
}
