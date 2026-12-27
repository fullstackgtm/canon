/**
 * A member's booking link (docs/calendar-meetings.md, "The booking link"): its settings, and the times taken through it.
 * Anyone can open the link, so what leaves here for a visitor is the member's name, the length and free times, and
 * after booking their own meeting. They never learn who is in Canon or what fills a time. Reading the calendar
 * and finding out who booked are convex/bookingActions.ts's.
 */
import { ConvexError, v, type ObjectType } from "convex/values";
import { internalMutation, internalQuery, mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { attachTargets } from "./activityTargets";
import { requireAuthBroker } from "./cliAuth";
import { agentClientOf, getCurrentUser, memberInOrg, requireUser } from "./lib";
import { fieldLevel } from "./lib/access";
import { BOOKING_SOURCE } from "./lib/approvalNotice";
import { copyPlanned, keepsCopies, linkPlace, placeOf, setupOf } from "./lib/calendar/copies";
import { linkPlanned } from "./lib/calendar/links";
import { linkOf, mayBeBooked, openLink } from "./lib/calendar/bookingLinks";
import { bookingNotes, fullDays, hoursProblem, LOCATION_MAX } from "./lib/calendar/bookings";
import { feedOf } from "./lib/calendar/feeds";
import { OFFER_DAYS, openTimes, type Busy } from "./lib/calendar/free";
import { offersTo } from "./lib/calendar/offerRows";
import { clockIn, dayIn } from "./lib/calendar/offers";
import { isSelfHost } from "./lib/integrationsAvailable";
import { meetingEnd, meetingStands } from "./lib/meetings";
import { recentLead, settledMatch } from "./lib/modules/intake";
import { writeNotice } from "./lib/notifications";
import type { InboundMatch } from "./lib/objects/inboundMatch";
import { noticeRoute } from "./lib/outbound/noticeRoute";
import { queueWorkspaceEmail } from "./lib/outbound/queue";
import { intakeMissing } from "./lib/publicIntake";
import { appUrl } from "./lib/runtimeConfig";
import { reserveDaily, reserveWindow } from "./lib/spendLimits";
import { sha256Hex } from "./lib/webCrypto";
import { requireWritable, saveAsCaller, view } from "./objects";
import { principalAccess } from "./permissions";

const MINUTE = 60_000, DAY = 86_400_000;
/** How long the free times a read found are shown again. A press reads the calendar anew. */
const FREE_FOR_MS = MINUTE;
const FOLD = 200;
/** Bookings read at once: more than a link takes for the days it offers. */
const BOOKED_MAX = 300;
/** New bookings a link takes in a day, and one visitor and one address make with it. */
const LINK_DAILY = 10, VISITOR_DAILY = 3;

type Link = Doc<"bookingLinks">;
const NOT_BOOKABLE = "Your role can't add and change whole meetings with the person on them, so nobody can book one with you. Ask an admin.";
const newId = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16)))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** The caller's link as they set it, and what keeps it from working. */
export const mine = query({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user) return null;
    const [link, feed] = await Promise.all([linkOf(ctx, user), feedOf(ctx, user.orgId, user._id)]);
    return {
      link: link && {
        path: `/book/${link.publicId}`, on: link.on, minutes: link.minutes, zone: link.zone, days: link.days, opensAt: link.opensAt, closesAt: link.closesAt,
        location: await linkPlace(ctx, link), afterForms: link.afterForms, emailMe: link.emailMe, problem: link.problem ?? null,
      },
      calendar: feed !== null,
      /** What keeps visitors out of every public page here: only whoever runs this Canon can change it. */
      missing: intakeMissing(), selfHost: isSelfHost(),
      /** Canon can email them here. */
      canEmail: (await noticeRoute(ctx, user.orgId, user._id)).by !== null,
      /** Each meeting goes to their own calendar by an email, which also says that someone booked. */
      ownCalendar: await keepsCopies(ctx, user),
    };
  },
});

const settings = {
  on: v.boolean(), minutes: v.number(), zone: v.string(), days: v.array(v.number()), opensAt: v.number(), closesAt: v.number(),
  location: v.string(), afterForms: v.boolean(), emailMe: v.boolean(),
};

/** Save the caller's link. The first saving makes its address, which stays the same whether it is on or off. */
export const save = mutation({
  args: settings,
  handler: async (ctx, { location, ...set }): Promise<null> => {
    const user = await requireUser(ctx);
    if (await agentClientOf(ctx)) throw new ConvexError("Only a person, signed in to Canon, can change their booking link.");
    const problem = hoursProblem(set);
    if (problem) throw new ConvexError(problem);
    if (location.trim().length > LOCATION_MAX) throw new ConvexError(`Keep the place under ${LOCATION_MAX} characters.`);
    if (set.on) {
      if (!(await feedOf(ctx, user.orgId, user._id))) throw new ConvexError("Connect your calendar first, so Canon can tell when you are free.");
      const access = (await principalAccess(ctx, user.orgId, [user._id]))?.[0];
      if (!access || !mayBeBooked(access)) throw new ConvexError(NOT_BOOKABLE);
    }
    const link = await linkOf(ctx, user), now = Date.now();
    // The place they always meet stays that one, also when they change it later.
    const place = location.trim(), usual = place === await placeOf(ctx, user);
    const next = { ...set, days: [...set.days].sort(), location: usual && (await setupOf(ctx, user))?.place !== undefined ? undefined : place, problem: undefined, changedAt: now, setAt: now };
    if (link) await ctx.db.patch(link._id, next);
    else await ctx.db.insert("bookingLinks", { orgId: user.orgId, userId: user._id, publicId: newId(), ...next });
    return null;
  },
});

/** Give the link a new address. The old one stops at once, wherever it was sent. */
export const renew = mutation({
  args: {},
  handler: async (ctx): Promise<null> => {
    const user = await requireUser(ctx);
    if (await agentClientOf(ctx)) throw new ConvexError("Only a person, signed in to Canon, can change their booking link.");
    const link = await linkOf(ctx, user);
    if (link) await ctx.db.patch(link._id, { publicId: newId() });
    return null;
  },
});

/** Whom a public page is about, for the app's own server. */
export const page = query({
  args: { publicId: v.string() },
  handler: async (ctx, { publicId }): Promise<{ name: string; minutes: number } | null> => {
    await requireAuthBroker(ctx);
    const open = await openLink(ctx, publicId);
    return open && { name: await nameOf(ctx, open.user), minutes: open.link.minutes };
  },
});

/** Their name as visitors read it. Without one, their workspace's: their address is theirs to give. */
const nameOf = async (ctx: QueryCtx, user: Doc<"users">) => user.name?.trim() || (await ctx.db.get(user.orgId))?.name || "Canon";

/**
 * What this link and the member's others took and still stands, and the days this one has filled. A workspace they left has
 * no say any more. The register, which their other meetings are read from, may not have the latest yet.
 */
async function takenBy(ctx: QueryCtx, { orgId, userId, zone }: Pick<Link, "orgId" | "userId" | "zone">, now: number): Promise<Busy[]> {
  const rows = await ctx.db.query("bookings").withIndex("by_userId_and_startAt", (q) => q.eq("userId", userId).gte("startAt", now - DAY).lte("startAt", now + (OFFER_DAYS + 2) * DAY)).take(BOOKED_MAX);
  const elsewhere = [...new Set(rows.map((row) => row.orgId))].filter((id) => id !== orgId);
  const theirs = new Set([orgId, ...(await Promise.all(elsewhere.map(async (id) => (await memberInOrg(ctx, userId, id)) ? [id] : []))).flat()]);
  const meetings = await Promise.all(rows.filter((row) => theirs.has(row.orgId)).map(async (row) => ({ here: row.orgId === orgId, m: await view(ctx, row.orgId, row.meetingId as Id<"canonEntities">, FOLD, new Map()) })));
  const standing = meetings.flatMap(({ here, m }) => {
    if (!m || m.lifecycle.status !== "active" || typeof m.values.startAt !== "number" || meetingStands(m, now) !== true) return [];
    return [{ here, from: m.values.startAt, to: meetingEnd(m.values.startAt, m.values.endAt) }];
  });
  return [...standing.map(({ from, to }) => ({ from, to })), ...fullDays(standing.filter((b) => b.here), zone)];
}

const busyV = v.array(v.object({ from: v.number(), to: v.number() }));
type Reading = { orgId: Id<"organizations">; userId: Id<"users">; minutes: number; zone: string; setAt: number; hours: { days: number[]; opensAt: number; closesAt: number }; taken: Busy[] };
const reading = async (ctx: QueryCtx, link: Link, now: number): Promise<Reading> => {
  const { orgId, userId, minutes, zone, setAt, days, opensAt, closesAt } = link;
  return { orgId, userId, minutes, zone, setAt, hours: { days, opensAt, closesAt }, taken: await takenBy(ctx, link, now) };
};

/** Before the calendar is read for a visitor: the times found a moment ago, or leave to read it now. */
export const look = internalMutation({
  args: { publicId: v.string() },
  handler: async (ctx, { publicId }): Promise<null | { state: "known"; times: number[] } | { state: "busy" } | ({ state: "read" } & Reading)> => {
    const open = await openLink(ctx, publicId), now = Date.now();
    if (!open) return null;
    const { free, changedAt } = open.link;
    if (free && free.at > changedAt && now - free.at < FREE_FOR_MS) return { state: "known", times: free.times };
    if (!await reserveWindow(ctx, `booking:${open.link._id}:read`, 20, MINUTE, now)) return { state: "busy" };
    return { state: "read", ...await reading(ctx, open.link, now) };
  },
});

export const looked = internalMutation({
  args: { publicId: v.string(), at: v.number(), times: v.array(v.number()) },
  handler: async (ctx, { publicId, at, times }): Promise<null> => {
    const open = await openLink(ctx, publicId);
    if (open && Math.max(open.link.free?.at ?? 0, open.link.changedAt) < at) await ctx.db.patch(open.link._id, { free: { at, times } });
    return null;
  },
});

/** The visitor's own meeting, all they are told of it. */
export type Booked = { id: string; title: string; startAt: number; endAt: number; location: string | null };
/** As it was booked, and never from the meeting itself: what became of that since, or of who they are, is not theirs to learn here. */
const bookedOf = async (ctx: QueryCtx, { meetingId, startAt, endAt, location }: Pick<Doc<"bookings">, "meetingId" | "startAt" | "endAt" | "location">, user: Doc<"users">, visitor: string): Promise<Booked> =>
  ({ id: meetingId, title: `${visitor} and ${await nameOf(ctx, user)}`, startAt, endAt, location: location ?? null });

/** Before a press reads the calendar: the same page sent again gets its first answer, and a script is held off. */
export const admit = internalMutation({
  args: { publicId: v.string(), nonce: v.string(), ipHash: v.string(), name: v.string() },
  handler: async (ctx, { publicId, nonce, ipHash, name }): Promise<{ state: "closed" } | { state: "limited" } | { state: "booked"; meeting: Booked } | ({ state: "read" } & Reading)> => {
    const open = await openLink(ctx, publicId), now = Date.now();
    if (!open) return { state: "closed" };
    const before = await ctx.db.query("bookings").withIndex("by_nonce", (q) => q.eq("nonce", nonce)).unique();
    if (before) return { state: "booked", meeting: await bookedOf(ctx, before, open.user, name) };
    const key = `booking:${open.link._id}`;
    if (!await reserveWindow(ctx, `${key}:try:${ipHash}`, 15, 60 * MINUTE, now) || !await reserveWindow(ctx, `${key}:try`, 60, 60 * MINUTE, now)) return { state: "limited" };
    return { state: "read", ...await reading(ctx, open.link, now) };
  },
});

const visitorV = v.object({ name: v.string(), email: v.string(), company: v.string(), note: v.string(), zone: v.string() });
const holdArgs = { publicId: v.string(), nonce: v.string(), ipHash: v.string(), startAt: v.number(), setAt: v.number(), busy: busyV, visitor: visitorV };
/** Why a time wasn't booked. Thrown, so that nothing of the attempt stays. */
export type Unbooked = { unbooked: "closed" | "taken" | "full" | "refused"; said?: string };
const unbooked = (why: Unbooked) => new ConvexError(why);

/**
 * Take the time and plan the meeting, in one transaction: of two visitors who press at once, one gets it. The meeting
 * is the member's own, with nobody on it yet, and its notes say who booked.
 */
export const hold = internalMutation({ args: holdArgs, handler: holdTime });
async function holdTime(ctx: MutationCtx, { publicId, nonce, ipHash, startAt, setAt, busy, visitor }: ObjectType<typeof holdArgs>): Promise<Booked> {
  const open = await openLink(ctx, publicId), now = Date.now();
  if (!open) throw unbooked({ unbooked: "closed" });
  const { link, user } = open;
  const { orgId, _id: userId } = user;
  const before = await ctx.db.query("bookings").withIndex("by_nonce", (q) => q.eq("nonce", nonce)).unique();
  if (before) return bookedOf(ctx, before, user, visitor.name);
  // What was read holds only for the settings and calendar it was read with. The meetings booked since then count too.
  const { minutes, zone, hours, taken } = await reading(ctx, link, now), endAt = startAt + minutes * MINUTE;
  if (link.setAt !== setAt || !openTimes({ busy: [...busy, ...taken], now, minutes, zone, hours }).flat().includes(startAt)) throw unbooked({ unbooked: "taken" });
  const key = `booking:${link._id}`;
  const room = await reserveDaily(ctx, `${key}:by:${ipHash}`, VISITOR_DAILY, 1, now) && await reserveDaily(ctx, `${key}:as:${await sha256Hex(visitor.email)}`, VISITOR_DAILY, 1, now)
    && await reserveDaily(ctx, `${key}:new`, LINK_DAILY, 1, now);
  if (!room) throw unbooked({ unbooked: "full" });

  const access = (await principalAccess(ctx, orgId, [userId]))?.[0];
  if (!access || !mayBeBooked(access)) throw unbooked({ unbooked: "refused", said: NOT_BOOKABLE });
  const location = await linkPlace(ctx, link);
  const all = { title: `${visitor.name} and ${await nameOf(ctx, user)}`, startAt, endAt, outcome: "scheduled", ownerId: userId, notes: bookingNotes(visitor), ...(location ? { location } : {}) };
  // An owner nobody may set is still the one it is with: it would be nobody's otherwise.
  const values = Object.fromEntries(Object.entries(all).filter(([field]) => field === "ownerId" || fieldLevel(access, "meeting", field) === "editable"));
  // Not through activityTargets.log: that is for what a person logged themselves, which may be copied to their CRM.
  await requireWritable(ctx, user, access, "meeting", "create");
  const saved = await saveAsCaller(ctx, user, "meeting", { op: "create", values }, { references: new Set(), access });
  if (saved.status !== "applied") throw unbooked({ unbooked: "refused", said: saved.status === "invalid" ? saved.errors.map((e) => e.message).join("; ") : "New meetings wait for someone's approval in this workspace." });
  await linkPlanned(ctx, orgId, userId, saved.streamId, startAt, []);
  const its = { meetingId: saved.streamId, startAt, endAt, ...(location ? { location } : {}) };
  const bookingId = await ctx.db.insert("bookings", { orgId, userId, ...its, nonce, asked: { name: visitor.name, email: visitor.email, company: visitor.company } });
  await ctx.db.patch(link._id, { changedAt: now, problem: undefined });
  await ctx.scheduler.runAfter(0, internal.bookingActions.land, { bookingId, tries: 0 });
  await tell(ctx, link, user, bookingId, saved.streamId, startAt);
  return bookedOf(ctx, its, user, visitor.name);
}

/** Tell the member. Neither the notice nor the email names who booked, or repeats what a stranger typed: Home says it. */
async function tell(ctx: MutationCtx, link: Link, user: Doc<"users">, bookingId: Id<"bookings">, meetingId: string, startAt: number) {
  const when = `${dayIn(startAt, link.zone)}, ${clockIn(startAt, link.zone)}`, subject = "Someone booked a time with you";
  await writeNotice(ctx, link.orgId, user._id, { source: { kind: "module", moduleId: BOOKING_SOURCE }, badge: "Meeting", subject, message: `${when}. Home says who, and sends them the invitation when you press it.`, link: "/dashboard/home" });
  if ((await noticeRoute(ctx, link.orgId, user._id)).by === null) return;
  // The email that puts it in their calendar says that someone booked, so it is the only one.
  if (await keepsCopies(ctx, user)) return copyPlanned(ctx, link.orgId, meetingId);
  if (!link.emailMe) return;
  const url = appUrl(), org = await ctx.db.get(link.orgId);
  await queueWorkspaceEmail(ctx, {
    orgId: link.orgId, to: { member: user._id }, subject: `${subject}: ${when}`, cause: `booking:${bookingId}`,
    body: [
      `Someone booked ${when} (${link.zone.replace(/_/g, " ")}) from your booking link. Home shows who it is, and lets you send them an invitation. The meeting is not in your own calendar: Home puts it there when you press it.${url ? `\nOpen Home: ${url}/dashboard/home` : ""}`,
      `This is from ${org?.name ?? "Canon"}.${url ? ` To turn these emails off, open ${url}/dashboard/integrations/calendar and look under Your booking link.` : ""}`,
    ].join("\n\n"),
  });
}

/** A booking could not be saved: the member reads why beside their link, and is told once. */
export const refused = internalMutation({
  args: { publicId: v.string(), said: v.string() },
  handler: async (ctx, { publicId, said }): Promise<null> => {
    const open = await openLink(ctx, publicId);
    if (!open || open.link.problem === said) return null;
    await ctx.db.patch(open.link._id, { problem: said });
    if (!open.link.problem) await writeNotice(ctx, open.link.orgId, open.user._id, { source: { kind: "module", moduleId: BOOKING_SOURCE }, badge: "Meeting", subject: "Someone couldn’t book a time with you", message: `Canon could not save the meeting: ${said}`, link: "/dashboard/integrations/calendar" });
    return null;
  },
});

/** Who booked, while Canon has yet to put them on the meeting. */
export const toLand = internalQuery({
  args: { bookingId: v.id("bookings") },
  handler: async (ctx, { bookingId }) => {
    const row = await ctx.db.get(bookingId);
    return row?.asked ? { orgId: row.orgId, userId: row.userId, asked: row.asked } : null;
  },
});

/** What Canon's match of an address comes to: a converted lead is the person it became, and one a website form made a moment ago may not be in the register yet. */
export const matched = internalQuery({
  args: { orgId: v.id("organizations"), email: v.string(), match: v.any() },
  handler: async (ctx, { orgId, email, match }): Promise<InboundMatch> => {
    const settled = (await settledMatch(ctx, orgId, match as InboundMatch))!;
    if (settled.candidates.some((c) => c.reason === "email")) return settled;
    const { leadId } = await recentLead(ctx, orgId, email), id = leadId && ctx.db.normalizeId("canonEntities", leadId);
    if (!leadId || !id || (await view(ctx, orgId, id, FOLD, new Map()))?.lifecycle.status !== "active") return settled;
    return (await settledMatch(ctx, orgId, { by: "email", leadId, candidates: [{ object: "lead", id: leadId, reason: "email" }] }))!;
  },
});

const landedArgs = { bookingId: v.id("bookings"), contactId: v.optional(v.string()), accountId: v.optional(v.string()), dealId: v.optional(v.string()) };
/** Put the person, their company and deal on the meeting, unless someone did meanwhile. With no person, its notes go on saying who booked. */
export const landed = internalMutation({
  args: landedArgs,
  handler: async (ctx, { bookingId, ...found }): Promise<null> => {
    const row = await ctx.db.get(bookingId);
    if (!row?.asked) return null;
    await ctx.db.patch(bookingId, { asked: undefined });
    const { orgId, userId } = row;
    const user = await memberInOrg(ctx, userId, orgId), access = (await principalAccess(ctx, orgId, [userId]))?.[0];
    const meetingId = row.meetingId as Id<"canonEntities">;
    const meeting = await view(ctx, orgId, meetingId, FOLD, new Map());
    // Handed to a teammate meanwhile, it is theirs to fill in.
    if (meeting?.values.ownerId !== userId) return null;
    if (!found.contactId || !user || !access || !mayBeBooked(access) || meeting.lifecycle.status !== "active" || meeting.values.contactId) return null;
    const ids = Object.fromEntries(Object.entries(found).filter(([field, id]) => id && fieldLevel(access, "meeting", field) === "editable")) as Record<string, string>;
    if (Object.keys(ids).length) {
      const saved = await saveAsCaller(ctx, user, "meeting", { op: "update", streamId: meetingId, values: ids }, { references: new Set(Object.values(ids)), access });
      if (saved.status === "invalid" || saved.status === "conflict") throw new ConvexError("The person could not be put on the meeting.");
    }
    await attachTargets(ctx, user, meetingId, Object.values(found).filter((id): id is string => Boolean(id)));
    // They have a time now: what was offered to them in an email is off the table.
    for (const offer of await offersTo(ctx, { orgId, userId, contactId: found.contactId })) await ctx.db.delete(offer._id);
    return null;
  },
});

/** Which of these meetings were booked from a link, once Canon has looked for who booked. */
export const among = internalQuery({
  args: { orgId: v.id("organizations"), meetingIds: v.array(v.string()) },
  handler: async (ctx, { orgId, meetingIds }): Promise<string[]> => {
    const rows = await Promise.all(meetingIds.map((id) => ctx.db.query("bookings").withIndex("by_meetingId", (q) => q.eq("meetingId", id)).first()));
    return meetingIds.filter((_, i) => rows[i]?.orgId === orgId && !rows[i]!.asked);
  },
});
