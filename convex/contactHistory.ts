/**
 * Who is on a deal, when anyone last spoke with them and the next meeting with them, as the caller sees it. Home's
 * Home's calls (callList.ts) and the weekly deal review (dealReview.ts) read it, so both say the same of a deal.
 */
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import type { ActionCtx } from "./_generated/server";
import { rowsById } from "./associations";
import { hiddenFields, may } from "./lib/access";
import { phoneHref } from "./lib/dialer/telnyx";
import { meetingState } from "./lib/meetings";
import { LIST_LIMIT_MAX, type ListRow, type ProjectedThrough, type RegisterListRow } from "./lib/objects/listSpec";
import { reachedNobody, touchesFromLog, type Touch } from "./lib/plays/model";
import type { CallRules } from "./lib/contactRules";
import type { ListBatchItem, RecordClient } from "./lib/recordClient";
import { PEOPLE_FILTER_DEAL_BATCH } from "./lib/peopleFilterClient";
import { asListError } from "./objects";
import type { ActionCaller } from "./records";

/** The hour a day with no time counts from: it is that day wherever people live. */
const DAY_AT = 10 * 3_600_000;
/** People considered at a company whose deal names nobody, those with a number first. */
const PEOPLE_PER_COMPANY = 10;
/** Most records one read by id, or numbers one do-not-call check, takes. */
export const IDS_PER_READ = 100;
/** People whose message history one query reads. */
const LOGS_PER_QUERY = 10;
/** An older message says nothing about today. */
export const HISTORY_DAYS = 365;
const DAY = 86_400_000;
/** Pages one link's calls or meetings are read for, so a busy record can't hide when a quiet one was last contacted. */
const PAGES = 10;

const text = (x: unknown) => (typeof x === "string" && x.trim() ? x.trim() : null);
/** A number a person can press to call: "N/A" in a phone column is not one. */
export const dialable = (phone: string | null) => phone !== null && phoneHref(phone) !== null;
export const inBatches = <T,>(all: readonly T[], size: number): T[][] => Array.from({ length: Math.ceil(all.length / size) }, (_, i) => all.slice(i * size, (i + 1) * size));

type Person = Pick<ListRow, "id" | "title" | "values">;

/** Only the companies the caller can see: what is linked to a hidden one stays out of the row and its order. */
export const companiesSeen = async (caller: ActionCaller, client: RecordClient, ids: readonly string[]): Promise<Map<string, RegisterListRow>> =>
  may(caller.access, "account", "read") ? rowsById(client, caller.orgId, "account", ids) : new Map();

/** Each deal's company and people: those on the deal, or where it names nobody, some at its company. */
export async function peopleOnDeals(ctx: ActionCtx, caller: ActionCaller, client: RecordClient, deals: ReadonlyArray<{ /** Null: only the company is known. */ id: string | null; companyId: string | null }>): Promise<{ companies: Map<string, RegisterListRow>; contacts: Map<string, Person>; of: string[][]; /** Whether those are on the deal itself. */ named: boolean[] }> {
  const orgId = caller.orgId as Id<"organizations">;
  const seesPeople = may(caller.access, "contact", "read");
  const contacts = new Map<string, Person>();
  const [companies, read] = await Promise.all([
    companiesSeen(caller, client, deals.flatMap((d) => d.companyId ?? [])),
    // In one order, so that two lists asking about the same deals at once share one answer.
    Promise.all(inBatches(seesPeople ? [...new Set(deals.flatMap((d) => d.id ?? []))].sort() : [], PEOPLE_FILTER_DEAL_BATCH).map(async (streams) => {
      const each = await ctx.runQuery(internal.dealCommittee.peopleOnEach, { orgId, userId: caller.userId as Id<"users">, streams, access: caller.access });
      return streams.map((id, i) => [id, each[i]!] as const);
    })),
  ]);
  const membersOf = new Map(read.flat());
  const members = deals.map((d) => (d.id ? membersOf.get(d.id) : undefined) ?? []);
  const memberIds = [...new Set(members.flatMap((m) => m.filter((x) => !x.unavailable).map((x) => x.contactId)))];
  for (const rows of await Promise.all(inBatches(memberIds, IDS_PER_READ).map((ids) => rowsById(client, orgId, "contact", ids)))) for (const [id, row] of rows) contacts.set(id, row);
  const onDeal = members.map((m) => m.filter((x) => contacts.has(x.contactId)).map((x) => x.contactId));
  const companyFor = (d: { companyId: string | null }) => (d.companyId ? companies.get(d.companyId)?.id : undefined);
  // Where the deal names nobody, each company is asked for its own people, so a large one can't crowd out the rest.
  const alone = seesPeople ? [...new Set(deals.flatMap((d, i) => (onDeal[i].length ? [] : companyFor(d) ?? [])))] : [];
  const atCompany = new Map(await Promise.all(alone.map(async (companyId) => {
    const { rows } = await client.listContacts(orgId, { filter: { accountIds: [companyId] }, limit: LIST_LIMIT_MAX });
    const picked = [...rows.filter((c) => dialable(text(c.phone))), ...rows.filter((c) => !dialable(text(c.phone)))].slice(0, PEOPLE_PER_COMPANY);
    for (const c of picked) contacts.set(c.id, { id: c.id, title: c.fullName, values: { phone: c.phone ?? null, title: c.title ?? null, email: c.email ?? null, linkedinUrl: c.linkedinUrl ?? null, lastContactedOn: c.lastContactedOn ?? null } });
    return [companyId, picked.map((c) => c.id)] as const;
  })));
  return { companies, contacts, named: onDeal.map((ids) => ids.length > 0), of: deals.map((d, i) => (onDeal[i].length ? onDeal[i] : atCompany.get(companyFor(d) ?? "") ?? [])) };
}

/** Whom to call of these people and at which number: someone with one, else their company's (`of: "company"`). Someone on the do-not-call list is not offered through the company's number either, and whoever is to be left alone is nobody to turn to. */
export function whoToCall(people: readonly string[], phoneOf: (id: string) => string | null, office: string | null, rules: CallRules) {
  const barred = (id: string) => rules.alone.has(id) || rules.person.get(id) === "barred";
  const askable = people.filter((id) => !rules.alone.has(id));
  const withPhone = askable.find((id) => dialable(phoneOf(id)) && !barred(id));
  const officeBarred = office !== null && rules.office.get(office) === "barred", officeOpen = dialable(office) && !officeBarred;
  const personId = withPhone ?? askable.find((id) => !barred(id)) ?? (officeOpen ? null : askable[0] ?? null);
  const phone = withPhone ? { number: phoneOf(withPhone)!, of: "person" as const } : officeOpen ? { number: office!, of: "company" as const } : null;
  return {
    personId, phone, /** An agent asks, and only its person may call. */ personMayCall: phone !== null && (withPhone ? rules.person.get(withPhone) : rules.office.get(phone.number)) === "person",
    /** Every number on record is on the list: say so rather than show none. */ doNotCall: !phone && (officeBarred || people.some((id) => phoneOf(id) !== null && barred(id))),
  };
}

/** `channel` is null for a day a spreadsheet or a person gave (`lastContactedOn`): it says when, not how. */
export type Contacted = { at: number; channel: Touch["channel"] | null };

/** The day on the record itself they were last contacted outside Canon, as a time. One still to come is a typo. */
export function contactedOutside(values: Readonly<Record<string, unknown>>, now: number): number | null {
  const at = Date.parse(`${text(values.lastContactedOn)?.slice(0, 10)}T00:00:00Z`) + DAY_AT;
  // The furthest ahead a calendar gets is 14 hours.
  return at - DAY_AT <= now + 14 * 3_600_000 ? Math.min(at, now) : null;
}
/** A day alone comes before anything Canon knows the time of on that day. */
const orderOf = (c: Contacted) => (c.channel === null ? Math.floor(c.at / DAY) * DAY : c.at);
export type ContactHistory = {
  /** By deal, person or company: the latest call, meeting or message with them, and the latest call that reached nobody. */
  last: Map<string, Contacted>; tried: Map<string, Contacted>;
  /** By the same: the meetings planned, soonest first, each with the deal it names. */
  ahead: Map<string, Array<{ at: number; dealId: string | null }>>;
  through: ProjectedThrough[];
};

type Linked = { dealIds: readonly string[]; contactIds: readonly string[]; companyIds: readonly string[]; /** Those deals and people as read: each may say itself when they were last contacted. */ rows: Iterable<Pick<ListRow, "id" | "values">> };
const linksOf = (on: Linked) => ([["dealId", on.dealIds], ["contactId", on.contactIds], ["accountId", on.companyIds]] as const).filter(([, ids]) => ids.length);

/** Whether the caller's role shows every field a call's or meeting's place in these histories rests on. */
export const readsHistory = (caller: ActionCaller, object: "call" | "meeting", links: readonly string[]) =>
  may(caller.access, object, "read") && !hiddenFields(caller.access, object).some((f) => f === (object === "call" ? "callAt" : "startAt") || f === "outcome" || links.includes(f));

/** When anyone last spoke with them: calls and meetings on the deals, their people or their companies, messages, and the day the records say themselves. */
export async function contactHistory(ctx: ActionCtx, caller: ActionCaller, client: RecordClient, on: Linked, now: number): Promise<ContactHistory> {
  const orgId = caller.orgId as Id<"organizations">;
  const links = linksOf(on);
  const kinds = ([["call", "callAt"], ["meeting", "startAt"]] as const).filter(([object]) => readsHistory(caller, object, links.map(([field]) => field)));
  const names = new Set(hiddenFields(caller.access, "meeting"));
  const last = new Map<string, Contacted>(), tried = new Map<string, Contacted>(), ahead: ContactHistory["ahead"] = new Map();
  const through: ProjectedThrough[] = [];
  const met = (by: Map<string, Contacted>, id: string | null, at: number | null, channel: Contacted["channel"]) => {
    if (id && at !== null && at > (by.get(id)?.at ?? 0)) by.set(id, { at, channel });
  };
  type Read = { object: "call" | "meeting"; at: string; field: string; on: readonly string[]; ahead: boolean; from: number };
  const past = kinds.flatMap(([object, at]) => links.map(([field, ids]): Read => ({ object, at, field, on: ids, ahead: false, from: now })));
  const history = async () => {
    let reads = [...past, ...past.filter((r) => r.object === "meeting").map((r) => ({ ...r, ahead: true }))];
    for (let page = 0; reads.length && page < PAGES; page++) {
      const pages = await asListError(() => (client.wordless ?? client).listBatch(orgId, reads.map((r): ListBatchItem => ({ kind: "projection", object: r.object, body: {
        fields: [...new Set([r.field, r.at, "outcome", ...(r.ahead && !names.has("dealId") ? ["dealId"] : [])])], skipCount: true,
        filter: [{ field: r.field, op: "in", value: [...r.on] }, { field: r.at, op: r.ahead ? "gt" : "lte", value: r.from }], sort: { field: r.at, dir: r.ahead ? "asc" : "desc" }, limit: LIST_LIMIT_MAX,
      } }))));
      through.push(...pages.map((p) => p.projectedThrough));
      reads = pages.flatMap((p, i) => {
        const read = reads[i];
        const reached = new Set<string>();
        for (const row of p.rows) {
          const id = text(row.values[read.field]), at = typeof row.values[read.at] === "number" ? row.values[read.at] as number : null;
          if (read.ahead) {
            if (id && at !== null && meetingState(row, now) === "ahead") {
              const dealId = text(row.values.dealId);
              ahead.set(id, [...ahead.get(id) ?? [], { at, dealId }]);
              if (read.field === "dealId" || !dealId) reached.add(id);
            }
            continue;
          }
          // A meeting still marked planned is no sign they came. With no outcome, as a CRM's often are, it counts.
          // A call that did not reach them shows as a try; a meeting that did not happen as nothing.
          const missed = reachedNobody(text(row.values.outcome));
          if (!missed && id) reached.add(id);
          if (!missed || read.object === "call") met(missed ? tried : last, id, at, read.object);
        }
        // A full page may end before some were reached: those are asked about further on.
        const end = p.rows.at(-1)?.values[read.at];
        const left = read.on.filter((id) => !reached.has(id));
        return p.rows.length < LIST_LIMIT_MAX || !left.length || typeof end !== "number" ? [] : [{ ...read, on: left, from: read.ahead ? Math.max(end - 1, read.from + 1) : Math.min(end, read.from - 1) }];
      });
    }
  };
  const messages = async () => {
    const logs = await Promise.all(inBatches(on.contactIds, LOGS_PER_QUERY).map((ids) => ctx.runQuery(internal.observations.forPeople, { orgId, contactIds: ids, since: now - HISTORY_DAYS * DAY, until: now })));
    for (const o of logs.flat()) for (const t of touchesFromLog(o.contactId, [{ observedAt: o.at, body: o.body }])) met(last, t.contactId, t.at, t.channel);
  };
  await Promise.all([history(), messages()]);
  for (const row of on.rows) {
    const at = contactedOutside(row.values, now);
    const said = at === null ? null : { at, channel: null };
    const known = last.get(row.id);
    if (said && (!known || orderOf(said) > orderOf(known))) last.set(row.id, said);
  }
  return { last, tried, ahead, through };
}

/** The latest of these records' contacts, and whose it was. */
export const latestOf = (by: ReadonlyMap<string, Contacted>, ids: readonly string[]): (Contacted & { id: string }) | null =>
  ids.flatMap((id) => { const met = by.get(id); return met ? [{ ...met, id }] : []; }).sort((a, b) => orderOf(b) - orderOf(a))[0] ?? null;
