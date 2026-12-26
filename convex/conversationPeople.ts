/**
 * The people a mailbox's owner really writes with, without any AI plan (docs/conversation-intake.md, decision 16).
 * conversationExtract.startDue hands over the email threads of an owner with no ChatGPT plan. Each person outside the
 * team who wrote to them and whom the team wrote to is suggested, with their company, when they last spoke and who
 * wrote last. Nothing is said about who is a buyer or what a thread is about: no message's text is looked at, and the
 * owner picks. They are callSuggestions like any other, by the same keys, so a plan that reads the threads later adds
 * to what waits rather than suggesting it again.
 */
import { v } from "convex/values";
import { internalAction, internalMutation, internalQuery } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { FREE_EMAIL_DOMAINS } from "../engine/src/freeEmailDomains.ts";
import { knownTo } from "./associations";
import { recordSuggestions } from "./callSuggestions";
import { chatgptConnected } from "./chatgptAuth";
import { accountOf, conversationClosed } from "./conversations";
import { domainOfEmail } from "./lib/calls/granola";
import { isOurSide, planSuggestions, teamOf } from "./lib/calls/suggestions";
import { BULK_LOCAL } from "./lib/conversations/classify";
import { exchangeWith, SKIP, spokeOf, type Spoke } from "./lib/conversations/extract";
import { ownerHeads, type ReadBudget } from "./lib/conversations/store";
import { clientFor } from "./records";

/** Threads settled in one transaction. */
const SETTLE = 20;
/** Emails of one thread looked at, the latest first. */
const THREAD_HEADS = 60;
/** The inbox's other threads with a person looked at when only one side wrote on this one. */
const OTHER_THREADS = 5;
/** What one thread's look may read, its other threads included. */
const READ_BYTES = 6_000_000;

export type Correspondent = { email: string; name: string | null; spoke: Spoke };

/** Everyone outside the inbox on a thread who wrote to the team and to whom the team wrote, there or in the inbox's other threads with them. */
export const correspondents = internalQuery({
  args: { conversationId: v.id("conversations") },
  handler: async (ctx, { conversationId }): Promise<Correspondent[]> => {
    const c = await ctx.db.get(conversationId);
    if (!c || c.channel !== "email" || await conversationClosed(ctx, c._id)) return [];
    const account = await accountOf(ctx, c.accountRef);
    if (account?.channel !== "email") return [];
    const inbox = account.row.address;
    const people = new Map((c.participants ?? []).map((p) => [p.email.toLowerCase(), p.name]));
    if (c.counterpart.email) people.set(c.counterpart.email.toLowerCase(), people.get(c.counterpart.email.toLowerCase()) ?? c.counterpart.name);
    const budget: ReadBudget = { bytes: READ_BYTES };
    const heads = await ownerHeads(ctx, c, c.ownerUserId, THREAD_HEADS, budget);
    const out: Correspondent[] = [];
    for (const [email, name] of people) {
      if (BULK_LOCAL.test(email.split("@")[0]!)) continue;
      const met = exchangeWith(email, heads);
      if (!met.theirs && !met.ours) continue;
      if (!met.theirs || !met.ours) {
        const others = await ctx.db.query("conversations").withIndex("by_ownerUserId_and_counterpart_email", (q) => q.eq("ownerUserId", c.ownerUserId).eq("counterpart.email", email)).order("desc").take(OTHER_THREADS + 1);
        for (const other of others) {
          // This inbox only: whether Canon may read it is asked again where the suggestion is written.
          if (other._id === c._id || other.orgId !== c.orgId || other.accountRef !== c.accountRef || budget.bytes <= 0) continue;
          const there = exchangeWith(email, await ownerHeads(ctx, other, c.ownerUserId, THREAD_HEADS, budget));
          met.theirs = !met.theirs || (there.theirs && there.theirs.at > met.theirs.at) ? there.theirs : met.theirs;
          met.ours = !met.ours || (there.ours && there.ours.at > met.ours.at) ? there.ours : met.ours;
        }
      }
      const spoke = spokeOf(met, inbox);
      if (spoke) out.push({ email, name: name?.trim() || null, spoke });
    }
    return out;
  },
});

const chunks = <T,>(items: readonly T[], size: number) => Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size));

const businessDomain = (email: string) => { const domain = domainOfEmail(email); return FREE_EMAIL_DOMAINS.has(domain) ? null : domain; };

/** List the people of these threads, which `lease` holds, then ask for more that are due. */
export const list = internalAction({
  args: { orgId: v.id("organizations"), userId: v.id("users"), conversationIds: v.array(v.id("conversations")), lease: v.number() },
  handler: async (ctx, args): Promise<null> => {
    const { memberEmails, ourTeam } = await ctx.runQuery(internal.conversations.emailTeam, { orgId: args.orgId });
    const team = teamOf(memberEmails, ourTeam);
    for (const ids of chunks(args.conversationIds, SETTLE)) {
      const threads: Array<{ conversationId: Id<"conversations">; people: Correspondent[] }> = [];
      for (const some of chunks(ids, 5)) threads.push(...await Promise.all(some.map(async (conversationId) => ({
        conversationId, people: (await ctx.runQuery(internal.conversationPeople.correspondents, { conversationId })).filter((p) => !isOurSide(team, p.email)),
      }))));
      const emails = threads.flatMap((t) => t.people.map((p) => p.email));
      const known = await knownTo(clientFor(ctx), args.orgId, emails, emails.flatMap((e) => businessDomain(e) ?? []));
      await ctx.runMutation(internal.conversationPeople.settle, { orgId: args.orgId, userId: args.userId, lease: args.lease, threads, knownEmails: [...known.emails], knownDomains: [...known.domains] });
    }
    await ctx.runMutation(internal.conversationExtract.startDue, { listing: true });
    return null;
  },
});

const spokeV = v.object({ at: v.number(), by: v.union(v.literal("them"), v.literal("you"), v.literal("team")) });

/** Suggest the threads' unknown people and companies, and mark the threads looked at. */
export const settle = internalMutation({
  args: {
    orgId: v.id("organizations"), userId: v.id("users"), lease: v.number(), knownEmails: v.array(v.string()), knownDomains: v.array(v.string()),
    threads: v.array(v.object({ conversationId: v.id("conversations"), people: v.array(v.object({ email: v.string(), name: v.union(v.string(), v.null()), spoke: spokeV })) })),
  },
  handler: async (ctx, args): Promise<null> => {
    const connected = await chatgptConnected(ctx, args.userId);
    for (const { conversationId, people } of args.threads) {
      const c = await ctx.db.get(conversationId);
      // A message that came meanwhile set its own time: the thread is looked at again then.
      if (!c || c.extractDueAt !== args.lease) continue;
      // Their plan was connected meanwhile: it looks through the thread instead.
      if (connected) {
        await ctx.db.patch(c._id, { extractDueAt: Date.now() });
        continue;
      }
      const closed = await conversationClosed(ctx, c._id);
      if (!closed && people.length) {
        const latest = (domain: string) => people.filter((p) => businessDomain(p.email) === domain).reduce((a, b) => (b.spoke.at > a.spoke.at ? b : a)).spoke;
        const planned = planSuggestions({
          callKey: c._id, attendees: people.map((p) => ({ email: p.email, name: p.name ?? p.email })), knownEmails: new Set(args.knownEmails), knownDomains: new Set(args.knownDomains),
          hasDeal: true, recent: true, read: { companyNames: {}, titles: {}, opportunity: null },
        });
        await recordSuggestions(ctx, {
          orgId: args.orgId, userId: args.userId, conversationId: c._id, fromInbox: true, reason: "suggested",
          suggestions: planned.map((s) => ({ ...s, spoke: s.kind === "account" ? latest(s.key) : people.find((p) => p.email === s.key)!.spoke })),
        });
      }
      await ctx.db.patch(c._id, { extractDueAt: undefined, extractAttempts: undefined, extractSkipped: closed ?? (people.length ? SKIP.listed : SKIP.oneWay) });
    }
    return null;
  },
});
