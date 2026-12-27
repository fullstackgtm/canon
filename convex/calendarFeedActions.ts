"use node";
/**
 * Reading a member's calendar (docs/calendar-meetings.md): from its private link, fetched and expanded here
 * (lib/calendar/ics.ts), or from Google or Microsoft, where they signed in to it (lib/calendar/signedIn.ts). Both ways
 * then follow the meetings Canon knows from it (lib/calendar/follow.ts) and keep the new ones (convex/calendarEvents.ts):
 * every ten minutes, when the member connects, and when they look at what was left out.
 *
 * The link and the tokens are passwords. They are decrypted here and go nowhere but the request, and every failure is in
 * Canon's words: an error of the network's own can quote the address.
 */
import { createHash } from "node:crypto";
import { ConvexError, v } from "convex/values";
import { publicHttpGet } from "../engine/src/publicHttp.ts";
import { FREE_EMAIL_DOMAINS } from "../engine/src/freeEmailDomains";
import { action, internalAction, type ActionCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import type { Claimed, Way } from "./calendarFeeds";
import { keepEvents, matchEvents, suggestUnknown } from "./calendarEvents";
import { nameFromEmail } from "./lib/personName";
import { domainOfEmail } from "./lib/calls/granola";
import { isOurSide, teamOf } from "./lib/calls/suggestions";
import { isPlannedUid } from "./lib/calendar/uid";
import { bounded } from "./lib/calendar/bounded";
import type { SkipReason } from "./lib/calendar/events";
import { CONNECTED_READ_MS, keptDays, type CalendarReadRef } from "./lib/calendar/feeds";
import { follow } from "./lib/calendar/follow";
import { HostedCalendarError, readHosted } from "./lib/calendar/hosted";
import { readCalendar, type CalendarRead, type ReadEvent } from "./lib/calendar/ics";
import { calendarLink } from "./lib/calendar/link";
import { calendarProblemOf, hostedProblemText, SIGN_IN_PROBLEMS, signInProblemText, type SignInProblem } from "./lib/calendar/problems";
import { readSignedIn } from "./lib/calendar/signedIn";
import { busyIn, freeTimes, OFFER_DAYS, type Busy } from "./lib/calendar/free";
import { OFFER_MINUTES, zoneOfCountry, zoneOfNumbers } from "./lib/calendar/offers";
import { MailboxError, type SignInProvider } from "./lib/email/ownMailbox";
import { signInTokens } from "./lib/email/signInTokens";
import type { Tokens } from "./lib/email/signInWire";
import { ASK_DAYS, meetingEnd, meetingState } from "./lib/meetings";
import { LIST_LIMIT_MAX } from "./lib/objects/listSpec";
import { validTimezone } from "./lib/timeZone";
import { decryptFromStorage, encryptForStorage } from "./lib/tokenHelpers";
import { isTwinnedUrl, twinFetch } from "./lib/twins";
import { hostedCalendarClient } from "./lib/providers/linkedin";
import { callerClient, clientFor, requireCaller } from "./records";
import { rowsById } from "./associations";

const DAY = 86_400_000;
const BYTES_MAX = 15_000_000;
/** For each of at most three requests: the link and two redirects. */
const TIMEOUT_MS = 15_000;
const REDIRECTS_MAX = 2;
/** For one repeating event's rule, and for the whole calendar. */
const RULE_MS = 500, READ_MS = 30_000;
/** People come to Canon all the time: an unchanged calendar is matched again after this long. */
const MATCH_EVERY_MS = 60 * 60_000;
/** New meetings one read keeps, the coming ones first; the next read goes on. */
const NEW_MAX = 200;
const PAGE = 25;
const CHANGES_PAGE = 20;
/** Events with nobody Canon knows that one read suggests people from, the nearest first. */
const SUGGEST_MAX = 40;
const SUGGEST_BACK_MS = 30 * DAY;
/** UIDs compared to see whether a new link is the same calendar: under the size of one call. */
const UIDS_MAX = 1000;
/** Titles listed for each reason. */
const LISTED = 50;

type LinkProblem = "refused" | "not_calendar" | "unreachable" | "too_big" | "emptied";
type Problem = LinkProblem | SignInProblem;
const PROBLEM: Record<LinkProblem, string> = {
  refused: "Your calendar did not accept that link. It may have been reset or turned off. Copy it again.",
  not_calendar: "That link does not lead to a calendar. Copy the one that ends in .ics.",
  unreachable: "Canon could not reach your calendar just now. Try again in a minute.",
  too_big: "That calendar is too large for Canon to read.",
  emptied: "Your calendar came back empty.",
};
const isSignInProblem = (problem: Problem): problem is SignInProblem => problem === "unreachable" || SIGN_IN_PROBLEMS.some((p) => p === problem);
/** What stopped this calendar, for its owner. */
const problemText = (problem: Problem, way: Way) => ("provider" in way && isSignInProblem(problem) ? ("hosted" in way ? hostedProblemText : signInProblemText)(problem, way.provider) : PROBLEM[problem as LinkProblem]);

/** One meeting, or one repeating series, of the member's own calendar. */
export type CalendarItem = { icalUid: string; title: string; startAt: number; times: number; with: string[] };
export type LeftReason = Exclude<SkipReason, "outside_window"> | "not_buyer" | "unsaid";
export type CalendarReport = {
  found: CalendarItem[];
  /** Private ones are counted, never named. */
  left: Array<{ reason: LeftReason; count: number; items: CalendarItem[] }>;
  /** Meetings whose calendar names no guests: only the person can say who they are with. */
  unnamed: CalendarItem[];
  /** How many of each there are, listed or not, and how many Canon could not read. */
  counts: { found: number; unnamed: number; unreadable: number };
};

async function fetchCalendar(url: string): Promise<{ text: string } | { problem: LinkProblem }> {
  try {
    const headers = { accept: "text/calendar", "user-agent": "CanonCRM/1 (+https://github.com/fullstackgtm/canon)" };
    const { status, body } = isTwinnedUrl(url)
      ? await twinFetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) }).then(async (r) => ({ status: r.status, body: new Uint8Array(await r.arrayBuffer()) }))
      : await publicHttpGet(url, { headers, httpsOnly: true, maxBytes: BYTES_MAX, timeoutMs: TIMEOUT_MS, maxRedirects: REDIRECTS_MAX });
    if (status === 429 || status >= 500) return { problem: "unreachable" };
    if (status !== 200) return { problem: "refused" };
    return { text: new TextDecoder().decode(body) };
  } catch (cause) {
    if ((cause as { code?: unknown }).code === "SSRF_REFUSED") return { problem: "refused" };
    return { problem: cause instanceof Error && /exceeds \d+ bytes/.test(cause.message) ? "too_big" : "unreachable" };
  }
}

type Opened = { read: CalendarRead; until: number; /** Whose calendar it is, where a sign-in says so. */ address?: string };
/** The days times are offered on, by the member's clock in `zone`. */
type OfferDays = { now: number; to: number; zone: string };

/** The calendar behind `url`, its repeats expanded over the days Canon keeps, or over `window`. */
async function openLink(url: string, window?: Parameters<typeof readCalendar>[1]): Promise<Opened | { problem: Problem }> {
  const got = await fetchCalendar(url);
  if ("problem" in got) return got;
  const kept = keptDays(Date.now()), until = kept.far;
  try {
    const read = bounded(() => readCalendar(got.text, window ?? kept, (work) => bounded(work, RULE_MS)), READ_MS);
    return read ? { read, until } : { problem: "not_calendar" };
  } catch {
    return { problem: "too_big" };
  }
}

/** The calendar behind a sign-in. `calendarId`: where it is kept, for the tokens Google or Microsoft may give anew; none while it is first read. */
async function openSignIn(ctx: ActionCtx, { provider, savedId, signedIn }: Extract<Way, { signedIn: unknown }>, calendarId: Id<"calendarFeeds">, whose: Whose, offer?: OfferDays): Promise<Opened | { problem: Problem }> {
  const token = signInTokens(provider, "calendar", signedIn, {
    again: () => ctx.runQuery(internal.calendarFeeds.signedIn, { calendarId, savedId }),
    keep: (tokens) => ctx.runMutation(internal.calendarFeeds.renewed, { calendarId, savedId, ...tokens }),
  });
  return readTokens(provider, token, whose, offer);
}
/** `address`: whose calendar it is, when Canon knows; `memberEmail`: that, or the member's address in Canon. */
type Whose = { address: string | null; memberEmail: string };
async function readTokens(provider: SignInProvider, token: Tokens["token"], { address, memberEmail }: Whose, offer?: OfferDays): Promise<Opened | { problem: Problem }> {
  const days = daysOf(offer);
  try {
    const opened = await readSignedIn(provider, { token }, days, address, memberEmail);
    return { read: opened.read, until: days.far, ...(opened.address ? { address: opened.address } : {}) };
  } catch (cause) {
    if (cause instanceof MailboxError) return { problem: calendarProblemOf(cause.problem) };
    throw cause;
  }
}

/** An event that runs into the days asked for comes with them. An all-day one is a day in another zone than ours. */
const daysOf = (offer?: OfferDays) => (offer ? { from: offer.now - DAY, to: offer.to, far: offer.to } : keptDays(Date.now()));

/** The calendar behind a sign-in on the hosted app, through Unipile (lib/calendar/hosted.ts). */
async function openHosted({ provider, hosted }: Extract<Way, { hosted: unknown }>, { address, memberEmail }: Whose, offer?: OfferDays): Promise<Opened | { problem: Problem }> {
  const days = daysOf(offer);
  try {
    const opened = await readHosted(hostedCalendarClient().client, provider, hosted, days, address, memberEmail);
    return { read: opened.read, until: days.far, ...(opened.address ? { address: opened.address } : {}) };
  } catch (cause) {
    if (cause instanceof HostedCalendarError) return { problem: cause.problem };
    throw cause;
  }
}

/** A member's calendar, whichever way it is read: the days Canon keeps, or those times are offered on. */
async function openCalendar(ctx: ActionCtx, feed: Whose & { id: Id<"calendarFeeds">; way: Way }, offer?: OfferDays): Promise<Opened | { problem: Problem }> {
  if ("hosted" in feed.way) return openHosted(feed.way, feed, offer);
  if ("signedIn" in feed.way) return openSignIn(ctx, feed.way, feed.id, feed, offer);
  return openLink(await decryptFromStorage(feed.way.link), offer && { from: offer.now - LONG_REPEAT_DAYS * DAY, to: offer.to, far: offer.to, since: offer.now - LONG_AGO_DAYS * DAY, zone: offer.zone });
}

/** The events with whom the member said they are with, where the calendar doesn't. Only the UID tells: two series can share a title. */
function nameGuests(read: CalendarRead, claimed: Claimed): { events: ReadEvent[]; unnamed: Set<ReadEvent>; notBuyer: Set<ReadEvent> } {
  const unnamed = new Set<ReadEvent>(), notBuyer = new Set<ReadEvent>();
  // In a calendar that does name guests, an event without any is the member's own.
  const asks = !read.namesGuests && claimed.provider !== "google";
  const said = new Map(claimed.names.map((n) => [n.icalUid, n.person]));
  const events = read.events.map((e) => {
    // Their word stands when the calendar names guests now, since it is read another way.
    if (said.get(e.icalUid) === null) { const left = { ...e, attendees: [] }; notBuyer.add(left); return left; }
    const person = said.get(e.icalUid);
    if (person) return e.attendees.some((a) => a.email === person.email.toLowerCase()) ? e : { ...e, attendees: [...e.attendees, { email: person.email, name: person.name, response: "accepted" as const }] };
    if (asks && !e.attendees.some((a) => a.email !== claimed.memberEmail)) unnamed.add(e);
    return e;
  });
  return { events, unnamed, notBuyer };
}

/** One line for each event or series, the next one coming first and then the latest over. */
function itemsOf(events: readonly ReadEvent[], now: number, others: (event: ReadEvent) => string[]): CalendarItem[] {
  const items = new Map<string, CalendarItem>();
  for (const e of nearestFirst(events, now)) {
    const item = items.get(e.icalUid);
    if (item) item.times++;
    else items.set(e.icalUid, { icalUid: e.icalUid, title: e.title || "No title", startAt: e.startAt, times: 1, with: others(e) });
  }
  return [...items.values()];
}
const nearestFirst = <E extends { startAt: number }>(events: readonly E[], now: number) =>
  [...events].sort((a, b) => Number(b.startAt >= now) - Number(a.startAt >= now) || (a.startAt >= now ? a.startAt - b.startAt : b.startAt - a.startAt));

/** Write what a calendar that was read says. `report`: also say what became of each event. Null when a later read took over. */
async function apply(ctx: ActionCtx, claim: Claimed, opened: Opened, readAt: number, report: boolean): Promise<CalendarReport | null> {
  const { read, until } = opened;
  const claimed = opened.address ? { ...claim, memberEmail: opened.address } : claim;
  const calendarRead: CalendarReadRef = { calendarId: claimed.calendarId, readId: claimed.readId };
  if (!read.total && claimed.total) {
    await ctx.runMutation(internal.calendarFeeds.failed, { calendarRead, problem: "emptied" });
    if (report) throw new ConvexError(PROBLEM.emptied);
    return null;
  }
  const { events, unnamed, notBuyer } = nameGuests(read, claimed);
  const digest = createHash("sha256").update(JSON.stringify([events, read.unreadable, read.whole, [...notBuyer].map((e) => e.icalUid)])).digest("hex");
  if (!report && digest === claimed.digest && claimed.matchedAt !== null && readAt - claimed.matchedAt < MATCH_EVERY_MS) {
    await ctx.runMutation(internal.calendarFeeds.finish, { calendarRead, readAt });
    return null;
  }

  const links = await ctx.runQuery(internal.calendarFeeds.known, { calendarRead });
  const { changed, gone, fresh } = follow(links, { ...read, events }, { lastReadAt: claimed.lastReadAt, until });
  const linkIds = new Map(links.map((l) => [l.id as string, l.id]));
  for (let i = 0; i < Math.max(changed.length, gone.length); i += CHANGES_PAGE) {
    const page = changed.slice(i, i + CHANGES_PAGE);
    const anew = await ctx.runMutation(internal.calendarEvents.followChanges, {
      calendarRead, changed: page.map(({ id, event }) => ({ id: linkIds.get(id)!, event: plain(event) })), gone: gone.slice(i, i + CHANGES_PAGE).map((id) => linkIds.get(id)!),
    });
    if (!anew) return null;
    for (const at of anew) fresh.push(page[at].event);
  }

  const who = { orgId: claimed.orgId, userId: claimed.userId };
  const inWindow = nearestFirst(events.filter((e) => !e.cancelled), readAt);
  const matched = await matchEvents(ctx, who, claimed.memberEmail, inWindow);
  const { contacts, accounts } = matched;
  const decided = new Map(inWindow.map((e, i) => [e, matched.decisions[i]]));
  const logged = inWindow.filter((e) => decided.get(e)!.log);
  const isFresh = new Set(fresh);
  const added = logged.filter((e) => isFresh.has(e));
  for (let i = 0; i < Math.min(added.length, NEW_MAX); i += PAGE) {
    const page = added.slice(i, Math.min(i + PAGE, NEW_MAX));
    await keepEvents(ctx, who, page.map(plain), { decisions: page.map((e) => decided.get(e)!), contacts, accounts }, calendarRead);
  }

  // Buyers nobody added yet: suggested once for a series, and not from an invitation the member has not answered. Nor when
  // every guest has a personal address, as at the doctor's; beside an outsider with a work address they are suggested too.
  const outside = await outsideOf(ctx, claimed);
  const strangers = new Map<string, ReadEvent>();
  for (const e of inWindow) {
    const decision = decided.get(e)!;
    // One planned in Canon is its owner's already, and the address that sent it to this calendar is Canon's.
    if (isPlannedUid(e.icalUid) || decision.log || decision.reason !== "no_match" || e.startAt < readAt - SUGGEST_BACK_MS || strangers.has(e.icalUid)) continue;
    if (e.attendees.some((a) => a.email === claimed.memberEmail && a.response === "pending")) continue;
    if (outside(e).some((a) => !FREE_EMAIL_DOMAINS.has(domainOfEmail(a.email)))) strangers.set(e.icalUid, e);
  }
  for (const e of [...strangers.values()].slice(0, SUGGEST_MAX)) {
    const people = outside(e).map((a) => ({ ...a, name: a.name ?? nameFromEmail(a.email) }));
    if (people.length) await suggestUnknown(ctx, who, { calendarEvent: { icalUid: e.icalUid, title: e.title || "Meeting", startAt: e.startAt } }, people, contacts, accounts, calendarRead);
  }

  // An event that names nobody is the member's to say while Home would ask how it went, unless something else leaves it out anyway.
  const ours = new Set(links.flatMap((l) => (isPlannedUid(l.icalUid) ? [l.icalUid] : [])));
  const asking = new Set([...unnamed].filter((e) => !isPlannedUid(e.icalUid) && e.startAt >= readAt - ASK_DAYS * DAY).map((e) => e.icalUid));
  const reasonOf = (e: ReadEvent): LeftReason | "outside_window" | "unnamed" | null => {
    const decision = decided.get(e)!;
    if (decision.log || ours.has(e.icalUid)) return null;
    return decision.reason !== "internal" ? decision.reason : unnamed.has(e) ? (asking.has(e.icalUid) ? "unnamed" : "unsaid") : notBuyer.has(e) ? "not_buyer" : "internal";
  };
  const byReason = new Map<string, ReadEvent[]>();
  for (const e of inWindow) { const reason = reasonOf(e) ?? "found"; byReason.set(reason, [...(byReason.get(reason) ?? []), e]); }
  const listed = (reason: string) => itemsOf(byReason.get(reason) ?? [], readAt, (e) => outside(e).map((a) => a.name ?? a.email));
  const asked = listed("unnamed"), found = listed("found");
  const wrote = await ctx.runMutation(internal.calendarFeeds.finish, {
    calendarRead, readAt, applied: { digest, total: read.total, namesGuests: read.namesGuests, found: inWindow.filter((e) => reasonOf(e) === null).length, unnamed: asked.length, done: added.length <= NEW_MAX },
  });
  if (!wrote || !report) return null;
  const left = (["no_match", "internal", "unsaid", "not_buyer", "declined", "too_many", "all_day", "time_block", "private"] as const).flatMap((reason) => {
    const items = listed(reason);
    return items.length ? [{ reason, count: items.length, items: reason === "private" ? [] : items.slice(0, LISTED) }] : [];
  });
  return { found: found.slice(0, LISTED), left, unnamed: asked.slice(0, LISTED), counts: { found: found.length, unnamed: asked.length, unreadable: read.unreadable.length } };
}

/** The people on an event who are not the member's team. */
async function outsideOf(ctx: ActionCtx, { orgId, memberEmail }: Claimed) {
  const { memberEmails, ourTeam } = await ctx.runQuery(internal.conversations.emailTeam, { orgId });
  const team = teamOf([...memberEmails, memberEmail], ourTeam);
  return (event: ReadEvent) => event.attendees.filter((a) => !isOurSide(team, a.email));
}

const plain = ({ single: _, free: _free, ...event }: ReadEvent) => event;

async function readNow(ctx: ActionCtx, calendarId: Id<"calendarFeeds">, report: boolean): Promise<CalendarReport | null> {
  const claimed = await ctx.runMutation(internal.calendarFeeds.claim, { calendarId });
  if (!claimed) return null;
  const readAt = Date.now();
  const opened = await openCalendar(ctx, { ...claimed, id: calendarId });
  if ("problem" in opened) {
    await ctx.runMutation(internal.calendarFeeds.failed, { calendarRead: { calendarId, readId: claimed.readId }, problem: opened.problem });
    if (report) throw new ConvexError(problemText(opened.problem, claimed.way));
    return null;
  }
  return apply(ctx, claimed, opened, readAt, report);
}

export const read = internalAction({
  args: { calendarId: v.id("calendarFeeds") },
  handler: async (ctx, { calendarId }): Promise<null> => {
    await readNow(ctx, calendarId, false);
    return null;
  },
});

/** Connect the caller's calendar by its private link, or replace the link, and say what is in it. The link is kept only once it was read. */
export const connect = action({
  args: { link: v.string() },
  handler: async (ctx, args): Promise<CalendarReport | null> => {
    const caller = await requireCaller(ctx);
    const link = calendarLink(args.link.slice(0, 4000));
    if ("problem" in link) throw new ConvexError(link.problem);
    const who = { orgId: caller.orgId as Id<"organizations">, userId: caller.userId as Id<"users"> };
    const old = await ctx.runQuery(internal.calendarFeeds.current, who);
    const readAt = Date.now();
    const opened = await openLink(link.url);
    if ("problem" in opened) throw new ConvexError(PROBLEM[opened.problem as LinkProblem]);
    const claimed = await ctx.runMutation(internal.calendarFeeds.store, {
      ...who, replaces: old?.savedId ?? null, link: await encryptForStorage(link.url), provider: link.provider,
      ...(link.address ? { address: link.address } : {}), icalUids: [...new Set(opened.read.events.map((e) => e.icalUid))].slice(0, UIDS_MAX),
    });
    return apply(ctx, claimed, opened, readAt, true);
  },
});

/** Connect the calendar a member just signed in to, for the sign-in that ends (convex/mailboxSignInActions.ts). It is kept only once it was read. */
export async function connectSignedIn(ctx: ActionCtx, { orgId, userId, email }: { orgId: Id<"organizations">; userId: Id<"users">; email: string }, provider: SignInProvider, tokens: { access: string; until: number; refresh: string; clientId: string }): Promise<Problem | null> {
  const who = { orgId, userId };
  const old = await ctx.runQuery(internal.calendarFeeds.current, who);
  const opened = await readTokens(provider, async () => tokens.access, { address: null, memberEmail: email });
  if ("problem" in opened) return opened.problem;
  const claimed = await ctx.runMutation(internal.calendarFeeds.store, {
    ...who, replaces: old?.savedId ?? null, provider, ...(opened.address ? { address: opened.address } : {}), icalUids: [],
    signIn: { refresh: await encryptForStorage(tokens.refresh), access: { token: await encryptForStorage(tokens.access), until: tokens.until, clientId: tokens.clientId } },
  });
  // Its page, where the member is taken now, reads it at once and shows what is in it. This is for someone who left.
  await ctx.scheduler.runAfter(CONNECTED_READ_MS, internal.calendarFeedActions.read, { calendarId: claimed.calendarId });
  return null;
}

/** Read the caller's calendar now, and say which meetings Canon found and what it left out. */
export const check = action({
  args: {},
  handler: async (ctx): Promise<CalendarReport | null> => {
    const caller = await requireCaller(ctx);
    const feed = await ctx.runQuery(internal.calendarFeeds.current, { orgId: caller.orgId as Id<"organizations">, userId: caller.userId as Id<"users"> });
    return feed && readNow(ctx, feed.id, true);
  },
});

/** How far back an event may have begun and still fill the days times are offered on. */
const LONG_AGO_DAYS = 800, LONG_REPEAT_DAYS = 62;

export type FreeTimes = {
  /** Where the buyer is, when all their numbers say so; else where their company is, which only suggests it. */
  theirs: { zone: string } | null; company: { country: string; zone: string } | null;
  /** `none`: no calendar is connected. `problem`: it is, and can't say when the person is free. Then there are no times. */
  calendar: { state: "none" } | { state: "problem"; problem: string } | { state: "read"; readAt: number; /** Asked of Google or Microsoft themselves; a private link can be hours behind. */ live: boolean; times: number[] };
};

/**
 * What fills a member's coming days: their calendar, read now, and the meetings planned in Canon. It is
 * for working out free times and goes no further. One part of the calendar that can't be read leaves nothing to go by.
 */
export async function busyFor(ctx: ActionCtx, who: { orgId: Id<"organizations">; userId: Id<"users"> }, zone: string, now: number): Promise<Exclude<FreeTimes["calendar"], { state: "read" }> | { state: "read"; live: boolean; busy: Busy[] }> {
  const feed = await ctx.runQuery(internal.calendarFeeds.current, who);
  if (!feed) return { state: "none" };
  const to = now + (OFFER_DAYS + 2) * DAY;
  const opened = await openCalendar(ctx, feed, { now, to, zone });
  if ("problem" in opened) return { state: "problem", problem: problemText(opened.problem, feed.way) };
  // One that had events and now has none is broken, not free (`apply` takes it so too).
  if (!opened.read.total && feed.total) return { state: "problem", problem: PROBLEM.emptied };
  const busy = busyIn(opened.read, opened.address ?? feed.memberEmail, zone);
  if (!busy) return { state: "problem", problem: "Canon could not read all of your calendar, so it can't tell when you are free." };
  // Their own meetings, read whole whatever fields their role hides: only the times left free are told.
  const planned = await clientFor(ctx).listObjects(who.orgId, "meeting", { fields: ["startAt", "endAt", "outcome"], skipCount: true, limit: LIST_LIMIT_MAX, sort: { field: "startAt", dir: "asc" },
    filter: [{ field: "ownerId", op: "eq", value: who.userId }, { field: "startAt", op: "gte", value: now - DAY }, { field: "startAt", op: "lte", value: to }] });
  for (const m of planned.rows) if (["ahead", "now"].includes(meetingState(m, now))) busy.push({ from: m.values.startAt as number, to: meetingEnd(m.values.startAt as number, m.values.endAt) });
  return { state: "read", live: "provider" in feed.way, busy };
}

/**
 * When the caller is free for a meeting with this person: read from their calendar now, and from the
 * meetings planned in Canon. Only the free times come back. What fills the others is not returned, stored or logged,
 * and one part of the calendar that can't be read leaves no times at all (lib/calendar/free.ts).
 */
export const free = action({
  args: { contactId: v.string(), minutes: v.number(), zone: v.string(), /** Where the buyer is, when the person says so; null: not known. */ theirZone: v.optional(v.union(v.string(), v.null())) },
  handler: async (ctx, { contactId, minutes, zone, theirZone }): Promise<FreeTimes> => {
    const caller = await requireCaller(ctx, { read: true });
    if (![zone, ...(theirZone ? [theirZone] : [])].every(validTimezone)) throw new ConvexError("That time zone isn't one Canon knows.");
    if (!OFFER_MINUTES.includes(minutes)) throw new ConvexError(`A meeting lasts ${OFFER_MINUTES.join(", ")} minutes.`);
    const who = { orgId: caller.orgId as Id<"organizations">, userId: caller.userId as Id<"users"> };
    const client = callerClient(ctx, caller);
    const person = (await rowsById(client, who.orgId, "contact", [contactId])).get(contactId);
    if (!person) throw new ConvexError("Person not found");
    const { phone, additionalPhones } = person.values;
    const numbers = zoneOfNumbers([phone, ...(Array.isArray(additionalPhones) ? additionalPhones : [])].filter((p): p is string => typeof p === "string"));
    const country = numbers || !person.accountId ? undefined : (await rowsById(client, who.orgId, "account", [person.accountId])).get(person.accountId)?.values.country;
    const near = typeof country === "string" ? zoneOfCountry(country) : null;
    const about = { theirs: numbers ? { zone: numbers } : null, company: near ? { country: country as string, zone: near } : null };
    const theirs = theirZone === undefined ? numbers : theirZone;

    const now = Date.now(), busy = await busyFor(ctx, who, zone, now);
    if (busy.state !== "read") return { ...about, calendar: busy };
    return { ...about, calendar: { state: "read", readAt: now, live: busy.live, times: freeTimes({ busy: busy.busy, now, minutes, zone, ...(theirs ? { theirZone: theirs } : {}) }) } };
  },
});

/** Say who a meeting that names no guests is with, for all of its series; null: it is not a buyer meeting. */
export const name = action({
  args: { icalUid: v.string(), contactId: v.union(v.string(), v.null()) },
  handler: async (ctx, { icalUid, contactId }): Promise<CalendarReport | null> => {
    const caller = await requireCaller(ctx);
    const who = { orgId: caller.orgId as Id<"organizations">, userId: caller.userId as Id<"users"> };
    let person: { email: string; name: string } | undefined;
    if (contactId !== null) {
      const row = (await rowsById(callerClient(ctx, caller), who.orgId, "contact", [contactId])).get(contactId);
      if (!row) throw new ConvexError("Person not found");
      const email = typeof row.values.email === "string" ? row.values.email.trim().toLowerCase() : "";
      if (!email) throw new ConvexError(`${row.title || "This person"} has no email in Canon. Add one, then pick them again.`);
      person = { email, name: row.title || email };
    }
    const calendarId = await ctx.runMutation(internal.calendarFeeds.setName, { ...who, icalUid, ...(person ? { person } : {}) });
    return readNow(ctx, calendarId, true);
  },
});
