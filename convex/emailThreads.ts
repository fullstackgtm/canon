/**
 * The emails between the caller and one person, as threads to read and go on with where they write to them
 * (docs/gmail-sending.md, "Your emails with someone"). They are fetched from the caller's own linked mailboxes each time and
 * given to the caller alone: Canon stores none of it, and says nothing of it in an error or a log.
 */
import { ConvexError, v } from "convex/values";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { action, internalQuery } from "./_generated/server";
import { rowsById } from "./associations";
import { teamOfOrg } from "./conversationActions";
import { agentClientOf, getCurrentUser } from "./lib";
import { isOurSide } from "./lib/calls/suggestions";
import { withDeadline } from "./lib/deadline";
import { adminFixOf, MailboxError, needsPerson } from "./lib/email/ownMailbox";
import { answerTo, languageIn, PEOPLE_READ } from "./lib/email/theirEmail";
import { threadsWith, type EmailThread } from "./lib/email/threads";
import { mailTransport } from "./lib/email/transport";
import { createUnipileClient } from "./lib/linkedin/unipile";
import { allValuesOf } from "./lib/objects/registry";
import { unipileEnv } from "./lib/providers/linkedin";
import { twinFetch } from "./lib/twins";
import { callerClient, requireCaller } from "./records";

const FETCH_MS = 20_000;
/** An own mailbox is searched folder by folder. */
const LOOK_MS = 40_000;
/** The latest emails of one mailbox that are looked at. */
const EMAILS_READ = 30;
/** Addresses of one person that are looked for. They go into a mailbox's search, so only plain ones do. */
const ADDRESSES_MAX = 5;
const PLAIN = /^[\w.+'-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/i;

export type ThreadToAnswer = Omit<EmailThread, "on"> & {
  accountId: Id<"emailAccounts">; address: string;
  /** Who else an answer goes to, as for a reply that waits (theirEmail.ts). */
  answer: ReturnType<typeof answerTo> & { more: number };
  /** The latest email of theirs in it, for a draft of the answer. */
  theirs: { text: string; at: number; language: ReturnType<typeof languageIn> } | null;
};
export type EmailThreads = { threads: ThreadToAnswer[]; /** Mailboxes that can't be read, and why, a sentence each. */ problems: string[] };

/** The caller's own linked mailboxes in this workspace. */
export const mailboxes = internalQuery({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user) return { mine: [], boxes: [] };
    const own = (await ctx.db.query("emailAccounts").withIndex("by_userId", (q) => q.eq("userId", user._id)).take(50)).filter((a) => a.orgId === user.orgId);
    return {
      mine: [user.email, ...own.map((a) => a.address)].map((a) => a.toLowerCase()),
      // The seeded stand-in has no mail to read, and one that stopped says so where it is written from.
      boxes: own.filter((a) => a.status === "ok" && !a.unipileAccountId.startsWith("local-")).map((a) => ({ id: a._id, ref: a.unipileAccountId, address: a.address })),
    };
  },
});

/** A person only: never an agent, and never in a "view as" preview. */
export const withPerson = action({
  args: { contactId: v.string() },
  handler: async (ctx, { contactId }): Promise<EmailThreads> => {
    if (await agentClientOf(ctx)) throw new ConvexError("Only the person whose mailbox it is can read these emails.");
    const caller = await requireCaller(ctx);
    const orgId = caller.orgId as Id<"organizations">;
    // Someone the caller can't see, or whose address their role hides, has none here.
    const [contact, { mine, boxes }] = await Promise.all([rowsById(callerClient(ctx, caller), orgId, "contact", [contactId]).then((rows) => rows.get(contactId)), ctx.runQuery(internal.emailThreads.mailboxes, {})]);
    const addresses = [...new Set(allValuesOf(contact?.values.email, contact?.values.additionalEmails).map((a) => a.trim().toLowerCase()))].filter((a) => PLAIN.test(a) && !mine.includes(a)).slice(0, ADDRESSES_MAX);
    if (!addresses.length || !boxes.length) return { threads: [], problems: [] };

    const theirs = new Set(addresses), to = String(contact!.values.email ?? "").trim().toLowerCase();
    const env = unipileEnv();
    const read = await Promise.all(boxes.map(async ({ id, ref, address }) => {
      try {
        const mailbox = mailTransport(ctx, ref, () => (env ? createUnipileClient({ ...env, fetchImpl: twinFetch, requestTimeoutMs: FETCH_MS }) : null));
        if (!mailbox) throw new Error("No mail service here");
        const mails = await withDeadline(LOOK_MS, () => mailbox.emailsWith(ref, addresses, EMAILS_READ));
        return { found: threadsWith(mails, address, theirs).map((thread) => ({ ...thread, accountId: id, address })), problem: null };
      } catch (cause) {
        // What a mail service answers may hold an email, so none of it is passed on.
        const why = cause instanceof MailboxError && adminFixOf(cause.problem) ? `Canon can’t read ${address}. ${cause.message}` : cause instanceof MailboxError && needsPerson(cause.problem) ? `${address} needs you to link it again before Canon can read it.` : `${address} didn’t answer, so your emails there aren’t shown.`;
        return { found: [], problem: why };
      }
    }));

    const found = read.flatMap((r) => r.found);
    const everyone = [...new Set(found.flatMap((t) => t.on.slice(0, PEOPLE_READ).map((p) => p.email.toLowerCase())))];
    const parts = Array.from({ length: Math.ceil(everyone.length / 50) }, (_, i) => everyone.slice(i * 50, (i + 1) * 50));
    if (!found.length) return { threads: [], problems: read.flatMap((r) => r.problem ?? []) };
    const [team, ours, barred] = await Promise.all([
      teamOfOrg(ctx, orgId), ctx.runQuery(internal.emailAccounts.addressesOf, { orgId }),
      Promise.all(parts.map((part) => ctx.runQuery(api.suppressions.barredCopies, { addresses: part }))).then((all) => all.flat()),
    ]);
    const threads = found.map(({ on, ...thread }): ThreadToAnswer => {
      const last = thread.emails.filter((e) => !e.mine && theirs.has(e.from.email.toLowerCase())).at(-1);
      return {
        ...thread, theirs: last?.text ? { text: last.text, at: last.at, language: languageIn(last.text) } : null,
        answer: { more: Math.max(0, on.length - PEOPLE_READ), ...answerTo(on.slice(0, PEOPLE_READ), {
          to: (a) => a === to, own: (a) => theirs.has(a), mine: (a) => mine.includes(a), team: (a) => ours.includes(a) || isOurSide(team, a), barred: (a) => barred.includes(a),
        }) },
      };
    });
    return { threads: threads.sort((a, b) => b.emails.at(-1)!.at - a.emails.at(-1)!.at), problems: read.flatMap((r) => r.problem ?? []) };
  },
});
