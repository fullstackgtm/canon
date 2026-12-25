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
import { hiddenFields, may } from "./lib/access";
import { contactRules, waysToWrite, type WriteBy } from "./lib/contactRules";
import { ASK_DAYS, meetingEnd, meetingState, type MeetingState } from "./lib/meetings";
import { LIST_LIMIT_MAX, type ListRow, type ProjectedThrough, type RegisterListRow } from "./lib/objects/listSpec";
import type { ListBatchItem, RecordClient } from "./lib/recordClient";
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
  phone: string | null; write?: WriteBy;
  /** The caller is an agent and only its person may call. */
  personMayCall?: true;
  /** The latest email or message with the person. */
  lastSaid: { at: number; summary: string } | null;
  /** It comes from the member's connected calendar, and is moved and canceled there. */
  calendar: boolean;
};
export type HomeMeetings = {
  /** Over, and nobody has said how they went; the latest first. */
  ask: HomeMeeting[];
  /** Under way or ahead, the soonest first. */
  ahead: HomeMeeting[];
  projectedThrough: ProjectedThrough;
};

const personOf = (row: ListRow): MeetingPerson => ({ id: row.id, name: row.title || "This person", title: text(row.values.title), email: text(row.values.email) });
const companyOf = (row: ListRow) => ({ id: row.id, name: row.title || row.id });

/** These deals as the caller sees them, by id. */
async function dealsById(client: RecordClient, orgId: string, ids: readonly string[]): Promise<Map<string, ListRow>> {
  const unique = [...new Set(ids)].slice(0, LIST_LIMIT_MAX);
  if (!unique.length) return new Map();
  const page = await client.listObjects(orgId, "deal", { filter: [{ field: "id", op: "in", value: unique }], limit: unique.length });
  return new Map(page.rows.map((r) => [r.id, r]));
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

    const listed = [...ask, ...ahead];
    const named = (field: string) => listed.flatMap((r) => text(r.values[field]) ?? []);
    const [people, deals] = await Promise.all([
      may(access, "contact", "read") ? rowsById(client, orgId, "contact", named("contactId")) : new Map<string, RegisterListRow>(),
      may(access, "deal", "read") ? dealsById(client, orgId, named("dealId")) : new Map<string, ListRow>(),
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
      return [row.id, phone && rules[i] === "open" ? { phone } : { phone: null, ...(phone && rules[i] === "person" ? { personMayCall: true as const } : ways[i] ? { write: ways[i] } : {}) }] as const;
    }));
    const said = new Map<string, { at: number; summary: string }>();
    for (const o of log) for (const { at, summary } of touchesFromLog(o.contactId, [{ observedAt: o.at, body: o.body }])) {
      if (at > (said.get(o.contactId)?.at ?? 0)) said.set(o.contactId, { at, summary });
    }

    // A meeting's own words can name whoever it is with, their company or the deal: one of them unseen, or a link the role can't read, withholds them.
    const unseen = !may(access, "contact", "read") || ["contactId", "accountId", "dealId"].some((f) => hidden.includes(f));
    const meetingOf = (row: ListRow): HomeMeeting => {
      const [contactId, accountId, dealId] = ["contactId", "accountId", "dealId"].map((f) => text(row.values[f]));
      const person = people.get(contactId ?? "");
      const company = companies.get(accountId ?? "") ?? companies.get(person?.accountId ?? "");
      const deal = deals.get(dealId ?? "");
      const withheld = unseen || (contactId && !person) || [accountId, person?.accountId].some((id) => id && !companies.has(id)) || (dealId && !deal);
      const startAt = row.values.startAt as number;
      return {
        id: row.id, version: row.version, title: (!withheld && text(row.values.title)) || "Meeting", state: meetingState(row, now) as HomeMeeting["state"],
        startAt, endAt: meetingEnd(startAt, row.values.endAt), location: withheld ? null : text(row.values.location), notes: withheld ? null : text(row.values.notes),
        person: person ? personOf(person) : null, company: company ? companyOf(company) : null, deal: deal ? { id: deal.id, name: deal.title } : null,
        ...(person ? reach.get(person.id)! : { phone: null }), lastSaid: person ? said.get(person.id) ?? null : null, calendar: inCalendar.includes(row.id),
      };
    };
    return { ask: ask.map(meetingOf), ahead: ahead.map(meetingOf), projectedThrough };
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
  handler: async (ctx, { object, id }): Promise<MeetingAbout> => {
    const caller = await requireCaller(ctx, { read: true });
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
  },
});

/** The people on a deal, by register id. */
async function dealMembers(ctx: ActionCtx, orgId: Id<"organizations">, userId: Id<"users">, streamId: string, access: Awaited<ReturnType<typeof requireCaller>>["access"]): Promise<string[]> {
  const found = await ctx.runQuery(internal.dealCommittee.dealPeople, { orgId, userId, streamId, access });
  return found?.members.filter((m) => !m.unavailable).map((m) => m.contactId) ?? [];
}
