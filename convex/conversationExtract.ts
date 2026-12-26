/**
 * Conversation intake, CI3b (docs/conversation-intake.md): an email thread or LinkedIn conversation is read for what
 * it changed once it has been quiet for 10 minutes (`extractDueAt`, set by intake). A cron claims what is due
 * (`startDue`); convex/conversationExtractActions.ts reads it as its owner, on their ChatGPT plan, and proposes
 * through the facts ledger; `finish` records the pass. A pass reads only messages stored since the last one, with
 * a few before them for context (lib/conversations/extract.ts).
 *
 * An email thread whose owner has no ChatGPT plan goes to convex/conversationPeople.ts instead, which lists the people
 * on it without one. Its owner can then have their Claude plan look through such threads, one a call and only while they
 * press for it (`claimNext`).
 *
 * Nothing read is lost to a missing plan or a failed call: connecting ChatGPT puts the skipped threads back
 * (`resume`), a failed call is tried again a few times (`failed`), and `findings` tells the owner what came of it all.
 */
import { integrationEnabled } from "./lib/integrationsAvailable.ts";

import { ConvexError, v } from "convex/values";
import { internalMutation, internalQuery, mutation, query, type QueryCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { agentClientOf, getCurrentUser, requireUser } from "./lib";
import { chatgptConnected } from "./chatgptAuth";
import { can } from "./lib/capabilities";
import { may } from "./lib/access";
import { accessFor } from "./permissions";
import { candidateDeals } from "./granola";
import { pickDeal } from "./lib/calls/granola";
import { installedAndEnabled, modelSettings } from "./lib/recipes";
import type { CallsModel } from "../recipes/models.ts";
import { messagesToRead, RETRY_AFTER_MS, SKIP, THREAD_READ_MAX } from "./lib/conversations/extract";
import { ownerThread } from "./lib/conversations/store";
import { conversationClosed, matchLate } from "./conversations";

/** Conversations one cron tick starts. The rest wait for the next tick. */
const BATCH = 25;
/** A claimed pass that has not finished by then (the action died) is claimed again. */
const LEASE_MS = 15 * 60_000;
/** One tick's passes start spread over this long, so a burst does not hit one ChatGPT plan at once. */
const SPREAD_MS = 60_000;
/** Due conversations one tick looks at: those whose owner's plan is used up are put off without taking a place in the batch. */
const SCAN = 200;
/** A used-up ChatGPT plan is left alone at least this long. */
const LIMIT_MS = 60 * 60_000;
/** Then one thread goes first, alone, until a call answers (`finish` clears the limit); the rest wait this much longer. */
const PROBE_MS = 5 * 60_000;
/** Conversations one `resume` step puts back, and the time between two batches of them: no faster than the cron starts them. */
const RESUME_BATCH = 100;
const RESUME_EVERY_MS = 5 * 60_000;
/** Accounts of one channel a member has linked, at most. */
const ACCOUNTS_MAX = 20;

const authOf = (ctx: QueryCtx, userId: Id<"users">) => ctx.db.query("chatgptAuth").withIndex("by_userId", (q) => q.eq("userId", userId)).unique();
/** Until when the member's ChatGPT plan is left alone, or null. */
async function heldUntil(ctx: QueryCtx, userId: Id<"users">, now: number): Promise<number | null> {
  const until = (await authOf(ctx, userId))?.limitedUntil;
  return until !== undefined && until > now ? until : null;
}

/**
 * Claim the conversations whose quiet period is over and start a pass for each: one only for an owner whose plan's
 * limit has just passed. Email of owners with no plan costs none, so all of it found is listed at once; `listing`
 * claims only that, when one list is done and there may be more.
 */
export const startDue = internalMutation({
  args: { listing: v.optional(v.literal(true)) },
  handler: async (ctx, { listing }): Promise<number> => {
    const now = Date.now();
    const due = await ctx.db.query("conversations").withIndex("by_extractDueAt", (q) => q.gt("extractDueAt", 0).lte("extractDueAt", now)).take(SCAN);
    const auths = new Map<Id<"users">, Doc<"chatgptAuth"> | null>();
    /** Owners whose limit has passed, with one thread finding out what their plan says now. */
    const probing = new Set<Id<"users">>();
    const lease = now + LEASE_MS;
    const lists = new Map<string, { orgId: Id<"organizations">; userId: Id<"users">; conversationIds: Id<"conversations">[] }>();
    let started = 0;
    for (const c of due) {
      if (!auths.has(c.ownerUserId)) auths.set(c.ownerUserId, await authOf(ctx, c.ownerUserId));
      const auth = auths.get(c.ownerUserId);
      if (c.channel === "email" && !(integrationEnabled("chatgpt") && auth?.status === "connected")) {
        const key = `${c.orgId} ${c.ownerUserId}`, list = lists.get(key) ?? { orgId: c.orgId, userId: c.ownerUserId, conversationIds: [] };
        list.conversationIds.push(c._id);
        lists.set(key, list);
        await ctx.db.patch(c._id, { extractDueAt: lease, extractSkipped: undefined });
        continue;
      }
      if (listing || started >= BATCH) continue;
      const limit = auth?.limitedUntil;
      const waits = limit !== undefined && (limit > now ? limit : probing.has(c.ownerUserId) || (auth?.probeLease ?? 0) > now ? now : null);
      if (typeof waits === "number") {
        await ctx.db.patch(c._id, { extractDueAt: waits + PROBE_MS });
        continue;
      }
      if (auth && limit !== undefined) {
        probing.add(c.ownerUserId);
        await ctx.db.patch(auth._id, { probeLease: lease });
      }
      // No longer skipped while it runs: `resume` leaves a thread in hand alone.
      await ctx.db.patch(c._id, { extractDueAt: lease, extractSkipped: undefined });
      await ctx.scheduler.runAfter(Math.floor((started * SPREAD_MS) / BATCH), internal.conversationExtractActions.extract, { conversationId: c._id, lease });
      started++;
    }
    let listed = 0;
    for (const list of lists.values()) {
      await ctx.scheduler.runAfter(0, internal.conversationPeople.list, { ...list, lease });
      listed += list.conversationIds.length;
    }
    return started + listed;
  },
});

/** Asked again before a pass writes, so a thread closed meanwhile is skipped rather than marked read. */
export const closed = internalQuery({
  args: { conversationId: v.id("conversations") },
  handler: (ctx, args): Promise<string | null> => conversationClosed(ctx, args.conversationId),
});

export type ExtractContext =
  | { skip: string }
  | {
    thesisEnabled: boolean;
    orgId: Id<"organizations">; ownerUserId: Id<"users">; channel: "email" | "linkedin";
    owner: { name: string; email: string | null }; access: Awaited<ReturnType<typeof accessFor>>;
    counterpart: Doc<"conversations">["counterpart"]; contactIds: string[];
    title: string; day: string; messages: ReturnType<typeof messagesToRead>; readAt: number;
    /** No earlier pass: `messages` is the whole thread, not a window of it. */
    firstPass: boolean;
    /** The owner's ChatGPT plan is used up for now: nothing is asked of it. */
    held: boolean;
    deal: { id: Id<"deals">; companyId: string | null; name: string; stage: string | null; nextStep: string | null; closeDate: string | null } | null;
    define: CallsModel["define"];
  };

type OpenDeal = Extract<ExtractContext, { deal: unknown }>["deal"];

/** The open deal these contacts or companies are on that `access` sees, picked as a meeting's is. */
async function openDeal(ctx: QueryCtx, orgId: Id<"organizations">, access: Awaited<ReturnType<typeof accessFor>>, contactIds: string[], companies: Array<{ id: string; domain?: string }> = []): Promise<OpenDeal> {
  const candidates = await candidateDeals(ctx, orgId, access, contactIds, companies);
  const picked = pickDeal(candidates);
  const deal = picked ? await ctx.db.get(picked.dealId as Id<"deals">) : null;
  return deal ? { id: deal._id, companyId: deal.companyId ?? null, name: deal.name, stage: deal.stage ?? null, nextStep: deal.nextStep ?? null, closeDate: deal.closeDate || null } : null;
}

/**
 * What a pass reads, as the conversation's owner: the new messages and their context (labelled with who sent them),
 * the open deal the counterpart is on that the owner sees (picked as a meeting's is), and the workspace's calls model.
 */
export const context = internalQuery({
  args: { conversationId: v.id("conversations") },
  handler: async (ctx, args): Promise<ExtractContext> => {
    const c = await ctx.db.get(args.conversationId);
    if (!c) return { skip: "conversation is gone" };
    const closed = await conversationClosed(ctx, c._id);
    if (closed) return { skip: closed };
    const user = await ctx.db.get(c.ownerUserId);
    if (!user || user.orgId !== c.orgId || !user.isActive) return { skip: "owner is no longer a member" };
    const readAt = Date.now();
    const messages = messagesToRead(await ownerThread(ctx, c, user._id, THREAD_READ_MAX), c.extractedAt);
    if (!messages.length) return { skip: "nothing new to read" };
    const access = await accessFor(ctx, user);
    const them = c.counterpart.name || c.counterpart.email || (c.channel === "linkedin" ? "LinkedIn contact" : "Contact");
    return {
      thesisEnabled: await installedAndEnabled(ctx, c.orgId, "@canon/account-thesis"),
      orgId: c.orgId, ownerUserId: user._id, channel: c.channel, owner: { name: user.name, email: user.email || null }, access,
      counterpart: c.counterpart, contactIds: c.contactIds,
      title: them, day: new Date(messages[messages.length - 1]!.at).toISOString().slice(0, 10),
      // Stored senders are provider ids; the prompt reads names.
      messages: messages.map((m) => ({ ...m, from: m.direction === "us" ? user.name : them })),
      readAt, firstPass: c.extractedAt === undefined, held: (await heldUntil(ctx, user._id, readAt)) !== null,
      deal: await openDeal(ctx, c.orgId, access, c.contactIds),
      define: (await modelSettings(ctx, c.orgId, "calls.model")).define,
    };
  },
});

/**
 * The open deal the conversation's people or their companies are on, as its owner sees it: a conversation joins its
 * company's open deal rather than suggesting another.
 */
export const dealOf = internalQuery({
  args: { conversationId: v.id("conversations"), contactIds: v.array(v.string()), companies: v.optional(v.array(v.object({ id: v.string(), domain: v.optional(v.string()) }))) },
  handler: async (ctx, args): Promise<OpenDeal> => {
    const c = await ctx.db.get(args.conversationId);
    const user = c ? await ctx.db.get(c.ownerUserId) : null;
    if (!c || !user || user.orgId !== c.orgId) return null;
    return openDeal(ctx, c.orgId, await accessFor(ctx, user), args.contactIds, args.companies ?? []);
  },
});

/**
 * Record a pass. A pass that read (`readAt`) moves the conversation's read mark; a skipped one keeps it, so the next
 * pass reads what this one could not. The due time is cleared unless a new message set a later one meanwhile. A
 * counterpart the pass found (`contactId`) matches the conversation from now on.
 */
export const finish = internalMutation({
  args: {
    conversationId: v.id("conversations"), lease: v.number(),
    readAt: v.optional(v.number()), patchPlanId: v.optional(v.id("patchPlans")), skipped: v.optional(v.string()),
    contactId: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const c = await ctx.db.get(args.conversationId);
    if (!c) return;
    if (args.contactId) await matchLate(ctx, c, args.contactId, Date.now());
    if (args.readAt !== undefined) {
      const user = await ctx.db.get(c.ownerUserId);
      if (user?.isActive && user.orgId === c.orgId) {
        const contacts = [...new Set([...c.contactIds, ...(args.contactId ? [args.contactId] : [])])];
        for (const deal of await candidateDeals(ctx, c.orgId, await accessFor(ctx, user), contacts, [])) {
          if (!deal.isClosed) await ctx.scheduler.runAfter(0, internal.dealState.onDeal, { dealId: deal.dealId as Id<"deals">, read: true });
        }
      }
    }
    // The plan was connected while this pass was finding none: `resume` ran too early to see this thread.
    const auth = await authOf(ctx, c.ownerUserId);
    // The plan answered after its limit passed: its owner's other threads may go on.
    if (args.readAt !== undefined && auth?.limitedUntil !== undefined && auth.limitedUntil <= Date.now()) await ctx.db.patch(auth._id, { limitedUntil: undefined });
    if (auth?.probeLease === args.lease) await ctx.db.patch(auth._id, { probeLease: undefined });
    const justConnected = args.skipped === SKIP.noPlan && auth?.status === "connected" && (auth.connectedAt ?? 0) > args.lease - LEASE_MS;
    // `updatedAt` stays: reading a thread does not change it, and a deal's state is written again when it does (dealState.ts inputs).
    await ctx.db.patch(c._id, {
      ...(c.extractDueAt === args.lease ? { extractDueAt: justConnected ? Date.now() : undefined } : {}),
      extractAttempts: undefined,
      ...(args.readAt !== undefined ? { extractedAt: args.readAt } : {}),
      ...(args.patchPlanId ? { patchPlanId: args.patchPlanId } : {}),
      extractSkipped: args.skipped,
    });
  },
});

/**
 * A pass whose model call failed: it is tried again after RETRY_AFTER_MS, then waits for its owner (`retry`) or the
 * next message. When the plan's usage limit did it (`limited`), every thread of its owner waits with this one, and
 * only this one, which goes first afterwards, spends a try. A pass that never called the model because of that limit
 * (`held`) waits too. The read mark stays: the next pass reads what this did not.
 */
export const failed = internalMutation({
  args: { conversationId: v.id("conversations"), lease: v.number(), limited: v.boolean(), held: v.optional(v.boolean()), contactId: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const c = await ctx.db.get(args.conversationId);
    if (!c) return;
    const now = Date.now();
    if (args.contactId) await matchLate(ctx, c, args.contactId, now);
    // A new message set its own due time meanwhile.
    const ours = c.extractDueAt === args.lease;
    const auth = await authOf(ctx, c.ownerUserId);
    if (auth?.probeLease === args.lease) await ctx.db.patch(auth._id, { probeLease: undefined });
    const held = args.limited ? await heldUntil(ctx, c.ownerUserId, now) : null;
    if (held || args.held) {
      if (ours) await ctx.db.patch(c._id, { extractDueAt: (held ?? now) + PROBE_MS });
      return;
    }
    const attempts = (c.extractAttempts ?? 0) + 1;
    const wait = RETRY_AFTER_MS[attempts - 1];
    const again = wait === undefined ? undefined : now + (args.limited ? Math.max(wait, LIMIT_MS) : wait);
    if (args.limited && auth) await ctx.db.patch(auth._id, { limitedUntil: again ?? now + LIMIT_MS });
    await ctx.db.patch(c._id, { ...(ours ? { extractDueAt: again } : {}), extractAttempts: attempts, extractSkipped: SKIP.modelFailed });
  },
});

/** Calls that failed on a thread before a press stops trying it; its next message, or ChatGPT, starts over. */
const PRESS_TRIES = 3;
/** The threads a member's Claude plan could look through: those read without a plan, then those where a call failed, the one tried least first. */
async function pressable(ctx: QueryCtx, accounts: ReadonlyArray<{ _id: string }>): Promise<Doc<"conversations">[]> {
  const of = async (reason: string) => (await Promise.all(accounts.map((a) => ctx.db.query("conversations").withIndex("by_accountRef_and_extractSkipped_and_lastMessageAt", (q) => q.eq("accountRef", a._id).eq("extractSkipped", reason)).order("desc").take(COUNT_MAX + 1)))).flat()
    .filter((c) => c.extractDueAt === undefined || reason === SKIP.modelFailed).sort((a, b) => b.lastMessageAt - a.lastMessageAt);
  return [...await of(SKIP.listed), ...await of(SKIP.noPlan), ...(await of(SKIP.modelFailed)).filter((c) => (c.extractAttempts ?? 0) < PRESS_TRIES).sort((a, b) => (a.extractAttempts ?? 0) - (b.extractAttempts ?? 0))];
}

/**
 * The next thread for the caller's Claude plan, latest first, held by a lease as a pass on ChatGPT is; null when none is
 * left, or ChatGPT is connected and looks through them itself. Only for the press of a button: nothing else calls it.
 */
export const claimNext = internalMutation({
  args: {},
  handler: async (ctx): Promise<{ conversationId: Id<"conversations">; lease: number; was: string } | null> => {
    if (await agentClientOf(ctx)) throw new ConvexError("Only a person can start this on their Claude plan.");
    const user = await requireUser(ctx);
    if (await chatgptConnected(ctx, user._id)) return null;
    const next = (await pressable(ctx, await readAccounts(ctx, user._id, user.orgId)))[0];
    const was = next?.extractSkipped;
    if (!next || !was) return null;
    const lease = Date.now() + LEASE_MS;
    await ctx.db.patch(next._id, { extractDueAt: lease, extractSkipped: undefined });
    return { conversationId: next._id, lease, was };
  },
});

/** A press gives back a thread its call didn't read: as it was, or as one where the call failed. No timer tries it again. */
export const giveBack = internalMutation({
  args: { conversationId: v.id("conversations"), lease: v.number(), was: v.string(), failed: v.boolean() },
  handler: async (ctx, args): Promise<null> => {
    const c = await ctx.db.get(args.conversationId);
    // A new message set its own due time meanwhile: it is looked at again then.
    if (c?.extractDueAt === args.lease) await ctx.db.patch(c._id, { extractDueAt: undefined, ...(args.failed ? { extractSkipped: SKIP.modelFailed, extractAttempts: (c.extractAttempts ?? 0) + 1 } : { extractSkipped: args.was }) });
    return null;
  },
});

/** The member's linked accounts in the workspace that Canon may read. */
async function readAccounts(ctx: QueryCtx, userId: Id<"users">, orgId: Id<"organizations">) {
  const email = await ctx.db.query("emailAccounts").withIndex("by_userId", (q) => q.eq("userId", userId)).take(ACCOUNTS_MAX);
  const linkedin = await ctx.db.query("linkedinAccounts").withIndex("by_userId", (q) => q.eq("userId", userId)).take(ACCOUNTS_MAX);
  return [...email, ...linkedin].filter((a) => a.orgId === orgId && a.ingest === true && a.status !== "disconnected");
}

/**
 * Put back the threads a member's plan never looked through: read before they connected ChatGPT, while reading was
 * off, or after too many failed calls. RESUME_BATCH a step, a cron batch of them due every RESUME_EVERY_MS after the
 * batches already put back (`resumedUntil`), however often it is asked for: a long backlog neither floods the plan nor
 * holds up everyone else's. With no plan, the email among them goes to the list that needs none.
 */
export const resume = internalMutation({
  args: { userId: v.id("users") },
  handler: async (ctx, args): Promise<number> => {
    const user = await ctx.db.get(args.userId);
    const auth = user ? await authOf(ctx, user._id) : null;
    if (!user) return 0;
    const now = Date.now();
    if (!auth || !(await chatgptConnected(ctx, user._id))) {
      let due = 0;
      for (const account of await readAccounts(ctx, user._id, user.orgId)) {
        if (!("address" in account)) continue;
        for (const reason of [SKIP.noPlan, SKIP.off, SKIP.modelFailed]) {
          const rows = (await ctx.db.query("conversations").withIndex("by_accountRef_and_extractSkipped_and_lastMessageAt", (q) => q.eq("accountRef", account._id).eq("extractSkipped", reason)).take(RESUME_BATCH - due))
            // What Claude couldn't read after PRESS_TRIES stays given up; ChatGPT tries more often than that.
            .filter((c) => reason !== SKIP.modelFailed || (c.extractAttempts ?? 0) > PRESS_TRIES);
          for (const c of rows) await ctx.db.patch(c._id, { extractDueAt: now, extractSkipped: undefined, extractAttempts: undefined });
          due += rows.length;
          if (due >= RESUME_BATCH) break;
        }
        if (due >= RESUME_BATCH) break;
      }
      if (due) await ctx.scheduler.runAfter(0, internal.conversationExtract.startDue, { listing: true });
      if (due >= RESUME_BATCH) await ctx.scheduler.runAfter(0, internal.conversationExtract.resume, { userId: user._id });
      return due;
    }
    const from = Math.max(auth.resumedUntil ?? 0, now);
    let put = 0;
    for (const account of await readAccounts(ctx, user._id, user.orgId)) {
      for (const reason of [SKIP.listed, SKIP.noPlan, SKIP.modelFailed, SKIP.off, SKIP.oneWay]) {
        if (put >= RESUME_BATCH) break;
        const rows = await ctx.db.query("conversations").withIndex("by_accountRef_and_extractSkipped_and_lastMessageAt", (q) => q.eq("accountRef", account._id).eq("extractSkipped", reason)).order("desc").take(RESUME_BATCH - put);
        for (const c of rows) {
          await ctx.db.patch(c._id, { extractDueAt: from + Math.floor(put / BATCH) * RESUME_EVERY_MS, extractSkipped: undefined, extractAttempts: undefined });
          put++;
        }
      }
    }
    // A batch with room left takes the next ones: only full ones move the time on.
    await ctx.db.patch(auth._id, { resumedUntil: from + Math.floor(put / BATCH) * RESUME_EVERY_MS });
    if (put >= RESUME_BATCH) await ctx.scheduler.runAfter(0, internal.conversationExtract.resume, { userId: user._id });
    // The person just connected or asked, and is watching: the first batch does not wait for the next scheduled pass.
    if (put > 0 && from === now) await ctx.scheduler.runAfter(0, internal.conversationExtract.startDue, {});
    return put;
  },
});

/** "Try again": the caller's threads Canon could not look through, now rather than at the next wait. */
export const retry = mutation({
  args: {},
  handler: async (ctx) => {
    if (await agentClientOf(ctx)) throw new ConvexError("Only a person can start this on their ChatGPT plan here.");
    const user = await requireUser(ctx);
    const auth = await authOf(ctx, user._id);
    if (auth?.status !== "connected") throw new ConvexError("Connect your ChatGPT plan first");
    // The limit is over as far as they know: one thread finds out before the rest follow (startDue).
    if (auth.limitedUntil !== undefined) await ctx.db.patch(auth._id, { limitedUntil: Date.now() });
    await ctx.scheduler.runAfter(0, internal.conversationExtract.resume, { userId: user._id });
  },
});

/** Counts stop here; the screen then says "200+". */
const COUNT_MAX = 200;
const RECENT_MS = 7 * 86_400_000;
/** Pending suggestions counted, at most (as callSuggestions.mine lists). */
const PENDING_MAX = 500;

/**
 * What came of reading the caller's messages, for Home, the conversations page and the "Read my messages" panels:
 * whether the 90 days are still being read or stopped short, how many threads are still to be looked through and why any are not, and
 * what waits for them to accept. Without ChatGPT, email's people are listed all the same, and `pressable` threads wait
 * for a press on their Claude plan. Null when they let Canon read nothing.
 */
export const findings = query({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user) return null;
    const accounts = await readAccounts(ctx, user._id, user.orgId);
    if (!accounts.length) return null;
    const now = Date.now();
    const counts = { conversations: 0, queued: 0, noPlan: 0, failed: 0, gaveUp: 0, /** Of those, the ones a press no longer tries. */ pressGaveUp: 0 };
    for (const { _id: ref } of accounts) {
      const skipped = (reason: string) => ctx.db.query("conversations").withIndex("by_accountRef_and_extractSkipped_and_lastMessageAt", (q) => q.eq("accountRef", ref).eq("extractSkipped", reason)).take(COUNT_MAX + 1);
      const failed = await skipped(SKIP.modelFailed);
      const due = await ctx.db.query("conversations").withIndex("by_accountRef_and_extractDueAt", (q) => q.eq("accountRef", ref).gt("extractDueAt", 0)).take(COUNT_MAX + 1);
      counts.conversations += (await ctx.db.query("conversations").withIndex("by_accountRef_and_externalThreadId", (q) => q.eq("accountRef", ref)).take(COUNT_MAX + 1)).length;
      counts.queued += due.filter((c) => c.extractSkipped !== SKIP.modelFailed).length;
      counts.noPlan += (await skipped(SKIP.noPlan)).filter((c) => c.extractDueAt === undefined).length;
      counts.failed += failed.length;
      const gaveUp = failed.filter((c) => c.extractDueAt === undefined);
      counts.gaveUp += gaveUp.length;
      counts.pressGaveUp += gaveUp.filter((c) => (c.extractAttempts ?? 0) >= PRESS_TRIES).length;
    }
    const mine = (status: "pending" | "created" | "dismissed", max: number) => ctx.db.query("callSuggestions")
      .withIndex("by_orgId_and_userId_and_status", (q) => q.eq("orgId", user.orgId).eq("userId", user._id).eq("status", status)).order("desc").take(max);
    const waiting = await mine("pending", PENDING_MAX);
    const pending = waiting.filter((s) => s.conversationId && !s.dealId);
    const access = await accessFor(ctx, user), connected = await chatgptConnected(ctx, user._id);
    const of = (kind: string) => pending.filter((s) => s.kind === kind).length;
    const backfilled = accounts.map((a) => a.ingestBackfilledAt);
    // A read holds a lease from one page to the next; one that stopped has none until the daily pass takes it up.
    const unfinished = accounts.filter((a) => a.ingestBackfilledAt === undefined).map((a) => (a.ingestLeaseUntil ?? 0) > now);
    return {
      reading: unfinished.includes(true), stopped: unfinished.includes(false),
      /** The first read runs, or ended in the last week. */
      recent: backfilled.some((at) => at === undefined || now - at < RECENT_MS),
      ...counts, countMax: COUNT_MAX, pressable: connected ? 0 : (await pressable(ctx, accounts)).length, channels: [...new Set(accounts.map((a) => ("address" in a ? "email" as const : "linkedin" as const)))],
      connected,
      limitedUntil: await heldUntil(ctx, user._id, now),
      found: { companies: of("account"), people: of("contact"), deals: of("deal") },
      /** More wait than are counted here and listed at once. */
      foundMore: waiting.length >= PENDING_MAX,
      /** Some are there because both sides wrote, and no plan read what about. */
      listed: pending.some((s) => s.spoke),
      canCreateDeals: can(user, "deals.write") && may(access, "deal", "create"),
      // Something was suggested and decided before: with nothing waiting now, that is not "found nothing".
      reviewed: [...await mine("created", 50), ...await mine("dismissed", 50)].some((s) => s.conversationId),
    };
  },
});

/**
 * Read a conversation again from its first message on the next cron tick: an operator's tool for a thread read before
 * the extractor could see what it says (a new answer the prompt gained). Proposals already made are not doubled: the
 * gate keeps one fact per value and evidence, and suggestions one per key.
 */
export const reread = internalMutation({
  args: { conversationId: v.id("conversations") },
  handler: async (ctx, args): Promise<boolean> => {
    const c = await ctx.db.get(args.conversationId);
    if (!c) return false;
    await ctx.db.patch(c._id, { extractedAt: undefined, extractDueAt: Date.now() });
    return true;
  },
});
