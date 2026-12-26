/**
 * Companies, people and deals a meeting suggests adding (lib/calls/suggestions.ts plans them;
 * convex/callFactActions.ts records them). Nothing is created until the person whose meeting it
 * was picks what to add. Creating matches the register again first (a company by domain, a
 * person by email), so a record someone added since is reused, never doubled. A person joins
 * their company, the deal puts them on it, and the meeting is logged on all of them. Only admins
 * and managers create the deal part, as for every deal.
 */
import { can } from "./lib/capabilities";
import { ConvexError, v, type Infer } from "convex/values";
import { action, internalMutation, internalQuery, mutation, query, type ActionCtx, type MutationCtx, type QueryCtx } from "./_generated/server";
import { api, internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { currentMemberInOrg, getCurrentUser, memberInOrg, requireUser } from "./lib";
import { callerClient, clientFor, requireCaller } from "./records";
import { may, refuseLockedWrite, seesDealCompany, type Access } from "./lib/access";
import { accessFor, dealVisible, requireWriteAccess, type PendingSight } from "./permissions";
import { edgeStore } from "./associations";
import { createDealAsUser, saveDealEdit } from "./deals";
import { orgPipelines } from "./pipelines";
import { dealCloseDateError } from "./lib/pipelines";
import { applyEdgeCommand } from "./lib/objects/associations";
import { dealOfStream, mayEdit, setDealRoles } from "./dealCommittee";
import { evidenceOf, linkToDeal } from "./dealGaps";
import { callReader, suggestsTo } from "./lib/modules/transcripts";
import { candidateDeals } from "./granola";
import { chatgptConnected } from "./chatgptAuth";
import { conversationClosed } from "./conversations";
import { calendarReadV, openRead, readSoon } from "./lib/calendar/feeds";
import { pickDeal } from "./lib/calls/granola";
import { callNotes, isBroughtIn } from "./lib/calls/broughtIn";
import { firstEmailsFrom } from "./lib/buyerReplies";
import { waitingSuggestions } from "./lib/calls/waiting";
import { nameFromDomain, type PlannedSuggestion, type SuggestionReason } from "./lib/calls/suggestions";
import type { Spoke } from "./lib/conversations/extract";
import { companyDomainOf } from "./lib/calls/whoIs";
import { modelSettings } from "./lib/recipes";
import { defaultModel } from "../recipes/index.ts";

type SuggestionLink = { href: string | null; external: boolean };
type ListedSuggestion = {
  id: Id<"callSuggestions">; kind: Doc<"callSuggestions">["kind"]; values: Doc<"callSuggestions">["values"]; evidence: string | null;
  research: Doc<"callSuggestions">["research"] | null; via: Doc<"callSuggestions">["via"] | null; existing: boolean; link: SuggestionLink | null;
  /** Listed from a mailbox because both sides wrote: when they last spoke, and who wrote last. */
  spoke?: Spoke;
};
type ListedGroup = {
  /** A call someone brought in: whether the company it was with is known, which the people it names join. */
  hasCompany?: boolean;
  key: string; callId: Id<"callRecordings"> | null; conversationId: Id<"conversations"> | null; dealStreamId: string | null; meetingUrl: string | null;
  source: "call" | "email" | "linkedin" | "deal" | "calendar" | null; title: string; at: number; suggestions: ListedSuggestion[];
};

/** Pending suggestions looked through for a deal that already waits with a company: the latest, a mailbox's list aside. */
const PENDING_MAX = 500;
/** Members waiting on one company or person, at most. */
const SAME_KEY_MAX = 50;
/** Suggestions one create takes. */
const CREATE_MAX = 25;
/** Suggestions one dismiss takes: a reviewer's "Dismiss selected" over a filtered list. */
const DISMISS_MAX = 250;

/**
 * The meeting, conversation or deal (its missing company and people) a suggestion is for: listed and created one at a
 * time. A person's threads with one company count as one conversation, so its people and its one deal stay together.
 */
const sourceOf = (s: Doc<"callSuggestions">) => (s.dealId ? `deal:${s.dealId}` : s.meetingStreamId ? `meeting:${s.meetingStreamId}` : s.calendarEvent ? `event:${s.calendarEvent.icalUid}` : s.callId ?? (s.counterpart ? `with:${s.counterpart}` : `conversation:${s.conversationId}`));

const kind = v.union(v.literal("account"), v.literal("contact"), v.literal("deal"), v.literal("update"));
const values = v.object({
  name: v.optional(v.string()), domain: v.optional(v.string()), email: v.optional(v.string()), title: v.optional(v.string()),
  amount: v.optional(v.number()), closeDate: v.optional(v.string()), nextStep: v.optional(v.string()),
  linkedinUrl: v.optional(v.string()), companyName: v.optional(v.string()),
});
const research = v.object({
  status: v.union(v.literal("found"), v.literal("not_found")), at: v.number(),
  quote: v.optional(v.string()), sourceUrl: v.optional(v.string()),
});
const identity = v.object({
  fullName: v.string(), title: v.optional(v.string()), companyName: v.string(), companyDomain: v.string(),
  linkedinUrl: v.optional(v.string()), quote: v.string(), sourceUrl: v.string(),
});

/**
 * Record a meeting's or a conversation's suggestions for `userId`: pass `callId` or `conversationId`. A key
 * already suggested in the workspace (pending, created or dismissed) is not suggested again: one open
 * suggestion per company or person, and a dismissal sticks. One that waits for a teammate is suggested to this member
 * too when their own thread has a deal, which needs its company and people; whoever accepts first settles both. A meeting also keeps why it suggested what it
 * did; a conversation keeps that on its own row. Several threads with one company are one deal at most: the latest
 * thread's replaces the one still waiting. What a mailbox's list (convex/conversationPeople.ts) and a plan's read say of
 * one company or person is one suggestion: whichever comes second adds to it.
 */
export const record = internalMutation({
  args: {
    orgId: v.id("organizations"), userId: v.id("users"),
    callId: v.optional(v.id("callRecordings")), conversationId: v.optional(v.id("conversations")), meetingStreamId: v.optional(v.string()),
    calendarEvent: v.optional(v.object({ icalUid: v.string(), title: v.string(), startAt: v.number() })),
    /** The calendar read it comes from: a later one, or none after a disconnect, has the say. */
    calendarRead: v.optional(calendarReadV),
    suggestions: v.array(v.object({ kind, key: v.string(), values, evidence: v.optional(v.string()), research: v.optional(research), matchId: v.optional(v.string()) })),
    /** Read from an inbox its owner may close; an email they logged themselves by BCC has none. */
    fromInbox: v.optional(v.literal(true)),
    reason: v.union(v.literal("suggested"), v.literal("not_our_meeting"), v.literal("no_one_else"), v.literal("all_known")),
  },
  handler: (ctx, args): Promise<number> => recordSuggestions(ctx, args),
});

type Recorded = {
  orgId: Id<"organizations">; userId: Id<"users">;
  callId?: Id<"callRecordings">; conversationId?: Id<"conversations">; meetingStreamId?: string; calendarEvent?: { icalUid: string; title: string; startAt: number };
  calendarRead?: Infer<typeof calendarReadV>;
  suggestions: Array<PlannedSuggestion & { /** From a mailbox's list, not a plan's read. */ spoke?: Spoke }>;
  fromInbox?: true; reason: SuggestionReason;
};

/** What a later look at the same person or company adds to the member's own waiting suggestion. */
function addedTo(held: Doc<"callSuggestions">, s: Recorded["suggestions"][number], conversationId: Id<"conversations">): Partial<Doc<"callSuggestions">> | null {
  if (held.status !== "pending" || !held.conversationId || held.dealId) return null;
  if (s.spoke) return held.spoke && held.spoke.at < s.spoke.at ? { spoke: s.spoke, ...(held.evidence ? {} : { conversationId }) } : null;
  if (!held.spoke) return null;
  // A name the list had to make up, from an address or a domain, gives way to one that was read.
  const made = held.kind === "account" || !held.values.name || held.values.name === held.values.email;
  return {
    values: { ...held.values, ...(made && s.values.name ? { name: s.values.name } : {}), ...(s.values.title ? { title: s.values.title } : {}) },
    ...(s.evidence ? { evidence: s.evidence, conversationId } : {}),
  };
}

/** `record`, for a mutation that keeps suggestions with other changes. */
export async function recordSuggestions(ctx: MutationCtx, args: Recorded): Promise<number> {
  if (args.calendarRead && !await openRead(ctx, args.calendarRead)) return 0;
  if ([args.callId, args.conversationId, args.meetingStreamId, args.calendarEvent].filter(Boolean).length !== 1) throw new ConvexError("Suggestions come from one meeting or one conversation");
  const from = args.callId ? { callId: args.callId } : args.meetingStreamId ? { meetingStreamId: args.meetingStreamId } : args.calendarEvent ? { calendarEvent: args.calendarEvent } : { conversationId: args.conversationId! };
  if (args.callId) {
    const call = await ctx.db.get(args.callId);
    // The meeting was deleted (Granola disconnected) while it was being read: suggest nothing from it.
    if (!call || call.orgId !== args.orgId) return 0;
    const metadata = (call.sourceMetadata ?? {}) as Record<string, unknown>;
    await ctx.db.patch(call._id, { sourceMetadata: { ...metadata, suggestionCheck: { reason: args.reason, count: args.suggestions.length, at: Date.now() } } });
    // Read again (they connected a plan since, or asked): what still waits from it is replaced by this read.
    if (isBroughtIn(call)) {
      for (const s of await ctx.db.query("callSuggestions").withIndex("by_callId", (q) => q.eq("callId", call._id)).take(200)) {
        if (s.status === "pending" && !s.dealId) await ctx.db.delete(s._id);
      }
    }
  }
  const conversation = args.conversationId ? await ctx.db.get(args.conversationId) : null;
  // Erased ("Delete what was read"), or reading was turned off, while it was being read: suggest nothing from it.
  if (args.conversationId && (!conversation || (args.fromInbox && await conversationClosed(ctx, args.conversationId)))) return 0;
  const withDeal = conversation !== null && args.suggestions.some((s) => s.kind === "deal");
  const counterpart = conversation ? conversation.counterpart.domain ?? args.suggestions.find((s) => s.values.domain)?.values.domain ?? conversation.counterpart.email : undefined;
  // Who wrote to its owner first and is no buyer to them (firstEmails.no) is not suggested as one.
  if (args.fromInbox && conversation?.counterpart.email && (await firstEmailsFrom(ctx, args.orgId, args.userId, conversation.counterpart.email.toLowerCase())).some((n) => n.firstEmail?.state === "no")) return 0;
  let added = 0;
  for (const s of args.suggestions) {
    const seen = await ctx.db.query("callSuggestions").withIndex("by_orgId_and_kind_and_key", (q) => q.eq("orgId", args.orgId).eq("kind", s.kind).eq("key", s.key)).take(SAME_KEY_MAX);
    const own = args.conversationId && seen.find((x) => x.userId === args.userId && x.status === "pending");
    const more = own && addedTo(own, s, args.conversationId!);
    if (more) await ctx.db.patch(own._id, more);
    if (seen.some((x) => !withDeal || x.userId === args.userId || x.status !== "pending")) continue;
    if (s.kind === "deal" && conversation && counterpart) {
      const waiting = await ctx.db.query("callSuggestions")
        .withIndex("by_orgId_and_userId_and_status_and_spoke_at", (q) => q.eq("orgId", args.orgId).eq("userId", args.userId).eq("status", "pending").eq("spoke.at", undefined)).order("desc").take(PENDING_MAX);
      const other = waiting.find((w) => w.kind === "deal" && w.counterpart === counterpart);
      const others = other?.conversationId ? await ctx.db.get(other.conversationId) : null;
      if (other && others && others.lastMessageAt > conversation.lastMessageAt) continue;
      if (other) await ctx.db.patch(other._id, { status: "dismissed", decidedAt: Date.now() });
    }
    await ctx.db.insert("callSuggestions", { orgId: args.orgId, ...from, ...(s.spoke ? { counterpart: s.values.domain ?? s.key } : counterpart ? { counterpart } : {}), userId: args.userId, ...s, status: "pending", createdAt: Date.now() });
    added++;
  }
  return added;
}

export async function canDecide(ctx: QueryCtx, user: Doc<"users">, access: Access, suggestion: Doc<"callSuggestions">) {
  if (suggestion.orgId !== user.orgId || suggestion.status !== "pending") return false;
  if (!suggestion.dealId) return suggestion.userId === user._id;
  const deal = await dealOfStream(ctx, user.orgId, suggestion.dealId);
  return deal !== null && dealVisible(access, deal) && mayEdit(user, deal) && may(access, "deal", "edit");
}

/** The signed-in person's pending suggestions, by meeting or conversation, newest first. */
export const mine = query({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user) return { canCreateDeals: false, canResearch: false, groups: [] };
    const access = await accessFor(ctx, user);
    const reader = callReader(ctx, user.orgId, access);
    const { rows } = await waitingSuggestions(ctx, user);
    const bySource = new Map<string, Doc<"callSuggestions">[]>();
    for (const r of rows) bySource.set(sourceOf(r), [...(bySource.get(sourceOf(r)) ?? []), r]);
    const groups = (await Promise.all([...bySource].map(async ([key, items]): Promise<ListedGroup | null> => {
      const dealStream = items[0]!.dealId;
      if (dealStream) {
        // A deal's missing company and people: gone once the deal closes or has its company.
        const deal = await dealOfStream(ctx, user.orgId, dealStream);
        const open = deal && !deal.isClosed && deal.archivedAt === undefined ? items.filter((s) => s.kind === "stage" || (seesDealCompany(access) && (s.kind === "contact" || !deal.companyId))) : [];
        if (!deal || !dealVisible(access, deal) || !open.length) return null;
        return {
          key, callId: null, conversationId: null, dealStreamId: dealStream, meetingUrl: null, source: "deal" as const,
          title: deal.name, at: Math.max(...open.map((s) => s.createdAt)),
          suggestions: await Promise.all(open.sort((a, b) => Number(a.kind === "contact") - Number(b.kind === "contact")).map(async (s) => {
            const { evidence, ...link } = await evidenceOf(ctx, reader, s);
            return { id: s._id, kind: s.kind, values: s.values, evidence, research: s.research ?? null, via: s.via ?? null, existing: Boolean(s.matchId), link };
          })),
        };
      }
      const callId = items[0]!.callId;
      const recorded = callId ? await ctx.db.get(callId) : null;
      // Someone else's call, when its meeting is with someone they can't see, names nothing here.
      const call = recorded && await suggestsTo(reader, recorded) ? recorded : null, unnamed = recorded !== null && !call;
      // The latest of the threads. One erased since ("Delete what was read") leaves its suggestions without a source.
      const threads = await Promise.all([...new Set(items.flatMap((s) => (s.conversationId ? [s.conversationId] : [])))].map((id) => ctx.db.get(id)));
      const conversation = threads.reduce((latest, c) => (c && (!latest || c.lastMessageAt > latest.lastMessageAt) ? c : latest), null);
      // From a mailbox's list: a company's people come from several threads, so it goes by the company.
      const listed = items.filter((s) => s.spoke);
      const company = listed.length ? items.find((s) => s.kind === "account")?.values.name ?? listed.flatMap((s) => (s.values.domain ? [s.values.companyName ?? nameFromDomain(s.values.domain)] : []))[0] ?? listed[0]!.values.name : undefined;
      const order = { update: 0, account: 1, contact: 2, deal: 3, stage: 4 } as const;
      return {
        key, callId: callId ?? null, conversationId: conversation ? conversation._id : null, dealStreamId: null,
        // The meeting in its notetaker (Granola's web link): Canon has no meeting page of its own.
        meetingUrl: call?.recordingUrl && /^https:\/\//.test(call.recordingUrl) ? call.recordingUrl : null,
        source: callId ? "call" as const : items[0]!.meetingStreamId || items[0]!.calendarEvent ? "calendar" as const : conversation?.channel ?? null,
        ...(call && isBroughtIn(call) ? { hasCompany: ((call.sourceMetadata as { accountIds?: unknown[] }).accountIds ?? []).length === 1 } : {}),
        title: call?.title ?? items[0]!.calendarEvent?.title ?? company ?? conversation?.counterpart.name ?? conversation?.counterpart.email ?? (callId || items[0]!.meetingStreamId ? "Meeting" : "Conversation"),
        at: listed.length ? Math.max(...listed.map((s) => s.spoke!.at)) : call?.callDate ? Date.parse(call.callDate) : (call?.createdAt ?? items[0]!.calendarEvent?.startAt ?? conversation?.lastMessageAt ?? Math.min(...items.map((s) => s.createdAt))),
        suggestions: items.sort((a, b) => order[a.kind] - order[b.kind] || (b.spoke?.at ?? 0) - (a.spoke?.at ?? 0)).map((s) => ({ id: s._id, kind: s.kind, values: s.values, evidence: unnamed ? null : s.evidence ?? null, research: s.research ?? null, via: null, existing: false, ...(s.spoke ? { spoke: s.spoke } : {}),
          // Said in another of the threads than the one the group opens.
          link: s.conversationId && s.conversationId !== conversation?._id && threads.some((c) => c?._id === s.conversationId) ? { href: `/dashboard/conversations/${s.conversationId}`, external: false } : null })),
      };
    }))).filter((g): g is ListedGroup => g !== null);
    return { canCreateDeals: can(user, "deals.write") && may(access, "deal", "create"), /** Something here can look up who someone is (callSuggestionActions.identify). */ canResearch: await chatgptConnected(ctx, user._id), groups: groups.sort((a, b) => b.at - a.at) };
  },
});

/** A pending person suggestion of the caller's, with what researching it needs: who, and their meeting. */
export const forIdentify = internalQuery({
  args: { orgId: v.id("organizations"), userId: v.id("users"), id: v.id("callSuggestions"), admitted: v.array(v.string()) },
  handler: async (ctx, args) => {
    const found = <T,>(value: T, pending: readonly PendingSight[] = []) => ({ pending: [...pending], value });
    const s = await ctx.db.get(args.id);
    if (!s || s.orgId !== args.orgId || s.userId !== args.userId || s.status !== "pending" || s.kind !== "contact") return found(null);
    const recorded = s.callId ? await ctx.db.get(s.callId) : null;
    const user = await memberInOrg(ctx, args.userId, args.orgId);
    const reader = user && callReader(ctx, args.orgId, await accessFor(ctx, user), new Set(args.admitted));
    // Someone from LinkedIn has no address to research: what they said about where they work is the lead, when the suggestion shows its quote.
    if (!s.values.email) {
      const quoted = !recorded || (reader && await suggestsTo(reader, recorded));
      return found(s.values.name && s.evidence && quoted ? { employer: { name: s.values.name, said: s.evidence } } : null, reader?.pending);
    }
    // The call's words are searched only for someone who may read them, whoever's call it is.
    const call = recorded && reader && await reader.callSeen(recorded) ? recorded : null;
    const metadata = (call?.sourceMetadata ?? {}) as Record<string, unknown>;
    const participants = Array.isArray(call?.participants) ? (call.participants as Array<Record<string, unknown>>) : [];
    const owner = participants.find((p) => p.role === "owner");
    return found({
      // A call someone brought in is searched for on their own plan alone.
      broughtIn: recorded !== null && isBroughtIn(recorded),
      person: { email: s.values.email, name: s.values.name ?? null },
      meeting: {
        title: call?.title ?? "Meeting",
        summary: typeof metadata.summary === "string" ? metadata.summary : null,
        transcript: call?.transcriptText ?? null,
        // Granola labels the owner's lines with their name (lib/calls/granola.ts meetingOf).
        ownerLabel: typeof owner?.name === "string" && owner.name ? owner.name : "Me",
        oneOnOne: participants.filter((p) => p.role === "attendee").length === 1,
        webUrl: typeof metadata.webUrl === "string" ? metadata.webUrl : null,
      },
    }, reader?.pending);
  },
});

/** What researching a person found: their employer becomes their company (added with them), or a "not found". */
export const setIdentity = internalMutation({
  args: { orgId: v.id("organizations"), id: v.id("callSuggestions"), identity: v.union(v.null(), identity) },
  handler: async (ctx, args) => {
    const s = await ctx.db.get(args.id);
    if (!s || s.orgId !== args.orgId || s.status !== "pending") return;
    const at = Date.now();
    const i = args.identity;
    if (!i) {
      await ctx.db.patch(s._id, { research: { status: "not_found", at } });
      return;
    }
    await ctx.db.patch(s._id, {
      values: {
        ...s.values,
        name: s.values.name && s.values.name.includes(" ") ? s.values.name : i.fullName,
        domain: i.companyDomain, companyName: i.companyName,
        ...(i.title && !s.values.title ? { title: i.title } : {}),
        ...(i.linkedinUrl ? { linkedinUrl: i.linkedinUrl } : {}),
      },
      research: { status: "found", at, quote: i.quote, sourceUrl: i.sourceUrl },
    });
  },
});

/** A member's pending LinkedIn people with no company and no research yet, for backfillEmployers. */
export const employerless = internalQuery({
  args: { orgId: v.id("organizations"), userId: v.id("users"), limit: v.number() },
  handler: async (ctx, args) => {
    const out: Id<"callSuggestions">[] = [];
    for await (const s of ctx.db.query("callSuggestions").withIndex("by_orgId_and_userId_and_status", (q) => q.eq("orgId", args.orgId).eq("userId", args.userId).eq("status", "pending"))) {
      if (s.kind === "contact" && !s.values.email && !s.values.domain && !s.research && s.evidence) out.push(s._id);
      if (out.length >= args.limit) break;
    }
    return out;
  },
});

/** A LinkedIn person's employer, placed through public sources from what they said: their company, added with them. */
export const setEmployer = internalMutation({
  args: { orgId: v.id("organizations"), id: v.id("callSuggestions"), company: v.union(v.null(), v.object({ companyName: v.string(), companyDomain: v.string(), quote: v.string(), sourceUrl: v.string() })) },
  handler: async (ctx, args) => {
    const s = await ctx.db.get(args.id);
    if (!s || s.orgId !== args.orgId || s.status !== "pending") return;
    const at = Date.now();
    const c = args.company;
    if (!c) {
      await ctx.db.patch(s._id, { research: { status: "not_found", at } });
      return;
    }
    await ctx.db.patch(s._id, {
      values: { ...s.values, domain: c.companyDomain, companyName: c.companyName },
      research: { status: "found", at, quote: c.quote, sourceUrl: c.sourceUrl },
    });
  },
});

/** Not these: dismissed suggestions are not made again. */
export const dismiss = mutation({
  args: { ids: v.array(v.id("callSuggestions")) },
  handler: async (ctx, args) => {
    const user = await requireUser(ctx);
    const access = await requireWriteAccess(ctx, user);
    for (const id of args.ids.slice(0, DISMISS_MAX)) {
      const s = await ctx.db.get(id);
      if (!s || !await canDecide(ctx, user, access, s)) continue;
      await ctx.db.patch(id, { status: "dismissed", decidedAt: Date.now() });
    }
  },
});

/** The caller's pending suggestions among `ids` (others read as missing). */
export const pendingOf = internalQuery({
  args: { orgId: v.id("organizations"), userId: v.id("users"), ids: v.array(v.id("callSuggestions")), alone: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const user = await currentMemberInOrg(ctx, args.orgId);
    if (!user || user._id !== args.userId) return [];
    const access = await accessFor(ctx, user);
    const out: Doc<"callSuggestions">[] = [];
    for (const id of args.ids.slice(0, CREATE_MAX)) {
      const s = await ctx.db.get(id);
      if (!s || !await canDecide(ctx, user, access, s)) continue;
      out.push(s);
    }
    // A deal needs its company and people: accepting a deal alone brings its conversation's pending ones along.
    // A change to a record Canon has is never needed, and never made unless it was picked.
    const dealSources = new Set(out.filter((s) => s.kind === "deal").map(sourceOf));
    if (dealSources.size && !args.alone) {
      const have = new Set(out.map((s) => s._id));
      const pending = await ctx.db
        .query("callSuggestions")
        .withIndex("by_orgId_and_userId_and_status", (q) => q.eq("orgId", args.orgId).eq("userId", args.userId).eq("status", "pending"))
        .take(1000);
      // A mailbox lists everyone at a company its owner wrote with: only those on the deal's own threads come along.
      const threads = await Promise.all(out.flatMap((s) => (s.kind === "deal" && s.conversationId ? [ctx.db.get(s.conversationId)] : [])));
      const onDeal = new Set(threads.flatMap((c) => [c?.counterpart.email, ...(c?.participants ?? []).map((p) => p.email)]).flatMap((e) => (e ? [e.toLowerCase()] : [])));
      for (const s of pending) if (!(s.spoke && s.values.email && !onDeal.has(s.values.email)) && !s.dealId && s.kind !== "deal" && s.kind !== "update" && !have.has(s._id) && dealSources.has(sourceOf(s)) && out.length < CREATE_MAX) out.push(s);
    }
    return out;
  },
});

/**
 * The deal part of a create, in one transaction: the deal in the default pipeline's first open
 * stage, the meeting's people on it, and the suggestions marked done.
 */
export const finish = internalMutation({
  args: {
    orgId: v.id("organizations"), userId: v.id("users"),
    created: v.array(v.object({ id: v.id("callSuggestions"), recordId: v.string() })),
    deal: v.optional(v.object({ id: v.id("callSuggestions"), name: v.string(), amount: v.optional(v.number()), closeDate: v.string(), nextStep: v.optional(v.string()), companyId: v.optional(v.string()), companyDomain: v.optional(v.string()), contactIds: v.array(v.string()) })),
    /** Companies behind the domains of the people added, their own suggestion ticked or not. */
    companies: v.optional(v.array(v.object({ domain: v.string(), recordId: v.string() }))),
    /** A deal's missing company and people, accepted: linked to it in the same transaction. */
    link: v.optional(v.object({ streamId: v.string(), companyId: v.optional(v.string()), contactIds: v.array(v.string()) })),
  },
  handler: async (ctx, args): Promise<{ dealStreamId: string | null; joined: boolean }> => {
    const user = await currentMemberInOrg(ctx, args.orgId);
    if (!user || user._id !== args.userId) throw new ConvexError("Not authenticated");
    const access = await requireWriteAccess(ctx, user);
    const decisions = [...args.created, ...(args.deal ? [{ id: args.deal.id }] : [])];
    for (const { id } of decisions) {
      const suggestion = await ctx.db.get(id);
      if (!suggestion || !await canDecide(ctx, user, access, suggestion)) throw new ConvexError("Suggestion is no longer available");
    }
    const now = Date.now();
    // Someone on a calendar event is known now: the event is a meeting at the next read, which starts at once.
    if ((await Promise.all(args.created.map((c) => ctx.db.get(c.id)))).some((s) => s?.calendarEvent)) await readSoon(ctx, args.orgId, user._id);
    let dealStreamId: string | null = null;
    if (args.link) {
      try {
        await linkToDeal(ctx, user, args.link.streamId, args.link);
      } catch (cause) {
        throw new ConvexError(cause instanceof Error ? cause.message : "The deal could not be changed");
      }
    }
    // A conversation's company or people got an open deal since it was suggested: they join that one, no second is made.
    // So does a call someone brought in: its company may only be known now.
    const origin = args.deal ? await ctx.db.get(args.deal.id) : null;
    const source = origin?.callId ? await ctx.db.get(origin.callId) : null;
    const fromConversation = Boolean(origin?.conversationId) || (source !== null && isBroughtIn(source));
    const open = args.deal && fromConversation
      ? pickDeal(await candidateDeals(ctx, args.orgId, access, args.deal.contactIds, args.deal.companyId ? [{ id: args.deal.companyId, ...(args.deal.companyDomain ? { domain: args.deal.companyDomain } : {}) }] : []))
      : null;
    if (args.deal && open) {
      dealStreamId = open.streamId;
      // Only those not on it: a role someone set on the deal, or a removal, stays as it is.
      const joined = await setDealRoles(ctx, args.orgId, user._id, open.streamId, args.deal.contactIds.map((contactId) => ({ contactId, role: "involved" as const, keep: true as const })));
      if (joined.error) throw new ConvexError(`An open deal with them is there already. ${joined.error}.`);
    } else if (args.deal) {
      const pipelines = await orgPipelines(ctx, args.orgId);
      const pipeline = pipelines.find((p) => p.isDefault) ?? pipelines[0];
      const stage = pipeline?.stages.find((s) => s.active && s.forecastCategory !== "closed_won" && s.forecastCategory !== "closed_lost");
      if (!stage) throw new ConvexError("The default pipeline has no open stage to start a deal in");
      const created = await createDealAsUser(ctx, user, {
        name: args.deal.name, closeDate: args.deal.closeDate, stage: stage.value,
        ...(args.deal.amount !== undefined ? { amount: args.deal.amount } : {}),
        ...(pipeline?.id ? { pipelineId: pipeline.id } : {}),
        ...(args.deal.companyId ? { companyId: args.deal.companyId } : {}),
      });
      dealStreamId = created.streamId;
      // createDealAsUser holds its own fields to the role's rules; the next step is set here, so it is checked here.
      if (args.deal.nextStep) refuseLockedWrite(access, "deal", ["nextStep"]);
      const row = args.deal.nextStep ? await ctx.db.get(created.dealId) : null;
      if (row && args.deal.nextStep) await saveDealEdit(ctx, row, { kind: "user", userId: user._id }, { nextStep: args.deal.nextStep });
      const edgeCtx = { orgId: args.orgId, source: { kind: "user" as const, ref: `user:${user._id}` }, actor: { kind: "user" as const, id: user._id }, now };
      for (const contactId of args.deal.contactIds) {
        const role = await applyEdgeCommand(edgeStore(ctx), edgeCtx, { op: "setRole", dealId: dealStreamId, contactId, role: "involved" });
        if (role.status === "invalid") throw new ConvexError(role.message);
      }
    }
    for (const c of [...args.created, ...(args.deal && dealStreamId ? [{ id: args.deal.id, recordId: dealStreamId }] : [])]) {
      const s = await ctx.db.get(c.id);
      if (s && s.status === "pending") await ctx.db.patch(c.id, { status: "created", recordId: c.recordId, decidedAt: now });
      if (s?.conversationId && !s.dealId && s.kind !== "deal") {
        // A teammate's suggestion of the same company or person is settled with it.
        for (const same of await ctx.db.query("callSuggestions").withIndex("by_orgId_and_kind_and_key", (q) => q.eq("orgId", args.orgId).eq("kind", s.kind).eq("key", s.key)).take(SAME_KEY_MAX)) {
          if (same.status === "pending") await ctx.db.patch(same._id, { status: "created", recordId: c.recordId, decidedAt: now });
        }
      }
      if (s?.conversationId && s.kind === "contact" && s.values.email) {
        await ctx.scheduler.runAfter(0, internal.conversations.matchPerson, { ownerUserId: user._id, orgId: args.orgId, email: s.values.email.toLowerCase(), contactId: c.recordId, conversationId: s.conversationId });
      }
    }
    for (const c of args.companies ?? []) {
      for (const same of await ctx.db.query("callSuggestions").withIndex("by_orgId_and_kind_and_key", (q) => q.eq("orgId", args.orgId).eq("kind", "account").eq("key", c.domain)).take(SAME_KEY_MAX)) {
        if (same.status === "pending" && same.conversationId && !same.dealId) await ctx.db.patch(same._id, { status: "created", recordId: c.recordId, decidedAt: now });
      }
    }
    return { dealStreamId, joined: Boolean(open) };
  },
});

/** `skipped`: people on personal email with no company on their meeting to add them to; their suggestions stay. */
type Created = { companies: number; people: number; /** Fields changed on records Canon has. */ updated: number; deal: string | null; /** The deal was open already: nothing new was made. */ joined: boolean; reused: number; skipped: string[] };

/** The register's company with this domain and person with this email, as anyone sees them, and whether the caller does. */
async function existing(ctx: ActionCtx, caller: { orgId: string; access: Parameters<typeof callerClient>[1]["access"] }, object: "account" | "contact", field: "domain" | "email", value: string) {
  const row = (await clientFor(ctx).listRegister(caller.orgId, object, { filter: [{ field, op: "eq", value }], limit: 1 })).rows[0];
  if (!row) return null;
  const seen = object === "account" ? await callerClient(ctx, caller).get(caller.orgId, row.id) : await callerClient(ctx, caller).getContact(caller.orgId, row.id);
  // Someone else's record the caller's role hides (CP14): not theirs to add to, and not shown.
  if (!seen) throw new ConvexError(`${object === "account" ? "A company with this domain" : "This person"} is already in the workspace, owned by someone your role cannot see`);
  return row.id;
}

/**
 * Create what the caller picked. `deal` overrides the suggested deal's name, amount (cents) and
 * close date. A person's company is created with them when the register has none.
 */
export const create = action({
  args: {
    ids: v.array(v.id("callSuggestions")),
    deal: v.optional(v.object({ name: v.optional(v.string()), amount: v.optional(v.number()), closeDate: v.optional(v.string()) })),
    /** Websites the reviewer gave for companies the meeting named but research could not identify, and for people with no company. */
    websites: v.optional(v.array(v.object({ id: v.id("callSuggestions"), domain: v.string() }))),
    /** Only what was picked: the reviewer had the whole call's suggestions before them and left the others out. */
    alone: v.optional(v.boolean()),
  },
  handler: async (ctx, args): Promise<Created> => {
    const caller = await requireCaller(ctx);
    const orgId = caller.orgId as Id<"organizations">;
    const userId = caller.userId as Id<"users">;
    const picked: Doc<"callSuggestions">[] = await ctx.runQuery(internal.callSuggestions.pendingOf, { orgId, userId, ids: args.ids, ...(args.alone ? { alone: true } : {}) });
    if (!picked.length) throw new ConvexError("Nothing to create: these suggestions are gone or already handled");
    if (picked.some((s) => s.kind === "stage")) throw new ConvexError("Accept a stage change on its own (stageSuggestions.accept)");
    if (new Set(picked.map(sourceOf)).size > 1) throw new ConvexError("Create one meeting's suggestions at a time");
    // A deal's proposals carry the thread they came from as evidence only: nothing is logged on it from here.
    const gap = picked[0]!.dealId;
    const callId = gap ? undefined : picked[0]!.callId;
    const kinds = new Set(picked.map((s) => s.kind));
    const needs: Array<["account" | "contact" | "deal", "create"]> = [
      ...(kinds.has("account") || kinds.has("contact") ? [["account", "create"] as ["account", "create"]] : []),
      ...(kinds.has("contact") ? [["contact", "create"] as ["contact", "create"]] : []),
      ...(kinds.has("deal") ? [["deal", "create"] as ["deal", "create"]] : []),
    ];
    // What the call says of records Canon has is the person's own edit of each, held to everything an edit is.
    const updates = picked.filter((s) => s.kind === "update");
    const refused = needs.find(([object, op]) => !may(caller.access, object, op));
    if (refused) throw new ConvexError(`Your role cannot ${refused[1]} ${refused[0]} records`);
    if (kinds.has("deal") && !can(caller, "deals.write")) throw new ConvexError("Only admins and managers can create deals; leave the deal unticked");
    if (gap && !may(caller.access, "deal", "edit")) throw new ConvexError("Your role cannot edit deal records");
    const gapDeal = gap ? await ctx.runQuery(internal.dealGaps.dealOf, { orgId, streamId: gap, requireEditor: true }) : null;
    if (gap && !gapDeal) throw new ConvexError("This deal is closed or gone");
    if (gapDeal?.companyId && kinds.has("contact")) {
      refuseLockedWrite(caller.access, "deal", ["companyId"]);
      if (!await callerClient(ctx, caller).get(caller.orgId, gapDeal.companyId)) {
        throw new ConvexError("The deal's company is not in the workspace, or your role cannot see it");
      }
    } else if (gapDeal && (kinds.has("account") || kinds.has("contact"))) refuseLockedWrite(caller.access, "deal", ["companyId"]);
    // The fields each record gets, held to the role's field rules as records.upsert holds them (CP14b): a hidden or
    // read-only field is not written through a suggestion either. accountId and accountDomain are links, not fields.
    if (kinds.has("account") || kinds.has("contact")) refuseLockedWrite(caller.access, "account", ["domain", "name", "ownerId"]);
    for (const s of picked.filter((x) => x.kind === "contact")) refuseLockedWrite(caller.access, "contact", ["fullName", ...(s.values.email ? ["email"] : []), ...(s.values.title ? ["title"] : []), ...(s.values.linkedinUrl ? ["linkedinUrl"] : [])]);

    const dealSuggestion = picked.find((x) => x.kind === "deal");
    const proposedCloseDate = args.deal?.closeDate ?? dealSuggestion?.values.closeDate;
    if (dealSuggestion && proposedCloseDate !== undefined) {
      refuseLockedWrite(caller.access, "deal", ["closeDate"]);
      const dateError = dealCloseDateError(proposedCloseDate);
      if (dateError) throw new ConvexError(dateError);
    }

    const client = clientFor(ctx);
    const created: Array<{ id: Id<"callSuggestions">; recordId: string }> = [];
    for (const { _id, matchId, values: { nextStep, closeDate, title } } of updates) {
      const object = title !== undefined ? "contact" : "deal";
      const change = Object.fromEntries(Object.entries({ nextStep, closeDate, title }).filter(([, x]) => x !== undefined)) as Record<string, string>;
      if (object === "deal" && closeDate !== undefined) { const wrong = dealCloseDateError(closeDate); if (wrong) throw new ConvexError(wrong); }
      const saved = await ctx.runAction(api.objects.writeScoped, { object, ...(object === "deal" ? { streamId: matchId as Id<"canonEntities"> } : { id: matchId! }), values: change });
      if (saved.status !== "applied" && saved.status !== "unchanged") {
        throw new ConvexError(saved.status === "invalid" ? saved.errors.map((e) => e.message).join("; ") : "The record changed meanwhile; try again");
      }
      created.push({ id: _id, recordId: matchId! });
    }
    const companyByDomain = new Map<string, string>();
    const skipped: string[] = [];
    const corrected = new Map<string, string>();
    /** The companies the reviewer picked (not those added only as a person's employer): the first is a deal's company. */
    const picks = new Set<string>();
    let reused = 0;
    let companies = 0;
    let people = 0;

    const companyFor = async (domain: string, name: string, suggestionId: string): Promise<string> => {
      const known = companyByDomain.get(domain) ?? (await existing(ctx, caller, "account", "domain", domain));
      if (known) {
        companyByDomain.set(domain, known);
        return known;
      }
      const up = await client.upsertAccounts(caller.orgId, { source: "api", idempotencyKey: `callsuggestion:${suggestionId}`, fill: "missing", keepExisting: true, records: [{ domain, name, ownerId: userId }] });
      if (!up.ids[0]) throw new ConvexError(`${name} could not be created: ${up.rejected?.[0]?.reason ?? "refused"}`);
      if (up.created === 0 || up.redirected) {
        if (!await callerClient(ctx, caller).get(caller.orgId, up.ids[0])) throw new ConvexError("Your role cannot see the matching company.");
      } else companies++;
      companyByDomain.set(domain, up.ids[0]);
      return up.ids[0];
    };

    for (const s of picked.filter((x) => x.kind === "account")) {
      // A company the CRM has already: linked as it is, once the caller is shown to see it (CP14).
      if (s.matchId) {
        if (!(await callerClient(ctx, caller).get(caller.orgId, s.matchId))) throw new ConvexError(`${s.values.name ?? "This company"} is not in the workspace, or your role cannot see it`);
        if (s.values.domain) companyByDomain.set(s.values.domain, s.matchId);
        picks.add(s.matchId);
        reused++;
        created.push({ id: s._id, recordId: s.matchId });
        continue;
      }
      const given = args.websites?.find((w) => w.id === s._id)?.domain;
      // A website the reviewer typed wins over research's guess.
      const domain = companyDomainOf(given ?? null) ?? s.values.domain;
      if (!domain) {
        if (given) throw new ConvexError(`"${given}" is not a website domain, such as acme.com`);
        skipped.push(`${s.values.name ?? "a company"} (add its website)`);
        continue;
      }
      // The reviewer corrected research's guess: the company's people follow it, not the guess.
      if (s.values.domain && s.values.domain !== domain) corrected.set(s.values.domain, domain);
      const before = companies;
      const id = await companyFor(domain, s.values.name ?? domain, s._id);
      picks.add(id);
      if (companies === before) reused++;
      created.push({ id: s._id, recordId: id });
    }
    const contactIds: string[] = [];
    const accountNames = new Map(picked.filter((x) => x.kind === "account" && x.values.domain).map((x) => [x.values.domain!, x.values.name ?? nameFromDomain(x.values.domain!)]));
    // The company a person on personal email joins: the one candidate, decided once before anyone is added so the
    // order of people cannot change it. Candidates are the companies added or matched just above and the meeting's
    // (or conversation's) companies the caller can still see (CP14); with none, or more than one, there is none to guess.
    const conversationId = gap ? undefined : (dealSuggestion ?? picked[0]!).conversationId;
    const origin = callId ? await ctx.runQuery(internal.callSuggestions.callContext, { orgId, callId })
      : conversationId ? await conversationOrigin(ctx, caller, conversationId) : null;
    const meetingAccounts = origin?.accountIds ?? [];
    const visibleMeeting = (await Promise.all(meetingAccounts.map(async (id) => ((await callerClient(ctx, caller).get(caller.orgId, id)) ? id : null)))).filter((id): id is string => id !== null);
    const candidates = new Set([...picks, ...companyByDomain.values(), ...visibleMeeting]);
    // A deal's person with no company of their own joins the deal's company, or the one accepted with them.
    if (gapDeal?.companyId) candidates.add(gapDeal.companyId);
    let fallback = candidates.size === 1 ? [...candidates][0] : undefined;
    // A deal with no company yet: its person joins the company proposed for the deal, created with them.
    const dealCompanyDomain = gap && !fallback && !candidates.size && picked.some((x) => x.kind === "contact" && !x.values.domain && !x.matchId)
      ? await ctx.runQuery(internal.dealGaps.companyDomainOf, { orgId, streamId: gap }) : null;
    for (const s of picked.filter((x) => x.kind === "contact")) {
      // Someone the meeting named has no address: matched by nothing, created under their company.
      const email = s.values.email;
      if (s.matchId && !(await callerClient(ctx, caller).getContact(caller.orgId, s.matchId))) throw new ConvexError(`${s.values.name ?? "This person"} is not in the workspace, or your role cannot see them`);
      const known = s.matchId ?? (email ? await existing(ctx, caller, "contact", "email", email) : null);
      if (known) {
        reused++;
        contactIds.push(known);
        created.push({ id: s._id, recordId: known });
        continue;
      }
      // Every person belongs to a company: their own, the website the reviewer gave for it (a LinkedIn conversation
      // names no company), else the one company being added or matched on this meeting.
      const given = args.websites?.find((w) => w.id === s._id)?.domain;
      const typed = s.values.domain ? null : companyDomainOf(given ?? null);
      if (given && !s.values.domain && !typed) throw new ConvexError(`"${given}" is not a website domain, such as acme.com`);
      const domain = s.values.domain ? corrected.get(s.values.domain) ?? s.values.domain : typed ?? undefined;
      if (!domain && !fallback && dealCompanyDomain) fallback = await companyFor(dealCompanyDomain, nameFromDomain(dealCompanyDomain), `${s._id}:company`);
      const accountId = domain ? await companyFor(domain, accountNames.get(domain) ?? s.values.companyName ?? nameFromDomain(domain), `${s._id}:company`)
        // Whom a mailbox lists at a personal address may work anywhere, also not at the company others on the thread do.
        : s.spoke ? undefined : fallback;
      if (!accountId) {
        skipped.push(s.values.name ?? email ?? "someone");
        continue;
      }
      const up = await client.upsertContacts(caller.orgId, {
        source: "api", idempotencyKey: `callsuggestion:${s._id}`, fill: "missing", keepExisting: true,
        records: [{
          fullName: s.values.name ?? email ?? "Unknown", ...(email ? { email } : {}), ...(accountId ? { accountId } : {}),
          ...(s.values.title ? { title: s.values.title } : {}), ...(s.values.linkedinUrl ? { linkedinUrl: s.values.linkedinUrl } : {}),
        }],
      });
      const id = up.ids[0];
      if (!id) throw new ConvexError(`${s.values.name ?? email} could not be created: ${up.rejected?.[0]?.reason ?? "refused"}`);
      if (up.created === 0 || up.redirected) {
        if (!await callerClient(ctx, caller).getContact(caller.orgId, id)) throw new ConvexError("Your role cannot see the matching person.");
        reused++;
      } else {
        people++;
        const linked = await ctx.runMutation(internal.associations.apply, { orgId, userId, command: { op: "link", fromId: id, toId: accountId, primary: true }, seed: accountId });
        if (linked.status === "invalid") throw new ConvexError(linked.message);
      }
      contactIds.push(id);
      created.push({ id: s._id, recordId: id });
    }

    // The deal's company: the one created or matched here, else the existing company of the meeting's or the
    // conversation's people; they are on the deal with the people added here.
    let deal: { id: Id<"callSuggestions">; name: string; amount?: number; closeDate: string; nextStep?: string; companyId?: string; contactIds: string[] } | undefined;
    if (dealSuggestion) {
      let companyId = [...companyByDomain.values()][0] ?? visibleMeeting[0];
      const originContacts = origin?.contactIds ?? [];
      const visibleOriginContacts = (await Promise.all(originContacts.map(async (id) => ((await callerClient(ctx, caller).getContact(caller.orgId, id)) ? id : null)))).filter((id): id is string => id !== null);
      const onDeal = [...new Set([...contactIds, ...visibleOriginContacts])];
      // A conversation's deal is never made without a company or anyone on it: its company was suggested to a teammate,
      // or dismissed, so the one behind its address comes along; with none to name, the deal waits with its person.
      const counterpartDomain = conversationId ? companyDomainOf(dealSuggestion.counterpart ?? null) : null;
      if (!companyId && counterpartDomain) {
        if (!may(caller.access, "account", "create")) throw new ConvexError("Your role cannot create account records");
        refuseLockedWrite(caller.access, "account", ["domain", "name", "ownerId"]);
        companyId = await companyFor(counterpartDomain, nameFromDomain(counterpartDomain), `${dealSuggestion._id}:company`);
      }
      // An open deal a CRM synced may be tied to the company by its domain alone.
      const companyDomain = companyId ? [...companyByDomain].find(([, id]) => id === companyId)?.[0] ?? (await callerClient(ctx, caller).get(caller.orgId, companyId))?.account.domain : undefined;
      const meetingDay = origin?.day ?? new Date().toISOString().slice(0, 10);
      const closeDays = origin?.defaultCloseDays ?? defaultModel("calls.model").defaultCloseDays;
      const closeDate = proposedCloseDate ?? new Date(Date.parse(meetingDay) + closeDays * 86_400_000).toISOString().slice(0, 10);
      const amount = args.deal?.amount ?? dealSuggestion.values.amount;
      if (conversationId && !companyId && !onDeal.length) skipped.push(dealSuggestion.values.name ?? "a deal");
      else deal = {
        id: dealSuggestion._id, name: (args.deal?.name ?? dealSuggestion.values.name ?? "New deal").trim(), closeDate,
        ...(amount !== undefined ? { amount } : {}),
        ...(dealSuggestion.values.nextStep ? { nextStep: dealSuggestion.values.nextStep } : {}),
        ...(companyId ? { companyId } : {}), ...(companyDomain ? { companyDomain } : {}),
        contactIds: onDeal,
      };
    }
    const link = gap ? { streamId: gap, contactIds, ...(gapDeal?.companyId ? {} : picks.size || companyByDomain.size ? { companyId: [...picks, ...companyByDomain.values()][0]! } : {}) } : undefined;
    const done = await ctx.runMutation(internal.callSuggestions.finish, { orgId, userId, created, ...(deal ? { deal } : {}), ...(link ? { link } : {}), ...(!gap && companyByDomain.size ? { companies: [...companyByDomain].map(([domain, recordId]) => ({ domain, recordId })) } : {}) });

    // The meeting is logged on everything it is now about (granola.logMeeting picks the open deal, the new one included).
    const call = callId && updates.length < picked.length ? await ctx.runQuery(internal.callSuggestions.callContext, { orgId, callId }) : null;
    if (callId && call) {
      const companies = [...new Set([...call.accountIds, ...companyByDomain.values()])].map((id) => ({ id }));
      await ctx.runMutation(internal.granola.logMeeting, {
        orgId, userId, callId, title: call.title, startAt: call.startAt, notes: call.notes,
        contactIds: [...new Set([...call.contactIds, ...contactIds])], companies, ...(call.broughtIn && done.dealStreamId ? { dealStreamId: done.dealStreamId } : {}),
      });
    }
    if (client.mode === "http") {
      const heads = await ctx.runQuery(internal.ledgerFeed.shardHeadsOf, { orgId });
      await client.nudgeProjector(caller.orgId, heads, process.env.CONVEX_SITE_URL, { wait: true });
    }
    return { companies, people, updated: updates.length, deal: done.dealStreamId, joined: done.joined, reused, skipped };
  },
});

/**
 * The records a conversation is already about, as the caller sees them (CP14): its matched people, or the person and
 * company behind its address when they were added since, and their companies; and the day it was last active and when a deal it suggests closes. Null once it was erased.
 */
async function conversationOrigin(ctx: ActionCtx, caller: Parameters<typeof callerClient>[1], conversationId: Id<"conversations">) {
  const c = await ctx.runQuery(internal.callSuggestions.conversationContext, { orgId: caller.orgId as Id<"organizations">, conversationId });
  if (!c) return null;
  const client = callerClient(ctx, caller);
  const rowOf = async (object: "account" | "contact", field: "domain" | "email", value: string | null) =>
    (value ? (await clientFor(ctx).listRegister(caller.orgId, object, { filter: [{ field, op: "eq", value }], limit: 1 })).rows[0]?.id : undefined);
  const known = c.contactIds.length ? c.contactIds : [await rowOf("contact", "email", c.email)].flatMap((id) => (id ? [id] : []));
  const people = (await Promise.all(known.map((id) => client.getContact(caller.orgId, id)))).flatMap((x) => (x ? [x] : []));
  const own = people.map((x) => x.accountId).filter(Boolean);
  const companies = own.length ? [...new Set(own)] : [await rowOf("account", "domain", c.domain)].flatMap((id) => (id ? [id] : []));
  const accountIds = (await Promise.all(companies.map(async (id) => ((await client.get(caller.orgId, id)) ? id : null)))).filter((id): id is string => id !== null);
  return { day: c.day, defaultCloseDays: c.defaultCloseDays, contactIds: people.map((x) => x.id), accountIds };
}

/** A conversation's matched people, the day it was last active, and when a deal it suggests closes. */
export const conversationContext = internalQuery({
  args: { orgId: v.id("organizations"), conversationId: v.id("conversations") },
  handler: async (ctx, args) => {
    const c = await ctx.db.get(args.conversationId);
    if (!c || c.orgId !== args.orgId) return null;
    return {
      contactIds: c.contactIds, email: c.counterpart.email?.toLowerCase() ?? null, domain: c.counterpart.domain ?? null, day: new Date(c.lastMessageAt).toISOString().slice(0, 10),
      defaultCloseDays: (await modelSettings(ctx, args.orgId, "calls.model")).defaultCloseDays,
    };
  },
});

/** What re-logging a meeting needs: its records so far, its time and its notes; and when a deal it suggests closes. */
export const callContext = internalQuery({
  args: { orgId: v.id("organizations"), callId: v.id("callRecordings") },
  handler: async (ctx, args) => {
    const call = await ctx.db.get(args.callId);
    if (!call || call.orgId !== args.orgId) return null;
    const m = (call.sourceMetadata ?? {}) as Record<string, unknown>;
    const startAt = call.callDate ? Date.parse(call.callDate) : call.createdAt;
    return {
      title: call.title, startAt, day: new Date(startAt).toISOString().slice(0, 10),
      notes: callNotes(call), broughtIn: isBroughtIn(call),
      contactIds: Array.isArray(m.contactIds) ? (m.contactIds as string[]) : [],
      accountIds: Array.isArray(m.accountIds) ? (m.accountIds as string[]) : [],
      defaultCloseDays: (await modelSettings(ctx, args.orgId, "calls.model")).defaultCloseDays,
    };
  },
});
