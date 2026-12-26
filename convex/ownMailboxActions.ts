"use node";
/**
 * The connections of people's own mailboxes (convex/ownMailbox.ts): linking one, and sending, saving a draft and
 * reading through it. Only these actions see a password, and only for the length of one connection.
 */
import { ConvexError, v, type Infer } from "convex/values";
import { action, internalAction, type ActionCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { bodyHtml } from "./lib/email/compose";
import { mailHostsOf, mailsById, newMail, fileInSent, pastMail, readPlaces, saveDraft, sendMail, type InboxPlace, type Mailbox, type Outgoing, type SmtpPort } from "./lib/email/mailboxWire";
import { canonMessageId, hostOf, linkProblem, MailboxError, passwordAs, serversFor, type MailServers } from "./lib/email/ownMailbox";
import type { Answered } from "./lib/email/transport";
import { decryptFromStorage, encryptForStorage } from "./lib/tokenHelpers";

/** Most mail servers file a sent email themselves by then; Canon files it only where they didn't. */
const FILE_AFTER_MS = 60_000;
const NEW_MAIL_MAX = 25;
/** How far back a folder is read when its place is lost, and never before the mailbox was linked. */
const AFRESH_MS = 7 * 86_400_000;

export type LinkResult = { ok: true } | { ok: false; field: "address" | "password" | "servers"; message: string };

/**
 * Link the caller's own mailbox. It is kept only after Canon signed in, opened the inbox and sent the person a short
 * test email from it, so nothing shows as linked that can't both send and read.
 */
export const link = action({
  args: { address: v.string(), password: v.string(), imapHost: v.optional(v.string()), smtpHost: v.optional(v.string()) },
  handler: async (ctx, args): Promise<LinkResult> => {
    const who: { orgId: Id<"organizations">; userId: Id<"users">; name: string | null } = await ctx.runQuery(internal.ownMailbox.linker, {});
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
      if (found.kind === "microsoft") return { ok: false, field: "address", message: "Microsoft no longer lets other programs sign in to Outlook or Microsoft 365 with a password, so Canon can't link this mailbox." };
      if (found.kind === "icloud_domain") return { ok: false, field: "address", message: "Canon can't link iCloud Mail by an address at your own domain. Link your icloud.com address instead." };
      if (found.kind === "unknown") return { ok: false, field: "servers", message: "Canon doesn't know this mailbox's servers. Enter their names; your email provider's help pages list them under IMAP and SMTP." };
      servers = found.preset;
    }

    const box: Mailbox = { accountId: "", address, name: who.name, imapHost: servers.imapHost, smtpHost: servers.smtpHost, smtpPort: 465, password: passwordAs(args.password, servers.imapHost) };
    let places: { inbox: InboxPlace; sent: InboxPlace | null };
    try {
      places = await readPlaces(box);
      box.smtpPort = await sendTest(box);
    } catch (cause) {
      if (!(cause instanceof MailboxError)) throw cause;
      if (cause.problem === "unconfirmed") return { ok: false, field: "address", message: `${box.smtpHost} didn't confirm Canon's test email. Try again in a minute.` };
      return { ok: false, field: cause.problem === "auth" ? "password" : args.imapHost ? "servers" : "address", message: cause.message };
    }
    const { ok } = await ctx.runMutation(internal.ownMailbox.save, {
      orgId: who.orgId, userId: who.userId, startedAt, address, name: who.name, google: box.imapHost === "imap.gmail.com",
      imapHost: box.imapHost, smtpHost: box.smtpHost, smtpPort: box.smtpPort, password: await encryptForStorage(box.password), place: places.inbox, ...(places.sent ? { sent: places.sent } : {}),
    });
    if (!ok) throw new ConvexError("You are no longer a member of this workspace.");
    return { ok: true };
  },
});

/** Send the person one email from their own mailbox, on whichever port their server and network allow. */
async function sendTest(box: Mailbox): Promise<SmtpPort> {
  const send = (smtpPort: SmtpPort) => sendMail({ ...box, smtpPort }, {
    messageId: canonMessageId(`test-${crypto.randomUUID()}`, box.address), to: { address: box.address }, subject: "Canon can send from this mailbox",
    html: bodyHtml("Canon sent this from your mailbox to check that it can. You can delete it.\n\nCanon now sends the emails you write in it from here, and reads this inbox to tell you who answered. To stop, unlink the mailbox under Integrations."),
  });
  try {
    await send(465);
    return 465;
  } catch (cause) {
    if (!(cause instanceof MailboxError) || (cause.problem !== "unreachable" && cause.problem !== "secure")) throw cause;
    await send(587);
    return 587;
  }
}

/** Run one thing on a linked mailbox, with a failure as an answer. */
async function on<T>(ctx: ActionCtx, accountId: string, work: (box: Mailbox, read: { place: InboxPlace; sentPlace: InboxPlace | null; tries: number; linkedAt: number }) => Promise<T>): Promise<Answered<T>> {
  const found = await ctx.runQuery(internal.ownMailbox.connection, { accountId });
  if (!found) return { ok: false, problem: "auth", host: "This mailbox" };
  const { place, sentPlace, tries, linkedAt, ...stored } = found;
  // Encrypted with a key this install no longer has, or it has none now.
  const password = process.env.TOKEN_ENCRYPTION_KEY?.trim() ? await decryptFromStorage(stored.password).catch(() => null) : null;
  if (password === null) return { ok: false, problem: "locked", host: stored.imapHost };
  try {
    return { ok: true, value: await work({ ...stored, password }, { place, sentPlace, tries, linkedAt }) };
  } catch (cause) {
    if (cause instanceof MailboxError) return { ok: false, problem: cause.problem, host: cause.host };
    throw cause;
  }
}

const emailV = v.object({ to: v.object({ address: v.string(), name: v.optional(v.string()) }), subject: v.string(), html: v.string(), replyTo: v.union(v.string(), v.null()), cc: v.array(v.string()), files: v.array(v.object({ name: v.string(), storageId: v.id("_storage") })), calendar: v.optional(v.object({ method: v.union(v.literal("REQUEST"), v.literal("CANCEL")), text: v.string() })) });
const outgoing = async (ctx: ActionCtx, box: Mailbox, key: string, { files, ...email }: Infer<typeof emailV>): Promise<Outgoing> => ({
  messageId: canonMessageId(key, box.address), ...email,
  files: await Promise.all(files.map(async ({ name, storageId }) => {
    const stored = await ctx.storage.get(storageId);
    if (!stored) throw new MailboxError("no_file", box.smtpHost);
    return { name, content: Buffer.from(await stored.arrayBuffer()) };
  })),
});

export const send = internalAction({
  args: { accountId: v.string(), key: v.string(), ...emailV.fields },
  handler: async (ctx, { accountId, key, ...email }): Promise<Answered<{ providerId: string }>> => {
    const sent = await on(ctx, accountId, async (box) => {
      const mail = await outgoing(ctx, box, key, email);
      await sendMail(box, mail);
      return { providerId: mail.messageId };
    });
    if (sent.ok) await ctx.scheduler.runAfter(FILE_AFTER_MS, internal.ownMailboxActions.fileSent, { accountId, key, ...email }).catch(() => {});
    return sent;
  },
});

/** Put a sent email in the mailbox's Sent folder, where its server didn't. */
export const fileSent = internalAction({
  args: { accountId: v.string(), key: v.string(), ...emailV.fields },
  handler: async (ctx, { accountId, key, ...email }): Promise<void> => {
    await on(ctx, accountId, async (box) => fileInSent(box, await outgoing(ctx, box, key, email)));
  },
});

export const draft = internalAction({
  args: { accountId: v.string(), ...emailV.fields },
  handler: async (ctx, { accountId, ...email }): Promise<Answered<{ draftId: string | null }>> => on(ctx, accountId, async (box) => {
    await saveDraft(box, await outgoing(ctx, box, `draft-${crypto.randomUUID()}`, email));
    return { draftId: null };
  }),
});

export const past = internalAction({
  args: { accountId: v.string(), afterMs: v.number(), cursor: v.optional(v.string()), limit: v.number() },
  handler: async (ctx, { accountId, ...page }) => on(ctx, accountId, (box) => pastMail(box, page)),
});

/** One email with its text, for its mailbox's owner to read (convex/theirEmail.ts). */
export const byId = internalAction({
  args: { accountId: v.string(), messageId: v.string(), from: v.optional(v.string()) },
  handler: async (ctx, { accountId, messageId, from }) => on(ctx, accountId, (box) => mailsById(box, messageId, from)),
});

export const fresh = internalAction({
  args: { accountId: v.string() },
  handler: async (ctx, { accountId }) => on(ctx, accountId, async (box, { place, sentPlace, tries, linkedAt }) => ({ ...await newMail(box, { inbox: place, sent: sentPlace, since: Math.max(linkedAt, Date.now() - AFRESH_MS) }, NEW_MAIL_MAX), tries })),
});
