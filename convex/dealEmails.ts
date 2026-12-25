/**
 * Emails a person writes on a deal (docs/gmail-sending.md, "From a deal"): the PDFs that go with them, what was sent
 * and what came of it, and the ones the mailbox never confirmed. Sending itself is emailActions.sendToContact, and
 * recording one sent elsewhere is unanswered.recordSent; both take the deal, the people in copy and the files.
 */
import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { action, internalMutation, internalQuery, mutation, query, type QueryCtx } from "./_generated/server";
import { currentContact } from "./dealCommittee";
import { endSend } from "./emailAccounts";
import { getCurrentUser, requireUser } from "./lib";
import { fileNameOf, pdfProblem, UNUSED_FILE_MS, UNUSED_FILES_MAX } from "./lib/email/deal";
import { unsigned } from "./lib/email/compose";
import { deleteFile, seenDeal, writableDeal } from "./lib/email/dealMail";
import { signedModuleFileUrl } from "./lib/modules/fileSecurity";
import { admitThenRead } from "./lib/scopedRecordClient";
import type { LoggedObservation } from "./lib/signals/observations";
import { silenceOf } from "./lib/unanswered";
import { accessFor, sightJudge } from "./permissions";
import { callerClient, requireCaller } from "./records";

/** Emails a deal's page reads, newest first, and how many of the newest say what came of them. */
const EMAILS_READ = 50;
const ANSWERS_READ = 10;

export type AttachedFile = { id: Id<"emailFiles">; name: string; bytes: number };
/** The caller's own email here that the mailbox never confirmed: only they can say whether it went. */
export type UnconfirmedEmail = { sendId: Id<"emailSends">; contactId: string; to: string; subject: string; at: number; cc: string[]; files: string[]; /** It carries a meeting's invitation, which is sent again from the meeting. */ invitation: boolean };
export type DealEmails = {
  log: LoggedObservation[];
  /** What came of the newest ones, by their key. `unread`: Canon has not read all mail that could answer it. */
  answers: Record<string, "answered" | "failed" | "waiting" | "unread">;
};
const NONE: DealEmails = { log: [], answers: {} };

/** A deal's emails as `user` may see them: they see the deal, and the person each one went to. */
async function forDealAs(ctx: QueryCtx, user: Doc<"users">, dealId: string, admitted: ReadonlySet<string>) {
  const { orgId } = user;
  if (!(await seenDeal(ctx, { orgId, userId: user._id }, dealId))) return { pending: [], value: NONE };
  const judge = sightJudge(ctx, [await accessFor(ctx, user)], admitted);
  const value: DealEmails = { log: [], answers: {} };
  const rows = await ctx.db.query("observations").withIndex("by_orgId_eventDealId_observedAt", (q) => q.eq("orgId", orgId).eq("body.event.dealId", dealId)).order("desc").take(EMAILS_READ);
  for (const o of rows) {
    if (o.body.type !== "email" || o.body.event.kind !== "sent" || o.subject.object !== "contact") continue;
    const { contactId } = o.subject;
    // Mail to a person merged since is about who they are now.
    if (!judge.record("contact", await currentContact(ctx, orgId, contactId) ?? contactId)) continue;
    const { event, key } = o.body;
    value.log.push({ seq: o.seq, observedAt: o.observedAt, body: o.body, ...(o.occurredAt === undefined ? {} : { occurredAt: o.occurredAt }) });
    if (value.log.length > ANSWERS_READ) continue;
    const { silence, unread } = await silenceOf(ctx, { orgId, userId: event.userId, contactId, key, at: o.occurredAt ?? o.observedAt, subject: event.subject });
    value.answers[key] = silence.answered ? "answered" : silence.failed ? "failed" : unread ? "unread" : "waiting";
  }
  return { pending: judge.pending, value };
}

/** The emails sent on a deal, by its stream. Null for a role that sees only some people: the page asks forDealScoped (CP14). */
export const forDeal = query({
  args: { dealId: v.string() },
  handler: async (ctx, { dealId }): Promise<DealEmails | null> => {
    const user = await getCurrentUser(ctx);
    if (!user) return null;
    const read = await forDealAs(ctx, user, dealId, new Set());
    return read.pending.length ? null : read.value;
  },
});

export const forDealFor = internalQuery({
  args: { dealId: v.string(), admitted: v.array(v.string()) },
  handler: async (ctx, args) => {
    const user = await getCurrentUser(ctx);
    return user ? forDealAs(ctx, user, args.dealId, new Set(args.admitted)) : { pending: [], value: NONE };
  },
});

/** forDeal for a role that sees only some people: each is admitted through the caller's scoped client. */
export const forDealScoped = action({
  args: { dealId: v.string() },
  handler: async (ctx, args): Promise<DealEmails> => {
    const caller = await requireCaller(ctx, { read: true });
    return admitThenRead<DealEmails>(callerClient(ctx, caller), caller.orgId, (admitted) => ctx.runQuery(internal.dealEmails.forDealFor, { ...args, admitted }));
  },
});

/** The caller's own emails on a deal that their mailbox never confirmed. */
export const unconfirmed = query({
  args: { dealId: v.string() },
  handler: async (ctx, { dealId }): Promise<UnconfirmedEmail[]> => {
    const user = await getCurrentUser(ctx);
    if (!user || !(await seenDeal(ctx, { orgId: user.orgId, userId: user._id }, dealId))) return [];
    const unknown = await ctx.db.query("emailSends").withIndex("by_orgId_onDeal_dealId_state", (q) => q.eq("orgId", user.orgId).eq("onDeal.dealId", dealId).eq("state", "unknown")).take(EMAILS_READ);
    return Promise.all(unknown.flatMap(({ onDeal, ...s }) => (s.userId === user._id && onDeal ? [{ s, onDeal }] : [])).map(async ({ s, onDeal }) => {
      const files = await Promise.all(onDeal.files.map((id) => ctx.db.get(id)));
      return { sendId: s._id, contactId: s.contactId, to: s.to, subject: s.subject, at: s.at, cc: s.cc ?? [], files: files.flatMap((f) => (f ? [f.name] : [])), invitation: Boolean(s.invitation) };
    }));
  },
});

/** Keep a PDF to send on this deal. The bytes decide what it is, and it is only ever served back as a download. */
export const attach = action({
  args: { dealId: v.string(), name: v.string(), bytes: v.bytes() },
  handler: async (ctx, args): Promise<AttachedFile> => {
    const caller = await requireCaller(ctx);
    const problem = pdfProblem(new Uint8Array(args.bytes), args.name);
    if (problem) throw new ConvexError(problem);
    const file = { orgId: caller.orgId as Id<"organizations">, userId: caller.userId as Id<"users">, dealId: args.dealId, name: fileNameOf(args.name), bytes: args.bytes.byteLength, access: caller.access };
    // Refused before the bytes are stored, and again in the transaction that names them.
    await ctx.runQuery(internal.dealEmails.mayAttach, { orgId: file.orgId, userId: file.userId, dealId: file.dealId, access: file.access });
    const storageId = await ctx.storage.store(new Blob([args.bytes], { type: "application/octet-stream" }));
    try {
      return await ctx.runMutation(internal.dealEmails.keepFile, { ...file, storageId });
    } catch (cause) {
      await ctx.storage.delete(storageId);
      throw cause;
    }
  },
});

const unusedOf = (ctx: QueryCtx, orgId: Id<"organizations">, userId: Id<"users">) => ctx.db.query("emailFiles")
  .withIndex("by_orgId_and_userId_and_usedAt", (q) => q.eq("orgId", orgId).eq("userId", userId).eq("usedAt", undefined)).take(UNUSED_FILES_MAX);

const expired = (file: Doc<"emailFiles">) => file.at <= Date.now() - UNUSED_FILE_MS;

async function refuseAttach(ctx: QueryCtx, a: { orgId: Id<"organizations">; userId: Id<"users">; dealId: string; access?: unknown }) {
  await writableDeal(ctx, a, a.dealId, a.access as Parameters<typeof writableDeal>[3]);
  const unused = await unusedOf(ctx, a.orgId, a.userId);
  if (unused.filter((f) => !expired(f)).length >= UNUSED_FILES_MAX) throw new ConvexError(`You have ${UNUSED_FILES_MAX} files attached to emails you haven't sent. Remove one first; an unsent file is deleted after a day.`);
}

const attachArgs = { orgId: v.id("organizations"), userId: v.id("users"), dealId: v.string(), access: v.optional(v.any()) };
export const mayAttach = internalQuery({
  args: attachArgs,
  handler: async (ctx, args): Promise<null> => { await refuseAttach(ctx, args); return null; },
});

export const keepFile = internalMutation({
  args: { ...attachArgs, storageId: v.id("_storage"), name: v.string(), bytes: v.number() },
  handler: async (ctx, { access, ...file }): Promise<AttachedFile> => {
    await refuseAttach(ctx, { ...file, access });
    // One a workspace import brought in has no job of its own to delete it.
    for (const old of await unusedOf(ctx, file.orgId, file.userId)) if (expired(old)) await deleteFile(ctx, old._id);
    const id = await ctx.db.insert("emailFiles", { ...file, at: Date.now() });
    await ctx.scheduler.runAfter(UNUSED_FILE_MS, internal.dealEmails.dropUnused, { fileId: id });
    return { id, name: file.name, bytes: file.bytes };
  },
});

/** A file no email took goes a day after it was attached or last given back. */
export const dropUnused = internalMutation({
  args: { fileId: v.id("emailFiles") },
  handler: async (ctx, { fileId }): Promise<null> => {
    const file = await ctx.db.get(fileId);
    if (file && file.usedAt === undefined && expired(file)) await deleteFile(ctx, fileId);
    return null;
  },
});

/** Take a file off an email that hasn't been sent. */
export const detach = mutation({
  args: { fileId: v.id("emailFiles") },
  handler: async (ctx, { fileId }): Promise<null> => {
    const user = await requireUser(ctx);
    const file = await ctx.db.get(fileId);
    if (file && file.orgId === user.orgId && file.userId === user._id && file.usedAt === undefined) await deleteFile(ctx, fileId);
    return null;
  },
});

/** A file's stored bytes and name, when this member sees its deal. One not sent yet is its uploader's alone. */
export const fileFor = internalQuery({
  args: { orgId: v.id("organizations"), userId: v.id("users"), fileId: v.id("emailFiles"), access: v.optional(v.any()) },
  handler: async (ctx, args): Promise<{ storageId: Id<"_storage">; name: string } | null> => {
    const file = await ctx.db.get(args.fileId);
    if (!file || file.orgId !== args.orgId || (file.usedAt === undefined && file.userId !== args.userId)) return null;
    return await seenDeal(ctx, args, file.dealId, args.access as Parameters<typeof seenDeal>[3]) ? { storageId: file.storageId, name: file.name } : null;
  },
});

/** A link to download a file sent on a deal, good for 15 minutes, for whoever sees that deal. */
export const openFile = action({
  args: { fileId: v.id("emailFiles") },
  handler: async (ctx, args): Promise<{ url: string }> => {
    const caller = await requireCaller(ctx, { read: true });
    const file = await ctx.runQuery(internal.dealEmails.fileFor, { orgId: caller.orgId as Id<"organizations">, userId: caller.userId as Id<"users">, fileId: args.fileId, access: caller.access });
    if (!file) throw new ConvexError("This file is gone, or it went with a deal you can't see.");
    const url = await signedModuleFileUrl(file.storageId, file.name);
    if (!url) throw new ConvexError("This install can't open files yet: TOKEN_ENCRYPTION_KEY isn't set.");
    return { url };
  },
});

/**
 * The caller looked in their Sent folder for an email the mailbox never confirmed. One that went goes on the timeline
 * as it was sent. One that didn't gives its files back, and may be sent again.
 */
export const settle = mutation({
  args: { sendId: v.id("emailSends"), went: v.boolean() },
  handler: async (ctx, { sendId, went }): Promise<{ draft: { contactId: string; subject: string; body: string; cc: string[]; files: AttachedFile[] } | null; went: boolean }> => {
    const user = await requireUser(ctx);
    const send = await ctx.db.get(sendId);
    if (!send || send.orgId !== user.orgId || send.userId !== user._id || !(send.onDeal || send.invitation)) throw new ConvexError("That email isn't yours to answer for.");
    const { onDeal, invitation } = send;
    if (send.state !== "unknown") return { draft: null, went: send.state === "sent" };
    if (await endSend(ctx, send, { is: went ? "went" : "denied", error: "The sender said it didn't go out.", body: onDeal?.body ?? invitation?.body ?? "" })) return { draft: null, went: true };
    // An invitation is made again from its meeting.
    if (invitation || !onDeal) return { draft: null, went: false };
    const files = (await Promise.all(onDeal.files.map((id) => ctx.db.get(id)))).flatMap((f) => (f ? [{ id: f._id, name: f.name, bytes: f.bytes }] : []));
    // The box puts the signature under it again.
    const body = unsigned(onDeal.body, (await ctx.db.get(send.accountId))?.signature ?? null);
    return { draft: { contactId: send.contactId, subject: send.subject, body, cc: send.cc ?? [], files }, went: false };
  },
});

