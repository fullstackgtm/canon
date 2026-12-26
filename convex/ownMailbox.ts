/**
 * People's own mailboxes on a self-hosted install (docs/gmail-sending.md, "On your own install"): linked with an app
 * password, sent from over SMTP and read over IMAP, or signed in to with Google or Microsoft (convex/mailboxSignIn.ts) and
 * reached through its API. Each is read every few minutes. The account is an `emailAccounts` row like any
 * other; what arrives goes through the same code as Unipile's webhook (emailActions.receiveMail, conversationActions
 * .ingestRaw). The connections are made in convex/ownMailboxActions.ts.
 */
import { ConvexError, v, type Infer } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalAction, internalMutation, internalQuery, type QueryCtx } from "./_generated/server";
import { ingestRaw } from "./conversationActions";
import { bindAccount, dropConnection, endSend, setStatus } from "./emailAccounts";
import { receiveMail, sentMail } from "./emailActions";
import { agentClientOf, requireUser, userBelongsToOrg } from "./lib";
import { integrationEnabled } from "./lib/integrationsAvailable";
import { sentMailOf } from "./lib/conversations/email";
import { DAILY_SEND_CAP } from "./lib/email/compose";
import { adminFixOf, isGmailHost, isOwnMailbox, needsPerson, ownMailboxId, problemText, sendKeyOf, signedInWith, type MailProblem, type SignInProvider } from "./lib/email/ownMailbox";
import { providerV, storedApp, type StoredApp } from "./lib/email/signInApp";
import { emailReplyOf, receivedArgs } from "./lib/linkedin/inbound";
import { noticeRoute } from "./lib/outbound/noticeRoute";
import { sealedV, type Sealed } from "./lib/sealed";

const MINUTE_MS = 60_000;
/** The wait between two reads of an inbox. */
const EVERY_MS = 3 * MINUTE_MS;
/** Longer than a read can take (an action's ten minutes), so one inbox is never read twice at once. */
const CLAIM_MS = 12 * MINUTE_MS;
const PER_SWEEP = 100;
/** Failed reads in a row before the mailbox is shown as stopped. */
const FAILURES_SHOWN = 3;
/** Tries at one email before it is passed over, so a single one can't hold up the rest. */
const TRIES_MAX = 5;

const placeV = v.object({ uidValidity: v.string(), lastUid: v.number() });
const accessV = v.object({ token: sealedV, until: v.number(), clientId: v.string() });

/** Who is linking a mailbox: a signed-in person, never an agent acting for them. */
export const linker = internalQuery({
  args: {},
  handler: async (ctx): Promise<{ orgId: Id<"organizations">; userId: Id<"users">; email: string; name: string | null; /** Whether Canon will send them their own notices through it. */ reminders: boolean }> => {
    const user = await requireUser(ctx);
    if (await agentClientOf(ctx)) throw new ConvexError("Link a mailbox from your signed-in browser session.");
    if (!integrationEnabled("ownMailbox")) throw new ConvexError("Linking your own mailbox directly is for self-hosted installs.");
    if (!process.env.TOKEN_ENCRYPTION_KEY?.trim()) throw new ConvexError("TOKEN_ENCRYPTION_KEY is not set, so Canon will not store a mailbox's password or sign-in. See \"Keep the token encryption key\" in docs/self-hosting.md.");
    return { orgId: user.orgId, userId: user._id, email: user.email.toLowerCase(), name: user.name?.trim() || null, reminders: (await noticeRoute(ctx, user.orgId, user._id)).by === null };
  },
});

/** Keep a mailbox that was just signed in to, read and sent from. Linking an address again replaces its password. */
export const save = internalMutation({
  args: {
    orgId: v.id("organizations"), userId: v.id("users"), address: v.string(), name: v.union(v.string(), v.null()),
    /** Who it was signed in to with, whose refresh token is then the password. Else its servers. */
    signIn: v.optional(providerV),
    imapHost: v.optional(v.string()), smtpHost: v.optional(v.string()), smtpPort: v.optional(v.union(v.literal(465), v.literal(587))), password: sealedV, access: v.optional(accessV), place: placeV, sent: v.optional(placeV),
    /** Where to read both folders from when it was linked another way until now, whose places say nothing here: what came in between isn't missed. */
    afresh: v.optional(placeV),
    /** When its test, or its sign-in, began. */
    startedAt: v.number(),
  },
  handler: async (ctx, args): Promise<{ ok: boolean }> => {
    const linked = (await ctx.db.query("emailAccounts").withIndex("by_userId", (q) => q.eq("userId", args.userId)).take(50))
      .find((r) => r.orgId === args.orgId && r.address === args.address && isOwnMailbox(r.unipileAccountId));
    // Unlinked while it was being tested: the later word stands.
    if (linked?.status === "disconnected" && linked.updatedAt >= args.startedAt) throw new ConvexError(`${args.address} was unlinked while Canon tested it, so it stays unlinked. Link it again if you want it.`);
    const accountId = await bindAccount(ctx, {
      userId: args.userId, orgId: args.orgId, unipileAccountId: linked?.unipileAccountId ?? ownMailboxId(crypto.randomUUID()),
      provider: args.signIn ?? (isGmailHost(args.imapHost ?? "") ? "google" : "imap"), address: args.address, displayName: args.name, status: "OK",
    });
    if (!accountId) return { ok: false };
    const { signIn, imapHost, smtpHost, smtpPort, password, access } = args;
    const row = await ctx.db.query("mailboxCredentials").withIndex("by_accountId", (q) => q.eq("accountId", accountId)).unique();
    // A mailbox linked again before it was unlinked reads on from where it stopped, so nothing that came or went meanwhile is missed.
    const same = row !== null && signedInWith(row) === (signIn ?? null);
    const kept = same && row.imapHost === imapHost ? row : null;
    const place = (row && !same && args.afresh) || args.place;
    // A mail server's new numbering ends a place. Signed in to, every place stays good (lib/email/gmailWire.ts, graphWire.ts).
    const from = kept && (signIn || kept.uidValidity === place.uidValidity) ? { uidValidity: kept.uidValidity, lastUid: kept.lastUid } : place;
    const sent = kept?.sent ?? (row && !same && args.afresh ? args.afresh : args.sent);
    const now = Date.now();
    const fields = { orgId: args.orgId, accountId, signIn, imapHost, smtpHost, smtpPort, password, access, ...from, ...(sent ? { sent } : {}), nextAt: now, linkedAt: now, since: kept?.since ?? kept?.linkedAt ?? now, failures: 0, tries: 0 };
    if (row) await ctx.db.replace(row._id, fields);
    else await ctx.db.insert("mailboxCredentials", fields);
    // A page of past mail is the other way's too, so reading past mail begins anew.
    if (row && !same) await ctx.db.patch(accountId, { ingestBackfillCursor: undefined });
    return { ok: true };
  },
});

async function mailboxOf(ctx: QueryCtx, ownId: string): Promise<{ account: Doc<"emailAccounts">; credentials: Doc<"mailboxCredentials"> } | null> {
  const account = await ctx.db.query("emailAccounts").withIndex("by_unipileAccountId", (q) => q.eq("unipileAccountId", ownId)).first();
  const credentials = account && account.status !== "disconnected" ? await ctx.db.query("mailboxCredentials").withIndex("by_accountId", (q) => q.eq("accountId", account._id)).unique() : null;
  return account && credentials ? { account, credentials } : null;
}

type Place = Infer<typeof placeV>;
export type LinkedMailbox = {
  accountId: string; address: string; name: string | null; password: Sealed;
  /** Its servers, or who it was signed in to with: that one has the workspace's app, unless it was removed, and maybe a token in use. */
  servers: { imapHost: string; smtpHost: string; smtpPort: 465 | 587 } | null;
  signIn: SignInProvider | null;
  access: Infer<typeof accessV> | null;
  app: StoredApp | null;
  place: Place; sentPlace: Place | null; tries: number; linkedAt: number; since: number;
};

/** What a connection needs, for ownMailboxActions only: the password stays encrypted until it is used. */
export const connection = internalQuery({
  args: { accountId: v.string() },
  handler: async (ctx, args): Promise<LinkedMailbox | null> => {
    const found = await mailboxOf(ctx, args.accountId);
    if (!found) return null;
    const { account, credentials: c } = found;
    const signIn = signedInWith(c), app = signIn && await storedApp(ctx, c.orgId, signIn);
    return { accountId: args.accountId, address: account.address, name: account.displayName ?? null, password: c.password,
      signIn, servers: !signIn && c.imapHost && c.smtpHost && c.smtpPort ? { imapHost: c.imapHost, smtpHost: c.smtpHost, smtpPort: c.smtpPort } : null,
      // Never one that an app removed or replaced since was given, whenever it was stored.
      access: c.access && c.access.clientId === app?.clientId ? c.access : null, app,
      place: { uidValidity: c.uidValidity, lastUid: c.lastUid }, sentPlace: c.sent ?? null, tries: c.tries, linkedAt: c.linkedAt, since: c.since ?? c.linkedAt };
  },
});

/**
 * Keep the tokens Google or Microsoft just gave a mailbox, before they are used. Two reads at once each keep a good one, the
 * later on top: a token that was replaced goes on working. False once the mailbox was unlinked or linked again.
 */
export const renewed = internalMutation({
  args: { accountId: v.string(), linkedAt: v.number(), password: v.optional(sealedV), access: accessV },
  handler: async (ctx, { accountId, linkedAt, password, access }): Promise<boolean> => {
    const found = await mailboxOf(ctx, accountId);
    if (!found || found.credentials.linkedAt !== linkedAt) return false;
    await ctx.db.patch(found.credentials._id, { access, ...(password ? { password } : {}) });
    return true;
  },
});

/** The email a claimed send became at Microsoft, written down before it goes: what is in Sent later says whether it went. */
export const drafted = internalMutation({
  args: { accountId: v.string(), key: v.string(), draftId: v.string(), messageId: v.string() },
  handler: async (ctx, { accountId, key, draftId, messageId }): Promise<void> => {
    const sendId = ctx.db.normalizeId("emailSends", key.replace(/:new$/, ""));
    const send = sendId && await ctx.db.get(sendId);
    if (!send || send.state !== "sending" || (await ctx.db.get(send.accountId))?.unipileAccountId !== accountId) throw new ConvexError("This email is no longer being sent.");
    await ctx.db.patch(send._id, { draftId, providerId: messageId });
  },
});

/** Every minute: read each inbox that is due. One whose owner left the workspace is unlinked. */
export const sweep = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    for (const row of await ctx.db.query("mailboxCredentials").withIndex("by_nextAt", (q) => q.lte("nextAt", now)).take(PER_SWEEP)) {
      const account = await ctx.db.get(row.accountId);
      const owner = account && await ctx.db.get(account.userId);
      if (!account || account.status === "disconnected" || !owner || !(await userBelongsToOrg(ctx, owner, account.orgId))) {
        if (account && account.status !== "disconnected") await setStatus(ctx, account._id, "disconnected", "Its owner is no longer a member");
        if (account) await dropConnection(ctx, account);
        else await ctx.db.delete(row._id);
        continue;
      }
      await ctx.db.patch(row._id, { nextAt: now + CLAIM_MS });
      await ctx.scheduler.runAfter(0, internal.ownMailbox.check, { accountId: account.unipileAccountId, linkedAt: row.linkedAt });
    }
  },
});

/** How a read ended: where the inbox was read to, and the mailbox's state as its owner sees it. */
export const checked = internalMutation({
  args: { accountId: v.string(), linkedAt: v.number(), place: v.optional(placeV), sent: v.optional(placeV), more: v.optional(v.boolean()), stuck: v.optional(v.boolean()), problem: v.optional(v.string()), host: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const found = await mailboxOf(ctx, args.accountId);
    // Linked again while this read ran: how it ended says nothing about the new password, and the next read starts now.
    if (!found || found.credentials.linkedAt !== args.linkedAt) return;
    const { account, credentials } = found;
    const now = Date.now();
    if (args.problem) {
      const problem = args.problem as MailProblem;
      const refused = needsPerson(problem);
      const failures = credentials.failures + 1;
      // A refused sign-in is asked about seldom: servers lock out whoever keeps trying.
      const wait = refused ? 6 * 60 * MINUTE_MS : Math.min(EVERY_MS * 2 ** failures, 60 * MINUTE_MS);
      await ctx.db.patch(credentials._id, { failures, nextAt: now + wait });
      const status = refused ? "credentials" as const : failures >= FAILURES_SHOWN ? "paused" as const : account.status;
      const reason = `${problemText(problem, args.host ?? "Your mail server")}${refused ? "" : " Canon tries again within an hour."}`;
      // One that waited for an admin may now wait for its owner: what to do is said anew.
      if (status !== account.status || (refused && (reason !== account.statusReason || adminFixOf(problem) !== account.adminFix))) await setStatus(ctx, account._id, status, reason, adminFixOf(problem));
      return;
    }
    const place = args.place ?? { uidValidity: credentials.uidValidity, lastUid: credentials.lastUid };
    const moved = place.lastUid !== credentials.lastUid || place.uidValidity !== credentials.uidValidity;
    await ctx.db.patch(credentials._id, { ...place, ...(args.sent ? { sent: args.sent } : {}), failures: 0, tries: args.stuck ? (moved ? 1 : credentials.tries + 1) : 0, nextAt: args.more ? now : now + EVERY_MS });
    if (account.status !== "ok") await setStatus(ctx, account._id, "ok");
  },
});

/** The send that became this email at Microsoft, where the email's own Message-ID doesn't say. */
async function draftedAs(ctx: QueryCtx, accountId: string, { id, at }: { id: string; at: number }): Promise<Doc<"emailSends"> | null> {
  const found = await mailboxOf(ctx, accountId);
  if (!found) return null;
  const near = await ctx.db.query("emailSends").withIndex("by_accountId_and_at", (q) => q.eq("accountId", found.account._id).gte("at", at - 60 * MINUTE_MS).lte("at", at + 5 * MINUTE_MS)).take(DAILY_SEND_CAP);
  return near.find((send) => send.draftId === id) ?? null;
}

/** An email of Canon's that is in Sent went out. One the mail server never confirmed is recorded as sent. */
export const settle = internalMutation({
  args: { accountId: v.string(), messageId: v.string(), /** The id Canon gave it, which Google may have replaced. */ canonId: v.optional(v.string()), body: v.string(), /** Microsoft's id of it, and when it went. */ draft: v.optional(v.object({ id: v.string(), at: v.number() })) },
  handler: async (ctx, args): Promise<void> => {
    const sendId = ctx.db.normalizeId("emailSends", sendKeyOf(args.canonId ?? args.messageId));
    const { draft } = args;
    const send = sendId ? await ctx.db.get(sendId) : draft ? await draftedAs(ctx, args.accountId, draft) : null;
    const account = send && await ctx.db.get(send.accountId);
    if (!send || account?.unipileAccountId !== args.accountId) return;
    // Google didn't say under which Message-ID it went: an answer names this one.
    if (send.state === "sent" && args.canonId && send.providerId !== args.messageId) return void await ctx.db.patch(send._id, { providerId: args.messageId });
    if (send.state !== "unknown" && send.state !== "sending") return;
    // The text as it was written, where it was kept.
    await endSend(ctx, send, { is: "went", providerId: args.messageId, body: send.onDeal?.body ?? send.invitation?.body ?? args.body });
  },
});

/** The latest a batch of a folder's mail was filed, by the mail server's clock: the folder is known up to then. */
const knownUntil = (folder: { mails: Array<{ at: number }>; more: boolean }) => (folder.more ? Math.max(...folder.mails.map((m) => m.at)) : Infinity);

/** Read an inbox's new mail and give each email to what reads Unipile's webhook deliveries. */
export const check = internalAction({
  args: { accountId: v.string(), linkedAt: v.number() },
  handler: async (ctx, { accountId, linkedAt }): Promise<void> => {
    const read = await ctx.runAction(internal.ownMailboxActions.fresh, { accountId });
    if (!read.ok) return void await ctx.runMutation(internal.ownMailbox.checked, { accountId, linkedAt, problem: read.problem, host: read.host });
    const { inbox, sent, tries } = read.value;
    // Both folders are read as one timeline, only as far as both are known: the rest waits for the next read, which
    // follows at once. So the email an answer answers has always been read before it, however much mail there is.
    const until = Math.min(knownUntil(inbox), sent ? knownUntil(sent) : Infinity);
    const known = <M extends { at: number }>(list: M[]) => { const beyond = list.findIndex((m) => m.at > until); return beyond < 0 ? list : list.slice(0, beyond); };
    const mails = known(inbox.mails), sentMails = known(sent?.mails ?? []);
    const more = inbox.more || Boolean(sent?.more);
    let place = inbox.place;
    const outgoing = sentMails.flatMap(({ at, mail }) => (mail ? [{ at, mail, out: sentMailOf({ event: "mail_sent", ...mail }) }] : []));
    /** Log what was sent by `until`, before an answer to it is read: who an answer is about is known by the email it answers. */
    const logSent = async (until: number) => {
      while (outgoing.length && outgoing[0].at <= until) {
        const { mail, out } = outgoing.shift()!;
        const draft = read.value.signIn === "microsoft" ? { id: mail.id, at: Date.parse(mail.date) } : null;
        if (mail.origin === "unipile" || draft) await ctx.runMutation(internal.ownMailbox.settle, { accountId, messageId: mail.message_id, body: mail.body_plain, ...(mail.canon_id ? { canonId: mail.canon_id } : {}), ...(draft ? { draft } : {}) });
        // One that fails can't hold up the rest.
        if (out) await sentMail(ctx, out).catch((cause: unknown) => console.warn(`An email sent from a person's own mailbox couldn't be logged: ${cause instanceof Error ? cause.name : "unknown error"}`));
      }
    };
    for (const [i, { uid, at, mail }] of mails.entries()) {
      const reply = mail && emailReplyOf({ event: "mail_received", ...mail });
      if (reply) await logSent(at);
      if (reply && !(i === 0 && tries >= TRIES_MAX)) {
        try {
          await receiveMail(ctx, { ...receivedArgs(reply), unipileAccountId: accountId });
        } catch (cause) {
          console.warn(`An email couldn't be logged from a person's own mailbox; it is tried again: ${cause instanceof Error ? cause.name : "unknown error"}`);
          return void await ctx.runMutation(internal.ownMailbox.checked, { accountId, linkedAt, place, stuck: true });
        }
      }
      place = { ...place, lastUid: uid };
    }
    await logSent(Infinity);
    await ingestRaw(ctx, accountId, [...mails, ...sentMails].flatMap((m) => m.mail ?? []));
    await ctx.runMutation(internal.ownMailbox.checked, {
      accountId, linkedAt, place, more, ...(sent ? { sent: { ...sent.place, lastUid: sentMails.at(-1)?.uid ?? sent.place.lastUid } } : {}),
    });
  },
});
