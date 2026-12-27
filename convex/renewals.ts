/**
 * The caller's customers whose next sale comes up, for Home's Today and canon_home: when what they bought ends or was
 * said to come up again (lib/renewals.ts), what it was, and how to reach them, as the caller sees them now. A customer
 * leaves the list once the next deal is open, something is planned with them before the day, or a later day is set. It
 * reads only what the workspace recorded.
 */
import { ConvexError, v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { internal } from "./_generated/api";
import { action, internalQuery, type ActionCtx } from "./_generated/server";
import { settleAfterCommit } from "./associations";
import { companyRef } from "./buyerReplies";
import { contactHistory, inBatches, latestOf, peopleOnDeals, whoToCall } from "./contactHistory";
import { calendarDay } from "./dealReview";
import { dealsOfCompany } from "./deals";
import { hiddenFields, may, type Access } from "./lib/access";
import { HANDLED_MS } from "./lib/callList";
import { winningFact } from "./lib/canon/personHold";
import { callRules, reachOf, waysToWrite, type Reachable, type WriteBy } from "./lib/contactRules";
import { CUSTOMERS, seesCustomers } from "./lib/customers";
import { LIST_LIMIT_MAX, type ListFilter, type RegisterListRow } from "./lib/objects/listSpec";
import { materialize } from "./lib/objects/write";
import { CONTRACT_MONTHS_MAX, contractEnd, later, renewalOf, renewalWindow, type RenewalDeal } from "./lib/renewals";
import { atLeastVersion } from "./lib/recordClient";
import { localTime, zoneOf } from "./lib/timeZone";
import { asListError, readStore, registerStreamOf } from "./objects";
import { dealVisible } from "./permissions";
import { callerClient, requireCaller, type ActionCaller } from "./records";

/** Customers listed at once. */
const LISTED = 10;
/** Companies whose deals, people and history are read at once, and how often that repeats while the first are taken care of. */
const READ_AT_ONCE = 20;
const READS = 5;
/** Different contract lengths looked at, and won deals read of each. */
const LENGTHS = 40;
const DEALS_PER_LENGTH = 100;
/** Won deals read that gave their company a day. */
const DEALS_SAID = 500;
/** Ledger entries read to find when a date was set, for a company with no hot row. */
const FOLD_CAP = 50;

const text = (x: unknown) => (typeof x === "string" && x.trim() ? x.trim() : null);

export type Renewal = {
  /** The company's id. */
  id: string;
  company: { id: string; name: string; customer: true };
  /** The day it comes up. `contract`: the end of the contract of the deal in `bought`, else a day someone said. */
  date: string; from: "contract" | "said";
  /** What they bought: the deal whose contract ends, else the latest they won that the caller sees. */
  bought: { id: string | null; name: string; amount: number | null; currency: string | null; closeDate: string | null } | null;
  person: { id: string; name: string; title: string | null } | null;
  phone: Reachable | null;
  /** The caller is an agent and only its person may call. */
  personMayCall?: true;
  doNotCall?: true;
  /** With no number to call, how they can be written to. */
  write?: WriteBy;
};
export type Renewals = {
  /** The day soonest or longest past first. */
  rows: Renewal[];
  /** There are more than are listed. */
  more: boolean;
  /** The register keeps companies current itself, and `settle` waits for a save. */
  projectedThrough: null;
};

/** The companies with a won deal that gave them a day in the window, or whose contract ends in it, the first first. Names no deal: which of them count is read as the caller sees them. */
export const fromWonDeals = internalQuery({
  args: { orgId: v.id("organizations"), today: v.string() },
  handler: async (ctx, { orgId, today }): Promise<string[]> => {
    const { from, to } = renewalWindow(today);
    const won = (after: number) => ctx.db.query("deals").withIndex("by_orgId_and_isWon_and_contractLengthMonths_and_closeDate", (q) =>
      q.eq("orgId", orgId).eq("isWon", true).gt("contractLengthMonths", after).lte("contractLengthMonths", CONTRACT_MONTHS_MAX));
    const ends = new Map<string, string>();
    const note = (d: Doc<"deals">, day: string) => {
      if (!d.companyId || d.archivedAt !== undefined || day < from || day > to) return;
      const known = ends.get(d.companyId);
      if (!known || day < known) ends.set(d.companyId, day);
    };
    for (const d of await ctx.db.query("deals").withIndex("by_orgId_and_isWon_and_comesUpOn", (q) => q.eq("orgId", orgId).eq("isWon", true).gte("comesUpOn", from).lte("comesUpOn", to)).take(DEALS_SAID)) note(d, d.comesUpOn!);
    let length = 0;
    for (let i = 0; i < LENGTHS; i++) {
      const next = (await won(length).first())?.contractLengthMonths;
      if (next === undefined) break;
      length = next;
      if (!Number.isInteger(length)) continue;
      // A day either side: a short month moves the end, and contractEnd says which.
      const deals = await ctx.db.query("deals").withIndex("by_orgId_and_isWon_and_contractLengthMonths_and_closeDate", (q) =>
        q.eq("orgId", orgId).eq("isWon", true).eq("contractLengthMonths", length)
          .gte("closeDate", later(later(from, { months: -length }), { days: -3 })).lte("closeDate", later(later(to, { months: -length }), { days: 3 }))).take(DEALS_PER_LENGTH);
      for (const d of deals) {
        const end = contractEnd({ ...d, contractLengthMonths: length });
        if (end) note(d, end);
      }
    }
    return [...ends].sort((a, b) => a[1].localeCompare(b[1])).map(([id]) => id);
  },
});

type SeenDeal = RenewalDeal & { stream: string | null; name: string; amount: number | null; currency: string | null; ownerId: string | null };

/** Of each company: its deals the caller sees, and when its renewal date was set, where that is on record. */
export const atCompanies = internalQuery({
  args: {
    orgId: v.id("organizations"), access: v.any(),
    companies: v.array(v.object({ companyId: v.string(), domain: v.optional(v.string()), stream: v.optional(v.string()) })),
  },
  handler: async (ctx, args): Promise<Array<{ deals: SeenDeal[]; setAt: number | null; setOn: string | null }>> => {
    const { orgId } = args, access = args.access as Access;
    const hidden = new Set(hiddenFields(access, "deal"));
    const seesDeals = may(access, "deal", "read") && !["companyId", "isClosed", "isWon", "stage", "forecastCategory"].some((f) => hidden.has(f));
    const zone = zoneOf(await ctx.db.get(orgId));
    const dayAt = (at: number) => localTime(at, zone).date;
    return Promise.all(args.companies.slice(0, READ_AT_ONCE).map(async (company) => {
      const deals = !seesDeals ? [] : (await dealsOfCompany(ctx, orgId, company, access)).filter((d) => dealVisible(access, d));
      const stream = (company.stream ? ctx.db.normalizeId("canonEntities", company.stream) : null) ?? await registerStreamOf(ctx, orgId, "account", company.companyId);
      const entity = stream && await ctx.db.get(stream);
      const setAt = entity?.orgId === orgId ? winningFact((await materialize(readStore(ctx), entity._id, FOLD_CAP))?.state.fields.renewalDate?.candidates ?? [])?.observedAt ?? null : null;
      return {
        setAt, setOn: setAt === null ? null : dayAt(setAt),
        deals: await Promise.all(deals.map(async (d): Promise<SeenDeal> => ({
          id: d._id, stream: (await ctx.db.query("canonEntities").withIndex("by_orgId_projectionId", (q) => q.eq("orgId", orgId).eq("projectionId", d._id)).first())?._id ?? null,
          name: d.name, isClosed: d.isClosed, isWon: d.isWon, dealType: hidden.has("dealType") ? null : d.dealType, revenueType: d.revenueType, contractLengthMonths: d.contractLengthMonths ?? null, addedOn: dayAt(d.createdAt),
          comesUp: d.comesUpOn ? { date: d.comesUpOn, at: d.comesUpSaidAt ?? 0, on: dayAt(d.comesUpSaidAt ?? 0) } : null,
          closeDate: hidden.has("closeDate") ? null : d.closeDate, amount: hidden.has("amount") || !d.currency || hidden.has("currency") ? null : d.amount ?? null, currency: hidden.has("currency") ? null : d.currency || null,
          ownerId: hidden.has("ownerId") ? null : d.primaryRepId ?? null,
        }))),
      };
    }));
  },
});

export const forHome = action({
  /** `today`: the caller's calendar day (YYYY-MM-DD). `settle`: read past a save just made. */
  args: { today: v.string(), settle: v.optional(v.boolean()) },
  handler: async (ctx, args): Promise<Renewals | null> => renewalsOnHome(ctx, await requireCaller(ctx, { read: true }), args),
});

/** The same as `forHome` for a caller already known: the morning email reads it as its member (homeMorningRead.ts). */
export async function renewalsOnHome(ctx: ActionCtx, caller: ActionCaller, args: { today: string; settle?: boolean }): Promise<Renewals | null> {
  const today = calendarDay(args.today);
  const { access } = caller;
  const hidden = new Set(hiddenFields(access, "account"));
  if (!seesCustomers(access) || hidden.has("renewalDate")) return null;
  const orgId = caller.orgId as Id<"organizations">;
  const client = callerClient(ctx, caller);
  // An older record service keeps no renewal dates: during an update, or on an own install not updated yet.
  if (client.mode === "http" && !atLeastVersion(await client.contractVersion(), "1.76.0")) return null;
  if (args.settle) await settleAfterCommit(ctx, client, orgId);
  const now = Date.now(), { from, to } = renewalWindow(today);

  // Whose: under "View as", those of the member being viewed. One nobody owns is its last deal's owner's, read below.
  const owners: ListFilter[][] = hidden.has("ownerId") ? [[]] : [[{ field: "ownerId", op: "eq", value: access.userId }], [{ field: "ownerId", op: "empty" }]];
  const customers = async (which: ListFilter[], limit: number) => (await asListError(() => Promise.all(owners.map((owner) => client.listRegister(orgId, "account", {
    filter: [CUSTOMERS, ...owner, ...which], sort: { field: "renewalDate", dir: "asc" }, limit,
  })))));
  const ending = await ctx.runQuery(internal.renewals.fromWonDeals, { orgId, today });
  const found = await Promise.all([
    customers([{ field: "renewalDate", op: "gte", value: from }, { field: "renewalDate", op: "lte", value: to }], LIST_LIMIT_MAX),
    ...inBatches(ending, LIST_LIMIT_MAX).map((ids) => customers([{ field: "id", op: "in", value: ids }], ids.length)),
    // In the first minute after the update that brought renewals, the register doesn't know the field yet.
  ]).catch((e: unknown) => { if (e instanceof ConvexError && /^unknown (sort )?field renewalDate$/.test(String(e.data))) return null; throw e; });
  if (!found) return null;
  const [said, ...ended] = found;
  // By their own day, then in the order their contracts end.
  const companies = new Map<string, RegisterListRow>([...said.flatMap((p) => p.rows).sort((a, b) => String(a.values.renewalDate).localeCompare(String(b.values.renewalDate))), ...ended.flat().flatMap((p) => p.rows).sort((a, b) => ending.indexOf(a.id) - ending.indexOf(b.id))].map((r) => [r.id, r]));

  const taskHidden = new Set(hiddenFields(access, "task"));
  const seesTasks = may(access, "task", "read") && !["status", "dueDate"].some((f) => taskHidden.has(f));

  async function read(batch: readonly RegisterListRow[]): Promise<Renewal[]> {
    const found = await ctx.runQuery(internal.renewals.atCompanies, { orgId, access, companies: batch.map(companyRef) });
    const due = batch.flatMap((company, i) => {
      const { deals, setAt, setOn } = found[i]!;
      const next = renewalOf({ date: text(company.values.renewalDate), setAt, setOn }, deals, today);
      if (!next) return [];
      const won = deals.filter((d) => d.isWon).sort((a, b) => (b.closeDate ?? "").localeCompare(a.closeDate ?? ""));
      const bought = next.from ?? won[0] ?? null;
      const owner = hidden.has("ownerId") || text(company.values.ownerId) ? null : bought?.ownerId ?? null;
      if (owner && owner !== access.userId) return [];
      return [{ company, next, bought, since: next.saidAt }];
    });
    if (!due.length) return [];

    // The buyer on that deal, or when they are to be left alone someone else there.
    const { contacts, of } = await peopleOnDeals(ctx, caller, client, due.flatMap(({ company, bought }) => [{ id: bought?.stream ?? null, companyId: company.id }, { id: null, companyId: company.id }]));
    const phoneOf = (id: string) => text(contacts.get(id)?.values.phone);
    const officeOf = (company: RegisterListRow) => (hidden.has("phone") ? null : text(company.values.phone));
    const rules = await callRules(ctx, orgId, of.flat(), phoneOf, due.map((d) => officeOf(d.company)));
    const askable = due.flatMap((d, i) => {
      const everyone = [...new Set([...of[2 * i]!, ...of[2 * i + 1]!])];
      const people = [of[2 * i]!, of[2 * i + 1]!].map((ids) => ids.filter((id) => !rules.alone.has(id))).find((ids) => ids.length) ?? [];
      // Everyone on record there asked to be left alone.
      return everyone.length && !people.length ? [] : [{ ...d, everyone, reach: whoToCall(people, phoneOf, officeOf(d.company), rules) }];
    });
    if (!askable.length) return [];

    const ids = { dealId: askable.flatMap((d) => d.bought?.stream ?? []), contactId: [...new Set(askable.flatMap((d) => d.everyone))], accountId: askable.map((d) => d.company.id) };
    const links = (["dealId", "contactId", "accountId"] as const).filter((f) => ids[f].length && !taskHidden.has(f));
    const [history, pages] = await Promise.all([
      contactHistory(ctx, caller, client, { dealIds: ids.dealId, contactIds: ids.contactId, companyIds: ids.accountId, rows: contacts.values() }, now),
      seesTasks && links.length ? asListError(() => client.listBatch(orgId, links.map((field) => ({ kind: "projection" as const, object: "task", body: {
        filter: [{ field, op: "in" as const, value: ids[field] }, { field: "status", op: "neq" as const, value: "completed" }, { field: "dueDate", op: "gt" as const, value: today }], sort: { field: "dueDate", dir: "asc" as const }, limit: LIST_LIMIT_MAX, skipCount: true,
      } })))) : [],
    ]);
    const planned = pages.flatMap((p) => p.rows);
    const open = askable.filter(({ company, bought, everyone, since }) => {
      const about = new Set([company.id, ...everyone, ...(bought?.stream ? [bought.stream] : [])]);
      // Someone has it planned within the month. What is later than that doesn't cover it.
      if (planned.some((t) => text(t.values.dueDate)! <= to && links.some((f) => about.has(text(t.values[f]) ?? "")))) return false;
      if ([...about].some((id) => history.ahead.get(id)?.some((m) => new Date(m.at).toISOString().slice(0, 10) <= to))) return false;
      const last = latestOf(history.last, [...about])?.at ?? 0;
      return !(last > since && now - last < HANDLED_MS);
    });
    const toWrite = [...new Set(open.flatMap(({ reach }) => reach.personId ?? []))];
    const ways = new Map((await waysToWrite(ctx, orgId, toWrite.map((id) => ({ id, values: contacts.get(id)!.values })), false)).map((by, i) => [toWrite[i]!, by]));
    return open.map(({ company, next, bought, reach: { personId, phone, personMayCall, doNotCall } }): Renewal => {
      const person = personId ? contacts.get(personId)! : null;
      return {
        id: company.id, company: { id: company.id, name: company.title || company.id, customer: true }, date: next.date, from: next.contract ? "contract" : "said",
        bought: bought && { id: bought.stream, name: bought.name, amount: bought.amount, currency: bought.currency, closeDate: bought.closeDate },
        person: person && { id: person.id, name: person.title || person.id, title: text(person.values.title) },
        ...(personMayCall ? { phone: null, personMayCall } : reachOf(phone, ways.get(personId ?? ""))), ...(doNotCall && { doNotCall }),
      };
    });
  }

  const batches = inBatches([...companies.values()], READ_AT_ONCE), rows: Renewal[] = [];
  let reads = 0;
  while (reads < Math.min(batches.length, READS) && rows.length <= LISTED) rows.push(...await read(batches[reads++]!));
  rows.sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
  return { rows: rows.slice(0, LISTED), more: rows.length > LISTED || reads < batches.length, projectedThrough: null };
}
