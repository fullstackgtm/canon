/**
 * Someone not in Canon who wrote to the caller's linked inbox first (docs/gmail-sending.md, "Someone who writes first"):
 * on Home once each, until the caller adds them, answers from the mailbox itself, or says they are no buyer. The notice
 * is the record. It holds who wrote and the subject, never the text, and nobody is added before the caller asks for it.
 * Added, their email waits as any buyer's reply does (buyerReplies.ts), so it is answered in its own thread.
 */
import { ConvexError, v } from "convex/values";
import { api, internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { action, internalMutation, internalQuery, mutation, query, type ActionCtx, type QueryCtx } from "./_generated/server";
import { addPersonAs, idOfEmail } from "./addPerson";
import { registerRows } from "./addRecords";
import { peopleByEmail, rowsById, settleAfterCommit } from "./associations";
import { namedAt } from "./colleagues";
import { getCurrentUser, requireUser } from "./lib";
import { canSeeRecord, hiddenFields, may, mayAddWriter, mayWriteField } from "./lib/access";
import { firstEmailsFrom } from "./lib/buyerReplies";
import { can } from "./lib/capabilities";
import { contactRules } from "./lib/contactRules";
import { colleagueName } from "./lib/email/colleagues";
import { noticeRecipient, writeNotice } from "./lib/notifications";
import { allValuesOf } from "./lib/objects/registry";
import { companySite } from "./lib/objects/companySite";
import { domainOfEmail } from "./lib/objects/leadConversion";
import type { RegisterListRow } from "./lib/objects/listSpec";
import { nameFromDomain } from "./lib/peopleSources";
import type { RecordClient } from "./lib/recordClient";
import { holdAddress, stoppedSince } from "./lib/suppressions/store";
import { readAs, readerOf, requireWriteAccess } from "./permissions";
import { callerClient, clientFor, editRecord, requireCaller, type ActionCaller } from "./records";

/** Notices read of those that read like a buyer's, and of the others. */
const LIKELY_READ = 60, OTHERS_READ = 60;
/** People listed at once, of either. */
const PEOPLE_MAX = 20;
/** The ones Canon can't tell are listed this long. Whoever reads like a buyer stays until they are dealt with. */
const OTHERS_MS = 14 * 86_400_000;
/** Emails kept waiting from one person. */
const FROM_MAX = 5;
const GONE = "This was dealt with already. Reload to see what is left.";

/**
 * Whether this first email still waits. Its notice says what its reader did about it. What its writer did since is on
 * record elsewhere, and may be heard of before the email itself, so it is asked for each time and never copied here.
 */
export const waits = async (ctx: QueryCtx, { orgId, firstEmail: m }: Pick<Doc<"notifications">, "orgId" | "firstEmail">): Promise<boolean> =>
  m?.state === "waiting" && !await stoppedSince(ctx, orgId, m.from, m.receivedAt);

/** Who is in Canon under these addresses, as the caller sees them. `hidden`: on people the caller can't see, so they are not the caller's to read, name or add. */
export async function writersInCanon(ctx: ActionCtx, caller: Awaited<ReturnType<typeof requireCaller>>, addresses: readonly string[]): Promise<{ seen: Map<string, RegisterListRow[]>; hidden: Set<string> }> {
  const reads = !hiddenFields(caller.access, "contact").includes("email");
  const [seen, all] = await Promise.all([reads ? peopleByEmail(callerClient(ctx, caller), caller.orgId, addresses) : new Map<string, RegisterListRow[]>(), peopleByEmail(clientFor(ctx), caller.orgId, addresses)]);
  return { seen, hidden: new Set(addresses.filter((a) => all.has(a) && !seen.has(a))) };
}

export type FirstEmail = {
  /** Their waiting notices, the latest first. */
  ids: Id<"notifications">[];
  from: string; name: string; subject: string; receivedAt: number; inbox: string;
  /** It reads like a buyer's. The others may be anyone Canon can't place. */
  likely: boolean;
};
export type HomeFirstEmail = FirstEmail & {
  /** Their company by the address, in Canon (`id`) or not. Null for a personal address. */
  company: { id: string | null; name: string } | null;
  /** Who they are in Canon, once somebody added them another way. */
  contactId: string | null;
  /** Nobody here may email them: they asked not to be written to, or their address failed. */
  barred: boolean;
};

/** Tell the inbox's owner of one, once per person: a later email joins the first, and whoever was answered or is no buyer is not asked about again. `stop`: they ask to be left alone, which holds their address, and that alone takes what they wrote before off Home (`waits`). Answers whether it told of a new one. */
export const tell = internalMutation({
  args: {
    orgId: v.id("organizations"), userId: v.id("users"), from: v.string(), name: v.optional(v.string()), messageId: v.string(), subject: v.string(), inbox: v.string(), at: v.number(),
    likely: v.boolean(), stop: v.optional(v.literal(true)), language: v.optional(v.string()),
  },
  handler: async (ctx, { orgId, userId, at, stop, ...mail }): Promise<boolean> => {
    if (stop) {
      await holdAddress(ctx, { orgId, address: mail.from, messageId: mail.messageId });
      return false;
    }
    if (!await noticeRecipient(ctx, orgId, userId)) return false;
    const from = mail.from.toLowerCase(), known = await firstEmailsFrom(ctx, orgId, userId, from);
    if (known.some((n) => n.firstEmail!.state !== "waiting" || n.firstEmail!.messageId === mail.messageId) || await stoppedSince(ctx, orgId, from, at)) return false;
    // The first of many to say what a buyer says is still told of, in place of one that didn't.
    if (known.length >= FROM_MAX && (!mail.likely || known.some((n) => n.firstEmail!.likely))) return false;
    // Someone already in Canon whose first email this was before they were added.
    const told = await ctx.db.query("notifications")
      .withIndex("by_orgId_and_userId_and_replyMessageId", (q) => q.eq("orgId", orgId).eq("userId", userId).eq("reply.messageId", mail.messageId)).first();
    if (told) return false;
    // Whom they turned down when a conversation suggested adding them.
    const suggested = await ctx.db.query("callSuggestions").withIndex("by_orgId_and_kind_and_key", (q) => q.eq("orgId", orgId).eq("kind", "contact").eq("key", from)).take(10);
    if (suggested.some((s) => s.userId === userId && s.status === "dismissed")) return false;
    if (known.length >= FROM_MAX) await ctx.db.delete(known[0]._id);
    const id = await writeNotice(ctx, orgId, userId, {
      source: { kind: "module", moduleId: "core:buyer-replies" },
      subject: "Someone new wrote to you", badge: "New", message: "See who on Home. Add and answer them there, or say they are not a buyer.", link: "/dashboard/home",
      firstEmail: { state: "waiting", ...mail, from, receivedAt: Math.min(at, Date.now()) },
    });
    // The bell rings once a person, and only for one who reads like a buyer.
    if (!mail.likely || known.some((n) => n.firstEmail!.likely)) await ctx.db.patch(id, { readAt: Date.now(), ...(mail.likely ? {} : { offBell: true }) });
    return true;
  },
});

const waitingRows = async (ctx: QueryCtx, orgId: Id<"organizations">, userId: Id<"users">) => {
  const read = (likely: boolean, take: number) => ctx.db.query("notifications")
    .withIndex("by_orgId_and_userId_and_firstEmailState_and_likely", (q) => q.eq("orgId", orgId).eq("userId", userId).eq("firstEmail.state", "waiting").eq("firstEmail.likely", likely)).order("desc").take(take);
  const [likely, others] = await Promise.all([read(true, LIKELY_READ), read(false, OTHERS_READ)]);
  const since = Date.now() - OTHERS_MS;
  const rows = [...likely, ...others].filter((n) => n.firstEmail!.likely || n.firstEmail!.receivedAt >= since), wait = await Promise.all(rows.map((n) => waits(ctx, n)));
  return rows.flatMap((n, i) => (wait[i] ? [{ id: n._id, ...n.firstEmail! }] : []));
};
/** Nobody previewing a member sees who writes to their mailbox: these people are in no record a role gives sight of. */
const reader = async (ctx: QueryCtx, as?: Parameters<typeof readerOf>[1]): Promise<Doc<"users"> | null> => {
  const read = await readerOf(ctx, as);
  return read && !read.access.preview && mayAddWriter(read.access) ? read.user : null;
};

/** The caller's waiting notices by id and nothing else, so Home notices a new one by itself. */
export const waiting = query({
  args: {},
  handler: async (ctx): Promise<Id<"notifications">[]> => { const user = await reader(ctx); return user ? (await waitingRows(ctx, user.orgId, user._id)).map((n) => n.id) : []; },
});

/** One entry per person: those that read like a buyer first, then the latest. */
export const waitingInFull = internalQuery({
  args: { as: v.optional(readAs) },
  handler: async (ctx, { as }): Promise<FirstEmail[]> => {
    const user = await reader(ctx, as);
    const people = new Map<string, FirstEmail>(), named = new Map<string, string>();
    for (const { id, from, name, subject, receivedAt, inbox, likely } of (user ? await waitingRows(ctx, user.orgId, user._id) : []).sort((a, b) => b.receivedAt - a.receivedAt)) {
      const held = people.get(from);
      // Not every email of theirs carries their name.
      if (name && !named.has(from)) named.set(from, name);
      if (held) { held.ids.push(id); held.likely ||= likely; }
      else people.set(from, { ids: [id], from, name: from, subject, receivedAt, inbox, likely });
    }
    const rows = [...people.values()].map((r) => ({ ...r, name: colleagueName({ name: named.get(r.from), address: r.from }) }));
    return [...rows.filter((r) => r.likely).slice(0, PEOPLE_MAX), ...rows.filter((r) => !r.likely).slice(0, PEOPLE_MAX)];
  },
});

/** The domain and what it stands under, longest first: someone at mail.acme.com is at Acme. Never what many companies share (co.uk, myshopify.com). */
const domainsOf = (domain: string) => {
  const site = companySite(domain);
  return !site || site.shared ? [domain] : domain.split(".").map((_, i, labels) => labels.slice(i).join(".")).filter((d) => d.length >= site.root.length);
};
/** The company in Canon at each of these domains, as this client sees them. */
async function companiesAt(client: RecordClient, orgId: string, domains: readonly string[]): Promise<Map<string, RegisterListRow>> {
  const rows = domains.length ? await registerRows(client, orgId, "account", "domain", domains.flatMap(domainsOf)) : [];
  const by = new Map(rows.map((r) => [String(r.values.domain ?? "").trim().toLowerCase(), r]));
  return new Map(domains.flatMap((domain) => { const at = domainsOf(domain).find((d) => by.has(d)); return at ? [[domain, by.get(at)!] as const] : []; }));
}

/** Who wrote to the caller first and still waits. Empty for a role that may not add people, and in a "view as" preview. */
export const forHome = action({
  args: {},
  handler: async (ctx): Promise<{ rows: HomeFirstEmail[]; projectedThrough: null }> => firstEmailsOnHome(ctx, await requireCaller(ctx, { read: true })),
});

/** The same as `forHome` for a caller already known: the morning email reads it as its member (homeMorningRead.ts). */
export async function firstEmailsOnHome(ctx: ActionCtx, caller: ActionCaller): Promise<{ rows: HomeFirstEmail[]; projectedThrough: null }> {
  const rows: FirstEmail[] = await ctx.runQuery(internal.firstEmails.waitingInFull, { as: caller.as });
  if (!rows.length) return { rows: [], projectedThrough: null };
  const orgId = caller.orgId as Id<"organizations">, client = callerClient(ctx, caller), addresses = rows.map((r) => r.from);
  const [{ seen, hidden }, companies] = await Promise.all([
    writersInCanon(ctx, caller, addresses),
    may(caller.access, "account", "read") ? companiesAt(client, orgId, [...new Set(addresses.flatMap((a) => domainOfEmail(a) ?? []))]) : new Map<string, RegisterListRow>(),
  ]);
  const listed = rows.filter((r) => !hidden.has(r.from));
  const rules = await contactRules(ctx, orgId, "email", listed.map((r) => r.from), listed.map((r) => seen.get(r.from)?.[0]?.id ?? null));
  return { projectedThrough: null, rows: listed.map((r, i) => {
    const domain = domainOfEmail(r.from), company = domain ? companies.get(domain) : undefined, contact = seen.get(r.from)?.[0];
    return { ...r, name: contact?.title || r.name, company: company ? { id: company.id, name: company.title || company.id } : domain ? { id: null, name: domain } : null, contactId: contact?.id ?? null, barred: rules[i] !== "open" };
  }) };
}

/** Who is behind this waiting notice of the caller's; null once it is dealt with. Their email may wait as a reply already, when somebody else added them (lib/buyerReplies.ts tellReply). */
export const offered = internalQuery({
  args: { id: v.id("notifications") },
  handler: async (ctx, { id }): Promise<{ from: string; name: string } | null> => {
    const user = await getCurrentUser(ctx), notice = user && await ctx.db.get(id);
    if (!notice || notice.orgId !== user!.orgId || notice.userId !== user!._id) return null;
    if (notice.reply?.from && notice.reply.state === "waiting") return { from: notice.reply.from, name: colleagueName({ address: notice.reply.from }) };
    if (!notice.firstEmail || !await waits(ctx, notice)) return null;
    const { from } = notice.firstEmail;
    const name = notice.firstEmail.name ?? (await firstEmailsFrom(ctx, user!.orgId, user!._id, from)).find((n) => n.firstEmail?.name)?.firstEmail?.name;
    return { from, name: colleagueName({ name, address: from }) };
  },
});

export const add = action({
  args: { id: v.id("notifications") },
  /** `added` false: they were in Canon already. `left`: what could not be done, in words. */
  returns: v.object({ contactId: v.string(), name: v.string(), added: v.boolean(), company: v.union(v.string(), v.null()), left: v.array(v.string()) }),
  handler: async (ctx, { id }): Promise<{ contactId: string; name: string; added: boolean; company: string | null; left: string[] }> => {
    const caller = await requireCaller(ctx);
    const { access } = caller, orgId = caller.orgId as Id<"organizations">, client = callerClient(ctx, caller), whole = clientFor(ctx);
    if (!mayAddWriter(access)) throw new ConvexError("Your role can't add people. Ask an admin or manager to add them.");
    const asked: { from: string; name: string } | null = await ctx.runQuery(internal.firstEmails.offered, { id });
    if (!asked) throw new ConvexError(GONE);
    const { from, name } = asked, domain = domainOfEmail(from), left: string[] = [];

    const { seen: there, hidden } = await writersInCanon(ctx, caller, [from]), holder = there.get(from)?.[0];
    let contactId = holder?.id, seenDomain: string | null = null, company: { id: string } | { domain: string; name: string } | null = null, at: string | null = null;
    if (!contactId) {
      if (hidden.has(from)) throw new ConvexError(`${from} is already in the workspace, on someone your role cannot see`);
      if (domain && mayWriteField(access, "contact", "accountId")) {
        const seen = may(access, "account", "read") ? (await companiesAt(client, orgId, [domain])).get(domain) : undefined;
        if (seen) { company = { id: seen.id }; at = seen.title; seenDomain = String(seen.values.domain ?? "").trim().toLowerCase(); }
        // A company the role hides is never doubled, and nobody owns a new one, so a role that wouldn't see it can't start it.
        else if ((await companiesAt(whole, orgId, [domain])).size || !may(access, "account", "create") || !canSeeRecord(access, "account", true, null)) left.push(`Their company (${domain}) is not on them: your role can't add it or doesn't see it`);
        else { at = nameFromDomain(domain); company = { domain, name: at }; }
      }
      // Someone of that name is there already. Anyone can write under a name, so only one with no address yet, at the
      // company this address is at itself, is taken for them.
      const same = company && "id" in company ? (await rowsById(client, orgId, "contact", [await namedAt(client, orgId, name, company.id) ?? ""])).values().next().value : undefined;
      if (same && !allValuesOf(same.values.email, same.values.additionalEmails).length && seenDomain === domain) {
        await editRecord(ctx, caller, { object: "contact", id: same.id, patch: { email: from }, idempotencyKey: `first-email:${id}:address` }, "edit");
        left.push(`${name} was at ${at} already without an email, so ${from} is now theirs`);
        contactId = same.id;
      } else if (same) left.push(`Someone called ${name} is at ${at} already, and Canon can’t tell if it is them. If they are the same person, merge the two`);
    }
    const known = contactId !== undefined;
    if (!contactId) {
      // Someone archived who writes again is brought back by the one who asks for them, where they may.
      const old = await whole.getContact(orgId, await idOfEmail(from)) as { deletedAt?: unknown } | null;
      if (old?.deletedAt && can(caller, "deals.write")) {
        const archived = await idOfEmail(from), { results: [back] } = await ctx.runAction(api.records.bulkRegister, { object: "contact", op: "restore", ids: [archived], batchKey: `first-email:${id}` });
        if (back?.result.status !== "applied") throw new ConvexError(`${name} is archived in Canon and could not be brought back. Restore them, then answer here.`);
        left.push(`${name} was archived and is back`);
        contactId = archived;
      } else if (old?.deletedAt) throw new ConvexError(`${name} is archived in Canon. Ask an admin or manager to restore them, or answer from your mailbox.`);
      else contactId = (await addPersonAs(ctx, caller, { person: { fullName: name, email: from }, ...(company ? { company } : {}), idempotencyKey: `first-email:${id}` })).id;
    }
    await ctx.runMutation(internal.firstEmails.settle, { from, contactId });
    await settleAfterCommit(ctx, whole, orgId);
    return { contactId, name: holder?.title || name, added: !known, company: at, left };
  },
});

/** The caller's sender is `contactId` in Canon now: what they wrote waits as their own emails, and stands on their timeline. */
export const settle = internalMutation({
  args: { from: v.string(), contactId: v.string() },
  handler: async (ctx, { from, contactId }): Promise<void> => {
    const user = await requireUser(ctx), { orgId } = user, userId = user._id;
    for (const { _id, firstEmail } of await firstEmailsFrom(ctx, orgId, userId, from)) {
      if (firstEmail?.state !== "waiting") continue;
      const { messageId, subject, inbox, receivedAt, language } = firstEmail, said = language ? { language } : {};
      await ctx.db.patch(_id, { firstEmail: undefined, offBell: undefined, reply: { state: "waiting", contactId, messageId, subject, inbox, receivedAt, from, first: true, ...said } });
      await ctx.runMutation(internal.emailAccounts.logReceived, { orgId, userId, contactId, from, to: inbox, subject, messageId, at: receivedAt, reply: "reply", personal: true, ...said });
    }
    // What conversation intake read of theirs, where its owner turned it on, is theirs too.
    await ctx.scheduler.runAfter(0, internal.conversations.matchPerson, { ownerUserId: userId, orgId, email: from, contactId });
  },
});

/** These people are no buyers: they leave Home, and what they write is not asked about again. `undo` puts them back. */
export const no = mutation({
  args: { ids: v.array(v.id("notifications")), undo: v.optional(v.boolean()) },
  handler: async (ctx, { ids, undo }): Promise<number> => {
    const user = await requireUser(ctx);
    await requireWriteAccess(ctx, user);
    const notices = await Promise.all(ids.slice(0, 200).map((id) => ctx.db.get(id)));
    const senders = new Set(notices.flatMap((n) => (n?.firstEmail && n.orgId === user.orgId && n.userId === user._id ? [n.firstEmail.from] : [])));
    const [was, is] = undo ? ["no", "waiting"] as const : ["waiting", "no"] as const;
    for (const from of senders) {
      for (const n of await firstEmailsFrom(ctx, user.orgId, user._id, from)) {
        if (n.firstEmail?.state === was) await ctx.db.patch(n._id, { firstEmail: { ...n.firstEmail, state: is }, readAt: n.readAt ?? Date.now() });
      }
    }
    return senders.size;
  },
});
