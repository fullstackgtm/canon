/**
 * Addresses an email could not be delivered to (docs/gmail-sending.md, "An address that fails"). The mark is a `bounce`
 * suppression on the address, not on the person, so every way of sending from Canon already refuses it
 * (lib/suppressions/store.ts), and a changed address is free of it. This file sets the mark from a mailbox's bounce
 * notice or from a person who says their email came back, takes it off when a person says the address works, and
 * answers what is left to do about the person. The contact's `emailStatus` says the same thing to lists and filters.
 */
import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { action, internalMutation, internalQuery, type ActionCtx, type MutationCtx, type QueryCtx } from "./_generated/server";
import { peopleOfCompany, rowsById } from "./associations";
import { agentClientOf } from "./lib";
import { mayWriteField, requireRowAccess, type Access } from "./lib/access";
import { tellBuyerEvents } from "./lib/buyerEvents";
import { contactRules } from "./lib/contactRules";
import { emailReceivedKey } from "./lib/conversations/intake";
import { addressFailed, setSuppression, suppressionRow } from "./lib/suppressions/store";
import { normalizeSuppression } from "./lib/suppressions/domain";
import { notDelivered, sentEmail } from "./lib/unanswered";
import { appendObservations } from "./observations";
import { callerClient, clientFor, editRecord, lookupPreflight, requireCaller } from "./records";
import { ownRow } from "./unanswered";

/** How long after a send its bounce is still taken as one: mail systems give up within five days. */
const BOUNCE_WINDOW_MS = 7 * 86_400_000;
/** A mail server's clock can date its notice a little before the email. */
const CLOCK_SLACK_MS = 600_000;
/** Sends read to find the one that bounced: a mailbox sends at most 100 a day. */
const SENDS_READ = 700;
/** Colleagues whose addresses and numbers are checked, and how many are named. */
const PEOPLE_READ = 100;
const PEOPLE_NAMED = 5;

const lower = (email: string) => email.trim().toLowerCase();

export const failed = internalQuery({
  args: { orgId: v.id("organizations"), email: v.string() },
  handler: (ctx, { orgId, email }) => addressFailed(ctx, orgId, email),
});

/** Mark an address dead on a mailbox's word. False when it is no address, or a person said since `at` that it works. */
async function markFailed(ctx: MutationCtx, orgId: Id<"organizations">, address: string, at: number, status: string | null): Promise<boolean> {
  const value = normalizeSuppression("email", address);
  if (!value) return false;
  const row = await suppressionRow(ctx, orgId, "email", value, "bounce");
  if ((row?.liftedAt ?? 0) >= at) return false;
  // The same notice again, or another one: it is marked already.
  if (row?.state === "active") return true;
  await setSuppression(ctx, { orgId, kind: "email", value, source: "bounce", state: "active", actor: { kind: "bounce", at }, reason: `An email was not delivered${status ? ` (${status})` : ""}` });
  return true;
}

/**
 * A mailbox received a notice that `address` is dead. Anyone can write such a notice, so it counts only where the
 * mailbox's owner wrote to that address in the last days: from Canon, or as the latest email to one of `contactIds`.
 */
export const fromNotice = internalMutation({
  args: { orgId: v.id("organizations"), userId: v.id("users"), accountId: v.id("emailAccounts"), address: v.string(), status: v.union(v.string(), v.null()), at: v.number(), contactIds: v.array(v.string()) },
  handler: async (ctx, { orgId, userId, accountId, status, contactIds, ...a }): Promise<boolean> => {
    const address = lower(a.address);
    const at = Math.min(a.at, Date.now());
    let wrote = false, read = 0;
    for await (const send of ctx.db.query("emailSends").withIndex("by_accountId_and_at", (q) => q.eq("accountId", accountId).gte("at", at - BOUNCE_WINDOW_MS).lte("at", at + CLOCK_SLACK_MS)).order("desc")) {
      wrote = send.state !== "failed" && [send.to, ...(send.cc ?? [])].some((to) => lower(to) === address);
      if (wrote || ++read >= SENDS_READ) break;
    }
    for (const contactId of wrote ? [] : contactIds) {
      const row = await ctx.db.query("unansweredEmails").withIndex("by_orgId_and_userId_and_contactId", (q) => q.eq("orgId", orgId).eq("userId", userId).eq("contactId", contactId)).first();
      const email = row && row.at >= at - BOUNCE_WINDOW_MS && row.at <= at + CLOCK_SLACK_MS ? await sentEmail(ctx, row) : null;
      wrote ||= email !== null && lower(email.to) === address;
    }
    return wrote && markFailed(ctx, orgId, address, at, status);
  },
});

/** Mark a dead address a mailbox was told of, for everyone in the workspace, and say so on whoever has it. */
export async function addressBounced(ctx: ActionCtx, inbox: { orgId: Id<"organizations">; userId: Id<"users">; access: Access; accountId: Id<"emailAccounts"> }, a: { address: string; status: string | null; at: number; contactIds: string[] }): Promise<void> {
  if (!await ctx.runMutation(internal.failedEmails.fromNotice, { orgId: inbox.orgId, userId: inbox.userId, accountId: inbox.accountId, ...a })) return;
  for (const id of a.contactIds) await sayOnPerson(ctx, inbox, id, a.address, "invalid", `An email to ${a.address} was not delivered${a.status ? ` (${a.status})` : ""}`);
}

/**
 * The verdict on a contact's emailStatus, where lists and filters read it, while they still have that address: `who`'s
 * own edit, so within what they may edit. The mark is what stops a send, so a status that isn't saved is logged and stops
 * nothing.
 */
async function sayOnPerson(ctx: ActionCtx, who: { orgId: string; userId: string; access: Access }, contactId: string, address: string, emailStatus: "invalid" | "not_checked", evidence: string): Promise<void> {
  try {
    const contact = await clientFor(ctx).getContact(who.orgId, contactId);
    if (!contact?.email || lower(contact.email) !== lower(address)) return;
    // The register can trail the mark being set, so only a second notice is skipped, never the mark coming off.
    if (emailStatus === "invalid" && contact.emailStatus === "invalid") return;
    await editRecord(ctx, who, { object: "contact", id: contactId, patch: { emailStatus }, idempotencyKey: `email-${emailStatus}:${contactId}:${Date.now()}`, expect: { email: contact.email }, evidence }, "edit");
  } catch (cause) {
    console.warn(`The email status of ${contactId} was not saved: ${cause instanceof Error ? cause.message.slice(0, 200) : "unknown error"}`);
  }
}

/** One of the caller's own emails. `sentAt` says which they mean, since the row moves on to the next one they send. */
const ownEmail = { id: v.id("unansweredEmails"), sentAt: v.number() };

/** Whether the caller may say what a contact's address is, and whether it works. */
function maySay(access: Access, contact: Parameters<typeof requireRowAccess>[3]): boolean {
  if (access.readOnly || access.preview || !["email", "emailStatus"].every((field) => mayWriteField(access, "contact", field))) return false;
  try { requireRowAccess(access, "contact", "edit", contact); } catch { return false; }
  return true;
}

/** The address a contact has now, for a caller who says whether it works. */
async function toSay(ctx: ActionCtx, caller: Awaited<ReturnType<typeof requireCaller>>, contactId: string): Promise<string> {
  const contact = await callerClient(ctx, caller).getContact(caller.orgId, contactId);
  if (!contact) throw new ConvexError("Contact not found");
  if (!maySay(caller.access, contact)) throw new ConvexError("Your role can't change this person's email address.");
  const address = await emailNow(ctx, contact);
  if (!address) throw new ConvexError("This person has no email address.");
  return address;
}

/**
 * The caller's own email came back, which Canon did not see: one from their own mail program, say. Its address is marked
 * as a bounce notice would, for the whole workspace, so only while it is the address of someone the caller may edit.
 */
export const cameBack = action({
  args: ownEmail,
  handler: async (ctx, args): Promise<{ address: string }> => {
    const caller = await requireCaller(ctx);
    const { contactId, address } = await ctx.runQuery(internal.failedEmails.sentTo, args);
    if (lower(await toSay(ctx, caller, contactId)) !== address) throw new ConvexError("They have another address now, so nothing was marked. Reload the page to write to it.");
    await ctx.runMutation(internal.failedEmails.reportBack, args);
    await sayOnPerson(ctx, caller, contactId, address, "invalid", `An email to ${address} came back undelivered`);
    return { address };
  },
});

async function sentByCaller(ctx: QueryCtx, { id, sentAt }: { id: Id<"unansweredEmails">; sentAt: number }) {
  const row = await ownRow(ctx, id);
  if (row.at !== sentAt) throw new ConvexError("You have written to them again since. Reload the page to see that email.");
  const email = await sentEmail(ctx, row);
  const address = email && normalizeSuppression("email", email.to);
  if (!email || !address) throw new ConvexError("Canon doesn't know which address that email went to. Change it in Details if it doesn't work.");
  return { row, address, contactId: email.contactId, subject: email.subject };
}

export const sentTo = internalQuery({
  args: ownEmail,
  handler: async (ctx, args): Promise<{ contactId: string; address: string }> => {
    const { contactId, address } = await sentByCaller(ctx, args);
    return { contactId, address };
  },
});

export const reportBack = internalMutation({
  args: ownEmail,
  handler: async (ctx, args): Promise<void> => {
    const { row, address, contactId, subject } = await sentByCaller(ctx, args);
    const { orgId, userId } = row;
    await setSuppression(ctx, { orgId, kind: "email", value: address, source: "bounce", state: "active", actor: userId, reason: "Reported as not delivered" });
    await notDelivered(ctx, orgId, userId, row.contactId);
    await tellBuyerEvents(ctx, orgId, contactId, [{ kind: "bounce", ref: `came-back:${row.key}`, at: Date.now() }]);
    await appendObservations(ctx, orgId, { object: "contact", contactId }, { kind: "user", ref: userId }, [{
      observedAt: Date.now(), body: { type: "email", key: emailReceivedKey(`came-back:${row.key}`), event: { kind: "received", userId, from: address, to: "", subject, body: "", reply: "bounce", hardBounce: true, bounced: address } },
    }]);
  },
});

/** A person says a contact's address works after all: Canon may write to it again. An agent asks its person to. */
export const works = action({
  /** `address`: the one they were shown, since another may be on the record by now. */
  args: { contactId: v.string(), address: v.string() },
  handler: async (ctx, { contactId, address: shown }): Promise<{ address: string }> => {
    if (await agentClientOf(ctx)) throw new ConvexError("Only a person can say that an address works after an email to it failed. Ask them to do it on this person's page.");
    const caller = await requireCaller(ctx);
    const address = await toSay(ctx, caller, contactId);
    if (lower(address) !== lower(shown)) throw new ConvexError("They have another address now, so nothing was changed. Reload the page to see it.");
    const orgId = caller.orgId as Id<"organizations">;
    if (!await ctx.runQuery(internal.failedEmails.failed, { orgId, email: address })) return { address };
    await ctx.runMutation(internal.failedEmails.clear, { orgId, userId: caller.userId as Id<"users">, address });
    await sayOnPerson(ctx, caller, contactId, address, "not_checked", `${address} works, says the person who changed this`);
    return { address };
  },
});

export const clear = internalMutation({
  args: { orgId: v.id("organizations"), userId: v.id("users"), address: v.string() },
  handler: async (ctx, { orgId, userId, address }): Promise<void> => {
    await setSuppression(ctx, { orgId, kind: "email", value: address, source: "bounce", state: "lifted", actor: userId, reason: "Marked as working" });
  },
});

/** The address the ledger holds for them now: the register's row can trail an edit. */
async function emailNow(ctx: ActionCtx, contact: { id: string; stream?: string; email?: string }): Promise<string | null> {
  const live = await lookupPreflight(ctx, contact, ["email"]);
  return (live.resolved.includes("email") ? live.values.email : contact.email)?.trim() || null;
}

export type FailedAddress = {
  /** The address the person still has, which an email failed at. */
  address: string;
  /** Whether the caller may give them another one, by a lookup or by hand. */
  mayFix: boolean;
  /** Other addresses on their record that nothing failed at. */
  others: string[];
  /** A number the caller may call. */
  phone: string | null;
  company: { id: string; name: string } | null;
  /** Others at that company the caller may write to or call, those with an address first, and how many more there are. */
  people: Array<{ id: string; name: string; title: string | null; by: Array<"email" | "phone"> }>;
  more: number;
};

const texts = (value: unknown): string[] => (Array.isArray(value) ? value : [value]).flatMap((v) => (typeof v === "string" && v.trim() ? [v.trim()] : []));

/** What is left when the address a person has is one an email failed at: null while it is not. Only what the caller may see and use. */
export const instead = action({
  args: { contactId: v.string() },
  handler: async (ctx, { contactId }): Promise<FailedAddress | null> => {
    const caller = await requireCaller(ctx, { read: true });
    const orgId = caller.orgId as Id<"organizations">;
    const client = callerClient(ctx, caller);
    const contact = await client.getContact(orgId, contactId);
    if (!contact) throw new ConvexError("Contact not found");
    const mayFix = maySay(caller.access, contact);
    const address = mayFix ? await emailNow(ctx, contact) : contact.email?.trim() || null;
    if (!address || !await ctx.runQuery(internal.failedEmails.failed, { orgId, email: address })) return null;

    const [row, company, colleagues] = await Promise.all([
      rowsById(client, orgId, "contact", [contactId]).then((rows) => rows.get(contactId)),
      contact.accountId ? rowsById(client, orgId, "account", [contact.accountId]).then((rows) => rows.get(contact.accountId!) ?? null) : null,
      contact.accountId ? peopleOfCompany(ctx, client, orgId, contact.accountId) : [],
    ]);
    const spare = texts(row?.values.additionalEmails).filter((email) => lower(email) !== lower(address));
    const reachable = colleagues.filter((p) => p.id !== contactId && (p.email || p.phone))
      .sort((a, b) => Number(Boolean(b.email)) - Number(Boolean(a.email))).slice(0, PEOPLE_READ);
    const [emails, phones] = await Promise.all([
      contactRules(ctx, orgId, "email", [...spare, ...reachable.map((p) => p.email)], [...spare.map(() => contactId), ...reachable.map((p) => p.id)]),
      contactRules(ctx, orgId, "phone", [contact.phone ?? null, ...reachable.map((p) => p.phone)], [contactId, ...reachable.map((p) => p.id)]),
    ]);
    const people = reachable.flatMap((p, i) => {
      const by = [...(p.email && emails[spare.length + i] === "open" ? ["email" as const] : []), ...(p.phone && phones[i + 1] === "open" ? ["phone" as const] : [])];
      return by.length ? [{ id: p.id, name: p.name, title: p.title, by }] : [];
    });
    return {
      address, mayFix, others: spare.filter((_, i) => emails[i] === "open"), phone: contact.phone && phones[0] === "open" ? contact.phone : null,
      company: company ? { id: company.id, name: company.title || company.id } : null, people: people.slice(0, PEOPLE_NAMED), more: Math.max(0, people.length - PEOPLE_NAMED),
    };
  },
});
