/**
 * The database side of an email written on a deal, or of files on one that isn't (convex/dealEmails.ts): who may write
 * there, and the files an email takes with it. A file goes with one email at most: `takeFiles` marks it used in the transaction that claims the send.
 */
import { ConvexError } from "convex/values";
import { internal } from "../../_generated/api";
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { contactNames, currentContact, dealOfStream } from "../../dealCommittee";
import { accessFor, dealVisible } from "../../permissions";
import { memberInOrg } from "../../lib";
import type { Access } from "../access";
import { FILE_BYTES_MAX, FILES_MAX, UNUSED_FILE_MS } from "./deal";

export type DealMail = { /** None for an email on no deal, whose files are its person's. */ dealId?: string; cc: string[]; files: Id<"emailFiles">[] };
type Member = { orgId: Id<"organizations">; userId: Id<"users"> };

/** The deal, when this member sees it. `caller` is the access they came with, which an agent's can narrow. */
export async function seenDeal(ctx: QueryCtx, who: Member, dealId: string, caller?: Access): Promise<Doc<"deals"> | null> {
  const user = await memberInOrg(ctx, who.userId, who.orgId);
  const deal = user && await dealOfStream(ctx, who.orgId, dealId);
  return deal && dealVisible(await accessFor(ctx, user), deal) && (!caller || dealVisible(caller, deal)) ? deal : null;
}

/** seenDeal for writing an email there: an archived deal takes none. */
export async function writableDeal(ctx: QueryCtx, who: Member, dealId: string, caller?: Access): Promise<Doc<"deals">> {
  const deal = await seenDeal(ctx, who, dealId, caller);
  if (!deal) throw new ConvexError("Deal not found");
  if (deal.archivedAt !== undefined) throw new ConvexError("This deal is archived. Restore it before you write from it.");
  return deal;
}

/** The member's own emails with files to a person, on no deal, that are going out or that their mailbox never confirmed. */
export async function openToPerson(ctx: QueryCtx, { orgId, userId }: Member, contactId: string): Promise<Doc<"emailSends">[]> {
  const open: Doc<"emailSends">[] = [];
  for (const id of await contactNames(ctx, orgId, contactId)) for (const state of ["sending", "unknown"] as const) {
    const sends = ctx.db.query("emailSends").withIndex("by_orgId_contactId_state", (q) => q.eq("orgId", orgId).eq("contactId", id).eq("state", state));
    for await (const s of sends) if (s.userId === userId && s.onDeal && !s.onDeal.dealId) open.push(s);
  }
  return open;
}

/** The email's own files, for this member to send: attached by them, on this deal or to this person, and not with another email. */
export async function readFiles(ctx: QueryCtx, who: Member, mail: DealMail & { contactId: string }): Promise<Doc<"emailFiles">[]> {
  const ids = [...new Set(mail.files)];
  if (ids.length > FILES_MAX) throw new ConvexError(`Attach at most ${FILES_MAX} files.`);
  // A file attached for someone merged since is about who they are now.
  const person = async (id: string) => await currentContact(ctx, who.orgId, id) ?? id;
  const files = await Promise.all(ids.map(async (id) => {
    const file = await ctx.db.get(id);
    if (!file || file.orgId !== who.orgId || file.userId !== who.userId || file.dealId !== mail.dealId || (!mail.dealId && (!file.contactId || await person(file.contactId) !== await person(mail.contactId)))) throw new ConvexError("An attached file is no longer here. Attach it again.");
    if (file.usedAt !== undefined) throw new ConvexError(`${file.name} already went with another email. Attach it again to send it once more.`);
    return file;
  }));
  if (files.reduce((sum, f) => sum + f.bytes, 0) > FILE_BYTES_MAX) throw new ConvexError(`Files on an email can be ${FILE_BYTES_MAX / 1048576} MB together.`);
  return files;
}

/** readFiles, and from now on they belong to this email, and to the person it goes to: they stay theirs when a merge is undone. */
export async function takeFiles(ctx: MutationCtx, who: Member, mail: DealMail & { contactId: string }): Promise<Doc<"emailFiles">[]> {
  const files = await readFiles(ctx, who, mail);
  for (const file of files) await ctx.db.patch(file._id, { usedAt: Date.now(), ...(mail.dealId ? {} : { contactId: mail.contactId }) });
  return files;
}

/** The email didn't go: its files can go with the next try, or are deleted a day from now. */
export async function giveBackFiles(ctx: MutationCtx, files: readonly Id<"emailFiles">[]): Promise<void> {
  for (const id of files) {
    if (!(await ctx.db.get(id))) continue;
    await ctx.db.patch(id, { usedAt: undefined, at: Date.now() });
    await ctx.scheduler.runAfter(UNUSED_FILE_MS, internal.dealEmails.dropUnused, { fileId: id });
  }
}

/** Delete a file and its stored bytes. */
export async function deleteFile(ctx: MutationCtx, id: Id<"emailFiles">): Promise<void> {
  const file = await ctx.db.get(id);
  if (!file) return;
  await ctx.storage.delete(file.storageId);
  await ctx.db.delete(file._id);
}

/** What the person's timeline keeps of the deal an email was written on, and of its files. */
export async function dealPart(ctx: QueryCtx, mail: DealMail | undefined) {
  if (!mail) return {};
  const files = (await Promise.all([...new Set(mail.files)].map((id) => ctx.db.get(id)))).flatMap((f) => (f ? [{ id: f._id, name: f.name, bytes: f.bytes }] : []));
  return { ...(mail.dealId ? { dealId: mail.dealId } : {}), ...(mail.cc.length ? { cc: mail.cc } : {}), ...(files.length ? { files } : {}) };
}
