/**
 * A buyer's email, read by the owner of the mailbox it came to, where they answer it (docs/gmail-sending.md, "Reading a
 * reply"). It is fetched from that mailbox each time and given to its owner alone: Canon stores none of it, and says
 * nothing of it in an error or a log. A mailbox whose messages Canon reads (docs/conversation-intake.md) has the text already.
 */
import { ConvexError, v } from "convex/values";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { action, internalQuery } from "./_generated/server";
import { rowsById } from "./associations";
import { teamOfOrg } from "./conversationActions";
import { currentContact } from "./dealCommittee";
import { waits as stillWaits, writersInCanon } from "./firstEmails";
import { agentClientOf, getCurrentUser } from "./lib";
import { mayAddWriter } from "./lib/access";
import { isOurSide } from "./lib/calls/suggestions";
import { ownerMessage } from "./lib/conversations/store";
import { withDeadline } from "./lib/deadline";
import { writerOf } from "./lib/email/colleagues";
import { adminFixOf, MailboxError, needsPerson } from "./lib/email/ownMailbox";
import { answerTo, languageIn, PEOPLE_READ, writtenBy, type InCopy, type LeftOut, type TheirEmail } from "./lib/email/theirEmail";
import { mailTransport } from "./lib/email/transport";
import { addressesOf } from "./lib/emailLog/mime";
import { createUnipileClient } from "./lib/linkedin/unipile";
import { allValuesOf } from "./lib/objects/registry";
import { unipileEnv } from "./lib/providers/linkedin";
import { twinFetch } from "./lib/twins";
import { callerClient, requireCaller } from "./records";

/** They wait at the message box for it. */
const FETCH_MS = 10_000;
/** Every folder of an own mailbox may be looked in. */
const LOOK_MS = 40_000;

export type ReadEmail = {
  /** Null when it can't be read: `problem` says why, in one sentence. */
  email: (Omit<TheirEmail, "recipients"> & { language: ReturnType<typeof languageIn> }) | null;
  problem: string | null;
  /** Who else the answer goes to, and who on it stays out. Null when it isn't known who was on it. */
  answer: { cc: InCopy[]; left: LeftOut[]; /** More were on it than Canon looks at: how many. */ more: number } | null;
};

/** Where the caller's own waiting reply is, and what Canon holds of it. */
export const source = internalQuery({
  args: { id: v.id("notifications") },
  handler: async (ctx, { id }) => {
    const user = await getCurrentUser(ctx);
    const notice = user && await ctx.db.get(id);
    if (!user || !notice || notice.userId !== user._id || notice.orgId !== user.orgId) return null;
    // Someone not in Canon who wrote first (firstEmails.ts) is read the same way, before the member says who they are to them.
    const { reply, firstEmail: first } = notice, waits = reply?.state === "waiting" ? reply : first && await stillWaits(ctx, notice) ? first : null;
    if (!waits) return null;
    const { messageId, inbox } = waits;
    const own = (await ctx.db.query("emailAccounts").withIndex("by_userId", (q) => q.eq("userId", user._id)).take(50)).filter((a) => a.orgId === user.orgId);
    const linked = own.filter((a) => a.status !== "disconnected" && a.address.toLowerCase() === inbox.toLowerCase());
    const account = linked.find((a) => a.status === "ok") ?? linked[0];
    return {
      messageId, inbox, /** The address it came from, null on a notice from before Canon kept it. */ from: (waits.from ?? writerOf(reply)?.address)?.toLowerCase() ?? null,
      /** Written by the person themselves, not a colleague of theirs. */ byThem: !writerOf(reply), contactId: reply ? await currentContact(ctx, user.orgId, reply.contactId) ?? reply.contactId : null,
      account: account ? { ref: account.unipileAccountId, works: account.status === "ok", waits: account.adminFix ? account.statusReason ?? null : null } : null,
      mine: [user.email, ...own.map((a) => a.address)].map((a) => a.toLowerCase()),
      stored: await ownerMessage(ctx, user.orgId, user._id, messageId),
    };
  },
});

/** One waiting reply of the caller's, from their own mailbox. A person only: never an agent, and never in a "view as" preview. */
export const read = action({
  args: { id: v.id("notifications") },
  handler: async (ctx, { id }): Promise<ReadEmail> => {
    if (await agentClientOf(ctx)) throw new ConvexError("Only the person whose mailbox it is can read this email.");
    const caller = await requireCaller(ctx);
    const orgId = caller.orgId as Id<"organizations">;
    const at = await ctx.runQuery(internal.theirEmail.source, { id });
    const contact = at?.contactId ? (await rowsById(callerClient(ctx, caller), orgId, "contact", [at.contactId])).get(at.contactId) : undefined;
    if (!at || (at.contactId ? !contact : !mayAddWriter(caller.access) || (await writersInCanon(ctx, caller, [at.from!])).hidden.size > 0)) return { email: null, problem: "This reply no longer waits for you.", answer: null };

    const theirs = new Set(allValuesOf(contact?.values.email, contact?.values.additionalEmails).map((a) => a.toLowerCase()));
    let found: TheirEmail | null = null;
    let problem: string | null = null;
    if (!at.account) problem = `${at.inbox} isn’t linked to Canon any more, so Canon can’t open this email.`;
    else if (!at.account.works) problem = at.account.waits ? `Canon can’t open this email. ${at.account.waits}` : `${at.inbox} needs you to link it again before Canon can open this email.`;
    else if (at.account.ref.startsWith("local-")) problem = "This is a stand-in mailbox, so there is no email to open.";
    else {
      try {
        const env = unipileEnv();
        const mailbox = mailTransport(ctx, at.account.ref, () => (env ? createUnipileClient({ ...env, fetchImpl: twinFetch, requestTimeoutMs: FETCH_MS }) : null));
        if (!mailbox) throw new Error("No mail service here");
        const { ref } = at.account;
        const mails = await withDeadline(LOOK_MS, () => mailbox.emailsById(ref, at.messageId, at.from ?? undefined));
        found = writtenBy(mails, at.inbox, (address) => (at.from ? address === at.from : theirs.has(address)))?.mail ?? null;
        if (!found) problem = `Canon can’t find this email in ${at.inbox}. It may have been deleted.`;
      } catch (cause) {
        // What a mail service answers may hold the email, so none of it is passed on.
        problem = cause instanceof MailboxError && adminFixOf(cause.problem) ? `Canon can’t open this email. ${cause.message}` : cause instanceof MailboxError && needsPerson(cause.problem) ? `${at.inbox} needs you to link it again before Canon can open this email.` : `${at.inbox} didn’t answer, so Canon can’t open this email right now.`;
      }
    }
    // The owner has reading on, so Canon keeps the text: that is what they see, also once the email itself is gone.
    const { stored } = at;
    if (stored?.text.trim()) {
      const person = (email: string) => ({ email: email.trim().toLowerCase() });
      found = { ...(found ?? { from: person(stored.from), at: stored.at, whole: null, files: [], moreFiles: 0, pictures: 0, recipients: addressesOf(stored.to) }), text: stored.text };
    }
    if (!found) return { email: null, problem, answer: null };

    const { recipients, ...email } = found;
    const everyone = [...new Map([email.from, ...recipients].map((p) => [p.email.toLowerCase(), p])).values()], on = everyone.slice(0, PEOPLE_READ);
    const to = String(contact ? contact.values.email ?? "" : at.from ?? "").trim().toLowerCase();
    const [team, mailboxes, barred] = await Promise.all([
      teamOfOrg(ctx, orgId), ctx.runQuery(internal.emailAccounts.addressesOf, { orgId }),
      ctx.runQuery(api.suppressions.barredCopies, { addresses: on.map((p) => p.email) }),
    ]);
    return { email: { ...email, language: languageIn(email.text) }, problem, answer: { more: everyone.length - on.length, ...answerTo(on, {
      to: (a) => a === to, own: (a) => theirs.has(a) || (at.byThem && a === email.from.email.toLowerCase()), mine: (a) => at.mine.includes(a), team: (a) => mailboxes.includes(a) || isOurSide(team, a), barred: (a) => barred.some((b) => b.toLowerCase() === a),
    }) } };
  },
});
