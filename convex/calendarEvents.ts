/**
 * Calendar events as meetings (docs/calendar-meetings.md). A transport hands a member's events to `ingest`, which
 * matches the people on each as the member sees them, decides whether it is a meeting (lib/calendar/events.ts), and
 * writes it through `logEvent` the way Granola writes its notes (convex/granola.ts logMeeting): a `meeting` activity
 * about the people, their companies and their open deal, under the member's visibility. An event with no one from
 * outside the team who is in Canon is never stored; the unknown people with business domains on a logged one are
 * suggested (lib/calls/suggestions.ts planSuggestions), and nothing is created from them.
 *
 * The transports are the private link a member's calendar gives them, and Google or Microsoft where they signed in to it (convex/calendarFeedActions.ts); on a local stack
 * devSeed.seedCalendarEvents feeds fixture events through `ingest` too.
 */
import { v } from "convex/values";
import { internalAction, internalMutation, type ActionCtx, type MutationCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { memberInOrg } from "./lib";
import { saveAsCaller, view } from "./objects";
import { attachTargets } from "./activityTargets";
import { accessFor } from "./permissions";
import { candidateDeals } from "./granola";
import { contactsByEmail } from "./conversationActions";
import { principalClient } from "./records";
import { pickDeal, domainOfEmail } from "./lib/calls/granola";
import { isOurSide, planSuggestions, teamOf } from "./lib/calls/suggestions";
import { decideEvent, MERGE_WINDOW_MS, meetingValuesOf, type CalendarAttendee, type CalendarEvent, type EventDecision } from "./lib/calendar/events";
import { calendarReadV, openRead, type CalendarReadRef } from "./lib/calendar/feeds";
import { calendarSaid, isEcho } from "./lib/calendar/copies";
import { calendarStart } from "./lib/calendar/follow";
import { calendarMeetingFor, leftBehind, recordedMeetingFor } from "./lib/calendar/links";
import { isPlannedUid } from "./lib/calendar/uid";
import { meetingEnd } from "./lib/meetings";
import { LIST_LIMIT_MAX } from "./lib/objects/listSpec";
import { FREE_EMAIL_DOMAINS } from "../engine/src/freeEmailDomains";

/** Events one call of `ingest` takes. */
const EVENTS_MAX = 200;
/** People looked up at once, and for one calendar. */
const MATCH_MAX = 50;
const PEOPLE_MAX = 1500;
/** Facts of a meeting read to know how it went. */
const HELD_FACTS_MAX = 200;

const attendeeV = v.object({
  email: v.string(), name: v.optional(v.string()),
  response: v.union(v.literal("accepted"), v.literal("declined"), v.literal("tentative"), v.literal("pending")),
});
export const calendarEventV = v.object({
  icalUid: v.string(), instanceStart: v.number(), title: v.string(), startAt: v.number(), endAt: v.union(v.number(), v.null()),
  allDay: v.boolean(), cancelled: v.boolean(),
  visibility: v.union(v.literal("default"), v.literal("public"), v.literal("private"), v.literal("confidential")),
  eventType: v.string(), attendees: v.array(attendeeV), location: v.optional(v.string()),
});

/** What the calendar now says of one meeting Canon knows from it; `event` null: it is not in the calendar any more. */
async function followLink(
  ctx: MutationCtx, user: NonNullable<Awaited<ReturnType<typeof memberInOrg>>>, link: Doc<"calendarEventLinks">, event: CalendarEvent | null,
  /** The calendar's read, and when the one before it began. */
  read: { calendarId: Id<"calendarFeeds">; lastReadAt?: number } | null,
): Promise<"updated" | "skipped" | "new"> {
  const now = Date.now();
  const planned = isPlannedUid(link.icalUid);
  const was = calendarStart(link);
  const canceled = !event || event.cancelled;
  const linked = { ...(read ? { calendarId: read.calendarId } : {}), canceled: canceled || undefined, updatedAt: now };
  // What Canon sent this calendar comes back in its own time, also after the meeting changed here again.
  if (planned && await isEcho(ctx, link, canceled ? null : event.startAt, now)) {
    await ctx.db.patch(link._id, { ...linked, ...(event && !canceled ? { instanceStart: event.startAt } : {}) });
    return "skipped";
  }
  // A planned meeting can be moved in Canon too, so only a start the calendar has not said before moves it.
  const moved = event !== null && !canceled && event.startAt !== was;
  const back = !canceled && link.canceled === true;
  const values: Record<string, unknown> = {};
  if (canceled !== (link.canceled ?? false) || moved) {
    const outcome = (await view(ctx, link.orgId, link.meetingStreamId as Id<"canonEntities">, HELD_FACTS_MAX, new Map()))?.values.outcome;
    const open = !outcome || outcome === "scheduled";
    const ahead = event !== null && event.startAt > now;
    if (canceled) {
      if (open) values.outcome = "canceled";
    } else if (outcome === "completed" || outcome === "no_show") {
      // How it went stands. The same event ahead again is another meeting.
      if (moved && ahead) { await ctx.db.delete(link._id); return "new"; }
    } else if (open ? moved && (ahead || was > (read?.lastReadAt ?? 0)) : back || ahead) {
      // One that was over before this calendar's last read did not move: its series was rewritten.
      if (moved) Object.assign(values, { startAt: event!.startAt, ...(event!.endAt !== null && event!.endAt > event!.startAt ? { endAt: event!.endAt } : {}) });
      if (!open) values.outcome = "scheduled";
    }
    if (Object.keys(values).length) {
      const result = await saveAsCaller(ctx, user, "meeting", { op: "update", streamId: link.meetingStreamId, values }, { byHand: true }); // Only when it is and whether it was called off, as the member's own calendar has it.
      if (result.status === "invalid" || result.status === "conflict") return "skipped";
      const saved = planned ? (await view(ctx, link.orgId, link.meetingStreamId as Id<"canonEntities">, HELD_FACTS_MAX, new Map()))?.values : undefined;
      if (typeof saved?.startAt === "number") await calendarSaid(ctx, link, { method: canceled ? "CANCEL" : "REQUEST", startAt: saved.startAt, endAt: meetingEnd(saved.startAt, saved.endAt) });
    }
  }
  await ctx.db.patch(link._id, {
    ...(!event ? {} : planned ? { instanceStart: event.startAt, ...(moved ? { startAt: event.startAt } : {}) } : { icalUid: event.icalUid, instanceStart: event.instanceStart, startAt: event.startAt }),
    ...linked,
  });
  return Object.keys(values).length ? "updated" : "skipped";
}

/** What a read of a member's calendar changed for the meetings Canon knows from it (lib/calendar/follow.ts). Returns which of `changed` are new meetings now; null when this read may not write. */
export const followChanges = internalMutation({
  args: { calendarRead: calendarReadV, changed: v.array(v.object({ id: v.id("calendarEventLinks"), event: calendarEventV })), gone: v.array(v.id("calendarEventLinks")) },
  handler: async (ctx, args): Promise<number[] | null> => {
    const feed = await openRead(ctx, args.calendarRead);
    const user = feed && await memberInOrg(ctx, feed.userId, feed.orgId);
    if (!user) return null;
    const read = { calendarId: feed._id, lastReadAt: feed.lastReadAt };
    const own = async (id: Id<"calendarEventLinks">) => { const link = await ctx.db.get(id); return link?.orgId === feed.orgId && link.ownerUserId === feed.userId ? link : null; };
    const fresh: number[] = [];
    for (const [i, { id, event }] of args.changed.entries()) {
      const link = await own(id);
      if (link && await followLink(ctx, user, link, event, read) === "new") fresh.push(i);
    }
    for (const id of args.gone) {
      const link = await own(id);
      if (link) await followLink(ctx, user, link, null, read);
    }
    return fresh;
  },
});

/** A meeting someone logged by hand, or that came with a workspace import: no calendar event is it yet, and it stands. */
async function loggedBefore(ctx: MutationCtx, orgId: Id<"organizations">, streamIds: readonly string[]): Promise<string | null> {
  for (const id of streamIds) {
    if (await ctx.db.query("calendarEventLinks").withIndex("by_meetingStreamId", (q) => q.eq("meetingStreamId", id)).first()) continue;
    const held = await view(ctx, orgId, id as Id<"canonEntities">, HELD_FACTS_MAX, new Map());
    if (held && held.values.outcome !== "canceled" && held.values.outcome !== "rescheduled") return id;
  }
  return null;
}

/**
 * Write one event the member's calendar logs as a meeting. The same event again (its UID and first scheduled start)
 * updates its meeting: a moved start moves it, a cancellation sets it `canceled`. A first sighting of a meeting a
 * Granola note already logged, a person planned in Canon, or someone logged by hand (`near`) links to that meeting
 * instead of adding a second. A cancellation of an event Canon never logged stores nothing.
 */
export const logEvent = internalMutation({
  args: {
    orgId: v.id("organizations"), userId: v.id("users"), event: calendarEventV,
    contactIds: v.array(v.string()), companies: v.array(v.object({ id: v.string(), domain: v.optional(v.string()) })),
    /** The member's meetings around then with someone on it. */
    near: v.optional(v.array(v.string())),
    calendarRead: v.optional(calendarReadV),
  },
  handler: async (ctx, args): Promise<{ status: "logged" | "updated" | "linked" | "skipped"; meetingStreamId: string | null }> => {
    const user = await memberInOrg(ctx, args.userId, args.orgId);
    const feed = args.calendarRead ? await openRead(ctx, args.calendarRead) : null;
    if (!user || (args.calendarRead && !feed)) return { status: "skipped", meetingStreamId: null };
    const { event } = args;
    const named = await ctx.db.query("calendarEventLinks")
      .withIndex("by_orgId_ownerUserId_icalUid_instanceStart", (q) => {
        const uid = q.eq("orgId", args.orgId).eq("ownerUserId", user._id).eq("icalUid", event.icalUid);
        // A meeting planned in Canon is one event, wherever the calendar moved it before Canon first read it.
        return isPlannedUid(event.icalUid) ? uid : uid.eq("instanceStart", event.instanceStart);
      })
      .first();
    const held = async (l: Doc<"calendarEventLinks">) => (await view(ctx, args.orgId, l.meetingStreamId as Id<"canonEntities">, HELD_FACTS_MAX, new Map()))?.values;
    const same = async (l: Doc<"calendarEventLinks">) => {
      const values = await held(l);
      return values !== undefined && values.title === meetingValuesOf(event).title && (l.contactIds.some((id) => args.contactIds.includes(id)) || args.companies.some((c) => c.id === values.accountId));
    };
    const link = named ?? (feed && !event.cancelled ? await leftBehind(ctx, args.orgId, user._id, event.startAt, same) : null);
    if (link) {
      const status = await followLink(ctx, user, link, event, feed && { calendarId: feed._id, lastReadAt: feed.lastReadAt });
      if (status !== "new") return { status, meetingStreamId: link.meetingStreamId };
    }
    if (event.cancelled) return { status: "skipped", meetingStreamId: null };
    const accountIds = args.companies.map((c) => c.id);
    const access = await accessFor(ctx, user);
    const deal = pickDeal(await candidateDeals(ctx, args.orgId, access, args.contactIds, args.companies));
    const targets = [...args.contactIds, ...accountIds, ...(deal ? [deal.streamId] : [])];
    const recorded = await recordedMeetingFor(ctx, args.orgId, user._id, event.startAt, args.contactIds);
    const known = recorded?.meetingStreamId
      ?? await calendarMeetingFor(ctx, args.orgId, user._id, event.startAt, args.contactIds, true)
      ?? await loggedBefore(ctx, args.orgId, args.near ?? []);
    let streamId = known;
    if (!streamId) {
      const result = await saveAsCaller(ctx, user, "meeting", {
        op: "create",
        values: {
          ...meetingValuesOf(event), ownerId: user._id,
          ...(args.contactIds[0] ? { contactId: args.contactIds[0] } : {}), ...(accountIds[0] ? { accountId: accountIds[0] } : {}), ...(deal ? { dealId: deal.streamId } : {}),
        },
      });
      if (result.status === "invalid" || result.status === "conflict") return { status: "skipped", meetingStreamId: null };
      streamId = result.streamId;
    } else if (recorded?.untimed) {
      // The call was brought in with its day alone: the calendar says when it was.
      const timed = await saveAsCaller(ctx, user, "meeting", { op: "update", streamId, values: { startAt: event.startAt, ...(event.endAt !== null && event.endAt > event.startAt ? { endAt: event.endAt } : {}) } });
      const call = await ctx.db.get(recorded.callId);
      if (call && timed.status !== "invalid" && timed.status !== "conflict") {
        await ctx.db.patch(call._id, { callDate: new Date(event.startAt).toISOString(), sourceMetadata: { ...call.sourceMetadata, dayStart: undefined } });
      }
    }
    await attachTargets(ctx, user, streamId, targets);
    await ctx.db.insert("calendarEventLinks", {
      orgId: args.orgId, ownerUserId: user._id, icalUid: event.icalUid, instanceStart: event.instanceStart,
      meetingStreamId: streamId, startAt: event.startAt, contactIds: args.contactIds, ...(feed ? { calendarId: feed._id } : {}), updatedAt: Date.now(),
    });
    return { status: known ? "linked" : "logged", meetingStreamId: streamId };
  },
});

type Who = { orgId: Id<"organizations">; userId: Id<"users"> };
export type Matched = { decisions: EventDecision[]; contacts: ReadonlyMap<string, string>; accounts: ReadonlyMap<string, string> };

/** Decide each event, its people matched with Canon's as the member sees them; events beyond `PEOPLE_MAX` people match nobody. */
export async function matchEvents(ctx: ActionCtx, who: Who, memberEmail: string, events: readonly CalendarEvent[]): Promise<Matched> {
  const { memberEmails, ourTeam } = await ctx.runQuery(internal.conversations.emailTeam, { orgId: who.orgId });
  const team = teamOf([...memberEmails, memberEmail], ourTeam);
  const now = Date.now();
  const contacts = new Map<string, string>(), accounts = new Map<string, string>();
  const decide = () => events.map((event) => decideEvent(event, { member: memberEmail, team, contacts, accounts, now }));
  // What nobody on it could change is left out before anyone is looked up.
  const open = decide().flatMap((d, i) => (!d.log && d.reason === "no_match" ? [events[i]] : []));
  const emails = [...new Set(open.flatMap((e) => e.attendees.map((a) => a.email.toLowerCase())))].filter((e) => e !== memberEmail && !isOurSide(team, e)).slice(0, PEOPLE_MAX);
  const domains = [...new Set(emails.map(domainOfEmail).filter((d) => !FREE_EMAIL_DOMAINS.has(d)))];
  for (let i = 0; i < emails.length; i += MATCH_MAX) for (const [k, id] of await contactsByEmail(ctx, who, emails.slice(i, i + MATCH_MAX))) contacts.set(k, id);
  for (let i = 0; i < domains.length; i += MATCH_MAX) for (const [k, id] of await accountsByDomain(ctx, who, domains.slice(i, i + MATCH_MAX))) accounts.set(k, id);
  return { decisions: decide(), contacts, accounts };
}

/** Keep the events `matched` logs as meetings, and suggest the unknown people on them. Returns what each event came to, in order. */
export async function keepEvents(ctx: ActionCtx, who: Who, events: readonly CalendarEvent[], { decisions, contacts, accounts }: Matched, calendarRead?: CalendarReadRef): Promise<string[]> {
  const logged = events.flatMap((e, i) => (decisions[i].log && !e.cancelled ? [e.startAt] : []));
  const held = logged.length ? await meetingsAround(ctx, who, Math.min(...logged), Math.max(...logged)) : [];
  const out: string[] = [];
  for (const [i, event] of events.entries()) {
    const decision = decisions[i];
    if (!decision.log) {
      out.push(decision.reason);
      continue;
    }
    const companies = decision.accountIds.map((id) => ({ id, domain: [...accounts].find(([, a]) => a === id)![0] }));
    const near = held.filter((m) => Math.abs(m.startAt - event.startAt) <= MERGE_WINDOW_MS && decision.contactIds.includes(m.contactId)).map((m) => m.id);
    const result = await ctx.runMutation(internal.calendarEvents.logEvent, { ...who, event, contactIds: decision.contactIds, companies, near, ...(calendarRead ? { calendarRead } : {}) });
    out.push(result.status);
    if (result.status === "logged" && result.meetingStreamId && decision.unknown.length) {
      await suggestUnknown(ctx, who, { meetingStreamId: result.meetingStreamId }, decision.outside, contacts, accounts, calendarRead);
    }
  }
  return out;
}

/**
 * Log a member's calendar events (recurring ones expanded): match each one's people as the member sees them, keep the
 * meetings, and suggest the unknown people with business domains on them. Returns what each event came to, in order.
 */
export const ingest = internalAction({
  args: { orgId: v.id("organizations"), userId: v.id("users"), memberEmail: v.string(), events: v.array(calendarEventV) },
  handler: async (ctx, args): Promise<string[]> => {
    const events: CalendarEvent[] = args.events.slice(0, EVENTS_MAX);
    const who = { orgId: args.orgId, userId: args.userId };
    return keepEvents(ctx, who, events, await matchEvents(ctx, who, args.memberEmail, events));
  },
});

/** The member's own meetings that start between these times, with who each is with. */
async function meetingsAround(ctx: ActionCtx, who: Who, from: number, to: number): Promise<Array<{ id: string; startAt: number; contactId: string }>> {
  const owner = await ctx.runQuery(internal.dealPlays.principalCaller, who);
  if (!owner) return [];
  const client = principalClient(ctx, who.orgId, [owner.access]);
  const { rows } = await (client.wordless ?? client).listObjects(who.orgId, "meeting", {
    fields: ["startAt", "contactId"], skipCount: true, sort: { field: "startAt", dir: "asc" }, limit: LIST_LIMIT_MAX,
    filter: [{ field: "ownerId", op: "eq", value: who.userId }, { field: "startAt", op: "gte", value: from - MERGE_WINDOW_MS }, { field: "startAt", op: "lte", value: to + MERGE_WINDOW_MS }],
  });
  return rows.flatMap(({ id, values: { startAt, contactId } }) => (typeof startAt === "number" && typeof contactId === "string" ? [{ id, startAt, contactId }] : []));
}

/** Canon companies by business domain, as the member sees them: a domain with one company. */
async function accountsByDomain(ctx: ActionCtx, who: Who, domains: readonly string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!domains.length) return out;
  const owner = await ctx.runQuery(internal.dealPlays.principalCaller, { orgId: who.orgId, userId: who.userId });
  if (!owner) return out;
  const { rows } = await principalClient(ctx, who.orgId, [owner.access]).listRegister(who.orgId, "account", { filter: [{ field: "domain", op: "in", value: [...domains] }], limit: 100 });
  const hits = new Map<string, string[]>();
  for (const r of rows) {
    const domain = typeof r.values.domain === "string" ? r.values.domain.trim().toLowerCase() : null;
    if (domain) hits.set(domain, [...(hits.get(domain) ?? []), r.id]);
  }
  for (const [domain, ids] of hits) if (ids.length === 1) out.set(domain, ids[0]);
  return out;
}

/** The unknown people from outside on a calendar meeting, and their companies, as suggestions for the member (emailLog.ts suggestUnknown's rule). */
export async function suggestUnknown(
  ctx: ActionCtx, who: Who, source: { meetingStreamId: string } | { calendarEvent: { icalUid: string; title: string; startAt: number } }, outside: readonly CalendarAttendee[],
  contacts: ReadonlyMap<string, string>, accounts: ReadonlyMap<string, string>, calendarRead?: CalendarReadRef,
) {
  const domains = [...new Set(outside.map((a) => domainOfEmail(a.email)).filter((d) => !FREE_EMAIL_DOMAINS.has(d)))];
  const planned = planSuggestions({
    callKey: "meetingStreamId" in source ? source.meetingStreamId : source.calendarEvent.icalUid, attendees: outside.map((a) => ({ email: a.email.toLowerCase(), name: a.name ?? null })),
    knownEmails: new Set(contacts.keys()), knownDomains: new Set(accounts.keys()), meetingDomains: domains, hasDeal: true, recent: true,
    read: { companyNames: {}, titles: {}, opportunity: null },
  });
  if (planned.length) await ctx.runMutation(internal.callSuggestions.record, { ...who, ...source, ...(calendarRead ? { calendarRead } : {}), suggestions: planned, reason: "suggested" });
}
