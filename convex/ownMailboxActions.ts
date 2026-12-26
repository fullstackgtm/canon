"use node";
/**
 * The connections of people's own mailboxes (convex/ownMailbox.ts): linking one with an app password, and sending, saving
 * a draft and reading through any, over its servers or through Google or Microsoft. Only these actions, and the sign-in
 * (convex/mailboxSignInActions.ts), see a password or token, and only while they use it.
 */
import { ConvexError, v, type Infer } from "convex/values";
import { action, internalAction, type ActionCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { bodyHtml } from "./lib/email/compose";
import { gmailWire } from "./lib/email/gmailWire";
import { graphWire } from "./lib/email/graphWire";
import { mailHostsOf, readPlaces, sendMail, serverWire, testEmail, type InboxPlace, type Mailbox, type MailWire, type Outgoing, type SmtpPort } from "./lib/email/mailboxWire";
import { canonMessageId, hostOf, isGoogleWorkspace, linkProblem, MailboxError, needsPerson, passwordAs, serversFor, type MailServers, type SignInProvider } from "./lib/email/ownMailbox";
import { renewalProblem, renewGrant, SIGN_IN } from "./lib/email/signIn";
import { askGrant } from "./lib/email/signInWire";
import type { LinkedMailbox as Linked } from "./ownMailbox";
import type { Answered } from "./lib/email/transport";
import { decryptFromStorage, encryptForStorage } from "./lib/tokenHelpers";

/** Most mail servers file a sent email themselves by then; Canon files it only where they didn't. */
const FILE_AFTER_MS = 60_000;
const NEW_MAIL_MAX = 25;
/** How far back a folder is read when its place is lost, and never before the mailbox was first linked. */
const AFRESH_MS = 7 * 86_400_000;

/** Under each notice: someone who linked their mailbox before Canon sent any this way learns of it here. */
const NOTICE_FOOTER = (address: string) => `Canon sent this through the mailbox you linked, ${address}, and only to you. Turn reminders off in Canon: tasks in My work, imports on Home, agent approvals in Settings, website enquiries and modules under the bell. An email your workspace's automation sends is set in that automation.`;

export type LinkResult = { ok: true } | { ok: false; field: "address" | "password" | "servers"; message: string; /** Who they can sign in with instead, which needs neither an app password nor a mail port. */ signIn?: "google" };

/**
 * Link the caller's own mailbox. It is kept only after Canon signed in, opened the inbox and sent the person a short
 * test email from it, so nothing shows as linked that can't both send and read.
 */
export const link = action({
  args: { address: v.string(), password: v.string(), imapHost: v.optional(v.string()), smtpHost: v.optional(v.string()) },
  handler: async (ctx, args): Promise<LinkResult> => {
    const who: { orgId: Id<"organizations">; userId: Id<"users">; name: string | null; reminders: boolean } = await ctx.runQuery(internal.ownMailbox.linker, {});
    const startedAt = Date.now();
    const address = args.address.trim().toLowerCase();
    const wrong = linkProblem({ address, password: args.password });
    if (wrong) return { ok: false, ...wrong };

    let servers: MailServers;
    if (args.imapHost?.trim() || args.smtpHost?.trim()) {
      const imapHost = hostOf(args.imapHost ?? ""), smtpHost = hostOf(args.smtpHost ?? "");
      if (!imapHost || !smtpHost) return { ok: false, field: "servers", message: "Enter both server names, like imap.example.com and smtp.example.com, without a port." };
      servers = { imapHost, smtpHost };
    } else {
      const found = serversFor(address, await mailHostsOf(address.slice(address.lastIndexOf("@") + 1)));
      if (found.kind === "microsoft") return { ok: false, field: "address", message: "This mailbox is with Microsoft, which takes no app password. Use Sign in with Microsoft instead." };
      if (found.kind === "microsoft_apart") return { ok: false, field: "address", message: "This mailbox is in Microsoft's cloud for the US government or for China, which Canon can't link." };
      if (found.kind === "icloud_domain") return { ok: false, field: "address", message: "Canon can't link iCloud Mail by an address at your own domain. Link your icloud.com address instead." };
      if (found.kind === "unknown") return { ok: false, field: "servers", message: "Canon doesn't know this mailbox's servers. Enter their names; your email provider's help pages list them under IMAP and SMTP." };
      servers = found.preset;
    }

    const box: Mailbox = { accountId: "", address, name: who.name, imapHost: servers.imapHost, smtpHost: servers.smtpHost, smtpPort: 465, password: passwordAs(args.password, servers.imapHost) };
    let places: { inbox: InboxPlace; sent: InboxPlace | null };
    try {
      places = await readPlaces(box);
      box.smtpPort = await sendTest(box, who.reminders);
    } catch (cause) {
      if (!(cause instanceof MailboxError)) throw cause;
      const instead = (cause.problem === "auth" || cause.problem === "unreachable" || cause.problem === "inbox") && isGoogleWorkspace(address, servers.imapHost) ? { signIn: "google" as const } : {};
      if (cause.problem === "unconfirmed") return { ok: false, field: "address", message: `${box.smtpHost} didn't confirm Canon's test email. Try again in a minute.` };
      return { ok: false, field: cause.problem === "auth" ? "password" : args.imapHost ? "servers" : "address", message: `${cause.message}${instead.signIn ? " Or sign in with Google instead, which needs no app password and no mail port." : ""}`, ...instead };
    }
    const { ok } = await ctx.runMutation(internal.ownMailbox.save, {
      orgId: who.orgId, userId: who.userId, startedAt, address, name: who.name,
      imapHost: box.imapHost, smtpHost: box.smtpHost, smtpPort: box.smtpPort, password: await encryptForStorage(box.password), place: places.inbox, ...(places.sent ? { sent: places.sent } : {}),
    });
    if (!ok) throw new ConvexError("You are no longer a member of this workspace.");
    return { ok: true };
  },
});

/** Send the person one email from their own mailbox, on whichever port their server and network allow. */
async function sendTest(box: Mailbox, reminders: boolean): Promise<SmtpPort> {
  const send = (smtpPort: SmtpPort) => sendMail({ ...box, smtpPort }, testEmail(box.address, reminders));
  try {
    await send(465);
    return 465;
  } catch (cause) {
    if (!(cause instanceof MailboxError) || (cause.problem !== "unreachable" && cause.problem !== "secure")) throw cause;
    await send(587);
    return 587;
  }
}

/** Renew a token this long before it ends, so one in use doesn't run out on the way. */
const RENEW_BEFORE_MS = 5 * 60_000;
/** How long another read that renewed at the same time may take to store what it was given, looked for three times. */
const OVERLAP_MS = 2_000;
const OVERLAP_LOOKS = 3;

/** A stored credential in the clear, or "locked": encrypted with a key this install no longer has, or it has none now. */
async function unlocked(stored: Linked["password"], host: string): Promise<string> {
  const clear = process.env.TOKEN_ENCRYPTION_KEY?.trim() ? await decryptFromStorage(stored).catch(() => null) : null;
  if (clear === null) throw new MailboxError("locked", host);
  return clear;
}

/**
 * The token to reach a mailbox signed in to with Google or Microsoft: the one stored while it lasts, else a new one. What a provider gives is
 * stored before it is used, so the way back in is never lost with a run that died.
 */
function tokensOf(ctx: ActionCtx, accountId: string, linked: Linked, provider: SignInProvider): (refused?: string) => Promise<string> {
  const part = SIGN_IN[provider], { name: host } = part;
  let now = linked;
  let inUse: string | null = null;
  const live = async (refused?: string) => {
    if (!now.access || now.access.until - RENEW_BEFORE_MS <= Date.now()) return null;
    const token = await unlocked(now.access.token, host);
    return token === refused ? null : token;
  };
  /** The link as it is now, or a stop when it was unlinked or linked again meanwhile. */
  const reread = async () => {
    const row: Linked | null = await ctx.runQuery(internal.ownMailbox.connection, { accountId });
    if (!row || row.linkedAt !== linked.linkedAt) throw new MailboxError("signin", host);
    return row;
  };
  const renew = async (retry: boolean): Promise<string> => {
    const { app, password } = now;
    if (!app) throw new MailboxError("app", host);
    const given = await askGrant(part, app, await unlocked(app.clientSecret, host), renewGrant(await unlocked(password, host)));
    if (!given.ok) {
      const problem = renewalProblem(provider, given);
      if (problem !== "signin" || !retry) throw new MailboxError(problem, host);
      // Another read may have traded this token for the next one.
      for (let looks = 0; looks < OVERLAP_LOOKS && now.password === password; looks++) {
        await new Promise((resolve) => setTimeout(resolve, OVERLAP_MS));
        now = await reread();
      }
      if (now.password === password) throw new MailboxError(problem, host);
      return await live() ?? renew(false);
    }
    const stored: boolean = await ctx.runMutation(internal.ownMailbox.renewed, {
      accountId, linkedAt: linked.linkedAt, access: { token: await encryptForStorage(given.access), until: given.until, clientId: app.clientId }, ...(given.refresh ? { password: await encryptForStorage(given.refresh) } : {}),
    });
    if (!stored) throw new MailboxError("signin", host);
    now = await reread();
    if (now.app?.clientId !== app.clientId) throw new MailboxError("app", host);
    return given.access;
  };
  return async (refused) => {
    if (inUse && !refused) return inUse;
    return inUse = await live(refused) ?? await renew(true);
  };
}

/** Run one thing on a linked mailbox, with a failure as an answer. */
async function on<T>(ctx: ActionCtx, accountId: string, work: (box: MailWire & { address: string }, read: Pick<Linked, "place" | "sentPlace" | "tries" | "linkedAt" | "since" | "signIn">) => Promise<T>): Promise<Answered<T>> {
  const linked: Linked | null = await ctx.runQuery(internal.ownMailbox.connection, { accountId });
  if (!linked) return { ok: false, problem: "auth", host: "This mailbox" };
  const { address, name, servers, signIn } = linked;
  try {
    const wire = signIn ? (signIn === "google" ? gmailWire : graphWire)({ accountId, address, name, token: tokensOf(ctx, accountId, linked, signIn) })
      : servers && serverWire({ accountId, address, name, ...servers, password: await unlocked(linked.password, servers.imapHost) });
    if (!wire) return { ok: false, problem: "auth", host: "This mailbox" };
    return { ok: true, value: await work({ ...wire, address }, linked) };
  } catch (cause) {
    if (cause instanceof MailboxError) return { ok: false, problem: cause.problem, host: cause.host };
    throw cause;
  }
}

const emailV = v.object({ to: v.object({ address: v.string(), name: v.optional(v.string()) }), subject: v.string(), html: v.string(), replyTo: v.union(v.string(), v.null()), cc: v.array(v.string()), files: v.array(v.object({ name: v.string(), storageId: v.id("_storage") })), calendar: v.optional(v.object({ method: v.union(v.literal("REQUEST"), v.literal("CANCEL")), text: v.string() })) });
const outgoing = async (ctx: ActionCtx, box: { address: string }, key: string, { files, ...email }: Infer<typeof emailV>): Promise<Outgoing> => ({
  messageId: canonMessageId(key, box.address), ...email,
  files: await Promise.all(files.map(async ({ name, storageId }) => {
    const stored = await ctx.storage.get(storageId);
    if (!stored) throw new MailboxError("no_file", "");
    return { name, content: Buffer.from(await stored.arrayBuffer()) };
  })),
});

export const send = internalAction({
  args: { accountId: v.string(), key: v.string(), ...emailV.fields },
  handler: async (ctx, { accountId, key, ...email }): Promise<Answered<{ providerId: string }>> => {
    const sent = await on(ctx, accountId, async (box) => {
      const providerId = await box.send(await outgoing(ctx, box, key, email), async (draftId, messageId) => { await ctx.runMutation(internal.ownMailbox.drafted, { accountId, key, draftId, messageId }); });
      return { providerId, filed: box.file === undefined };
    });
    if (!sent.ok) return sent;
    const { providerId, filed } = sent.value;
    if (!filed) await ctx.scheduler.runAfter(FILE_AFTER_MS, internal.ownMailboxActions.fileSent, { accountId, key, ...email }).catch(() => {});
    return { ok: true, value: { providerId } };
  },
});

/** Email a person one of their own notices (outboundDispatch.ts) from their mailbox to itself: it takes no other address. */
export const sendNotice = internalAction({
  args: { accountId: v.string(), key: v.string(), subject: v.string(), text: v.string() },
  handler: async (ctx, { accountId, key, subject, text }): Promise<Answered<{ providerId: string }>> => {
    let linkedAt: number | undefined;
    const sent = await on(ctx, accountId, async (box, read) => {
      linkedAt = read.linkedAt;
      return { providerId: await box.send({ messageId: canonMessageId(`notice-${key}`, box.address), to: { address: box.address }, subject, html: bodyHtml(`${text}\n\n${NOTICE_FOOTER(box.address)}`), notice: true }) };
    });
    // Nobody watches this send: the mailbox says that Canon was refused, as when reading it is.
    if (!sent.ok && needsPerson(sent.problem) && linkedAt !== undefined) await ctx.runMutation(internal.ownMailbox.checked, { accountId, linkedAt, problem: sent.problem, host: sent.host });
    return sent;
  },
});

/** Put a sent email in the mailbox's Sent folder, where its server didn't. */
export const fileSent = internalAction({
  args: { accountId: v.string(), key: v.string(), ...emailV.fields },
  handler: async (ctx, { accountId, key, ...email }): Promise<void> => {
    await on(ctx, accountId, async (box) => box.file?.(await outgoing(ctx, box, key, email)));
  },
});

export const draft = internalAction({
  args: { accountId: v.string(), ...emailV.fields },
  handler: async (ctx, { accountId, ...email }): Promise<Answered<{ draftId: string | null }>> => on(ctx, accountId, async (box) => {
    await box.draft(await outgoing(ctx, box, `draft-${crypto.randomUUID()}`, email));
    return { draftId: null };
  }),
});

export const past = internalAction({
  args: { accountId: v.string(), afterMs: v.number(), cursor: v.optional(v.string()), limit: v.number() },
  handler: async (ctx, { accountId, ...page }) => on(ctx, accountId, (box) => box.past(page)),
});

/** One email with its text, for its mailbox's owner to read (convex/theirEmail.ts). */
export const byId = internalAction({
  args: { accountId: v.string(), messageId: v.string(), from: v.optional(v.string()) },
  handler: async (ctx, { accountId, messageId, from }) => on(ctx, accountId, (box) => box.byId(messageId, from)),
});

export const fresh = internalAction({
  args: { accountId: v.string() },
  handler: async (ctx, { accountId }) => on(ctx, accountId, async (box, { place, sentPlace, tries, since, signIn }) => ({ ...await box.fresh({ inbox: place, sent: sentPlace, since: Math.max(since, Date.now() - AFRESH_MS) }, NEW_MAIL_MAX), tries, signIn })),
});
