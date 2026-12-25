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
import { touchesFromLog, type Touch } from "./lib/plays/model";
import type { ContactRule } from "./lib/contactRules";
import type { ListBatchItem, RecordClient } from "./lib/recordClient";
import { asListError } from "./objects";
import type { ActionCaller } from "./records";

/** People considered at a company whose deal names nobody, those with a number first. */
const PEOPLE_PER_COMPANY = 10;
/** Most records one read by id, or numbers one do-not-call check, takes. */
export const IDS_PER_READ = 100;
/** People whose message history one query reads. */
const LOGS_PER_QUERY = 10;
/** An older message says nothing about today. */
const HISTORY_DAYS = 365;
const DAY = 86_400_000;
/** Pages one link's calls or meetings are read for, so a busy record can't hide when a quiet one was last contacted. */
const PAGES = 10;

/** A call or meeting that ended so spoke with nobody: whoever it was for still waits. A call shows as a try; a meeting that did not happen as nothing. */
const NOT_REACHED = new Set(["no_answer", "busy", "wrong_number", "no_show", "canceled", "rescheduled", "left_voicemail", "scheduled"]);

const text = (x: unknown) => (typeof x === "string" && x.trim() ? x.trim() : null);
/** A number a person can press to call: "N/A" in a phone column is not one. */
export const dialable = (phone: string | null) => phone !== null && phoneHref(phone) !== null;
export const inBatches = <T,>(all: readonly T[], size: number): T[][] => Array.from({ length: Math.ceil(all.length / size) }, (_, i) => all.slice(i * size, (i + 1) * size));

type Person = Pick<ListRow, "id" | "title" | "values">;

/** Only the companies the caller can see: what is linked to a hidden one stays out of the row and its order. */
export const companiesSeen = async (caller: ActionCaller, client: RecordClient, ids: readonly string[]): Promise<Map<string, RegisterListRow>> =>
  may(caller.access, "account", "read") ? rowsById(client, caller.orgId, "account", ids) : new Map();

/** Each deal's company and people: those on the deal, or where it names nobody, some at its company. */
export async function peopleOnDeals(ctx: ActionCtx, caller: ActionCaller, client: RecordClient, deals: ReadonlyArray<{ /** Null: only the company is known. */ id: string | null; companyId: string | null }>): Promise<{ companies: Map<string, RegisterListRow>; contacts: Map<string, Person>; of: string[][] }> {
  const orgId = caller.orgId as Id<"organizations">;
  const seesPeople = may(caller.access, "contact", "read");
  const contacts = new Map<string, Person>();
  const [companies, members] = await Promise.all([
    companiesSeen(caller, client, deals.flatMap((d) => d.companyId ?? [])),
    Promise.all(deals.map(async (d) => (seesPeople && d.id ? (await ctx.runQuery(internal.dealCommittee.dealPeople, { orgId, userId: caller.userId as Id<"users">, streamId: d.id, access: caller.access }))?.members : undefined) ?? [])),
  ]);
  const memberIds = [...new Set(members.flatMap((m) => m.filter((x) => !x.unavailable).map((x) => x.contactId)))];
  for (const rows of await Promise.all(inBatches(memberIds, IDS_PER_READ).map((ids) => rowsById(client, orgId, "contact", ids)))) for (const [id, row] of rows) contacts.set(id, row);
  const onDeal = members.map((m) => m.filter((x) => contacts.has(x.contactId)).map((x) => x.contactId));
  const companyFor = (d: { companyId: string | null }) => (d.companyId ? companies.get(d.companyId)?.id : undefined);
  // Where the deal names nobody, each company is asked for its own people, so a large one can't crowd out the rest.
  const alone = seesPeople ? [...new Set(deals.flatMap((d, i) => (onDeal[i].length ? [] : companyFor(d) ?? [])))] : [];
  const atCompany = new Map(await Promise.all(alone.map(async (companyId) => {
    const { rows } = await client.listContacts(orgId, { filter: { accountIds: [companyId] }, limit: LIST_LIMIT_MAX });
    const picked = [...rows.filter((c) => dialable(text(c.phone))), ...rows.filter((c) => !dialable(text(c.phone)))].slice(0, PEOPLE_PER_COMPANY);
    for (const c of picked) contacts.set(c.id, { id: c.id, title: c.fullName, values: { phone: c.phone ?? null, title: c.title ?? null, email: c.email ?? null, linkedinUrl: c.linkedinUrl ?? null } });
    return [companyId, picked.map((c) => c.id)] as const;
  })));
  return { companies, contacts, of: deals.map((d, i) => (onDeal[i].length ? onDeal[i] : atCompany.get(companyFor(d) ?? "") ?? [])) };
}

/** Whom to call of these people and at which number: someone with one, else their company's (`of: "company"`). Someone on the do-not-call list is not offered through the company's number either. */
export function whoToCall(people: readonly string[], phoneOf: (id: string) => string | null, office: string | null, ruleOf: ReadonlyMap<string, ContactRule>) {
  const barred = (phone: string | null) => phone !== null && ruleOf.get(phone) === "barred";
  const callable = (phone: string | null) => dialable(phone) && !barred(phone);
  const withPhone = people.find((id) => callable(phoneOf(id)));
  const personId = withPhone ?? people.find((id) => !barred(phoneOf(id))) ?? (callable(office) ? null : people[0] ?? null);
  const phone = withPhone ? { number: phoneOf(withPhone)!, of: "person" as const } : callable(office) ? { number: office!, of: "company" as const } : null;
  return {
    personId, phone, /** An agent asks, and only its person may call. */ personMayCall: phone !== null && ruleOf.get(phone.number) === "person",
    /** Every number on record is on the list: say so rather than show none. */ doNotCall: !phone && [...people.map(phoneOf), office].some(barred),
  };
}

export type Contacted = { at: number; channel: Touch["channel"] };
export type ContactHistory = {
  /** By deal, person or company: the latest call, meeting or message with them, and the latest call that reached nobody. */
  last: Map<string, Contacted>; tried: Map<string, Contacted>;
  /** By the same: the meetings planned, soonest first, each with the deal it names. */
  ahead: Map<string, Array<{ at: number; dealId: string | null }>>;
  through: ProjectedThrough[];
};

type Linked = { dealIds: readonly string[]; contactIds: readonly string[]; companyIds: readonly string[] };
const linksOf = (on: Linked) => ([["dealId", on.dealIds], ["contactId", on.contactIds], ["accountId", on.companyIds]] as const).filter(([, ids]) => ids.length);

/** Whether the caller's role shows every field a call's or meeting's place in these histories rests on. */
export const readsHistory = (caller: ActionCaller, object: "call" | "meeting", links: readonly string[]) =>
  may(caller.access, object, "read") && !hiddenFields(caller.access, object).some((f) => f === (object === "call" ? "callAt" : "startAt") || f === "outcome" || links.includes(f));

/** When anyone last spoke with them: calls and meetings on the deals, their people or their companies, then messages. */
export async function contactHistory(ctx: ActionCtx, caller: ActionCaller, client: RecordClient, on: Linked, now: number): Promise<ContactHistory> {
  const orgId = caller.orgId as Id<"organizations">;
  const links = linksOf(on);
  const kinds = ([["call", "callAt"], ["meeting", "startAt"]] as const).filter(([object]) => readsHistory(caller, object, links.map(([field]) => field)));
  const names = new Set(hiddenFields(caller.access, "meeting"));
  const last = new Map<string, Contacted>(), tried = new Map<string, Contacted>(), ahead: ContactHistory["ahead"] = new Map();
  const through: ProjectedThrough[] = [];
  const met = (by: Map<string, Contacted>, id: string | null, at: number | null, channel: Touch["channel"]) => {
    if (id && at !== null && at > (by.get(id)?.at ?? 0)) by.set(id, { at, channel });
  };
  type Read = { object: "call" | "meeting"; at: string; field: string; on: readonly string[]; ahead: boolean; from: number };
  const past = kinds.flatMap(([object, at]) => links.map(([field, ids]): Read => ({ object, at, field, on: ids, ahead: false, from: now })));
  const history = async () => {
    let reads = [...past, ...past.filter((r) => r.object === "meeting").map((r) => ({ ...r, ahead: true }))];
    for (let page = 0; reads.length && page < PAGES; page++) {
      const pages = await asListError(() => client.listBatch(orgId, reads.map((r): ListBatchItem => ({ kind: "projection", object: r.object, body: {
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
          const missed = NOT_REACHED.has(String(row.values.outcome)) || (read.object === "meeting" && row.values.outcome === "scheduled");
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
  return { last, tried, ahead, through };
}

/** The latest of these records' contacts, and whose it was. */
export const latestOf = (by: ReadonlyMap<string, Contacted>, ids: readonly string[]): (Contacted & { id: string }) | null =>
  ids.flatMap((id) => { const met = by.get(id); return met ? [{ ...met, id }] : []; }).sort((a, b) => b.at - a.at)[0] ?? null;
