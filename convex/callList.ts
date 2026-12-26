/**
 * The calls in Home's Today: the caller's open deals in the order to call them, with the person, the number and the
 * facts that put each one there (lib/callList.ts). With no open deal they can see and call now, it is the caller's people who
 * have a number, so a list of people alone still says who is next: not the customers among them, nor whoever is at a
 * company marked Disqualified, unless a task or a meeting is about them. Leads, whom nobody has sold to yet, are there beside
 * either, with a number or an address, the ones nobody contacted first and the newest of them on top. It reads only what the workspace recorded, on no AI
 * plan.
 */
import { ConvexError, v } from "convex/values";
import { action, internalQuery } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { asListError, loadDef, readStore } from "./objects";
import { companiesSeen, contactedOutside, contactHistory, inBatches, latestOf, peopleOnDeals, whoToCall } from "./contactHistory";
import { companyRef } from "./buyerReplies";
import { FILLED, looksWith, mayEditPerson, mayFill, nextWay } from "./reach";
import { callerClient, requireCaller } from "./records";
import { asksForCall, HANDLED_MS, overdueFrom, rankCalls, waits, type CallFacts, type CallReason, type RankedCall } from "./lib/callList";
import { currentContact } from "./dealCommittee";
import { hiddenFields, may, mayWriteField } from "./lib/access";
import { SILENT_DAYS } from "./lib/email/silence";
import { isPersonFact, winningFact } from "./lib/canon/personHold";
import { barredChannels, callRules, reachOf, waysToWrite, type Reachable, type WriteBy } from "./lib/contactRules";
import { atCustomer, NOT_CUSTOMERS, seesCustomers } from "./lib/customers";
import { publicIdentifierOf } from "./lib/linkedin/cadence";
import { LIST_LIMIT_MAX, ListRequestError, type ListFilter, type ListRow, type ListSort, type RegisterListRow, type ProjectedThrough } from "./lib/objects/listSpec";
import { lowestThrough } from "./lib/collections";
import { materialize } from "./lib/objects/write";
import { LEAD_CUSTOM } from "./lib/salesforceLeads";
import type { Touch } from "./lib/plays/model";

/** Rows whose people and history are read at once, best first by their own values. */
const READ_AT_ONCE = 30;
/** How often that repeats while rows already handled drop back and leave room for ones not read yet. A person takes fewer reads than a deal, so all of them fit. */
const READS = { deals: 7, people: 14 };
/** People looked at, a batch at a time, for one to write to, and how many batches. */
const WRITE_READ = 20;
const WRITE_READS = 5;
/** Rows Home can show. */
const LISTED = 10;
/** Leads among them. */
const LEADS_LISTED = 5;
/** Lead statuses nobody is to call now. */
const NOT_NOW: ListFilter[] = ["unqualified", "nurturing"].map((value) => ({ field: "leadStatus", op: "neq", value }));
/** Ledger entries read to find when a note was written, for a deal with no hot row. */
const FOLD_CAP = 50;

/** What one member dealt with lately, read of each kind. */
const DEALT_READ = 50;
const DAY = 86_400_000;

const NOTE_FIELDS = ["nextStep", "description"] as const;
const text = (x: unknown) => (typeof x === "string" && x.trim() ? x.trim() : null);
const num = (x: unknown) => (typeof x === "number" ? x : null);

/** Who a call or message was with. `with`: someone else than the person shown, or their company. `onDeal`: only the deal is known. */
type Whom = { at: number; with: string | null; onDeal: boolean };
export type CallRow = {
  /** The deal, or for a person with none, the person. */
  id: string; object: "deal" | "contact"; title: string; reason: CallReason; quote: string | null;
  /** `customer`: they buy from us already (lib/customers.ts). */
  company: { id: string; name: string; customer?: true } | null;
  person: { id: string; name: string; title: string | null } | null;
  /** `company`: the company's own number, as nobody there has one. */
  phone: Reachable | null;
  /** The caller is an agent and there is a number only its person may call: it is on Home, not here. */
  personMayCall?: true;
  /** They are a lead, with what Salesforce says of one: its words, and the day it was made (YYYY-MM-DD). */
  lead?: { status: string | null; source: string | null; company: string | null; madeOn: string | null };
  /** With no number to call, how that person can be written to instead. */
  write?: WriteBy;
  amount: number | null; currency: string | null; stage: string | null; closeDate: string | null;
  task: CallFacts["task"];
  /** `channel` null: only the day is known, from a spreadsheet or a person. */
  lastContact: Whom & { channel: Touch["channel"] | null } | null;
  /** The latest call that reached nobody, when nobody was in touch since. */
  tried: Whom | null;
  /** The next meeting planned with them. */
  meeting: Whom | null;
};
export type CallList = {
  rows: CallRow[];
  /** Only with nobody waiting, what the caller can go on from: people without a number, companies with no people yet, or customers and nobody left to win. */
  startFrom?: "people" | "companies" | "customers";
  /** Under `people`: the first of them to write to, whom nobody was in touch with yet. Where nobody can be written to, the first to ask for at their company, by its name, or to find a way to reach. */
  writeTo?: { id: string; name: string; by: WriteBy | "office" | "lookup" | "look"; company?: string };
  /** What is listed: open deals, or people with a number when no open deal the caller sees is one to call now. */
  of: "deals" | "people";
  /** Whose they are: the caller's and unowned ones, or everyone's the caller sees when none are theirs. */
  whose: "mine" | "everyone";
  /** Rows ranked, and whether there are more than that. */
  ranked: number; partial: boolean;
  /** Under `people`: the open deals looked at first, none of them one to call now. Those dealt with, and those whose buyer can be written to, are still among the rows. */
  deals: number;
  projectedThrough: ProjectedThrough;
};

/**
 * Whom the member dealt with since `since` in another of Home's rows, by person: a reply or enquiry they are done with,
 * someone they put off or are done writing to. And which of `taskIds` a person ticked off then, not a CRM's sync.
 */
export const dealtWith = internalQuery({
  args: { orgId: v.id("organizations"), userId: v.id("users"), since: v.number(), now: v.number(), taskIds: v.array(v.string()) },
  handler: async (ctx, { orgId, userId, since, now, taskIds }): Promise<{ people: Array<{ id: string; at: number }>; tasks: Array<{ id: string; at: number }> }> => {
    const silent = (state: "waiting" | "done", from: number) => ctx.db.query("unansweredEmails").withIndex("by_orgId_and_userId_and_state_and_showAt", (q) => q.eq("orgId", orgId).eq("userId", userId).eq("state", state).gte("showAt", from)).order("desc").take(DEALT_READ);
    const [replies, written, waiting, enquiries] = await Promise.all([
      ctx.db.query("notifications").withIndex("by_orgId_and_userId_and_replyDoneAt", (q) => q.eq("orgId", orgId).eq("userId", userId).gte("reply.doneAt", since)).order("desc").take(DEALT_READ),
      silent("done", since), silent("waiting", now),
      ctx.db.query("enquiries").withIndex("by_orgId_and_closedBy_and_closedAt", (q) => q.eq("orgId", orgId).eq("closedBy", userId).gte("closedAt", since)).order("desc").take(DEALT_READ),
    ]);
    const found = [
      ...replies.flatMap(({ reply }) => (reply?.state === "done" && reply.doneAt ? [{ id: reply.contactId, at: reply.doneAt }] : [])),
      // One whose follow-ups stopped at an answer keeps the later day it had: they are not dealt with.
      ...written.flatMap((r) => (r.showAt <= now ? [{ id: r.contactId, at: r.showAt }] : [])),
      // Put off, not only written to, or their follow-ups ended, a moment ago: they are left alone until their day.
      ...waiting.flatMap((r) => (r.showAt > (r.endedAt ?? r.at) + SILENT_DAYS * DAY ? [{ id: r.contactId, at: now }] : [])),
      ...enquiries.flatMap((r) => (r.contactId && r.closedAt ? [{ id: r.contactId, at: r.closedAt }] : [])),
    ];
    const people = await Promise.all(found.map(async ({ id, at }) => ({ id: await currentContact(ctx, orgId, id) ?? id, at })));
    const tasks = await Promise.all(taskIds.slice(0, DEALT_READ).map(async (raw) => {
      const id = ctx.db.normalizeId("canonEntities", raw);
      const entity = id && await ctx.db.get(id);
      if (!entity || entity.orgId !== orgId) return [];
      const said = winningFact((await materialize(readStore(ctx), entity._id, FOLD_CAP))?.state.fields.status?.candidates ?? []);
      return said && isPersonFact(said) && said.observedAt >= since ? [{ id: raw, at: said.observedAt }] : [];
    }));
    return { people, tasks: tasks.flat() };
  },
});

/** Which of a Salesforce lead's own fields this workspace has. */
export const leadFields = internalQuery({
  args: { orgId: v.id("organizations") },
  handler: async (ctx, { orgId }): Promise<string[]> => {
    const def = await loadDef(ctx, orgId, "contact");
    return Object.values(LEAD_CUSTOM).flatMap(({ field }) => { const f = def.byApiName.get(field); return f && f.archivedAt === undefined ? [field] : []; });
  },
});

/** When each deal's notes were last written, by field. */
export const noteTimes = internalQuery({
  args: { orgId: v.id("organizations"), streamIds: v.array(v.string()) },
  handler: async (ctx, args): Promise<Record<string, Partial<Record<(typeof NOTE_FIELDS)[number], number>>>> => {
    const out: Record<string, Partial<Record<(typeof NOTE_FIELDS)[number], number>>> = {};
    for (const raw of args.streamIds.slice(0, READ_AT_ONCE)) {
      const id = ctx.db.normalizeId("canonEntities", raw);
      const entity = id && await ctx.db.get(id);
      if (!entity || entity.orgId !== args.orgId) continue;
      const record = await materialize(readStore(ctx), entity._id, FOLD_CAP);
      const at = (f: string) => winningFact(record?.state.fields[f]?.candidates ?? [])?.observedAt;
      out[raw] = Object.fromEntries(NOTE_FIELDS.flatMap((f) => { const t = at(f); return t === undefined ? [] : [[f, t]]; }));
    }
    return out;
  },
});

/** The caller's rows and the unowned ones, else everyone's they see. */
export async function theirsFirst<R extends { rows: ListRow[]; total: number; projectedThrough: ProjectedThrough }>(list: (filter: ListFilter[]) => Promise<R>, userId: string, ownerHidden: boolean) {
  if (!ownerHidden) {
    const [mine, unowned] = await Promise.all([list([{ field: "ownerId", op: "eq", value: userId }]), list([{ field: "ownerId", op: "empty" }])]);
    if (mine.rows.length + unowned.rows.length > 0) return { rows: [...mine.rows, ...unowned.rows], total: mine.total + unowned.total, whose: "mine" as const, through: lowestThrough([mine.projectedThrough, unowned.projectedThrough]) };
  }
  const all = await list([]);
  return { rows: all.rows, total: all.total, whose: "everyone" as const, through: all.projectedThrough };
}

export const forHome = action({
  /** The caller's calendar day (YYYY-MM-DD): what "due" counts from. */
  args: { today: v.string() },
  handler: async (ctx, { today }): Promise<CallList | null> => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(today)) throw new ConvexError("today must be YYYY-MM-DD");
    const caller = await requireCaller(ctx, { read: true });
    const hidden = new Set(hiddenFields(caller.access, "deal"));
    const orgId = caller.orgId as Id<"organizations">;
    const client = callerClient(ctx, caller);
    const now = Date.now();
    // Whose list it is: under "View as", the member being viewed.
    const memberId = caller.access.userId;
    const seesPeople = may(caller.access, "contact", "read");
    const hiddenOnPeople = new Set(hiddenFields(caller.access, "contact"));
    const seesDeals = may(caller.access, "deal", "read") && !hidden.has("isClosed");
    const seesNumbers = seesPeople && !hiddenOnPeople.has("phone");
    if (!seesDeals && !seesNumbers) return null;

    /** When the caller last dealt with each person or deal somewhere else on Home, so its call leaves with it. */
    async function dealtWith(): Promise<{ at: Map<string, number>; through: ProjectedThrough[] }> {
      const since = now - HANDLED_MS;
      const links = ["contactId", "dealId", "accountId"] as const;
      const page = may(caller.access, "task", "read") && ![...links, "ownerId", "status", "updatedAt"].some((f) => taskHidden.has(f)) ? await asListError(() => client.listObjects(orgId, "task", {
        fields: [...links], skipCount: true, limit: DEALT_READ, sort: { field: "updatedAt", dir: "desc" },
        filter: [{ field: "ownerId", op: "eq", value: memberId }, { field: "status", op: "eq", value: "completed" }, { field: "updatedAt", op: "gte", value: since }],
      })) : null;
      const said = await ctx.runQuery(internal.callList.dealtWith, { orgId, userId: memberId as Id<"users">, since, now, taskIds: (page?.rows ?? []).map((r) => r.id) });
      const done = new Map(said.tasks.map((t) => [t.id, t.at]));
      const at = new Map<string, number>();
      const met = (id: string | null, when: number) => { if (id) at.set(id, Math.max(at.get(id) ?? 0, when)); };
      for (const p of said.people) met(p.id, p.at);
      for (const row of page?.rows ?? []) {
        const when = done.get(row.id), [contactId, dealId, accountId] = links.map((f) => text(row.values[f]));
        if (when === undefined) continue;
        met(contactId, when); met(dealId, when);
        if (!contactId && !dealId) met(accountId, when);
      }
      return { at, through: page ? [page.projectedThrough] : [] };
    }
    const taskHidden = new Set(hiddenFields(caller.access, "task"));
    /** The open tasks about these records. */
    async function tasksOn(link: "contactId" | "dealId", ids: string[]) {
      if (!ids.length || !may(caller.access, "task", "read") || [link, "status", "dueDate"].some((f) => taskHidden.has(f))) return [];
      // One long overdue, as a CRM holds by the hundred, is no reason to call today, and would crowd out the rest.
      return asListError(() => Promise.all(([{ op: "gte", value: overdueFrom(Date.parse(today)) }, { op: "empty" }] as const).map((due) => client.listObjects(orgId, "task", {
        filter: [{ field: link, op: "in", value: ids }, { field: "status", op: "neq", value: "completed" }, { field: "dueDate", ...due }],
        sort: { field: "dueDate", dir: "asc" }, limit: LIST_LIMIT_MAX,
      }))));
    }
    async function openDeals() {
      const found = await asListError(() => theirsFirst((filter) => client.listObjects(orgId, "deal", {
        filter: [{ field: "isClosed", op: "eq", value: false }, ...filter], limit: LIST_LIMIT_MAX,
        // The largest first, so what one read leaves out is the smallest.
        ...(hidden.has("amount") ? {} : { sort: { field: "amount", dir: "desc" as const } }),
      }), memberId, hidden.has("ownerId")));
      // Few enough to read them all in full: their people are read with their tasks, not after them.
      const all = found.rows.length <= READ_AT_ONCE ? found.rows : [];
      const [tasks, people] = await Promise.all([tasksOn("dealId", found.rows.map((r) => r.id)), all.length ? peopleOnDeals(ctx, caller, client, all.map((r) => ({ id: r.id, companyId: text(r.values.companyId) }))) : undefined]);
      return { ...found, tasks, people: people && { ...people, of: new Map(all.map((r, i) => [r.id, people.of[i]!])), named: new Map(all.map((r, i) => [r.id, people.named[i]!])) } };
    }
    const knowsCustomers = seesCustomers(caller.access);
    const notNow = hiddenOnPeople.has("leadStatus") ? [] : NOT_NOW;
    /** The leads someone could call or write to: the caller's and nobody's, else everyone's. */
    async function leadsToCall() {
      if (!seesNumbers || ["lifecycleStage", "leadStatus"].some((f) => hiddenOnPeople.has(f))) return null;
      const fields: string[] = await ctx.runQuery(internal.callList.leadFields, { orgId }) ?? [];
      const made = LEAD_CUSTOM.created.field;
      const read = (sort?: ListSort) => theirsFirst((filter) => peoplePage([
        { field: "lifecycleStage", op: "eq", value: "lead" }, ...notNow, ...filter,
      ], sort), memberId, hiddenOnPeople.has("ownerId"));
      if (!fields.includes(made) || hiddenOnPeople.has(made)) return asListError(() => read());
      // The record service learns of a new field a moment after the workspace has it.
      return read({ field: made, dir: "desc" }).catch((e: unknown) => { if (e instanceof ListRequestError) return asListError(() => read()); throw e; });
    }
    const [dealt, deals, leads] = await Promise.all([dealtWith(), seesDeals ? openDeals() : null, leadsToCall()]);
    // The register keeps people current itself: only projected rows have something to catch up.
    const dealsThrough = [...(deals ? [deals.through] : []), ...dealt.through];

    /** Whether anyone was left out for being at a customer. */
    let leftOut = false;
    async function listOf(found: Awaited<ReturnType<typeof theirsFirst>> & Partial<Pick<Awaited<ReturnType<typeof openDeals>>, "tasks" | "people">>, people: boolean, leads = false): Promise<CallList> {
      const base = { of: people ? "people" as const : "deals" as const, whose: found.whose };
      if (!found.rows.length) return { ...base, deals: 0, ranked: 0, partial: false, rows: [], projectedThrough: lowestThrough(dealsThrough) };

      const byId = new Map(found.rows.map((r) => [r.id, r]));
      const note = (row: ListRow, f: (typeof NOTE_FIELDS)[number]) => (people ? null : text(row.values[f]));
      /** Before a row is read in full, when its notes were written is not known: one that asks is taken as newer than the sheet's day, so reading can only move the row back. */
      const asks = (row: ListRow) => NOTE_FIELDS.some((f) => asksForCall(note(row, f) ?? "") !== null);
      const factsOf = (row: ListRow, at: Partial<Record<(typeof NOTE_FIELDS)[number], number>> = {}): CallFacts => ({
        id: row.id, ...(people ? { amount: null, currency: null, probability: null } : {
          // An amount with no currency to say it in is no reason to show.
          amount: text(row.values.currency) ? num(row.values.amount) : null, currency: text(row.values.currency)?.toUpperCase() ?? null, probability: num(row.values.probability) }),
        notes: NOTE_FIELDS.flatMap((f) => { const words = note(row, f); return words ? [{ text: words, at: at[f] ?? null }] : []; }),
        task: null, lastContactAt: asks(row) ? null : contactedOutside(row.values, now), lastContactDay: true, meetingAt: null, triedAt: null, noNumber: false, doNotCall: false,
        ...(leads ? { madeOn: text(row.values[LEAD_CUSTOM.created.field]) } : {}),
      });
      // Tasks are read for every row, so one with a follow-up due is never cut for its size.
      const link = people ? "contactId" : "dealId";
      const taskPages = found.tasks ?? await tasksOn(link, [...byId.keys()]);
      const taskOf = new Map<string, NonNullable<CallFacts["task"]>>();
      for (const row of taskPages.flatMap((p) => p.rows)) {
        const id = text(row.values[link]);
        const task = { id: row.id, subject: text(row.values.subject) ?? row.title, dueDate: text(row.values.dueDate) };
        const held = id ? taskOf.get(id) : undefined;
        if (id && (!held || (!held.dueDate && task.dueDate))) taskOf.set(id, task);
      }
      const unread = rankCalls(found.rows.map((r) => ({ ...factsOf(r), task: taskOf.get(r.id) ?? null })), today, now);
      const through: ProjectedThrough[] = [...dealsThrough, ...taskPages.map((p) => p.projectedThrough)];
      const companyOf = (id: string) => { const row = byId.get(id)!; return people ? text((row as RegisterListRow).accountId) : text(row.values.companyId); };

      /** These rows with their people, numbers and last contact. */
      async function readInFull(first: typeof unread) {
        const { companies, contacts, of: peopleOf, named } = people
          ? { companies: await companiesSeen(caller, client, first.flatMap((d) => companyOf(d.id) ?? [])), contacts: new Map(first.map((d) => [d.id, byId.get(d.id)!] as const)), of: first.map((d) => [d.id]), named: [] }
          : found.people ? { ...found.people, of: first.map((d) => found.people!.of.get(d.id) ?? []), named: first.map((d) => found.people!.named.get(d.id) ?? false) }
          : await peopleOnDeals(ctx, caller, client, first.map((d) => ({ id: d.id, companyId: companyOf(d.id) })));
        const companyFor = (id: string) => { const c = companyOf(id); return c ? companies.get(c) : undefined; };
        const asking = people ? [] : first.map((d) => d.id).filter((id) => asks(byId.get(id)!));
        const phoneOf = (id: string) => text(contacts.get(id)?.values.phone);
        const officeOf = (id: string) => text(companyFor(id)?.values.phone);
        /** Whom to call for each, and how to write to them. */
        async function reach() {
          const rules = await callRules(ctx, orgId, peopleOf.flat(), phoneOf, first.map((d) => officeOf(d.id)));
          const whom = first.map((d, i) => whoToCall(peopleOf[i], phoneOf, people ? null : officeOf(d.id), rules));
          const theirs = [...new Set(whom.flatMap(({ personId }) => personId ?? []))].map((id) => ({ id, values: contacts.get(id)!.values }));
          return { rules, whom, ways: new Map((await waysToWrite(ctx, orgId, theirs, false)).map((by, i) => [theirs[i]!.id, by])) };
        }
        const [history, noteTimes, { rules, whom: toCall, ways }] = await Promise.all([
          // A person's own row counts only contact with them, not with their colleagues.
          contactHistory(ctx, caller, client, { dealIds: people ? [] : first.map((d) => d.id), contactIds: [...new Set(peopleOf.flat())], companyIds: people ? [] : [...companies.keys()], rows: [...contacts.values(), ...(people ? [] : first.map((d) => byId.get(d.id)!))] }, now),
          asking.length ? ctx.runQuery(internal.callList.noteTimes, { orgId, streamIds: asking }) : {} as Awaited<ReturnType<typeof ctx.runQuery<typeof internal.callList.noteTimes>>>,
          reach(),
        ]);
        through.push(...history.through);

        // Nobody is chased over a deal that is lost: they are back once someone speaks with them again, plans to, or a task names them.
        const quiet = people ? first.filter((d) => !history.ahead.get(d.id)?.length && !taskOf.has(d.id)) : [];
        const lostAt = quiet.length ? await ctx.runQuery(internal.dealCommittee.lostAtOf, {
          orgId, access: caller.access, people: quiet.map(({ id }) => { const company = companyFor(id); return { contactId: id, ...(company ? { company: companyRef(company) } : {}) }; }),
        }) : [];
        const lost = new Set(quiet.filter((d, i) => (lostAt[i] ?? 0) > (history.last.get(d.id)?.at ?? 0)).map((d) => d.id));
        const customers = new Set(!knowsCustomers ? [] : quiet.filter((d) => atCustomer(byId.get(d.id)!.values, companyFor(d.id)?.values)).map((d) => d.id));
        if (customers.size) leftOut = true;
        const givenUp = new Set(quiet.filter((d) => companyFor(d.id)?.values.status === "disqualified").map((d) => d.id));
        return first.flatMap((d, i) => {
          // Whoever is to be left alone on every channel is not on a list of people, and is nobody to turn to on a deal.
          if (lost.has(d.id) || customers.has(d.id) || givenUp.has(d.id) || (people && rules.alone.has(d.id))) return [];
          const row = byId.get(d.id)!;
          const company = companyFor(d.id);
          const theirs = [...peopleOf[i], ...(people ? [] : [d.id, company?.id])].filter((id) => id !== undefined);
          const next = theirs.flatMap((id) => (history.ahead.get(id) ?? []).map(({ at }) => ({ at, id }))).sort((a, b) => a.at - b.at)[0] ?? null;
          const last = latestOf(history.last, theirs);
          const tried = latestOf(history.tried, theirs);
          // Someone at the company who is not read by name is said as the company.
          const whom = ({ id, at }: { id: string; at: number }): Whom => ({
            at, onDeal: !people && id === d.id, with: id === personId ? null : contacts.get(id)?.title || (personId && id === company?.id && company.title) || null,
          });
          const { personId, phone, personMayCall, doNotCall } = toCall[i]!;
          const person = personId ? contacts.get(personId)! : null;
          const facts = factsOf(row, noteTimes[d.id]);
          // Dealing with a deal deals with those it names. Where it names nobody that is the one it shows, unless it was a colleague of theirs, who is known by their own history.
          const inTouch = (id: string) => dealt.at.has(id) || Boolean(history.ahead.get(id)?.length) || now - (history.last.get(id)?.at ?? 0) < HANDLED_MS;
          const said = leads ? (f: keyof typeof LEAD_CUSTOM) => text(row.values[LEAD_CUSTOM[f].field]) : null;
          const reach = personMayCall ? { phone: null, personMayCall } : reachOf(phone, ways.get(personId ?? ""));
          const lastContactAt = Math.max(last?.at ?? 0, ...theirs.map((id) => dealt.at.get(id) ?? 0)) || null;
          return [{
            ...facts, task: d.task, lastContactAt, lastContactDay: last?.channel === null && last.at === lastContactAt, meetingAt: next?.at ?? null, triedAt: tried?.at ?? null,
            // A lead nobody can call is written to instead.
            noNumber: !phone && !(leads && "write" in reach && reach.write),
            doNotCall, buyers: named[i] ? peopleOf[i]! : personId && !peopleOf[i]!.some((id) => id !== personId && inTouch(id)) ? [personId] : [],
            row: {
              id: d.id, object: people ? "contact" as const : "deal" as const, title: row.title, amount: facts.amount, currency: facts.currency,
              stage: people ? null : text(row.values.stage), closeDate: people ? null : text(row.values.closeDate),
              company: company ? { id: company.id, name: company.title || company.id, ...(company.values.isCustomer === true && { customer: true as const }) } : null,
              person: person ? { id: person.id, name: person.title || person.id, title: text(person.values.title) } : null,
              ...reach, ...(said ? { lead: { status: said("status"), source: said("source"), company: company ? null : said("company"), madeOn: said("created") } } : {}), task: d.task, lastContact: last && { ...whom(last), channel: last.channel },
              tried: tried && tried.at > (last?.at ?? 0) ? whom(tried) : null,
              meeting: next && whom(next),
            },
          }];
        });
      }

      // Reading a row only moves it back, so once none of the first rows is unread, nothing left would come before them.
      const read: Awaited<ReturnType<typeof readInFull>> = [];
      let top: Array<RankedCall<CallFacts & { row?: Omit<CallRow, "reason" | "quote"> }>> = [];
      for (let i = 0; i < READS[base.of] && unread.length; i++) {
        read.push(...await readInFull(unread.splice(0, READ_AT_ONCE)));
        top = rankCalls<CallFacts & { row?: Omit<CallRow, "reason" | "quote"> }>([...read, ...unread], today, now).slice(0, LISTED);
        if (top.every((r) => r.row)) break;
      }
      const settled = top.every((r) => r.row);
      // Whoever is on a deal in hand is no stranger to start with.
      if (!people) for (const deal of rankCalls(read, today, now)) if (deal.reason === "handled") for (const id of deal.buyers) dealt.at.set(id, now);
      const rows = (settled ? top : rankCalls(read, today, now).slice(0, LISTED)).map(({ row, reason, quote }): CallRow => ({ ...row!, reason, quote }));
      return {
        ...base, deals: 0, ranked: settled ? found.rows.length : read.length, partial: !settled || found.total > found.rows.length,
        rows,
        projectedThrough: lowestThrough(through),
      };
    }

    /** One read of people, where a big customer's never take the place of everyone still to win. */
    async function peoplePage(filter: ListFilter[], sort?: ListSort) {
      const request = { filter, limit: LIST_LIMIT_MAX, ...(sort ? { sort } : {}) };
      const page = await client.listRegister(orgId, "contact", request);
      if (!knowsCustomers || hiddenOnPeople.has("accountId") || page.total <= page.rows.length) return page;
      const toWin = await client.listRegister(orgId, "contact", { ...request, company: { filter: [NOT_CUSTOMERS], fields: ["fit", "icpIds"] } });
      return { ...page, rows: [...new Map([...toWin.rows, ...page.rows].map((r) => [r.id, r])).values()].slice(0, LIST_LIMIT_MAX) };
    }

    /** The first of the caller's people someone could write to now: nobody was in touch with them yet, they are at no customer, and nothing says not to. */
    async function firstToWrite(): Promise<CallList["writeTo"]> {
      const { rows } = await asListError(() => theirsFirst((filter) => peoplePage(filter), memberId, hiddenOnPeople.has("ownerId")));
      const hasWay = (r: RegisterListRow) => Boolean(text(r.values.email) || publicIdentifierOf(text(r.values.linkedinUrl)));
      const companies = await companiesSeen(caller, client, (rows as RegisterListRow[]).flatMap((r) => text(r.accountId) ?? []));
      const companyFor = (accountId: string | null) => (accountId ? companies.get(accountId) : undefined);
      const reachable = (rows as RegisterListRow[]).filter((r) => { const company = companyFor(text(r.accountId))?.values; return company?.status !== "disqualified" && (!knowsCustomers || !atCustomer(r.values, company)); });
      type Open = { id: string; name: string; accountId: string | null } & Pick<NonNullable<CallList["writeTo"]>, "by" | "company">;
      const written = await firstFresh(reachable.filter(hasWay), async (batch) => {
        const ways = await waysToWrite(ctx, orgId, batch, true);
        return batch.flatMap((r, i): Open[] => (ways[i]!.write ? [{ id: r.id, name: r.title || r.id, by: ways[i]!.write!, accountId: text(r.accountId) }] : []));
      });
      // A role that can't see a way isn't told that there is none.
      if (written || ["email", "linkedinUrl", "phone", "accountId"].some((f) => hiddenOnPeople.has(f))) return written;
      // A company with an open deal is no place to ask for a stranger: the deal says whom to call there.
      const onDeals = new Set((deals?.rows ?? []).flatMap((d) => text(d.values.companyId) ?? []));
      const left = reachable.filter((r) => !hasWay(r) && !text(r.values.phone) && !onDeals.has(text(r.accountId) ?? "") && companyFor(text(r.accountId))?.title);
      if (!left.length) return undefined;
      const fills = FILLED.filter((kind) => mayFill(caller.access, kind)), looksOn = fills.length ? await looksWith(ctx, orgId) : null;
      const here = looksOn === "lookup" && !fills.includes("email") ? null : looksOn;
      return firstFresh(left, async (batch) => {
        const officeOf = (r: RegisterListRow) => text(companyFor(text(r.accountId))!.values.phone);
        const [barred, rules, looked] = await Promise.all([
          barredChannels(ctx, orgId, batch),
          callRules(ctx, orgId, batch.map((r) => r.id), () => null, batch.map(officeOf)),
          here === "plan" ? ctx.runQuery(internal.reach.looked, { orgId, contactIds: batch.map((r) => r.id) }) : [] as string[],
        ]);
        return batch.flatMap((r): Open[] => {
          if (barred.has(r.id) || rules.person.get(r.id) !== "open") return [];
          const office = officeOf(r), company = companyFor(text(r.accountId))!;
          const look = !mayEditPerson(caller.access, { ownerId: text(r.values.ownerId) ?? undefined }) ? null : here === "lookup" ? (text(r.values.emailStatus) ? null : "lookup") : here === "plan" && !looked.includes(r.id) && r.title.trim().includes(" ") ? "ready" : null;
          const by = nextWay({ email: false, linkedin: false, phone: false, text: false, office: office !== null && rules.office.get(office) === "open", look });
          return by === "office" || by === "lookup" || by === "look" ? [{ id: r.id, name: r.title || r.id, by, company: company.title, accountId: text(r.accountId) }] : [];
        });
      });

      /** The first of these someone could start with, whom nobody is in touch with or has lost a deal with. */
      async function firstFresh(from: RegisterListRow[], openOf: (batch: RegisterListRow[]) => Promise<Open[]>): Promise<CallList["writeTo"]> {
        for (const batch of inBatches(from, WRITE_READ).slice(0, WRITE_READS)) {
          const open = await openOf(batch);
          if (!open.length) continue;
          const history = await contactHistory(ctx, caller, client, { dealIds: [], contactIds: open.map((p) => p.id), companyIds: [], rows: batch }, now);
          const planned = new Set((await tasksOn("contactId", open.map((p) => p.id))).flatMap((page) => page.rows).flatMap((t) => (text(t.values.dueDate) && text(t.values.contactId)) || []));
          const fresh = open.filter((p) => !dealt.at.has(p.id) && !planned.has(p.id) && !history.last.has(p.id) && !history.ahead.get(p.id)?.length);
          const lostAt = fresh.length ? await ctx.runQuery(internal.dealCommittee.lostAtOf, {
            orgId, access: caller.access, people: fresh.map((p) => { const company = companyFor(p.accountId); return { contactId: p.id, ...(company ? { company: companyRef(company) } : {}) }; }),
          }) : [];
          const first = fresh.find((_, i) => !lostAt[i]);
          if (first) return { id: first.id, name: first.name, by: first.by, ...(first.company ? { company: first.company } : {}) };
        }
        return undefined;
      }
    }

    const ofDeals = deals && await listOf(deals, false);
    const canCall = (list: CallList | null) => list?.rows.some((r) => r.phone || r.personMayCall);
    const callNow = (list: CallList | null) => list?.rows.some((r) => waits(r) && (r.phone || r.personMayCall));
    // Deals nobody can call, or already dealt with, are not who to call, while there are people with a number.
    if (!seesNumbers) return ofDeals;
    // A lead who is on a deal in hand is that deal's to call. Another member's leads are nobody's business of someone with work of their own.
    const ofLeads = leads?.rows.length && !(leads.whose === "everyone" && ofDeals?.whose === "mine" && ofDeals.rows.length) ? await listOf(leads, true, true) : null;
    const fresh = (ofLeads?.rows ?? []).filter((r) => waits(r) && (r.phone || r.personMayCall || r.write)).slice(0, LEADS_LISTED);
    /** `list` with the leads beside it: after the deals, and before people who are no lead. */
    const withLeads = (list: CallList): CallList => {
      if (!fresh.length) return list;
      const ids = new Set(fresh.map((r) => r.id)), others = list.rows.filter((r) => !ids.has(r.id));
      return { ...list, rows: list.of === "deals" ? [...others, ...fresh] : [...others.filter((r) => r.object === "deal"), ...fresh, ...others.filter((r) => r.object !== "deal")], projectedThrough: lowestThrough([list.projectedThrough, ofLeads!.projectedThrough]) };
    };
    if (ofDeals && callNow(ofDeals)) return withLeads(ofDeals);
    const peopleOf = async (everyone: boolean) => listOf(await asListError(() => theirsFirst((filter) => peoplePage([{ field: "phone", op: "notEmpty" }, ...notNow, ...filter]), memberId, everyone)), true);
    let ofPeople = await peopleOf(hiddenOnPeople.has("ownerId"));
    // Their own people first, unless none of those can be called.
    if (ofPeople.whose === "mine" && !canCall(ofPeople)) {
      const everyones = await peopleOf(true);
      if (canCall(everyones)) ofPeople = everyones;
    }
    // The answer rests on both reads.
    const projectedThrough = ofDeals ? lowestThrough([ofDeals.projectedThrough, ofPeople.projectedThrough]) : ofPeople.projectedThrough;
    const list = withLeads(!ofDeals?.rows.length ? ofPeople
      : callNow(ofPeople) ? { ...ofPeople, rows: [...ofDeals.rows.filter((r) => !waits(r) || r.write), ...ofPeople.rows], deals: ofDeals.ranked, projectedThrough }
      : { ...ofDeals, projectedThrough });
    if (list.rows.some(waits) || !may(caller.access, "account", "read")) return list;
    // Everyone listed is dealt with: only someone to write to is left to say.
    if (list.rows.length) {
      const writeTo = await firstToWrite();
      return writeTo ? { ...list, startFrom: "people", writeTo } : list;
    }
    const [people, companies, toWin] = await Promise.all([
      client.listContacts(orgId, { filter: {}, limit: 1 }), client.list(orgId, { limit: 1 }),
      knowsCustomers ? client.list(orgId, { filter: { customer: false }, limit: 1 }) : null,
    ]);
    if (companies.total && toWin?.total === 0) return { ...list, startFrom: "customers" };
    const writeTo = people.total ? await firstToWrite() : undefined;
    if (writeTo) return { ...list, startFrom: "people", writeTo };
    // Those with a number were left out for being customers, so the next step is the companies still to win.
    if (leftOut) return { ...list, startFrom: "companies" };
    return { ...list, ...(people.total ? { startFrom: "people" as const } : companies.total ? { startFrom: "companies" as const } : {}) };
  },
});
