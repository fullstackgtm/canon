/**
 * Calls someone brought in as text (convex/callImportActions.ts): what bringing one in reads first, how far Canon is
 * with reading it, the calls on a meeting with their words, and taking one out again with its text.
 */
import { ConvexError, v } from "convex/values";
import { internalMutation, internalQuery, mutation, query, type QueryCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { getCurrentUser, memberInOrg, requireUser } from "./lib";
import { can } from "./lib/capabilities";
import { accessFor, dealVisible, requireWriteAccess } from "./permissions";
import { recordVisibleTo, view } from "./objects";
import { callReader } from "./lib/modules/transcripts";
import { isBroughtIn, readableOnPlanOf, readingOf, type Reading } from "./lib/calls/broughtIn";
import { purgeCall } from "./lib/calls/purge";
import { hiddenFields, may, withoutHidden, type Access } from "./lib/access";
import { handedTo } from "./lib/calls/words";
import { compileTextSearch, saysAll, textAround } from "./lib/objects/textSearch";

const MEMBERS_MAX = 500;
/** Calls one meeting shows: a note and what someone brought in, with room to spare. */
const ON_MEETING_MAX = 5;
/** Meetings one brief asks about. */
const MEETINGS_WORDS_MAX = 20;
/** More transcript lines than one call keeps (callIntelligence.ts), so one step deletes them all. */
const SEGMENTS_MAX = 4_100;

const text = (x: unknown) => (typeof x === "string" && x ? x : null);

/** The calls whose words the asker may have: those they may read, when their role shows them what was said in a meeting, and through an agent only those that may go to their AI plan. */
async function wordsReader(ctx: QueryCtx, orgId: Id<"organizations">, access: Access) {
  const hidden = hiddenFields(access, "meeting");
  if (!may(access, "meeting", "read") || hidden.includes("notes") || hidden.includes("title")) return null;
  const [reader, handed] = [callReader(ctx, orgId, access), await handedTo(ctx, access.userId)];
  return async (call: Doc<"callRecordings">) => handed(call) && await reader.callSeen(call);
}

/** A meeting as the caller sees it: null when it is gone or not theirs to see, and without the fields their role hides. Every read here gets a meeting from this. */
async function meetingSeen(ctx: QueryCtx, access: Access, orgId: Id<"organizations">, meetingId: string) {
  const streamId = ctx.db.normalizeId("canonEntities", meetingId);
  const record = streamId && await recordVisibleTo(ctx, access, orgId, streamId) ? await view(ctx, orgId, streamId, 200, new Map()) : null;
  return record?.object === "meeting" && record.lifecycle.status === "active" ? { id: record.streamId as string, values: withoutHidden(access, "meeting", record.values) } : null;
}

/** The deal a call is filed on, as the caller sees it: null when it is not theirs to see, and `name` null when their role hides it. Every read here gets a deal from this. */
async function dealSeen(ctx: QueryCtx, access: Access, orgId: Id<"organizations">, dealId: Id<"deals"> | undefined) {
  const deal = dealId && may(access, "deal", "read") ? await ctx.db.get(dealId) : null;
  if (!deal || deal.archivedAt !== undefined || !dealVisible(access, deal)) return null;
  const stream = await ctx.db.query("canonEntities").withIndex("by_orgId_projectionId", (q) => q.eq("orgId", orgId).eq("projectionId", deal._id)).first();
  return stream && { id: stream._id as string, name: hiddenFields(access, "deal").includes("name") ? null : deal.name, updatedAt: deal.updatedAt };
}

/**
 * What placing a call needs: the workspace's members and team, the meeting it was brought in from, and the call when
 * the same text is here already. One the caller may not read is not told of: theirs is kept under a key of its own.
 */
export const before = internalQuery({
  args: { orgId: v.id("organizations"), userId: v.id("users"), keys: v.array(v.string()), meetingId: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const user = await memberInOrg(ctx, args.userId, args.orgId);
    if (!user) return null;
    const access = await accessFor(ctx, user);
    const members = (await ctx.db.query("users").withIndex("by_orgId", (q) => q.eq("orgId", args.orgId)).take(MEMBERS_MAX)).filter((m) => m.isActive);
    const granola = await ctx.db.query("integrations").withIndex("by_orgId_provider", (q) => q.eq("orgId", args.orgId).eq("provider", "granola")).first();
    const ourTeam: unknown = granola?.syncConfig?.granolaOurTeam;
    const reader = callReader(ctx, args.orgId, access);
    let call: { id: Id<"callRecordings">; title: string; meetingGone: boolean } | null = null;
    const taken: string[] = [];
    for (const key of args.keys) {
      const c = await ctx.db.query("callRecordings").withIndex("by_orgId_externalCallId", (q) => q.eq("orgId", args.orgId).eq("externalCallId", key)).first();
      if (!c) continue;
      if (c.ownerId !== user._id && !await reader.callSeen(c)) { taken.push(key); continue; }
      const stream = c.meetingStreamId ? ctx.db.normalizeId("canonEntities", c.meetingStreamId) : null;
      const logged = stream ? await view(ctx, args.orgId, stream, 200, new Map()) : null;
      const [mine, meetingGone] = [c.ownerId === user._id, logged?.lifecycle.status !== "active"];
      // A colleague's, on no meeting any more: it is theirs to log again, and the caller's own is kept beside it.
      if (!mine && meetingGone) { taken.push(key); continue; }
      call = { id: c._id, title: c.title, meetingGone };
      break;
    }
    const meeting = args.meetingId ? await meetingSeen(ctx, access, args.orgId, args.meetingId) : null;
    return {
      me: { name: user.name, email: user.email }, members: members.map((m) => ({ name: m.name, email: m.email })),
      ourTeam: Array.isArray(ourTeam) ? ourTeam.filter((x): x is string => typeof x === "string") : [],
      call, taken,
      meeting: meeting && {
        id: meeting.id, title: text(meeting.values.title), startAt: typeof meeting.values.startAt === "number" ? meeting.values.startAt : null,
        contactId: text(meeting.values.contactId), accountId: text(meeting.values.accountId), dealId: text(meeting.values.dealId),
      },
    };
  },
});

/** The meeting this call was on was deleted: bringing it in again logs it anew. False when it is on one after all: the same text was brought in twice at once, and the other got there first. */
export const forgetMeeting = internalMutation({
  args: { orgId: v.id("organizations"), userId: v.id("users"), callId: v.id("callRecordings") },
  handler: async (ctx, args): Promise<boolean> => {
    const call = await ctx.db.get(args.callId);
    if (!call || call.orgId !== args.orgId || call.ownerId !== args.userId) return true;
    const stream = call.meetingStreamId ? ctx.db.normalizeId("canonEntities", call.meetingStreamId) : null;
    if (stream && (await view(ctx, args.orgId, stream, 200, new Map()))?.lifecycle.status === "active") return false;
    const { meetingStreamId: _gone, joinedMeeting: _joined, planNotes: _plan, ...metadata } = (call.sourceMetadata ?? {}) as Record<string, unknown>;
    await ctx.db.patch(call._id, { meetingStreamId: undefined, sourceMetadata: metadata });
    return true;
  },
});

export const setReading = internalMutation({
  args: { orgId: v.id("organizations"), userId: v.id("users"), callId: v.id("callRecordings"), status: v.union(v.literal("reading"), v.literal("read"), v.literal("no_plan"), v.literal("failed")) },
  handler: async (ctx, args) => {
    const call = await ctx.db.get(args.callId);
    if (!call || call.orgId !== args.orgId || !isBroughtIn(call)) return;
    await ctx.db.patch(call._id, { sourceMetadata: { ...call.sourceMetadata, reading: { status: args.status, at: Date.now() } } });
  },
});

/** Start reading the caller's own call again. False when it is not theirs, or is being read. */
export const readAgain = internalMutation({
  args: { orgId: v.id("organizations"), userId: v.id("users"), callId: v.string() },
  handler: async (ctx, args): Promise<boolean> => {
    const callId = ctx.db.normalizeId("callRecordings", args.callId);
    const call = callId ? await ctx.db.get(callId) : null;
    const now = Date.now();
    if (!call || call.orgId !== args.orgId || call.ownerId !== args.userId || !isBroughtIn(call) || readingOf(call, now) === "reading") return false;
    await ctx.db.patch(call._id, { sourceMetadata: { ...call.sourceMetadata, reading: { status: "reading", at: now } } });
    await ctx.scheduler.runAfter(0, internal.callFactActions.propose, { orgId: args.orgId, callId: call._id, userId: args.userId });
    return true;
  },
});

export type CallStatus = {
  id: string; title: string; at: number; reading: Reading | null; characters: number; kept: number;
  meetingId: string | null; deal: { id: string; name: string | null } | null; suggestions: number; mine: boolean;
  /** What it is logged on, for what is logged next: the person, the company and the deal. */
  about: Array<{ object: "contact" | "account" | "deal"; id: string }>;
};

/** How far Canon is with a call someone brought in, and where it is logged. */
export const status = query({
  args: { callId: v.string() },
  handler: async (ctx, args): Promise<CallStatus | null> => {
    const user = await getCurrentUser(ctx);
    const callId = ctx.db.normalizeId("callRecordings", args.callId);
    const call = user && callId ? await ctx.db.get(callId) : null;
    if (!user || !call || call.orgId !== user.orgId || !isBroughtIn(call)) return null;
    const access = await accessFor(ctx, user);
    if (!await callReader(ctx, user.orgId, access).callSeen(call)) return null;
    const m = call.sourceMetadata as Record<string, unknown>;
    const deal = await dealSeen(ctx, access, user.orgId, call.dealId);
    const waiting = await ctx.db.query("callSuggestions").withIndex("by_callId", (q) => q.eq("callId", call._id)).take(100);
    const kept = call.transcriptText?.length ?? 0;
    const first = (ids: unknown) => (Array.isArray(ids) && typeof ids[0] === "string" ? ids[0] : null);
    const [person, company] = [first(m.contactIds), first(m.accountIds)];
    return {
      about: [...(person ? [{ object: "contact" as const, id: person }] : []), ...(company ? [{ object: "account" as const, id: company }] : []), ...(deal ? [{ object: "deal" as const, id: deal.id }] : [])],
      id: call._id, title: call.title, at: call.callDate ? Date.parse(call.callDate) : call.createdAt, reading: readingOf(call, Date.now()),
      characters: typeof m.characters === "number" ? m.characters : kept, kept, mine: call.ownerId === user._id,
      meetingId: call.meetingStreamId ?? null, deal: deal && { id: deal.id, name: deal.name },
      suggestions: call.ownerId === user._id ? waiting.filter((s) => s.status === "pending" && !s.dealId).length : 0,
    };
  },
});

/** Calls whose words a search looks through: the ones that match best, before each is held to every word. */
const SAID_SCAN = 60;

/** The recorded calls the member may read whose transcript has every word of `q`, by the meeting each is logged as. */
export const saying = internalQuery({
  args: { orgId: v.id("organizations"), userId: v.id("users"), q: v.string() },
  handler: async (ctx, args) => {
    const user = await memberInOrg(ctx, args.userId, args.orgId);
    if (!user) return [];
    const access = await accessFor(ctx, user);
    const s = compileTextSearch({ q: args.q });
    const readable = s.words.length ? await wordsReader(ctx, args.orgId, access) : null;
    if (!readable) return [];
    // A link the caller's role hides names nothing, and what it holds changes nothing (lib/objects/textSearch.ts).
    const hidden = hiddenFields(access, "meeting");
    const shows = (field: string) => !hidden.includes(field);
    const linksHidden = !["contactId", "accountId", "dealId"].every(shows);
    const out: Array<{ /** Whether it is about any record, one the caller sees or not. */ linked: boolean; meetingId: string; title: string; at: number; updatedAt: number; text: string; contactIds: string[]; accountIds: string[]; deal: { id: string; title: string; updatedAt: number; companyId: string | null } | null }> = [];
    for (const c of await ctx.db.query("callRecordings").withSearchIndex("search_transcript", (x) => x.search("transcriptText", s.words.join(" ")).eq("orgId", args.orgId)).take(SAID_SCAN)) {
      const m = (c.sourceMetadata ?? {}) as Record<string, unknown>;
      const meetingId = c.meetingStreamId ?? text(m.meetingStreamId);
      if (!meetingId || !c.transcriptText || !saysAll(c.transcriptText, s) || !await readable(c)) continue;
      const meeting = await meetingSeen(ctx, access, args.orgId, meetingId);
      if (!meeting) continue;
      const ids = (x: unknown) => (Array.isArray(x) ? x.filter((id): id is string => typeof id === "string") : []);
      const [contactIds, accountIds] = [shows("contactId") ? ids(m.contactIds) : [], shows("accountId") ? ids(m.accountIds) : []];
      const deal = shows("dealId") ? await dealSeen(ctx, access, args.orgId, c.dealId) : null;
      out.push({
        linked: linksHidden || contactIds.length + accountIds.length > 0 || c.dealId !== undefined, meetingId, title: text(meeting.values.title) ?? c.title, at: typeof meeting.values.startAt === "number" ? meeting.values.startAt : c.createdAt, updatedAt: c.updatedAt,
        // Only what is around the words leaves here.
        text: textAround(c.transcriptText, s), contactIds, accountIds,
        deal: deal?.name ? { id: deal.id, title: deal.name, updatedAt: deal.updatedAt, companyId: null } : null,
      });
    }
    return out;
  },
});

/** The most of one call's words given to a plan: how it began, and how it ended, where people say what comes next. */
const [HEAD, TAIL] = [1_500, 3_500];

/** Those of these meetings with recorded words the caller may read. `forPlan`: with the words cut to size, from the calls that may go to the caller's own AI plan. */
export const wordsOn = internalQuery({
  args: { meetingIds: v.array(v.string()), forPlan: v.boolean() },
  handler: async (ctx, args): Promise<Array<{ meetingId: string; text: string }>> => {
    const user = await getCurrentUser(ctx);
    const readable = user && await wordsReader(ctx, user.orgId, await accessFor(ctx, user));
    if (!readable) return [];
    const out: Array<{ meetingId: string; text: string }> = [];
    for (const meetingId of args.meetingIds.slice(0, args.forPlan ? ON_MEETING_MAX : MEETINGS_WORDS_MAX)) {
      for (const c of await ctx.db.query("callRecordings").withIndex("by_orgId_meetingStreamId", (q) => q.eq("orgId", user.orgId).eq("meetingStreamId", meetingId)).take(ON_MEETING_MAX)) {
        const said = c.transcriptText?.trim();
        if (!said || (args.forPlan && !readableOnPlanOf(c, user._id)) || !await readable(c)) continue;
        out.push({ meetingId, text: !args.forPlan ? "" : said.length <= HEAD + TAIL ? said : `${said.slice(0, HEAD)}\n[…]\n${said.slice(-TAIL)}` });
        break;
      }
    }
    return out;
  },
});

const mayRemove = (user: Doc<"users">, call: Doc<"callRecordings">) => isBroughtIn(call) && (call.ownerId === user._id || can(user, "strategy.edit"));

/** The recorded calls on a meeting the caller may read: whose words they are, and whether the caller can take one out. */
export const forMeeting = query({
  args: { meetingId: v.string() },
  handler: async (ctx, args) => {
    const user = await getCurrentUser(ctx);
    if (!user) return [];
    const access = await accessFor(ctx, user);
    if (!await meetingSeen(ctx, access, user.orgId, args.meetingId)) return [];
    const readable = await wordsReader(ctx, user.orgId, access);
    if (!readable) return [];
    const calls = await ctx.db.query("callRecordings").withIndex("by_orgId_meetingStreamId", (q) => q.eq("orgId", user.orgId).eq("meetingStreamId", args.meetingId)).take(ON_MEETING_MAX);
    const seen = await Promise.all(calls.map(readable));
    return calls.filter((_, i) => seen[i]).map((c) => ({
      id: c._id, title: c.title, text: c.transcriptText ?? "", broughtIn: isBroughtIn(c), canRemove: !access.preview && !access.readOnly && mayRemove(user, c),
      kind: (c.sourceMetadata as { kind?: string } | undefined)?.kind === "notes" ? "notes" as const : "transcript" as const,
    }));
  },
});

/** Take a call out again: its text, what it still suggests, and the meeting it logged, unless that meeting was there without it. */
export const remove = mutation({
  args: { callId: v.string() },
  handler: async (ctx, args): Promise<{ removed: true; save: { shard: number; seq: number } | null }> => {
    const user = await requireUser(ctx);
    await requireWriteAccess(ctx, user);
    const callId = ctx.db.normalizeId("callRecordings", args.callId);
    const call = callId ? await ctx.db.get(callId) : null;
    // Someone else's is taken out only by one who may read it.
    if (!call || call.orgId !== user.orgId || !mayRemove(user, call) || (call.ownerId !== user._id && !await callReader(ctx, user.orgId, await accessFor(ctx, user)).callSeen(call))) throw new ConvexError("This call is gone, or only whoever brought it in can remove it");
    const { save } = await purgeCall(ctx, call, user, SEGMENTS_MAX);
    if (call.dealId) await ctx.scheduler.runAfter(0, internal.dealState.onDeal, { dealId: call.dealId });
    return { removed: true, save: save ?? null };
  },
});

/** A call that could not be logged leaves nothing behind. */
export const discard = internalMutation({
  args: { orgId: v.id("organizations"), userId: v.id("users"), callId: v.id("callRecordings") },
  handler: async (ctx, args) => {
    const call = await ctx.db.get(args.callId);
    if (call?.orgId === args.orgId && call.ownerId === args.userId && isBroughtIn(call)) await purgeCall(ctx, call, await memberInOrg(ctx, args.userId, args.orgId), SEGMENTS_MAX);
  },
});
