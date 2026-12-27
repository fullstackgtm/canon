/**
 * A planned meeting in the member's own calendar (docs/calendar-meetings.md, "In the member's own calendar"): Canon emails
 * the member an invitation, then its changes and its cancellation, all for one event. `sync` works out what is due from
 * the meeting and what the calendar was sent (lib/calendar/ownCopy.ts) and queues it in the outbox; the calendar part is
 * written when the email goes (`part`), with the meeting's words as its member may have them then. Also where a member
 * meets, which every way of planning starts from.
 */
import { ConvexError, v } from "convex/values";
import { internalAction, internalMutation, internalQuery, mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { agentClientOf, getCurrentUser, memberInOrg, requireUser } from "./lib";
import { hiddenFields, may, type Access } from "./lib/access";
import { LOCATION_MAX } from "./lib/calendar/bookings";
import { copiesOf, keepsCopies, placeOf, setupOf } from "./lib/calendar/copies";
import { feedOf } from "./lib/calendar/feeds";
import { linkPlanned } from "./lib/calendar/links";
import { calendarFile, type CalendarMethod, type Organizer } from "./lib/calendar/file";
import { timeLine } from "./lib/calendar/offers";
import { addressIn, besides, BOOKED_TITLE, copyCause, copyDue, sentState, TOLD_MAX, type CopyEntry, type SentEntry } from "./lib/calendar/ownCopy";
import { isPlannedUid } from "./lib/calendar/uid";
import { UNNAMED_MEETING } from "./lib/meetingWords";
import { meetingEnd, meetingStands } from "./lib/meetings";
import { postmarkEnv } from "./lib/outbound/adapters";
import { noticeRoute, type NoticeRoute } from "./lib/outbound/noticeRoute";
import { queueWorkspaceEmail } from "./lib/outbound/queue";
import { appUrl } from "./lib/runtimeConfig";
import { meetingWordsSeen } from "./lib/scopedRecordClient";
import { reserveWindow } from "./lib/spendLimits";
import { zoneOf } from "./lib/timeZone";
import { sha256Hex } from "./lib/webCrypto";
import { view } from "./objects";
import { principalAccess } from "./permissions";
import { principalClient } from "./records";

const FOLD = 200, HOUR = 3_600_000;
/** What a person's own presses may send themselves in an hour. */
const PRESSES = 30;
/** Meetings asked about at once: Home's. */
const MEETINGS_MAX = 60;

const text = (x: unknown) => (typeof x === "string" && x.trim() ? x.trim() : null);

/** The meeting as Canon holds it. */
async function meetingOf(ctx: QueryCtx, orgId: Id<"organizations">, meetingId: string) {
  const streamId = ctx.db.normalizeId("canonEntities", meetingId), row = streamId && await view(ctx, orgId, streamId, FOLD, new Map());
  if (!row || row.object !== "meeting" || typeof row.values.startAt !== "number") return null;
  const booking = await ctx.db.query("bookings").withIndex("by_meetingId", (q) => q.eq("meetingId", meetingId)).first();
  const startAt = row.values.startAt, ownerId = text(row.values.ownerId);
  return {
    version: row.version, startAt, endAt: meetingEnd(startAt, row.values.endAt), on: row.lifecycle.status === "active" ? meetingStands(row, Date.now()) : false,
    owner: ownerId ? ctx.db.normalizeId("users", ownerId) : null, booked: booking !== null,
    title: booking ? BOOKED_TITLE : text(row.values.title) ?? UNNAMED_MEETING, location: text(row.values.location),
  };
}

const sentOf = async (ctx: QueryCtx, told: readonly CopyEntry[]): Promise<SentEntry[]> =>
  Promise.all(told.map(async (e) => ({ ...e, state: e.email ? sentState((await ctx.db.get(e.email))?.state) : "sent" as const })));

/** Where a member's own copy goes, or null when nothing here can email them. */
const addressOf = (route: NoticeRoute, user: Doc<"users">) => (route.by === "canon" ? user.email : route.by === "mailbox" ? route.account.address : null);

const syncArgs = { orgId: v.id("organizations"), meetingId: v.string(), /** They just planned it. */ planned: v.optional(v.boolean()) };
/** Bring every calendar that has this meeting up to date with it, and its owner's when it was just planned. */
export const sync = internalMutation({ args: syncArgs, handler: async (ctx, { orgId, meetingId, planned }): Promise<null> => { await syncMeeting(ctx, orgId, meetingId, planned ? "planned" : null); return null; } });

async function syncMeeting(ctx: MutationCtx, orgId: Id<"organizations">, meetingId: string, how: "planned" | "asked" | null): Promise<void> {
  const copies = await copiesOf(ctx, meetingId), org = await ctx.db.get(orgId);
  if ((!how && !copies.length) || !org || org.clerkDeletedAt) return;
  const meeting = await meetingOf(ctx, orgId, meetingId), now = Date.now();
  const owner = meeting?.owner ? await memberInOrg(ctx, meeting.owner, orgId) : null;
  // In a new owner's calendar too, once it was in the one before.
  if (meeting?.on && owner && !copies.some((c) => c.userId === owner._id) && (how === "asked" || await keepsCopies(ctx, owner)) && (await noticeRoute(ctx, orgId, owner._id)).by !== null) {
    copies.push((await ctx.db.get(await ctx.db.insert("calendarCopies", { orgId, userId: owner._id, meetingId, told: [] })))!);
  }
  if (meeting && owner) await followOwner(ctx, orgId, meetingId, owner._id, meeting.startAt, how === "asked");
  const digest = meeting ? await sha256Hex(JSON.stringify([meeting.title, meeting.location])) : "";
  for (const copy of copies) {
    const mine = copy.userId === owner?._id, asked = mine && how === "asked";
    const told = await sentOf(ctx, copy.told), last = told.at(-1);
    const due = copyDue({ version: meeting?.version ?? 0, startAt: meeting?.startAt ?? 0, endAt: meeting?.endAt ?? 0, digest, on: meeting ? meeting.on : false, theirs: mine && (asked || !copy.released) }, told, now, asked);
    const user = due && await memberInOrg(ctx, copy.userId, orgId);
    if (!user) continue;
    const first = !told.some((e) => e.state !== "failed"), booked = Boolean(meeting?.booked && first && due.method === "REQUEST");
    const email = await queueWorkspaceEmail(ctx, { orgId, to: { member: user._id }, cause: copyCause(copy._id, due.sequence), ...words(due, { first: first || last?.method === "CANCEL", booked, zone: zoneOf(org), workspace: org.name, meetingId }) });
    const to = addressOf(await noticeRoute(ctx, orgId, user._id), user);
    await ctx.db.patch(copy._id, { told: [...copy.told, { ...due, at: now, email: email.id, ...(to ? { to } : {}) }].slice(-TOLD_MAX), ...(asked ? { released: undefined } : {}) });
  }
}

/** The calendar that shows it from now on is its owner's: another member's says nothing about it any more. `asked`: one made as a plain record is known from now on too. */
async function followOwner(ctx: MutationCtx, orgId: Id<"organizations">, meetingId: string, owner: Id<"users">, startAt: number, asked: boolean) {
  const links = await ctx.db.query("calendarEventLinks").withIndex("by_meetingStreamId", (q) => q.eq("meetingStreamId", meetingId)).take(5);
  if (asked && !links.length) await linkPlanned(ctx, orgId, owner, meetingId, startAt, []);
  for (const link of links) {
    if (isPlannedUid(link.icalUid) && link.ownerUserId !== owner) await ctx.db.patch(link._id, { ownerUserId: owner, startAt, instanceStart: startAt, calendarId: undefined, canceled: undefined });
  }
}

/** The email around the calendar part. Admins read the outbox, so it says when and nothing about whom. */
function words(due: { method: CalendarMethod; startAt: number; endAt: number }, { first, booked, zone, workspace, meetingId }: { first: boolean; booked: boolean; zone: string; workspace: string; meetingId: string }) {
  const when = timeLine(due.startAt, Math.round((due.endAt - due.startAt) / 60_000), zone), url = appUrl();
  const [subject, says] = due.method === "CANCEL" ? [`Out of your calendar: ${when}`, `A meeting in Canon was called off or is somebody else’s now: ${when}. The file in this email takes it out of your calendar.`]
    : booked ? [`Someone booked a time with you: ${when}`, `Someone booked ${when} from your booking link. Home shows who it is, and lets you send them an invitation. The file in this email puts it in your calendar.`]
      : first ? [`For your calendar: ${when}`, `You have a meeting planned in Canon: ${when}. The file in this email puts it in your calendar.`]
        : [`Changed in your calendar: ${when}`, `A meeting in Canon has changed. This is when it is now: ${when}. The file in this email changes the event you have.`];
  return {
    subject,
    body: [
      `${says}${due.method === "REQUEST" ? " If it isn’t there by itself, accept it in this email. When it moves or is canceled in Canon, the event follows." : ""}${url && due.method === "REQUEST" ? `\nOpen it in Canon: ${linkTo(url, meetingId)}` : ""}`,
      `Only you get this email. It is from ${workspace.replace(/[\s\p{Cc}\p{Cf}]+/gu, " ").trim()}.${url ? ` To stop putting meetings in your calendar, open ${url}/dashboard/integrations/calendar.` : ""}`,
    ].join("\n\n"),
  };
}
const linkTo = (url: string, meetingId: string) => `${url}/dashboard/records/meeting/${encodeURIComponent(meetingId)}`;

type ToSend = { orgId: Id<"organizations">; meetingId: string; entry: CopyEntry; access: Access; title: string; location: string | null; booked: boolean; /** It is still this member's. */ theirs: boolean; organizer: Organizer; guest: { name: string; email: string } };
/** One entry as it goes now: what the meeting says, and between whom. Null when there is nobody to send it to any more. */
export const toSend = internalQuery({
  args: { copyId: v.string(), sequence: v.number() },
  handler: async (ctx, { copyId, sequence }): Promise<ToSend | null> => {
    const id = ctx.db.normalizeId("calendarCopies", copyId), copy = id && await ctx.db.get(id), entry = copy?.told.find((e) => e.sequence === sequence);
    const user = entry && await memberInOrg(ctx, copy!.userId, copy!.orgId), access = user && (await principalAccess(ctx, copy!.orgId, [user._id]))?.[0];
    if (!entry || !user || !access) return null;
    const { orgId, meetingId } = copy!, route = await noticeRoute(ctx, orgId, user._id), to = addressOf(route, user);
    if (!to) return null;
    const meeting = await meetingOf(ctx, orgId, meetingId);
    // Google and Outlook take an invitation from its organizer, so that is the address this email comes from.
    const organizer = route.by === "mailbox" ? { name: "Canon", email: besides(to), sentBy: to } : { name: "Canon", email: addressIn(postmarkEnv().from ?? "meetings@canoncrm.com") };
    return { orgId, meetingId, entry, access, title: meeting?.title ?? UNNAMED_MEETING, location: meeting?.location ?? null, booked: meeting?.booked ?? false, theirs: meeting?.owner === user._id, organizer, guest: { name: user.name ?? to, email: to } };
  },
});

/** The calendar part of one of these emails, or null when it isn't to go. With another owner it says nothing of the meeting. The title and place are only there while their reader may have them (lib/meetingWords.ts). */
export const part = internalAction({
  args: { copyId: v.string(), sequence: v.number() },
  handler: async (ctx, ref): Promise<{ method: CalendarMethod; text: string } | null> => {
    const its: ToSend | null = await ctx.runQuery(internal.ownCalendar.toSend, ref);
    if (!its) return null;
    const { orgId, meetingId, entry, access, booked, theirs, organizer, guest } = its;
    const { method, sequence, startAt, endAt } = entry;
    const seen = theirs && may(access, "meeting", "read") ? (await meetingWordsSeen(principalClient(ctx, orgId, [access]), orgId, [meetingId])).get(meetingId) : undefined;
    const hidden = hiddenFields(access, "meeting"), says = seen?.says;
    const title = theirs && booked ? BOOKED_TITLE : !seen || hidden.includes("title") ? UNNAMED_MEETING : says?.title || its.title;
    const location = !seen || hidden.includes("location") ? null : says ? says.values.location ?? null : its.location;
    const url = appUrl();
    return { method, text: calendarFile({ id: meetingId, version: sequence, title, startAt, endAt, location, guest, ...(url ? { description: `Open it in Canon: ${linkTo(url, meetingId)}` } : {}) }, organizer, Date.now(), method) };
  },
});

export type OwnCopy = {
  /**
   * `in`: their connected calendar shows it, when it is. `old`: it shows another time, `shows`. `sending`, `sent`, `unsure` and `failed`: the last
   * email about it, which Canon hasn't seen the calendar follow. `off`: the cancellation went. `none`: nothing went.
   */
  state: "in" | "old" | "sending" | "sent" | "unsure" | "failed" | "off" | "none";
  shows: number | null; at: number | null; to: string | null;
  /** The last email about it takes it out. */
  leaving: boolean;
};
export type OwnCopies = {
  /** Where Canon can send it, and whether it sees their calendar. */
  to: string | null; watched: boolean;
  copies: Array<OwnCopy & { meetingId: string }>;
};

/** What this member's own calendar has of these meetings, of those that are theirs. */
export async function ownCopies(ctx: QueryCtx, user: Doc<"users">, meetingIds: readonly string[]): Promise<OwnCopies> {
  const [route, feed] = await Promise.all([noticeRoute(ctx, user.orgId, user._id), feedOf(ctx, user.orgId, user._id)]);
  const copies = await Promise.all([...new Set(meetingIds)].slice(0, MEETINGS_MAX).map(async (meetingId) => {
    const [link, copy] = await Promise.all([
      ctx.db.query("calendarEventLinks").withIndex("by_meetingStreamId", (q) => q.eq("meetingStreamId", meetingId)).take(5).then((all) => all.find((l) => l.orgId === user.orgId && l.ownerUserId === user._id && isPlannedUid(l.icalUid))),
      copiesOf(ctx, meetingId).then((all) => all.find((c) => c.orgId === user.orgId && c.userId === user._id)),
    ]);
    const last = copy && (await sentOf(ctx, copy.told.slice(-1)))[0];
    const shows = link && feed && link.calendarId === feed._id && !link.canceled ? link.instanceStart : null, leaving = last?.method === "CANCEL";
    // Moved here a moment ago: the change goes once they stop moving it.
    const settling = last?.method === "REQUEST" && link !== undefined && link.startAt !== last.startAt && link.startAt !== shows;
    const state = settling ? "sending" as const : last?.state === "failed" ? "failed" as const
      : shows !== null && !leaving && shows === link!.startAt ? "in" as const
        : last?.state === "sending" ? "sending" as const : last?.state === "unsure" ? "unsure" as const
          : leaving ? "off" as const : shows !== null ? "old" as const : last ? "sent" as const : "none" as const;
    return { meetingId, state, shows, at: last?.at ?? null, to: last?.to ?? null, leaving };
  }));
  return { to: addressOf(route, user), watched: feed !== null, copies };
}

export const mine = query({
  args: { meetingIds: v.array(v.string()) },
  handler: async (ctx, { meetingIds }): Promise<OwnCopies | null> => { const user = await getCurrentUser(ctx); return user && ownCopies(ctx, user, meetingIds); },
});
/** `mine` for an action that has admitted its caller. */
export const of = internalQuery({
  args: { orgId: v.id("organizations"), userId: v.id("users"), meetingIds: v.array(v.string()) },
  handler: async (ctx, { orgId, userId, meetingIds }): Promise<OwnCopies | null> => { const user = await memberInOrg(ctx, userId, orgId); return user && ownCopies(ctx, user, meetingIds); },
});

async function ownMeeting(ctx: MutationCtx, meetingId: string) {
  const user = await requireUser(ctx), meeting = await meetingOf(ctx, user.orgId, meetingId);
  if (!meeting || meeting.owner !== user._id) throw new ConvexError("Meeting not found among yours.");
  return { user, meeting };
}

/** Put the caller's own meeting in their calendar, or send it there again. Only they are emailed. */
export const send = mutation({
  args: { meetingId: v.string() },
  handler: async (ctx, { meetingId }): Promise<null> => {
    const { user, meeting } = await ownMeeting(ctx, meetingId);
    if (!meeting.on || meeting.startAt <= Date.now()) throw new ConvexError("Only a meeting that is still ahead goes into your calendar.");
    if ((await noticeRoute(ctx, user.orgId, user._id)).by === null) throw new ConvexError("Canon can’t email you here, so it can’t reach your calendar. Link your mailbox first.");
    if (!await reserveWindow(ctx, `own-calendar:${user._id}`, PRESSES, HOUR)) throw new ConvexError("That is a lot of emails to yourself. Try again in an hour.");
    await syncMeeting(ctx, user.orgId, meetingId, "asked");
    return null;
  },
});

/** The caller opens this meeting in their own calendar to invite from there, which makes an event of its own: Canon's leaves. */
export const release = mutation({
  args: { meetingId: v.string() },
  handler: async (ctx, { meetingId }): Promise<null> => {
    const { user } = await ownMeeting(ctx, meetingId);
    const copy = (await copiesOf(ctx, meetingId)).find((c) => c.userId === user._id);
    if (!copy) return null;
    await ctx.db.patch(copy._id, { released: true });
    await syncMeeting(ctx, user.orgId, meetingId, null);
    return null;
  },
});

/** Where the caller meets, and whether what they plan goes to their own calendar. */
export const setup = query({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user) return null;
    const [route, place, ownCalendar] = await Promise.all([noticeRoute(ctx, user.orgId, user._id), placeOf(ctx, user), keepsCopies(ctx, user)]);
    return { place, ownCalendar, /** Where Canon emails them; null: it can't. */ to: addressOf(route, user) };
  },
});

export const saveSetup = mutation({
  args: { place: v.optional(v.string()), ownCalendar: v.optional(v.boolean()) },
  handler: async (ctx, { place, ...set }): Promise<null> => {
    const user = await requireUser(ctx);
    // It is where buyers are sent to join, like the place on a booking link.
    if (await agentClientOf(ctx)) throw new ConvexError("Only a person, signed in to Canon, can change where they meet.");
    if ((place?.trim().length ?? 0) > LOCATION_MAX) throw new ConvexError(`Keep the place under ${LOCATION_MAX} characters.`);
    const next = { ...set, ...(place === undefined ? {} : { place: place.trim() }) }, row = await setupOf(ctx, user);
    if (row) await ctx.db.patch(row._id, next);
    else await ctx.db.insert("meetingSetups", { orgId: user.orgId, userId: user._id, ...next });
    return null;
  },
});
