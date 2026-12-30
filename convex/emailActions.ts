/**
 * Linked mailboxes (docs/gmail-sending.md): link Gmail, Outlook or another mailbox on Unipile's hosted
 * login, and send one email to a contact from a linked mailbox, Unipile's or the person's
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
import { rehearseArg, trialCtx } from "./lib/rehearsal";
import type { RegisterListRow } from "./lib/objects/listSpec";
import { answeredFor, colleaguesIn, nameOf, spokenName } from "./lib/email/colleagues";
import { firstEmail } from "./lib/email/firstEmails";
import { answersAnEmail, comeBackOn, isAutomated, readReceived } from "./lib/email/replies";
import { languageOf } from "./lib/email/languages";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { offerV, type OfferArgs } from "./lib/calendar/offerRows";
import { offerProblem } from "./lib/calendar/offers";
import { saysOnlyAccepted, type Invitation } from "./lib/calendar/invitations";
import { bodyHtml, composeProblem } from "./lib/email/compose";
import { copiesOf, readCc } from "./lib/email/deal";
import { EMAIL_NOTIFY_PATH, EMAIL_STATE_TTL_MS, signEmailState, verifyEmailState } from "./lib/email/state";
import { isOwnMailbox, MailboxError, OTHER_MAILBOX } from "./lib/email/ownMailbox";
import { withDeadline } from "./lib/deadline";
import { writtenBy } from "./lib/email/theirEmail";
import { continuedIn } from "./lib/email/threads";
import { mailTransport, type MailTransport } from "./lib/email/transport";
import { answering, type Answers } from "./emailAccounts";
import { intakeMailOf, sentMailOf, webhookEventOf } from "./lib/conversations/email";
import { emailReplyOf, mailHeadersOf, receivedArgs, threadHeaders } from "./lib/linkedin/inbound";
import { createUnipileClient, inThread, mailRefused, UnipileError, type UnipileClient } from "./lib/linkedin/unipile";
import { convexSiteUrl, isLoopback, siteUrl } from "./linkedinActions";
import { DSN_SHAPE, unipileEnv } from "./lib/providers/linkedin";
import { twinFetch, twinsE2eMode } from "./lib/twins";
import { peopleByEmail, rowsById } from "./associations";
import { contactsByEmail, teamOfOrg } from "./conversationActions";
import { isOurSide } from "./lib/calls/suggestions";
import { BULK_RECIPIENTS } from "./lib/conversations/email";
import { addressBounced } from "./failedEmails";
import { allValuesOf } from "./lib/objects/registry";
import { may, mayAddWriter, type Access } from "./lib/access";
import { domainOfEmail } from "./lib/objects/leadConversion";
import { callerClient, clientFor, principalClient, requireCaller } from "./records";

function clientOrThrow(): { client: UnipileClient; apiKey: string } {
  const env = unipileEnv();
  if (!env) throw new ConvexError("Email isn't set up on this deployment yet (UNIPILE_API_KEY and UNIPILE_DSN).");
  if (!DSN_SHAPE.test(env.dsn)) throw new ConvexError("UNIPILE_DSN must be the host and port from Unipile's dashboard, like api8.unipile.com:13851.");
  return { client: createUnipileClient({ ...env, fetchImpl: twinFetch }), apiKey: env.apiKey };
}

/** A local stack: its Convex site is a loopback address. */
const isLocalStack = () => isLoopback(convexSiteUrl());

/** Unipile's hosted-login provider for each mailbox Canon links (developer.unipile.com/reference/hostedcontroller_requestlink). */
const HOSTED_PROVIDER = { google: "GOOGLE", microsoft: "OUTLOOK", imap: "MAIL" } as const;
const PROVIDER_NAME = { google: "Google", microsoft: "Microsoft", imap: "mailbox" } as const;

/** Start linking a Gmail, Outlook or other mailbox: returns Unipile's hosted login URL. A password for another mailbox is typed there and never reaches Canon. With `contactId` or `dealId`, the login returns to that person's or deal's page, else to the mailbox's own, where reading it is turned on. */
export const startConnect = action({
  args: { provider: v.optional(v.union(v.literal("google"), v.literal("microsoft"), v.literal("imap"))), contactId: v.optional(v.string()), dealId: v.optional(v.string()) },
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
        failureUrl: `${back}?gmail=failed${provider === "imap" ? `&why=${OTHER_MAILBOX}` : ""}`,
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
 * Unipile (so a forged id, or an account that is no mailbox, is refused), bind it, and
 * make sure the account-status webhook is registered. A mailbox whose address can't be read is no use to anyone here:
 * it is ended at Unipile, which else goes on holding its password.
 */
export async function finishEmailConnect(ctx: ActionCtx, event: { accountId: string; name: string }): Promise<boolean> {
  const { client, apiKey } = clientOrThrow();
  const state = await verifyEmailState(apiKey, event.name, Date.now());
  if (!state) return false;
  const account = await client.getMailAccount(event.accountId);
  if (!account) return false;
  if (!account.address) {
    if (!(await ctx.runQuery(internal.emailAccounts.isUsed, { unipileAccountId: account.id }))) await client.deleteAccount(account.id);
    return false;
  }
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
/** Who is in copy on an email that isn't written on a deal, the others on the email it answers, and the caller's files on it. */
const cc = v.optional(v.array(v.string())), files = v.optional(v.array(v.id("emailFiles")));

/** Who is in copy, and what the server holds of the deal an email is written on, or a refusal. `to` is never also in copy. */
function onDealOf(args: { deal?: Infer<typeof deal>; cc?: string[]; files?: Id<"emailFiles">[]; body: string }, to: string) {
  const sent = copiesOf<Id<"emailFiles">>(args), { files } = sent;
  const { cc, problem } = readCc(sent.cc, to);
  if (problem !== undefined) throw new ConvexError(problem);
  return { cc, ...(args.deal || files.length ? { onDeal: { ...(args.deal ? { dealId: args.deal.id } : {}), cc, files, body: args.body } } : {}) };
}

/** Someone waits on the send. */
const PARENT_MS = 12_000;
/**
 * The mail service's id of the email this one answers, from the caller's own mailbox now: an id kept from when it
 * came could be gone or another's. Null when it isn't there or can't be read, so the answer goes as a new email.
 */
async function parentIn(client: Pick<MailTransport, "emailsById">, account: { unipileAccountId: string; address: string; replyTo: string | null; answers: Answers | null }, theirs: () => Promise<string[]>): Promise<string | null> {
  const { answers } = account;
  if (account.replyTo || !answers) return account.replyTo;
  const from = answers.from?.toLowerCase(), { thread } = answers;
  return withDeadline(PARENT_MS, async () => {
    const [mails, wrote] = await Promise.all([client.emailsById(account.unipileAccountId, answers.messageId, from), from && !thread ? [from] : theirs()]);
    if (thread && from) return continuedIn(mails, account.address, { messageId: answers.messageId, from }, new Set(wrote.map((a) => a.toLowerCase())), thread.subject);
    return writtenBy(mails, account.address, (address) => wrote.includes(address))?.providerId ?? null;
  }).catch(() => null);
}
/** Every address of theirs, for a notice that doesn't say which one they wrote from. */
const addressesOf = (ctx: ActionCtx, caller: Awaited<ReturnType<typeof requireCaller>>, contactId: string) => async () =>
  [...(await rowsById(callerClient(ctx, caller), caller.orgId, "contact", [contactId])).values()].flatMap(addressesOn);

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
  after?: Id<"emailSends">; reply?: Infer<typeof answering>; deal?: Infer<typeof deal>; cc?: string[]; files?: Id<"emailFiles">[]; offer?: OfferArgs;
  /** The meeting it tells of, and its calendar message as the mailbox that sends it writes it. */
  invitation?: { version: number; of: Invitation; calendar: (organizer: string) => string };
}): Promise<{ ok: true; threaded: boolean }> {
  const { to, subject, invitation } = mail;
  const body = mail.body.replace(/\r\n?/g, "\n").trim();
  const { cc, onDeal } = onDealOf({ deal: mail.deal, cc: mail.cc, files: mail.files, body }, to);
  const offered = mail.offer ? { offer: mail.offer } : {};
  const { sendId, account, replyTo, answers, files } = await ctx.runMutation(internal.emailAccounts.claimSend, {
    userId: caller.userId as Id<"users">,
    orgId: caller.orgId as Id<"organizations">,
    accountId: mail.accountId,
    contactId: mail.contactId,
    to,
    subject,
    body,
    after: mail.after,
    reply: mail.reply,
    cc,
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
      threaded = Boolean(replyTo ?? answers);
    } else {
      // A person's own mailbox is theirs to send from wherever Canon runs; a self-hosted install is often on localhost.
      if (!isOwnMailbox(account.unipileAccountId) && isLocalStack() && !twinsE2eMode()) throw new ConvexError("Local stacks never send real email.");
      const client = mailTransport(ctx, account.unipileAccountId, () => clientOrThrow().client);
      const parent = await parentIn(client, { ...account, replyTo, answers }, addressesOf(ctx, caller, mail.contactId));
      posted = true;
      ({ out: { providerId }, threaded } = await inThread(parent, (replyTo, attempt) => client.sendEmail(account.unipileAccountId, {
        to: { address: to, ...(mail.name ? { name: mail.name } : {}) },
        subject,
        html: bodyHtml(body),
        idempotencyKey: `${sendId}${attempt}`,
        replyTo,
        cc,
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
 * Send one email to a contact from one of the caller's linked mailboxes. The contact's address is read
 * from Canon, not taken from the client. `threaded` says whether it went out in the thread of the email it follows.
 */
export const sendToContact = action({
  args: { accountId: v.id("emailAccounts"), contactId: v.string(), subject: v.string(), body: v.string(), after, reply: answering, deal, cc, files, offer, ...rehearseArg },
  handler: async (real, { rehearse, ...args }): Promise<{ ok: true; threaded: boolean }> => {
    const ctx = trialCtx(real, rehearse);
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
 * Save one email to the contact as a draft in the user's linked mailbox, to finish and send from there. Nothing is
 * sent and nothing goes on the timeline until they send it there (`sent` below). `threaded` as in sendToContact.
 */
export const draftToContact = action({
  args: { accountId: v.id("emailAccounts"), contactId: v.string(), subject: v.string(), body: v.string(), after, reply: answering, deal, cc, files, offer },
  handler: async (ctx, args): Promise<{ ok: true; address: string; threaded: boolean }> => {
    const caller = await requireCaller(ctx);
    const contact = await callerClient(ctx, caller).getContact(caller.orgId, args.contactId);
    if (!contact) throw new ConvexError("Contact not found");
    const to = contact.email?.trim().toLowerCase() ?? null;
    const subject = args.subject.trim();
    const problem = composeProblem({ to, subject, body: args.body }) ?? (args.offer ? offerProblem(args.offer) : null);
    if (problem || !to) throw new ConvexError(problem ?? "This contact has no email address.");
    const { cc, onDeal } = onDealOf(args, to);
    const account = await ctx.runQuery(internal.emailAccounts.draftAccount, {
      userId: caller.userId as Id<"users">, orgId: caller.orgId as Id<"organizations">, accountId: args.accountId, contactId: args.contactId, to, subject, after: args.after, reply: args.reply, cc,
      ...(onDeal ? { onDeal, access: caller.access } : {}),
    });
    const { offer } = args;
    const kept = async () => { if (offer) await ctx.runMutation(internal.meetingOffers.keep, { contactId: args.contactId, body: args.body, ...(args.deal ? { dealId: args.deal.id } : {}), offer, draft: true }); };
    if (account.unipileAccountId.startsWith("local-")) {
      // The seeded stand-in: a local stack pretends the draft was saved and nothing leaves Canon.
      if (!isLocalStack()) throw new ConvexError("A stand-in account can't save drafts from a deployed site.");
      await kept();
      return { ok: true, address: account.address, threaded: Boolean(account.replyTo ?? account.answers) };
    }
    if (!isOwnMailbox(account.unipileAccountId) && isLocalStack() && !twinsE2eMode()) throw new ConvexError("Local stacks never write to a real mailbox.");
    let threaded = false;
    try {
      const client = mailTransport(ctx, account.unipileAccountId, () => clientOrThrow().client);
      const files = await load(ctx, account.files);
      ({ threaded } = await inThread(await parentIn(client, account, addressesOf(ctx, caller, args.contactId)), (replyTo) => client.createDraft(account.unipileAccountId, {
        to: { address: to, ...(contact.fullName ? { name: contact.fullName } : {}) },
        subject,
        html: bodyHtml(args.body.replace(/\r\n?/g, "\n").trim()),
        replyTo,
        cc,
        files,
      })));
    } catch (cause) {
      throw new ConvexError(cause instanceof ConvexError ? String(cause.data) : sendError(cause));
    }
    await kept();
    return { ok: true, address: account.address, threaded };
  },
});

/**
 * An email received in a linked inbox (Unipile's webhook, or a read of a person's own; G2 in docs/gmail-sending.md): a reply, an auto-reply or a
 * bounce notice (lib/email/replies.ts). It is logged, without its text, on the one contact the inbox's owner can see
 * whose address sent it, or for a bounce the address that bounced. A reply the words can't place goes to the owner's
 * ChatGPT plan; a deal's play reads a real reply. An answer to the owner's own email that someone else wrote is logged
 * on the person that email went to (lib/email/colleagues.ts). Someone not in Canon who writes first, and may be a buyer,
 * is told of on Home (firstEmails.ts). Anyone else's mail is ignored here; conversation intake
 * (conversationActions.ingestEmail) reads it, with its text, for an inbox whose owner opted in.
 */
const received = {
  unipileAccountId: v.string(), from: v.string(), subject: v.string(), body: v.optional(v.string()), inReplyTo: v.optional(v.string()),
  messageId: v.string(), at: v.optional(v.number()),
  /** Who else is on it, and what its headers say where they came along (lib/linkedin/inbound.ts emailReplyOf). */
  fromName: v.optional(v.string()), recipients: v.optional(v.array(v.object({ email: v.string(), name: v.optional(v.string()) }))),
  emailId: v.optional(v.string()), headers: v.optional(v.object({ references: v.array(v.string()), automatic: v.boolean(), automated: v.boolean() })),
  /** The mailbox put it with spam or advertising itself. */
  aside: v.optional(v.literal(true)),
};
/** Every address of theirs. */
const addressesOn = (row: RegisterListRow) => allValuesOf(row.values.email, row.values.additionalEmails).map((e) => e.toLowerCase());
/** People with one address that are read, to tell which of them wrote. */
const SAME_ADDRESS = 10;

/**
 * What a reply's headers say. Unipile's webhook may not send them, so a reply is read again for them: a forwarded
 * email's answer names the member's own only there, and only there does a machine say it is one, whatever its words are.
 */
async function headersOf(args: ObjectType<typeof received>): Promise<ObjectType<typeof received>["headers"] | null> {
  if (args.headers) return args.headers;
  const env = unipileEnv();
  if (!env || !args.emailId || args.unipileAccountId.startsWith("local-") || isOwnMailbox(args.unipileAccountId)) return null;
  const raw = await createUnipileClient({ ...env, fetchImpl: twinFetch }).getEmail(args.unipileAccountId, args.emailId).catch(() => null);
  return raw && typeof raw === "object" ? threadHeaders(mailHeadersOf(raw as Record<string, unknown>), args.from) : null;
}

export const receive = internalAction({ args: received, handler: (ctx, args): Promise<boolean> => receiveMail(ctx, args) });

/** `sentRead`: what the mailbox sent since is read after it anyway. */
export async function receiveMail(ctx: ActionCtx, args: ObjectType<typeof received>, sentRead = isOwnMailbox(args.unipileAccountId)): Promise<boolean> {
  const inbox = await ctx.runQuery(internal.emailAccounts.byUnipileId, { unipileAccountId: args.unipileAccountId });
  if (!inbox) return false;
  const owner = await ctx.runQuery(internal.dealPlays.principalCaller, { orgId: inbox.orgId, userId: inbox.userId });
  if (!owner) return false;
  const reading = (automatic?: boolean) => readReceived({ from: args.from, subject: args.subject, body: args.body ?? "", inbox: inbox.address, now: Date.now(), automatic, order: inbox.dayOrder });
  let read = reading(args.headers?.automatic);
  const address = read.kind === "bounce" ? read.bounce.recipient : args.from;
  if (!address) return false;
  // Read as the inbox's owner (CP14): mail about someone they can't see stays unlogged.
  const at = args.at ?? Date.now();
  const client = principalClient(ctx, inbox.orgId, [owner.access]);
  const rows = (await client.listRegister(inbox.orgId, "contact", { filter: [{ field: "email", op: "eq", value: address }], limit: SAME_ADDRESS })).rows;
  const account = { orgId: inbox.orgId, userId: inbox.userId };
  const [team, mailboxes]: [Awaited<ReturnType<typeof teamOfOrg>> | null, string[]] = read.kind === "reply" ? await Promise.all([teamOfOrg(ctx, inbox.orgId), ctx.runQuery(internal.emailAccounts.addressesOf, { orgId: inbox.orgId })]) : [null, []];
  const ours = (email: string) => email === inbox.address.toLowerCase() || mailboxes.includes(email) || (team !== null && isOurSide(team, email));
  /** Someone not in Canon, or whom several records could be: only the email it answers can say whom it is about. Without its headers it can't be told that it answers none. */
  const unknown = read.kind === "reply" && rows.length !== 1 && (!args.headers || answersAnEmail(args) || args.headers.references.length > 0) && !ours(args.from) && !isAutomated(new Map(), args.from);
  /** The person the owner's own email went to that this answers, by the emails it names, as the owner sees them. */
  const answered = async (messageIds: string[]) => {
    const email = messageIds.length ? await ctx.runQuery(internal.emailAccounts.answered, { ...account, messageIds }) : null;
    if (!email) return null;
    const seen = await rowsById(client, inbox.orgId, "contact", email.contactIds);
    const people = email.contactIds.flatMap((id) => { const row = seen.get(id); return row ? [{ row, addresses: addressesOn(row) }] : []; });
    // Someone on it whom the owner can't see now leaves it unsaid whose colleague wrote.
    return { on: email.on, to: people.length === email.contactIds.length ? answeredFor(people, email, ours, args.from)?.row : undefined };
  };
  const mayAnswer = read.kind === "reply" && !ours(args.from);
  const headers = unknown || (mayAnswer && rows.length > 0) ? await headersOf(args) : args.headers ?? null;
  if (unknown && headers?.automated) return false;
  const named = () => [...args.inReplyTo ? [args.inReplyTo] : [], ...headers?.references ?? []];
  // An answer to a forwarded email names the owner's own only in its headers, also from someone in Canon.
  const written = read.kind === "reply" ? await answered(named()) : null;
  const writer = rows.length === 1 ? rows[0] : rows.find((r) => r.id === written?.to?.id);
  /** Whom the owner's email went to, where this is from an address that is not theirs. */
  const first = mayAnswer && written?.to?.id !== writer?.id ? written?.to : undefined;
  // Under their own name it is them, writing from another address.
  const contact = writer ?? (unknown && first && args.fromName && spokenName(args.fromName).toLowerCase() === first.title.trim().toLowerCase() ? first : undefined);
  // A machine answers for nobody but whom it writes for.
  const instead = first && first !== contact && !headers?.automated ? first.id : null;
  const about = contact?.id ?? (unknown ? instead : null);
  // The same mail delivered again marks nothing a person has cleared since.
  if (about && await ctx.runQuery(internal.emailAccounts.alreadyReceived, { ...account, contactId: about, messageId: args.messageId })) return false;
  if (read.kind === "bounce" && read.bounce.hard) {
    await addressBounced(ctx, { ...inbox, access: owner.access }, { address, status: read.bounce.status, at, contactIds: rows.map((r) => r.id) });
  }
  // What it is where it answers nothing of the owner's: a person's own email, a mailing, a pitch.
  const own = read.kind === "reply" && mayAnswer ? firstEmail({ ...args, body: args.body ?? "", headers }, ours) : null;
  if (!about) {
    if (own === "likely" || own === "may" || own === "stop") {
      const told = await firstFrom(ctx, { ...account, access: owner.access }, args, { inbox: inbox.address, at, is: own, known: rows.length > 0, body: args.body ?? "" });
      if (told && !sentRead && Date.now() - at > LATE_MS) await answeredSince(ctx, { ref: args.unipileAccountId, address: inbox.address }, args.from, at);
    }
    return false;
  }
  if (read.kind === "reply" && !args.headers && headers?.automatic) read = reading(true);
  // Their calendar's own word that they accepted: it goes on the timeline, and unless they wrote something with it there is nothing to answer.
  const accepted = contact !== undefined && read.kind === "reply" && await ctx.runMutation(internal.meetingInvitations.accepted, { ...account, contactId: contact.id, subject: args.subject }) && saysOnlyAccepted(read.body);
  const reply = !accepted && read.kind === "reply" ? read : null;
  const asked = reply?.askModel ? await ctx.runAction(internal.emailReplyActions.classify, { userId: inbox.userId, subject: args.subject, body: reply.said }).catch(() => null) : null;
  // A pitch from someone in Canon is theirs to read too. What a mailbox or its headers call a mailing is not.
  const personal = contact !== undefined && contact === writer && (own === "likely" || own === "may" || own === "pitch" || own === "stop");
  const cls = reply && (reply.class ?? asked?.class ?? null);
  const backOn = cls === "not_now" && reply ? comeBackOn(reply.said, at, inbox.dayOrder) : null;
  const language = reply && languageOf(reply.said);
  const said = { ...(cls ? { class: cls } : {}), ...(backOn ? { backOn } : {}) };
  const line = { ...account, from: args.from, to: inbox.address, subject: args.subject, messageId: args.messageId, at, reply: read.kind, ...(args.inReplyTo ? { inReplyTo: args.inReplyTo } : {}) };
  if (!contact) {
    return ctx.runMutation(internal.emailAccounts.logReceived, { ...line, contactId: about, colleague: true, colleagues: [{ how: "wrote", address: args.from, ...nameOf(args.fromName), ...said }] });
  }
  const addresses = addressesOn(contact);
  const theirs = new Set([...addresses, ...written?.on ?? []]);
  const colleagues = reply ? colleaguesIn({ from: { email: args.from, name: args.fromName ?? (contact.title || undefined) }, own: addresses, recipients: args.recipients ?? [], body: reply.said },
    (email) => theirs.has(email) || ours(email) || isAutomated(new Map(), email), asked?.colleague ?? null, cls === "unsubscribe") : [];
  const logged = await ctx.runMutation(internal.emailAccounts.logReceived, {
    ...line, contactId: contact.id, ...(accepted ? { accepted } : {}), ...(personal ? { personal } : {}), ...(personal && own === "likely" ? { asks: true as const } : {}), ...said, ...(language ? { language } : {}), ...(colleagues.length ? { colleagues } : {}),
    ...(read.kind === "auto_reply" ? { returnOn: read.auto.returnOn } : {}),
    ...(read.kind === "bounce" ? { hardBounce: read.bounce.hard, bounced: address, ...(read.bounce.status ? { bounceStatus: read.bounce.status } : {}) } : {}),
  });
  // Someone in Canon who answered in another's place: the person emailed has their answer too, and it is told of once.
  if (instead && reply) await ctx.runMutation(internal.emailAccounts.logReceived, { ...line, contactId: instead, colleague: true });
  return logged;
}

/**
 * Someone the inbox's owner has never written to wrote first. Told only where the owner may add people, so nobody is
 * named who then can't be answered here, and not of a person in Canon whom their role hides.
 */
async function firstFrom(ctx: ActionCtx, owner: { orgId: Id<"organizations">; userId: Id<"users">; access: Access }, mail: Pick<ObjectType<typeof received>, "from" | "fromName" | "subject" | "messageId">, m: { inbox: string; at: number; is: "likely" | "may" | "stop"; known: boolean; body: string }): Promise<boolean> {
  const { orgId, userId, access } = owner;
  // A stop counts whoever's mailbox it came to: nobody is named for it.
  if (m.is === "stop") return ctx.runMutation(internal.firstEmails.tell, { orgId, userId, from: mail.from, messageId: mail.messageId, subject: "", inbox: m.inbox, at: m.at, likely: false, stop: true });
  if (!mayAddWriter(access)) return false;
  if (!m.known && (await peopleByEmail(clientFor(ctx), orgId, [mail.from])).size) return false;
  const language = languageOf(m.body), domain = domainOfEmail(mail.from);
  // Someone at a company already in Canon is no stranger's guess.
  const likely = m.is === "likely" || m.known || (domain !== null && may(access, "account", "read") && (await principalClient(ctx, orgId, [access]).listRegister(orgId, "account", { filter: [{ field: "domain", op: "eq", value: domain }], limit: 1 })).rows.length > 0);
  return ctx.runMutation(internal.firstEmails.tell, {
    orgId, userId, from: mail.from, ...nameOf(mail.fromName), messageId: mail.messageId, subject: mail.subject, inbox: m.inbox, at: m.at, likely, ...(language ? { language } : {}),
  });
}

/** An email Canon hears of this long after it came may have been answered already, and that answer read before it. */
const LATE_MS = 60_000;
const LATE_PAGES = 4;
/**
 * Whoever wrote first may have been answered from the mailbox before Canon heard of their email. An answer to someone
 * not in Canon leaves nothing to know that by, so the mailbox is asked for what it sent since.
 */
async function answeredSince(ctx: ActionCtx, box: { ref: string; address: string }, from: string, at: number): Promise<void> {
  const env = unipileEnv();
  if (!env || box.ref.startsWith("local-")) return;
  const client = mailTransport(ctx, box.ref, () => createUnipileClient({ ...env, fetchImpl: twinFetch }));
  try {
    for (let page = 0, cursor: string | null = null; page === 0 || (cursor && page < LATE_PAGES); page++) {
      const { items, cursor: next }: { items: unknown[]; cursor: string | null } = await client.listEmails(box.ref, { afterMs: at, limit: CATCH_UP_PAGE, ...(cursor ? { cursor } : {}) });
      for (const raw of items) {
        const seen = intakeMailOf(raw, box.address), out = seen && sentMailOf(webhookEventOf(raw, seen, box.ref));
        if (out?.to.some((email) => email.toLowerCase() === from.toLowerCase())) return await sentMail(ctx, out);
      }
      cursor = next;
    }
  } catch (cause) {
    // They stay on Home, where one press settles it.
    console.warn(`What a mailbox sent since a first email couldn't be read: ${cause instanceof Error ? cause.name : "unknown error"}`);
  }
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
 * read twice is logged once. What can't be read stays on record as missing. Pages come newest first, or one folder after
 * another, so each pass reads what was sent to the end (`sentRead`) before any answer: an answer is known by the email it answers.
 */
export const catchUp = internalAction({
  args: { ref: v.string(), endedAt: v.number(), cursor: v.optional(v.string()), sentRead: v.optional(v.boolean()), second: v.optional(v.boolean()), failures: v.optional(v.number()) },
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
      // Null for drafts, spam and trash.
      const mails = page.items.flatMap((raw) => { const seen = intakeMailOf(raw, gap.address); return seen && seen.at <= gap.to ? [{ raw, seen }] : []; }).sort((a, b) => a.seen.at - b.seen.at);
      for (const { raw, seen } of mails) {
        const event = webhookEventOf(raw, seen, gap.unipileAccountId);
        const out = sentMailOf(event);
        if (out) await sentMail(ctx, out);
        const mail = args.sentRead ? emailReplyOf(event) : null;
        if (mail) await receiveMail(ctx, { ...receivedArgs(mail), unipileAccountId: gap.unipileAccountId }, true);
      }
    } catch (cause) {
      const retry = client ? CATCH_UP_RETRIES_MS[failures] : undefined;
      if (retry !== undefined) await again(retry, { cursor: args.cursor, sentRead: args.sentRead, second: args.second, failures: failures + 1 });
      else {
        console.warn(`Reading the mail a mailbox missed stopped: ${cause instanceof Error ? cause.message : "unknown error"}`);
        await ctx.runMutation(internal.connectionStops.gapDone, { ref, endedAt, missingUntil: gap.to });
      }
      return null;
    }
    if (page.cursor) await again(CATCH_UP_GAP_MS, { cursor: page.cursor, sentRead: args.sentRead, second: args.second });
    else if (!args.sentRead) await again(CATCH_UP_GAP_MS, { sentRead: true, second: args.second });
    // A person's own mailbox answers from the mailbox itself, so it has it all. It is read once more to take off Home whoever wrote first and was answered since.
    else if (!args.second) await (own ? again(CATCH_UP_GAP_MS, { sentRead: true, second: true }) : again(SECOND_PASS_MS, { second: true }));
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

export async function sentMail(ctx: ActionCtx, { accountId, inReplyTo, to, cc, ...mail }: ObjectType<typeof sentArgs>): Promise<void> {
  const inbox = await ctx.runQuery(internal.emailAccounts.byUnipileId, { unipileAccountId: accountId });
  if (!inbox) return;
  const team = await teamOfOrg(ctx, inbox.orgId);
  const outside = (list: string[]) => list.filter((email) => email !== inbox.address.toLowerCase() && !isOurSide(team, email));
  const [addressed, copied] = [outside(to), outside(cc)];
  if (addressed.length + copied.length > BULK_RECIPIENTS) return;
  const contacts = await contactsByEmail(ctx, inbox, [...addressed, ...copied]);
  const people = [...contacts].map(([address, contactId]) => ({ address, contactId, addressed: addressed.includes(address) }));
  const others = [...addressed, ...copied].some((email) => !contacts.has(email));
  // Also with nobody in Canon on it: it may be to someone who answered in another's place.
  if (!people.length && !addressed.length) return;
  await ctx.runMutation(internal.emailAccounts.logSent, {
    ...mail, accountId: inbox.accountId, to: [...to, ...cc], ...(cc.length ? { copied: cc } : {}), people, awaits: addressed.length === 1 && !copied.length, ...(others ? { others } : {}), ...(inReplyTo ? { inReplyTo } : {}),
  });
}
