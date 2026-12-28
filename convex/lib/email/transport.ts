/**
 * The one place that decides how mail reaches a linked mailbox: Unipile's API, or for a person's own SMTP and IMAP or
 * Google's or Microsoft's own interface (lib/email/ownMailbox.ts). Both take the same calls and fail with a UnipileError, so sending, drafts and reading
 * past mail (emailActions, conversationActions) are written once.
 */
import type { ActionCtx } from "../../_generated/server";
import { internal } from "../../_generated/api";
import type { Id } from "../../_generated/dataModel";
import type { UnipileClient } from "../linkedin/unipile";
import { isOwnMailbox, MailboxError, type MailProblem } from "./ownMailbox";

export type MailTransport = Pick<UnipileClient, "sendEmail" | "createDraft" | "listEmails" | "emailsById" | "emailsWith">;

/** What a mailbox's Node action answers: a failure as data, since an error's class doesn't cross runtimes. */
export type Answered<T> = { ok: true; value: T } | { ok: false; problem: MailProblem; host: string };

/** `lost` is what a Node action that died without answering means: a send may have gone. */
async function answer<T>(run: Promise<Answered<T>>, lost: MailProblem): Promise<T> {
  const out = await run.catch(() => ({ ok: false as const, problem: lost, host: "your mail server" }));
  if (!out.ok) throw new MailboxError(out.problem, out.host);
  return out.value;
}

/** Copies and files as a Node action takes them: a file by where it is stored, since an action's arguments are small. */
const extras = ({ cc = [], files = [], calendar }: Pick<Parameters<MailTransport["sendEmail"]>[1], "cc" | "files" | "calendar">) => ({
  cc: [...cc], files: files.map(({ name, storageId }) => ({ name, storageId: storageId as Id<"_storage"> })), ...(calendar ? { calendar } : {}),
});

const own = (ctx: ActionCtx): MailTransport => ({
  sendEmail: (accountId, { idempotencyKey, replyTo, cc, files, calendar, ...email }) =>
    answer(ctx.runAction(internal.ownMailboxActions.send, { accountId, key: idempotencyKey, replyTo: replyTo ?? null, ...extras({ cc, files, calendar }), ...email }), "unconfirmed"),
  createDraft: (accountId, { replyTo, cc, files, ...email }) =>
    answer(ctx.runAction(internal.ownMailboxActions.draft, { accountId, replyTo: replyTo ?? null, ...extras({ cc, files }), ...email }), "unreachable"),
  listEmails: (accountId, page) => answer(ctx.runAction(internal.ownMailboxActions.past, { accountId, ...page }), "unreachable"),
  emailsWith: (accountId, addresses, limit) => answer(ctx.runAction(internal.ownMailboxActions.withPerson, { accountId, addresses: [...addresses], limit }), "unreachable"),
  emailsById: (accountId, messageId, from) => answer(ctx.runAction(internal.ownMailboxActions.byId, { accountId, messageId, ...(from ? { from } : {}) }), "unreachable"),
});

export const mailTransport = <T extends MailTransport | null>(ctx: ActionCtx, accountId: string, unipile: () => T): MailTransport | T =>
  (isOwnMailbox(accountId) ? own(ctx) : unipile());
