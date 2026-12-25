/**
 * Home's "Who to call first": the caller's open deals in the order to call them, with the person, the number and the
 * facts that put each one there (lib/callList.ts). With no open deal they can see and call, it is the caller's people who
 * have a number, so a list of people alone still says who is next. It reads only what the workspace recorded, on no AI
 * plan.
 */
import { ConvexError, v } from "convex/values";
import { action, internalQuery, type ActionCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { asListError, readStore } from "./objects";
import { rowsById } from "./associations";
import { agentClientOf } from "./lib";
import { callerClient, requireCaller } from "./records";
import { asksForCall, rankCalls, type CallFacts, type CallReason, type RankedCall } from "./lib/callList";
import { hiddenFields, may } from "./lib/access";
import { winningFact } from "./lib/canon/personHold";
import { phoneHref, splitExtension } from "./lib/dialer/telnyx";
import { LIST_LIMIT_MAX, type ListFilter, type ListRow, type RegisterListRow, type ProjectedThrough } from "./lib/objects/listSpec";
import { meetingState } from "./lib/meetings";
import { lowestThrough } from "./lib/collections";
import { materialize } from "./lib/objects/write";
import { touchesFromLog, type Touch } from "./lib/plays/model";
import type { ListBatchItem } from "./lib/recordClient";

/** Rows whose people and history are read at once, best first by their own values. */
const READ_AT_ONCE = 30;
/** How often that repeats while rows already handled drop back and leave room for ones not read yet. A person takes fewer reads than a deal, so all of them fit. */
const READS = { deals: 7, people: 14 };
/** Rows Home can show. */
const LISTED = 10;
/** People considered at a company whose deal names nobody, those with a number first. */
const PEOPLE_PER_COMPANY = 10;
/** Most records one read by id, or numbers one do-not-call check, takes. */
const IDS_PER_READ = 100;
/** People whose message history one query reads. */
const LOGS_PER_QUERY = 10;
/** An older message says nothing about today. */
const HISTORY_DAYS = 365;
const DAY = 86_400_000;
/** Ledger entries read to find when a note was written, for a deal with no hot row. */
const FOLD_CAP = 50;

/** A call or meeting that ended so spoke with nobody: whoever it was for still waits. A call shows as a try; a meeting that did not happen as nothing. */
const NOT_REACHED = new Set(["no_answer", "busy", "wrong_number", "no_show", "canceled", "rescheduled", "left_voicemail", "scheduled"]);

const NOTE_FIELDS = ["nextStep", "description"] as const;
const text = (x: unknown) => (typeof x === "string" && x.trim() ? x.trim() : null);
/** A number a person can press to call: "N/A" in a phone column is not one. */
const dialable = (phone: string | null) => phone !== null && phoneHref(phone) !== null;
const num = (x: unknown) => (typeof x === "number" ? x : null);

/** Who a call or message was with. `with`: someone else than the person shown, or their company. `onDeal`: only the deal is known. */
type Whom = { at: number; with: string | null; onDeal: boolean };
export type CallRow = {
  /** The deal, or for a person with none, the person. */
  id: string; object: "deal" | "contact"; title: string; reason: CallReason; quote: string | null;
  company: { id: string; name: string } | null;
  person: { id: string; name: string; title: string | null } | null;
  /** `company`: the company's own number, as nobody there has one. */
  phone: { number: string; of: "person" | "company" } | null;
  amount: number | null; currency: string | null; stage: string | null; closeDate: string | null;
  task: CallFacts["task"];
  lastContact: Whom & { channel: Touch["channel"] } | null;
  /** The latest call that reached nobody, when nobody was in touch since. */
  tried: Whom | null;
  /** The next meeting planned with them. */
  meeting: Whom | null;
};
export type CallList = {
  rows: CallRow[];
  /** What is listed: open deals, or people with a number when no open deal the caller sees has one. */
  of: "deals" | "people";
  /** Whose they are: the caller's and unowned ones, or everyone's the caller sees when none are theirs. */
  whose: "mine" | "everyone";
  /** Rows ranked, and whether there are more than that. */
  ranked: number; partial: boolean;
  /** Under `people`: the open deals looked at first, none with a number to call. */
  deals: number;
  projectedThrough: ProjectedThrough;
};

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
async function theirsFirst<R extends { rows: ListRow[]; total: number; projectedThrough: ProjectedThrough }>(list: (filter: ListFilter[]) => Promise<R>, userId: string, ownerHidden: boolean) {
  if (!ownerHidden) {
    const [mine, unowned] = await Promise.all([list([{ field: "ownerId", op: "eq", value: userId }]), list([{ field: "ownerId", op: "empty" }])]);
    if (mine.rows.length + unowned.rows.length > 0) return { rows: [...mine.rows, ...unowned.rows], total: mine.total + unowned.total, whose: "mine" as const, through: lowestThrough([mine.projectedThrough, unowned.projectedThrough]) };
  }
  const all = await list([]);
  return { rows: all.rows, total: all.total, whose: "everyone" as const, through: all.projectedThrough };
}

/** Each person's emails and messages, latest first. */
async function messages(ctx: ActionCtx, orgId: Id<"organizations">, contactIds: readonly string[], now: number): Promise<Touch[]> {
  const logs = await Promise.all(inBatches(contactIds, LOGS_PER_QUERY).map((ids) => ctx.runQuery(internal.observations.forPeople, { orgId, contactIds: ids, since: now - HISTORY_DAYS * DAY, until: now })));
  return logs.flat().flatMap((o) => touchesFromLog(o.contactId, [{ observedAt: o.at, body: o.body }]));
}

const inBatches = <T,>(all: readonly T[], size: number): T[][] => Array.from({ length: Math.ceil(all.length / size) }, (_, i) => all.slice(i * size, (i + 1) * size));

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
    // The same rule as a call: an agent also leaves out anyone who unsubscribed or replied.
    const purpose = await agentClientOf(ctx) ? "automated_outreach" as const : "manual_action" as const;
    const seesPeople = may(caller.access, "contact", "read");
    const hiddenOnPeople = new Set(hiddenFields(caller.access, "contact"));
    const seesDeals = may(caller.access, "deal", "read") && !hidden.has("isClosed");
    const seesNumbers = seesPeople && !hiddenOnPeople.has("phone");
    if (!seesDeals && !seesNumbers) return null;
    const deals = !seesDeals ? null : await asListError(() => theirsFirst((filter) => client.listObjects(orgId, "deal", {
      filter: [{ field: "isClosed", op: "eq", value: false }, ...filter], limit: LIST_LIMIT_MAX,
      // The largest first, so what one read leaves out is the smallest.
      ...(hidden.has("amount") ? {} : { sort: { field: "amount", dir: "desc" as const } }),
    }), memberId, hidden.has("ownerId")));
    // The register keeps people current itself: only projected rows have something to catch up.
    const dealsThrough = deals ? [deals.through] : [];

    async function listOf(found: Awaited<ReturnType<typeof theirsFirst>>, people: boolean): Promise<CallList> {
      const base = { of: people ? "people" as const : "deals" as const, whose: found.whose };
      if (!found.rows.length) return { ...base, deals: 0, ranked: 0, partial: false, rows: [], projectedThrough: lowestThrough(dealsThrough) };

      const byId = new Map(found.rows.map((r) => [r.id, r]));
      const note = (row: ListRow, f: (typeof NOTE_FIELDS)[number]) => (people ? null : text(row.values[f]));
      const factsOf = (row: ListRow, at: Partial<Record<(typeof NOTE_FIELDS)[number], number>> = {}): CallFacts => ({
        id: row.id, ...(people ? { amount: null, currency: null, probability: null } : {
          // An amount with no currency to say it in is no reason to show.
          amount: text(row.values.currency) ? num(row.values.amount) : null, currency: text(row.values.currency)?.toUpperCase() ?? null, probability: num(row.values.probability) }),
        notes: NOTE_FIELDS.flatMap((f) => { const words = note(row, f); return words ? [{ text: words, at: at[f] ?? null }] : []; }),
        task: null, lastContactAt: null, meetingAt: null, triedAt: null, noNumber: false, doNotCall: false,
      });
      // Tasks are read for every row, so one with a follow-up due is never cut for its size.
      const link = people ? "contactId" : "dealId";
      const taskFields = new Set(hiddenFields(caller.access, "task"));
      const readsTasks = may(caller.access, "task", "read") && ![link, "status", "dueDate"].some((f) => taskFields.has(f));
      const tasks = readsTasks ? await asListError(() => client.listObjects(orgId, "task", {
        filter: [{ field: link, op: "in", value: [...byId.keys()] }, { field: "status", op: "neq", value: "completed" }],
        sort: { field: "dueDate", dir: "asc" }, limit: LIST_LIMIT_MAX,
      })) : null;
      const taskOf = new Map<string, NonNullable<CallFacts["task"]>>();
      for (const row of tasks?.rows ?? []) {
        const id = text(row.values[link]);
        const task = { subject: text(row.values.subject) ?? row.title, dueDate: text(row.values.dueDate) };
        const held = id ? taskOf.get(id) : undefined;
        if (id && (!held || (!held.dueDate && task.dueDate))) taskOf.set(id, task);
      }
      const unread = rankCalls(found.rows.map((r) => ({ ...factsOf(r), task: taskOf.get(r.id) ?? null })), today, now);
      const through: ProjectedThrough[] = [...dealsThrough, ...(tasks ? [tasks.projectedThrough] : [])];
      const companyOf = (id: string) => { const row = byId.get(id)!; return people ? text((row as RegisterListRow).accountId) : text(row.values.companyId); };

      /** These rows with their people, numbers and last contact. */
      async function readInFull(first: typeof unread) {
        // Only a company the caller can see: what is linked to a hidden one stays out of the row and its order.
        const companies = may(caller.access, "account", "read") ? await rowsById(client, orgId, "account", first.flatMap((d) => companyOf(d.id) ?? [])) : new Map<string, RegisterListRow>();
        const companyIds = [...companies.keys()];
        const companyFor = (id: string) => { const c = companyOf(id); return c ? companies.get(c) : undefined; };
        const contacts = new Map<string, Pick<ListRow, "id" | "title" | "values">>();
        let peopleOf: string[][];
        if (people) {
          for (const d of first) contacts.set(d.id, byId.get(d.id)!);
          peopleOf = first.map((d) => [d.id]);
        } else {
          const members = await Promise.all(first.map(async (d) => (seesPeople ? (await ctx.runQuery(internal.dealCommittee.dealPeople, { orgId, userId: caller.userId as Id<"users">, streamId: d.id, access: caller.access }))?.members : undefined) ?? []));
          const memberIds = seesPeople ? [...new Set(members.flatMap((m) => m.filter((x) => !x.unavailable).map((x) => x.contactId)))] : [];
          for (const rows of await Promise.all(inBatches(memberIds, IDS_PER_READ).map((ids) => rowsById(client, orgId, "contact", ids)))) for (const [id, row] of rows) contacts.set(id, row);
          const onDeal = members.map((m) => m.filter((x) => contacts.has(x.contactId)).map((x) => x.contactId));
          // Where the deal names nobody, each company is asked for its own people, so a large one can't crowd out the rest.
          const alone = seesPeople ? [...new Set(first.flatMap((d, i) => (onDeal[i].length ? [] : companyFor(d.id)?.id ?? [])))] : [];
          const atCompany = new Map(await Promise.all(alone.map(async (companyId) => {
            const { rows } = await client.listContacts(orgId, { filter: { accountIds: [companyId] }, limit: LIST_LIMIT_MAX });
            const picked = [...rows.filter((c) => dialable(text(c.phone))), ...rows.filter((c) => !dialable(text(c.phone)))].slice(0, PEOPLE_PER_COMPANY);
            for (const c of picked) contacts.set(c.id, { id: c.id, title: c.fullName, values: { phone: c.phone ?? null, title: c.title ?? null } });
            return [companyId, picked.map((c) => c.id)] as const;
          })));
          peopleOf = first.map((d, i) => (onDeal[i].length ? onDeal[i] : atCompany.get(companyFor(d.id)?.id ?? "") ?? []));
        }

        // When anyone last spoke with them: calls and meetings on the deal, its people or its company, then messages.
        const dealIds = people ? [] : first.map((d) => d.id);
        const contactIds = [...new Set(peopleOf.flat())];
        // A person's own row counts only contact with them, not with their colleagues.
        const links = ([["dealId", dealIds], ["contactId", contactIds], ["accountId", people ? [] : companyIds]] as const).filter(([, on]) => on.length);
        const kinds = ([["call", "callAt"], ["meeting", "startAt"]] as const).filter(([object, at]) =>
          may(caller.access, object, "read") && !hiddenFields(caller.access, object).some((f) => f === at || f === "outcome" || links.some(([field]) => field === f)));
        const past = kinds.flatMap(([object, at]) => links.map(([field, on]) => ({ object, at, field, on, ahead: false })));
        const reads = [...past, ...past.filter((r) => r.object === "meeting").map((r) => ({ ...r, ahead: true }))];
        const asking = dealIds.filter((id) => NOTE_FIELDS.some((f) => asksForCall(note(byId.get(id)!, f) ?? "")));
        const [pages, logs, noteTimes] = await Promise.all([
          reads.length ? asListError(() => client.listBatch(orgId, reads.map(({ object, at, field, on, ahead }): ListBatchItem => ({ kind: "projection", object, body: {
            fields: [field, at, "outcome"], skipCount: true, filter: [{ field, op: "in", value: [...on] }, { field: at, op: ahead ? "gt" : "lte", value: now }], sort: { field: at, dir: ahead ? "asc" : "desc" }, limit: LIST_LIMIT_MAX,
          } })))) : [],
          messages(ctx, orgId, contactIds, now),
          asking.length ? ctx.runQuery(internal.callList.noteTimes, { orgId, streamIds: asking }) : {} as Awaited<ReturnType<typeof ctx.runQuery<typeof internal.callList.noteTimes>>>,
        ]);
        through.push(...pages.map((p) => p.projectedThrough));
        const lastBy = new Map<string, { at: number; channel: Touch["channel"] }>();
        const triedBy: typeof lastBy = new Map();
        const met = (by: typeof lastBy, id: string | null, at: number | null, channel: Touch["channel"]) => {
          if (id && at !== null && at > (by.get(id)?.at ?? 0)) by.set(id, { at, channel });
        };
        const nextBy = new Map<string, number>();
        pages.forEach((page, i) => page.rows.forEach((row) => {
          const { object, field, ahead } = reads[i];
          const id = text(row.values[field]), at = num(row.values[reads[i].at]);
          if (ahead) {
            if (id && at !== null && meetingState(row, now) === "ahead") nextBy.set(id, Math.min(at, nextBy.get(id) ?? Infinity));
            return;
          }
          // A meeting still marked planned is no sign they came. With no outcome, as a CRM's often are, it counts.
          const missed = NOT_REACHED.has(String(row.values.outcome)) || (object === "meeting" && row.values.outcome === "scheduled");
          if (!missed || object === "call") met(missed ? triedBy : lastBy, id, at, object);
        }));
        for (const t of logs) met(lastBy, t.contactId, t.at, t.channel);

        const blocked = new Map<string, boolean>();
        const phoneOf = (id: string) => text(contacts.get(id)?.values.phone);
        const officeOf = (id: string) => text(companyFor(id)?.values.phone);
        const numbers = [...new Set(first.flatMap((d, i) => [...peopleOf[i].map(phoneOf), officeOf(d.id)]).filter((p) => p !== null))];
        await Promise.all(inBatches(numbers, IDS_PER_READ).map(async (batch) => {
          // The number a link dials: an extension is not part of what the do-not-call list holds.
          const found = await ctx.runQuery(internal.suppressions.checkIdentifiers, { orgId, purpose, identifiers: batch.map((n) => ({ phone: splitExtension(n).main })) });
          batch.forEach((n, j) => blocked.set(n, found[j].voice.blocked));
        }));

        return first.map((d, i) => {
          const row = byId.get(d.id)!;
          const company = companyFor(d.id);
          const theirs = [...peopleOf[i], ...(people ? [] : [d.id, company?.id])].filter((id) => id !== undefined);
          const latest = (by: typeof lastBy) => theirs.flatMap((id) => { const met = by.get(id); return met ? [{ ...met, id }] : []; }).sort((a, b) => b.at - a.at)[0] ?? null;
          const next = theirs.flatMap((id) => { const at = nextBy.get(id); return at ? [{ at, id }] : []; }).sort((a, b) => a.at - b.at)[0] ?? null;
          const last = latest(lastBy);
          const tried = latest(triedBy);
          // Someone at the company who is not read by name is said as the company.
          const whom = ({ id, at }: { id: string; at: number }): Whom => ({
            at, onDeal: !people && id === d.id, with: id === personId ? null : contacts.get(id)?.title || (personId && id === company?.id && company.title) || null,
          });
          const barred = (phone: string | null) => phone !== null && blocked.get(phone) === true;
          const callable = (phone: string | null) => dialable(phone) && !barred(phone);
          const withPhone = peopleOf[i].find((id) => callable(phoneOf(id)));
          const office = people ? null : officeOf(d.id);
          // Someone on the do-not-call list is not offered through the company's number either.
          const personId = withPhone ?? peopleOf[i].find((id) => !barred(phoneOf(id))) ?? (callable(office) ? null : peopleOf[i][0] ?? null);
          const person = personId ? contacts.get(personId)! : null;
          const phone: CallRow["phone"] = withPhone ? { number: phoneOf(withPhone)!, of: "person" } : callable(office) ? { number: office!, of: "company" } : null;
          const facts = factsOf(row, noteTimes[d.id]);
          return {
            ...facts, task: d.task, lastContactAt: last?.at ?? null, meetingAt: next?.at ?? null, triedAt: tried?.at ?? null, noNumber: !phone,
            // Every number on record is on the list: say so rather than show none.
            doNotCall: !phone && [...peopleOf[i].map(phoneOf), office].some(barred),
            row: {
              id: d.id, object: people ? "contact" as const : "deal" as const, title: row.title, amount: facts.amount, currency: facts.currency,
              stage: people ? null : text(row.values.stage), closeDate: people ? null : text(row.values.closeDate),
              company: company ? { id: company.id, name: company.title || company.id } : null,
              person: person ? { id: person.id, name: person.title || person.id, title: text(person.values.title) } : null,
              phone, task: d.task, lastContact: last && { ...whom(last), channel: last.channel },
              tried: tried && tried.at > (last?.at ?? 0) ? whom(tried) : null,
              meeting: next && whom(next),
            },
          };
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
      return {
        ...base, deals: 0, ranked: settled ? found.rows.length : read.length, partial: !settled || found.total > found.rows.length,
        rows: (settled ? top : rankCalls(read, today, now).slice(0, LISTED)).map(({ row, reason, quote }) => ({ ...row!, reason, quote })),
        projectedThrough: lowestThrough(through),
      };
    }

    const ofDeals = deals && await listOf(deals, false);
    // Deals nobody can call are not who to call, while there are people with a number.
    if (ofDeals?.rows.some((r) => r.phone) || !seesNumbers) return ofDeals;
    const peopleOf = async (everyone: boolean) => listOf(await asListError(() => theirsFirst((filter) =>
      client.listRegister(orgId, "contact", { filter: [{ field: "phone", op: "notEmpty" }, ...filter], limit: LIST_LIMIT_MAX }), memberId, everyone)), true);
    let ofPeople = await peopleOf(hiddenOnPeople.has("ownerId"));
    // Their own people first, unless none of those can be called.
    if (ofPeople.whose === "mine" && !ofPeople.rows.some((r) => r.phone)) {
      const everyones = await peopleOf(true);
      if (everyones.rows.some((r) => r.phone)) ofPeople = everyones;
    }
    if (!ofDeals?.rows.length) return ofPeople;
    // The answer rests on both reads.
    const projectedThrough = lowestThrough([ofDeals.projectedThrough, ofPeople.projectedThrough]);
    return ofPeople.rows.some((r) => r.phone) ? { ...ofPeople, deals: ofDeals.ranked, projectedThrough } : { ...ofDeals, projectedThrough };
  },
});
