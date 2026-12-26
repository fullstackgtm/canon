/**
 * Planning a meeting with a buyer, and Home's meetings: the caller's own ahead of them, and those whose time has passed
 * with nobody saying how they went (lib/meetings.ts). It reads only what the workspace recorded, on no AI plan, and
 * every person, company and deal as the caller sees them now: one they can't see is left out, not named.
 */
import { ConvexError, v } from "convex/values";
import { action, type ActionCtx } from "./_generated/server";
import type { Id } from "./_generated/dataModel";
import { rowsById } from "./associations";
import { internal } from "./_generated/api";
import { openDealsOf } from "./buyerReplies";
import { callerClient, requireCaller } from "./records";
import { asListError } from "./objects";
import { dialable } from "./contactHistory";
import { hiddenFields, may, type Access } from "./lib/access";
import { contactRules, waysToWrite, type WriteBy } from "./lib/contactRules";
import { guestOf, invitationDue } from "./lib/calendar/invitations";
import { ASK_DAYS, meetingEnd, meetingStands, meetingState, type MeetingState } from "./lib/meetings";
import { LIST_LIMIT_MAX, type ListRow, type ProjectedThrough, type RegisterListRow } from "./lib/objects/listSpec";
import type { ListBatchItem, RecordClient } from "./lib/recordClient";
import { targetNames } from "./lib/activities";
import { touchesFromLog } from "./lib/plays/model";

const DAY = 86_400_000;
/** Meetings listed ahead, and asked about, at once. */
const LISTED = 20;
/** People offered for a meeting. */
const PEOPLE_MAX = 100;
/** An older message is not what was last said. */
const HISTORY_DAYS = 365;

const text = (x: unknown) => (typeof x === "string" && x.trim() ? x.trim() : null);

export type MeetingDeal = { id: string; name: string; stage: string | null; version: number };
export type MeetingPerson = { id: string; name: string; title: string | null; email: string | null };
export type HomeMeeting = {
  id: string; version: number; title: string; state: Exclude<MeetingState, "settled">; startAt: number; endAt: number;
  location: string | null; notes: string | null;
  person: MeetingPerson | null;
  company: { id: string; name: string } | null;
  deal: { id: string; name: string } | null;
  /** The person's number, unless the workspace may not call it, and with none how they can be written to. */
  phone: string | null; /** Their number may be texted. */ mayText?: true; write?: WriteBy;
  /** The caller is an agent and only its person may call. */
  personMayCall?: true;
  /** The latest email or message with the person. */
  lastSaid: { at: number; summary: string } | null;
  /** It comes from the member's connected calendar, and is moved and canceled there. */
  calendar: boolean;
  /** What the person was told of it from Canon (meetingInvitations.ts). */
  told: ToldOf;
};
export type ToldOf = {
  /** It is in their calendar, as far as Canon knows, and they accepted. */
  held: boolean; accepted: boolean;
  /** What they should be told next: the invitation, a change to it, or that it is off. `mayTell`: the caller has a mailbox to send that from. */
  due: "invite" | "update" | "cancel" | null; mayTell: boolean;
  /** An email about it that the mailbox never confirmed. */
  unsure: boolean;
};
export type HomeMeetings = {
  /** Over, and nobody has said how they went; the latest first. */
  ask: HomeMeeting[];
  /** Under way or ahead, the soonest first. */
  ahead: HomeMeeting[];
  /** Called off in Canon, while the person still has it in their calendar. */
  untold: HomeMeeting[];
  projectedThrough: ProjectedThrough;
};

export const personOf = (row: ListRow): MeetingPerson => ({ id: row.id, name: row.title || "This person", title: text(row.values.title), email: text(row.values.email) });
const companyOf = (row: ListRow) => ({ id: row.id, name: row.title || row.id });

/** These deals as the caller sees them, by id. */
export async function dealsById(client: RecordClient, orgId: string, ids: readonly string[]): Promise<Map<string, ListRow>> {
  const unique = [...new Set(ids)].slice(0, LIST_LIMIT_MAX);
  if (!unique.length) return new Map();
  const page = await client.listObjects(orgId, "deal", { filter: [{ field: "id", op: "in", value: unique }], limit: unique.length });
  return new Map(page.rows.map((r) => [r.id, r]));
}

/** Those of these meetings also with, or about, someone or something the caller can't see: its people beyond the one it names, by id. */
export async function alsoWithUnseen(ctx: ActionCtx, client: RecordClient, orgId: Id<"organizations">, rows: readonly ListRow[]): Promise<ReadonlySet<string>> {
  if (!rows.length) return new Set();
  const on = await ctx.runQuery(internal.activityTargets.targetsOf, { orgId, activityIds: rows.map((r) => r.id) });
  const rest = rows.map((r) => { const own = [r.values.contactId, r.values.accountId, r.values.dealId]; return (on[r.id] ?? []).filter((id) => !own.includes(id)); });
  if (!rest.some((ids) => ids.length)) return new Set();
  const seen = await targetNames(client, orgId, rest.flat());
  return new Set(rows.filter((_, i) => rest[i].some((id) => !seen.has(id))).map((r) => r.id));
}

/**
 * What a meeting's links come to for the caller, from the records they see. Its own words can name whoever it is with,
 * their company or the deal: one of them unseen (`alsoWithUnseen` for the rest), or a link the role can't read, withholds them (`withheld`).
 */
export function partiesOf(access: Access, row: ListRow, seen: { people: ReadonlyMap<string, RegisterListRow>; companies: ReadonlyMap<string, RegisterListRow>; deals: ReadonlyMap<string, ListRow>; alsoUnseen: ReadonlySet<string> }) {
  const hidden = hiddenFields(access, "meeting");
  const [contactId, accountId, dealId] = ["contactId", "accountId", "dealId"].map((f) => text(row.values[f]));
  const person = seen.people.get(contactId ?? "");
  const deal = seen.deals.get(dealId ?? "");
  const withheld = !may(access, "contact", "read") || ["contactId", "accountId", "dealId"].some((f) => hidden.includes(f))
    || Boolean(contactId && !person) || [accountId, person?.accountId].some((id) => id && !seen.companies.has(id)) || Boolean(dealId && !deal) || seen.alsoUnseen.has(row.id);
  return { person, company: seen.companies.get(accountId ?? "") ?? seen.companies.get(person?.accountId ?? ""), deal, withheld };
}

export const forHome = action({
  args: {},
  handler: async (ctx): Promise<HomeMeetings | null> => {
    const caller = await requireCaller(ctx, { read: true });
    const { access } = caller;
    const hidden = hiddenFields(access, "meeting");
    // Without these nobody can tell whose a meeting is, when, or whether it still stands.
    if (!may(access, "meeting", "read") || ["ownerId", "startAt", "outcome"].some((f) => hidden.includes(f))) return null;
    const orgId = caller.orgId as Id<"organizations">;
    const client = callerClient(ctx, caller);
    const now = Date.now();
    const read = (range: Array<{ field: string; op: "gt" | "gte" | "lte"; value: number }>, dir: "asc" | "desc"): ListBatchItem => ({ kind: "projection", object: "meeting", body: {
      fields: ["title", "startAt", "endAt", "location", "outcome", "notes", "contactId", "accountId", "dealId"], skipCount: true,
      // Under "View as", the meetings of the member being viewed.
      filter: [{ field: "ownerId", op: "eq", value: access.userId }, ...range], sort: { field: "startAt", dir }, limit: LIST_LIMIT_MAX,
    } });
    const pages = await asListError(() => client.listBatch(orgId, [
      read([{ field: "startAt", op: "gte", value: now - ASK_DAYS * DAY }, { field: "startAt", op: "lte", value: now }], "desc"),
      read([{ field: "startAt", op: "gt", value: now }], "asc"),
    ]));
    const [started, coming] = pages.map((p) => p.rows);
    const inState = (rows: readonly ListRow[], state: MeetingState) => rows.filter((r) => meetingState(r, now) === state);
    const ask = inState(started, "ask").slice(0, LISTED);
    const ahead = [...inState(started, "now").reverse(), ...inState(coming, "ahead")].slice(0, LISTED);
    const projectedThrough = Object.fromEntries([...new Set(pages.flatMap((p) => Object.keys(p.projectedThrough)))]
      .map((shard) => [shard, Math.min(...pages.map((p) => p.projectedThrough[shard] ?? 0))]));

    const calledOff = [...started, ...coming].filter((r) => (r.values.outcome === "canceled" || r.values.outcome === "rescheduled") && meetingEnd(r.values.startAt as number, r.values.endAt) > now).slice(0, LISTED);
    const writtenOf = [...ahead, ...calledOff];
    const { sent, accounts } = writtenOf.length ? await ctx.runQuery(internal.meetingInvitations.told, { orgId, userId: access.userId as Id<"users">, meetingIds: writtenOf.map((r) => r.id) }) : { sent: [], accounts: [] };
    const sentOf = new Map(writtenOf.map((r, i) => [r.id, sent[i]]));
    const off = calledOff.filter((r) => sentOf.get(r.id)!.length > 0);

    const listed = [...ask, ...ahead, ...off];
    const named = (field: string) => listed.flatMap((r) => text(r.values[field]) ?? []);
    const [people, deals, alsoUnseen] = await Promise.all([
      may(access, "contact", "read") ? rowsById(client, orgId, "contact", named("contactId")) : new Map<string, RegisterListRow>(),
      may(access, "deal", "read") ? dealsById(client, orgId, named("dealId")) : new Map<string, ListRow>(),
      alsoWithUnseen(ctx, client, orgId, listed),
    ]);
    const known = [...people.values()];
    const phoneOf = (row: ListRow) => { const phone = text(row.values.phone); return dialable(phone) ? phone : null; };
    const [companies, rules, ways, log, inCalendar] = await Promise.all([
      may(access, "account", "read") ? rowsById(client, orgId, "account", [...named("accountId"), ...[...people.values()].flatMap((p) => p.accountId ?? [])]) : new Map<string, RegisterListRow>(),
      contactRules(ctx, orgId, "phone", known.map(phoneOf)),
      waysToWrite(ctx, orgId, known, false),
      people.size ? ctx.runQuery(internal.observations.forPeople, { orgId, contactIds: [...people.keys()], since: now - HISTORY_DAYS * DAY, until: now }) : [],
      listed.length ? ctx.runQuery(internal.calendarFeeds.inCalendar, { orgId, userId: access.userId as Id<"users">, meetingIds: listed.map((r) => r.id) }) : [] as string[],
    ]);
    const reach = new Map(known.map((row, i) => {
      const phone = phoneOf(row);
      return [row.id, phone && rules[i] === "open" ? { phone, ...(ways[i]!.text && { mayText: true as const }) } : { phone: null, ...(phone && rules[i] === "person" ? { personMayCall: true as const } : ways[i]!.write ? { write: ways[i]!.write! } : {}) }] as const;
    }));
    const said = new Map<string, { at: number; summary: string }>();
    for (const o of log) for (const { at, summary } of touchesFromLog(o.contactId, [{ observedAt: o.at, body: o.body }])) {
      if (at > (said.get(o.contactId)?.at ?? 0)) said.set(o.contactId, { at, summary });
    }

    const toldOf = (row: ListRow, person: ListRow | undefined, fromCalendar: boolean): ToldOf => {
      // One with somebody the role can't see looks like one with nobody: nothing is said of who was told.
      if (text(row.values.contactId) && !person) return { held: false, accepted: false, due: null, mayTell: false, unsure: false };
      const startAt = row.values.startAt as number, email = text(person?.values.email);
      const mine = sentOf.get(row.id) ?? [];
      const { held, unsettled, due } = invitationDue({ version: row.version, title: text(row.values.title) ?? "Meeting", startAt, endAt: meetingEnd(startAt, row.values.endAt), location: text(row.values.location), on: meetingStands(row, now) },
        guestOf(text(row.values.contactId), person && { id: person.id, email }, fromCalendar && !mine.length), mine, now);
      // The person it is with now comes first: another address may still have to hear it is off.
      const to = email?.toLowerCase(), next = due.find((d) => d.to === to) ?? due[0], last = next?.last, has = held.find((s) => s.to === to);
      return {
        // A role that can't see all of what the invitation says can't tell whether it is out of date.
        held: Boolean(has), accepted: has?.invitation.accepted === true, due: ["title", "endAt", "location"].some((f) => hidden.includes(f)) ? null : next?.kind ?? null, unsure: unsettled?.state === "unknown",
        mayTell: accounts.some((a) => a.ok && (!last || a.address === last.from)) && (!last || last.userId === access.userId),
      };
    };

    const meetingOf = (row: ListRow): HomeMeeting => {
      const { person, company, deal, withheld } = partiesOf(access, row, { people, companies, deals, alsoUnseen });
      const startAt = row.values.startAt as number;
      return {
        id: row.id, version: row.version, title: (!withheld && text(row.values.title)) || "Meeting", state: meetingState(row, now) as HomeMeeting["state"],
        startAt, endAt: meetingEnd(startAt, row.values.endAt), location: withheld ? null : text(row.values.location), notes: withheld ? null : text(row.values.notes),
        person: person ? personOf(person) : null, company: company ? companyOf(company) : null, deal: deal ? { id: deal.id, name: deal.title } : null,
        told: toldOf(row, person, inCalendar.includes(row.id)),
        ...(person ? reach.get(person.id)! : { phone: null }), lastSaid: person ? said.get(person.id) ?? null : null, calendar: inCalendar.includes(row.id),
      };
    };
    const untold = off.map(meetingOf).filter((m) => m.told.due === "cancel" || m.told.unsure);
    return { ask: ask.map(meetingOf), ahead: ahead.map(meetingOf), untold, projectedThrough };
  },
});

export type MeetingAbout = {
  people: MeetingPerson[];
  /** The person it is most likely with: the one asked about, the first on the deal, or a company's only one. */
  suggested: string | null;
  company: { id: string; name: string } | null;
  deals: MeetingDeal[];
};

/** Who a meeting planned from this record can be with, their company, and the open deals it can be about. */
export const about = action({
  args: { object: v.union(v.literal("contact"), v.literal("account"), v.literal("deal")), id: v.string() },
  handler: async (ctx, { object, id }): Promise<MeetingAbout> => aboutRecord(ctx, await requireCaller(ctx, { read: true }), object, id),
});

/** `about` for a caller already admitted: who a call or meeting with this record can have been with. */
export async function aboutRecord(ctx: ActionCtx, caller: Awaited<ReturnType<typeof requireCaller>>, object: "contact" | "account" | "deal", id: string): Promise<MeetingAbout> {
  const { access } = caller;
  if (!may(access, object, "read")) throw new ConvexError("Record not found");
  const orgId = caller.orgId as Id<"organizations">;
  const client = callerClient(ctx, caller);
  const seesPeople = may(access, "contact", "read");
  const deal = object === "deal" ? (await dealsById(client, orgId, [id])).get(id) : undefined;
  const onDeal = deal && seesPeople ? (await dealMembers(ctx, orgId, caller.userId as Id<"users">, id, access)) : [];
  const named = await rowsById(client, orgId, "contact", seesPeople ? (object === "contact" ? [id] : onDeal) : []);
  const companyId = object === "account" ? id : object === "contact" ? named.get(id)?.accountId : text(deal?.values.companyId);
  const company = companyId && may(access, "account", "read") ? (await rowsById(client, orgId, "account", [companyId])).get(companyId) : undefined;
  const people = [...named.values()].map(personOf);
  if (object !== "contact" && company && seesPeople && !hiddenFields(access, "contact").includes("accountId")) {
    const { rows } = await client.listContacts(orgId, { filter: { accountIds: [company.id] }, limit: PEOPLE_MAX });
    for (const c of rows) if (!named.has(c.id)) people.push({ id: c.id, name: c.fullName, title: text(c.title), email: text(c.email) });
  }
  const open = object === "deal" ? [] : (await openDealsOf(ctx, caller, object === "contact" && named.has(id) ? id : null, company)).deals.map((d) => d.id);
  const deals = deal ? [deal] : [...(await dealsById(client, orgId, open)).values()];
  return {
    people: people.slice(0, PEOPLE_MAX), suggested: (named.size || people.length === 1 ? people[0]?.id : undefined) ?? null, company: company ? companyOf(company) : null,
    deals: deals.map((d) => ({ id: d.id, name: d.title, stage: text(d.values.stage), version: d.version })),
  };
}

/** The people on a deal, by register id. */
async function dealMembers(ctx: ActionCtx, orgId: Id<"organizations">, userId: Id<"users">, streamId: string, access: Awaited<ReturnType<typeof requireCaller>>["access"]): Promise<string[]> {
  const found = await ctx.runQuery(internal.dealCommittee.dealPeople, { orgId, userId, streamId, access });
  return found?.members.filter((m) => !m.unavailable).map((m) => m.contactId) ?? [];
}
