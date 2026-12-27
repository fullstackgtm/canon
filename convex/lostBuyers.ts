/**
 * The buyers the caller lost and may try again, for Home's Today and canon_home: when it is time (lib/lostDeals.ts), what
 * they were going to buy, why they didn't in the words on record, who was on it, what was said last and how to reach
 * them, as the caller sees them now. Going back means a new deal, so the loss stays as it was in every report. It reads
 * only what the workspace recorded.
 *
 * Who is left out goes by all the workspace knows (`everything`), what is shown by what the caller may see (`client`): a
 * colleague's open deal or call, or a status the role hides, keeps a buyer off the list without a word of why.
 */
import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { action, internalQuery, mutation, query, type QueryCtx, type ActionCtx } from "./_generated/server";
import { rowsById, settleAfterCommit } from "./associations";
import { companyRef } from "./buyerReplies";
import { companiesSeen, contactHistory, IDS_PER_READ, inBatches, latestOf, peopleOnDeals, whoToCall } from "./contactHistory";
import { dealOfStream, mayEdit, membersOf } from "./dealCommittee";
import { calendarDay } from "./dealReview";
import { dealsOfCompany } from "./deals";
import { saidEntries, writtenEntries } from "./emailHistory";
import { getCurrentUser, memberInOrg, requireUser } from "./lib";
import { accessOf, hiddenFields, may, type Access } from "./lib/access";
import { HANDLED_MS, overdueFrom } from "./lib/callList";
import { callRules, reachOf, toLeaveAlone, waysToWrite, type Reachable, type WriteBy } from "./lib/contactRules";
import { sourceOf, type DraftSource } from "./lib/email/history";
import { backOn, isQuiet, isReasonField, isTime, lostWindow, reasonOf, seesLosses, waitOf, type LostDeal, type ReasonField, type TryAgain } from "./lib/lostDeals";
import { LIST_LIMIT_MAX, type ListFilter, type ListRow, type RegisterListRow } from "./lib/objects/listSpec";
import { asListError, loadDef } from "./objects";
import { accessFor, dealVisible } from "./permissions";
import { callerClient, clientFor, requireCaller, type ActionCaller } from "./records";

/** Buyers listed at once: going back to someone takes thought, so a long list would be left. */
const LISTED = 3;
/** Lost deals whose company, people and history are read at once. */
const READ_AT_ONCE = 20;
/** How many of those are read at once after the first: the largest losses are often at customers. */
const WIDE = 5;
/** Pages of lost deals looked through, those already answered included: 5,000, and every one of them is checked before the list gives up. */
const PAGES = 25;
/** Due days read, the latest first. The deal of an older one is found among the losses of these two years. */
const DUE_READ = 1000;

const text = (x: unknown) => (typeof x === "string" && x.trim() ? x.trim() : null);
const num = (x: unknown) => (typeof x === "number" ? x : null);

export type LostBuyer = {
  /** The lost deal's id. */
  id: string;
  deal: { id: string; name: string; amount: number | null; currency: string | null; lostOn: string; /** What was written on the deal. */ about: string | null };
  /** Why it was lost, as recorded. Null: nobody recorded one, or with `reasonHidden` the caller's role doesn't show it. */
  reason: string | null; reasonHidden?: true;
  /** `said`: a person chose this day to come back. Otherwise the wait after a loss like this is over (lib/lostDeals.ts). */
  back: { on: string; said: boolean };
  company: { id: string; name: string } | null;
  /** Whom to start with. */
  person: { id: string; name: string; title: string | null } | null;
  /** Everyone the caller sees on the deal; none when it names nobody and `person` is from the company. */
  people: Array<{ id: string; name: string; title: string | null }>;
  phone: Reachable | null;
  /** The caller is an agent and only its person may call. */
  personMayCall?: true;
  doNotCall?: true;
  write?: WriteBy;
  /** The last call, meeting, note or message with words the caller may read. */
  said: DraftSource | null;
  /** The caller may choose a later day or say never. */
  mayAnswer: boolean;
};
export type LostBuyers = {
  /** Those whose day someone chose, then the largest first. */
  rows: LostBuyer[];
  more: boolean;
  projectedThrough: null;
};

/** The workspace's own fields that keep why a deal was lost. */
export const reasonFields = internalQuery({
  args: { orgId: v.id("organizations") },
  handler: async (ctx, { orgId }): Promise<ReasonField[]> => (await loadDef(ctx, orgId, "deal")).fields.flatMap((f) => (
    f.apiName.startsWith("custom.") && f.archivedAt === undefined && (f.type === "text" || f.type === "picklist") && isReasonField(f)
      ? [{ field: f.fieldId, words: f.type === "picklist" ? Object.fromEntries(f.options.map((o) => [o.value, o.label])) : {} }] : [])),
});
const saidOf = ({ dealId, on, at }: Doc<"lostDealAnswers">) => ({ id: dealId as string, on, at });
/** What was said of these lost deals. */
export const answers = internalQuery({
  args: { orgId: v.id("organizations"), deals: v.array(v.string()) },
  handler: async (ctx, { orgId, deals }): Promise<Array<{ id: string } & TryAgain>> => (await Promise.all(deals.slice(0, LIST_LIMIT_MAX).flatMap((id) => {
    const dealId = ctx.db.normalizeId("canonEntities", id);
    return dealId ? [ctx.db.query("lostDealAnswers").withIndex("by_orgId_and_dealId", (q) => q.eq("orgId", orgId).eq("dealId", dealId)).unique()] : [];
  }))).flatMap((row) => (row ? [saidOf(row)] : [])),
});
/** The days someone chose that have come. */
export const due = internalQuery({
  args: { orgId: v.id("organizations"), today: v.string() },
  handler: async (ctx, { orgId, today }): Promise<Array<{ id: string } & TryAgain>> =>
    (await ctx.db.query("lostDealAnswers").withIndex("by_orgId_and_on", (q) => q.eq("orgId", orgId).gt("on", "").lte("on", today)).order("desc").take(DUE_READ)).map(saidOf),
});

/**
 * Whether each of these lost deals is the last word at its company: none open, none won or lost since. Deals the caller
 * can't see count too, so nobody goes back to a buyer a colleague is working; the row is left out without saying why.
 * Null when it is not, else whether the caller may answer for it, and everyone on it, whom the caller may not see.
 */
export const standing = internalQuery({
  args: {
    orgId: v.id("organizations"), userId: v.id("users"), access: v.any(),
    deals: v.array(v.object({ id: v.string(), company: v.union(v.null(), v.object({ companyId: v.string(), domain: v.optional(v.string()), stream: v.optional(v.string()) })) })),
  },
  handler: async (ctx, args): Promise<Array<{ mayAnswer: boolean; members: string[] } | null>> => {
    const access = args.access as Access;
    const user = await memberInOrg(ctx, args.userId, args.orgId);
    if (!user) return args.deals.map(() => null);
    return Promise.all(args.deals.slice(0, READ_AT_ONCE).map(async ({ id, company }) => {
      const deal = await dealOfStream(ctx, args.orgId, id);
      if (!deal || !isLost(deal) || !dealVisible(access, deal)) return null;
      const others = !company ? [] : (await dealsOfCompany(ctx, args.orgId, company)).filter((d) => d._id !== deal._id);
      const later = (d: Doc<"deals">) => d.closeDate > deal.closeDate || (d.closeDate === deal.closeDate && (d.isWon || d.createdAt > deal.createdAt || (d.createdAt === deal.createdAt && d._id > deal._id)));
      return others.some((d) => !d.isClosed || later(d)) ? null : { mayAnswer: maySay(user, access, deal), members: (await membersOf(ctx, args.orgId, deal, id)).map((m) => m.contactId) };
    }));
  },
});

const isLost = (d: Doc<"deals">) => d.isClosed && !d.isWon && d.archivedAt === undefined;
/** A deal nobody owns is on everyone's list, so whoever sees it may answer. */
const maySay = (user: Doc<"users">, access: Access, deal: Doc<"deals">) => (mayEdit(user, deal) || !deal.primaryRepId) && may(access, "deal", "edit");

/** Which of these companies' last deal was lost with none open now, as the caller sees them, and can still come back by itself: until then it is not a company to start. */
export const lostLast = internalQuery({
  args: { orgId: v.id("organizations"), access: v.any(), today: v.string(), companies: v.array(v.object({ companyId: v.string(), domain: v.optional(v.string()), stream: v.optional(v.string()) })) },
  handler: async (ctx, args): Promise<boolean[]> => {
    const access = args.access as Access;
    if (!seesLosses(access)) return args.companies.map(() => false);
    const { from } = lostWindow(args.today), whyHidden = hiddenFields(access, "deal").includes("lossReason");
    return Promise.all(args.companies.slice(0, READ_AT_ONCE).map(async (company) => {
      const deals = (await dealsOfCompany(ctx, args.orgId, company, access)).filter((d) => dealVisible(access, d));
      const last = [...deals].sort((a, b) => b.closeDate.localeCompare(a.closeDate) || Number(b.isWon) - Number(a.isWon))[0];
      return Boolean(last && isLost(last) && last.closeDate >= from && waitOf(whyHidden ? null : last.lossReason ?? null) && deals.every((d) => d.isClosed));
    }));
  },
});

type Candidate = LostDeal & { row: ListRow; companyId: string | null; amount: number | null; currency: string | null };

export const forHome = action({
  /** `today`: the caller's calendar day (YYYY-MM-DD). `settle`: read past a save just made. */
  args: { today: v.string(), settle: v.optional(v.boolean()) },
  handler: async (ctx, args): Promise<LostBuyers | null> => lostOnHome(ctx, await requireCaller(ctx, { read: true }), args),
});

/** The same as `forHome` for a caller already known: the morning email reads it as its member (homeMorningRead.ts). */
export async function lostOnHome(ctx: ActionCtx, caller: ActionCaller, args: { today: string; settle?: boolean }): Promise<LostBuyers | null> {
  const today = calendarDay(args.today);
  const { access } = caller;
  if (!seesLosses(access)) return null;
  const hidden = new Set(hiddenFields(access, "deal"));
  const orgId = caller.orgId as Id<"organizations">;
  const client = callerClient(ctx, caller);
  if (args.settle) await settleAfterCommit(ctx, client, orgId);
  const now = Date.now();
  const everything = clientFor(ctx), anyone = { ...caller, access: accessOf({ userId: caller.userId, role: "admin" }) };
  const [due, reasons] = await Promise.all([ctx.runQuery(internal.lostBuyers.due, { orgId, today }), ctx.runQuery(internal.lostBuyers.reasonFields, { orgId })]);
  const answerOf = new Map<string, TryAgain>(due.map((a) => [a.id, a]));
  const whyHidden = ["lossReason", ...reasons.map((r) => r.field)].some((f) => hidden.has(f));

  // Whose: under "View as", those of the member being viewed, and those nobody owns.
  const lost: ListFilter[] = [{ field: "isClosed", op: "eq", value: true }, { field: "isWon", op: "eq", value: false },
    ...(hidden.has("ownerId") ? [] : [{ field: "ownerId", op: "eq" as const, value: access.userId, orGroup: 1 }, { field: "ownerId", op: "empty" as const, orGroup: 2 }])];
  const candidateOf = (row: ListRow): Candidate => {
    const closeDate = text(row.values.closeDate) ?? "", currency = text(row.values.currency)?.toUpperCase() ?? null;
    return { row, closeDate, reason: reasonOf(row.values, reasons), tryAgain: answerOf.get(row.id) ?? null, companyId: text(row.values.companyId), amount: currency ? num(row.values.amount) : null, currency };
  };
  const inTime = (rows: readonly ListRow[]) => rows.map(candidateOf).filter((d) => d.closeDate && isTime(d, today));
  /** The largest first, in the currency most of them use: amounts of different currencies are not compared. */
  const bySize = (deals: readonly Candidate[]) => {
    const uses = new Map<string, number>();
    for (const d of deals) if (d.amount && d.currency) uses.set(d.currency, (uses.get(d.currency) ?? 0) + 1);
    const rank = (d: Candidate) => (d.amount && d.currency ? uses.get(d.currency)! : 0);
    return [...deals].sort((a, b) => rank(b) - rank(a) || (a.currency ?? "").localeCompare(b.currency ?? "") || (b.amount ?? 0) - (a.amount ?? 0) || b.closeDate.localeCompare(a.closeDate) || a.row.id.localeCompare(b.row.id));
  };

  const { from, to } = lostWindow(today);
  const page = (cursor?: string) => asListError(() => client.listObjects(orgId, "deal", {
    filter: [...lost, { field: "closeDate", op: "gte", value: from }, { field: "closeDate", op: "lte", value: to }],
    sort: hidden.has("amount") ? { field: "closeDate", dir: "desc" } : { field: "amount", dir: "desc" }, limit: LIST_LIMIT_MAX, skipCount: true, ...(cursor ? { cursor } : {}),
  }));
  /** Those of a page whose time it is, by what was said of each, without the ones a chosen day has listed already. */
  const timely = async (rows: readonly ListRow[]) => {
    const left = rows.filter((r) => !answerOf.has(r.id));
    if (left.length) for (const a of await ctx.runQuery(internal.lostBuyers.answers, { orgId, deals: left.map((r) => r.id) })) answerOf.set(a.id, a);
    return bySize(inTime(left));
  };
  // Everyone's, so the caller's own are asked for by deal.
  const chosen = inBatches(due.map((a) => a.id), LIST_LIMIT_MAX);
  const [said, first] = await Promise.all([
    Promise.all(chosen.map((ids) => asListError(() => client.listObjects(orgId, "deal", { filter: [...lost, { field: "id", op: "in", value: ids }], limit: ids.length, skipCount: true })))),
    page(),
  ]);
  let next = first.nextCursor ?? undefined;
  const waiting = [...inTime(said.flatMap((p) => p.rows)).sort((a, b) => a.tryAgain!.on!.localeCompare(b.tryAgain!.on!)), ...await timely(first.rows)];

  const office = !hiddenFields(access, "account").includes("phone");
  type Found = Omit<LostBuyer, "said"> & { reachable: boolean };
  const companiesDone = new Set<string>();

  type Last = Candidate & { company: RegisterListRow | undefined; mayAnswer: boolean; members: string[] };
  /** Those of these whose company is still to win and whose loss is the last word there. */
  async function lastWord(batch: readonly Candidate[]): Promise<Last[]> {
    const ids = batch.flatMap((d) => d.companyId ?? []);
    const [seen, known] = await Promise.all([companiesSeen(caller, client, ids), companiesSeen(anyone, everything, ids)]);
    const open = batch.filter((d) => {
      const company = known.get(d.companyId ?? "")?.values;
      return company?.status !== "disqualified" && company?.isCustomer !== true;
    });
    if (!open.length) return [];
    const stands = await ctx.runQuery(internal.lostBuyers.standing, { orgId, userId: caller.userId as Id<"users">, access, deals: open.map((d) => {
      const company = known.get(d.companyId ?? "");
      return { id: d.row.id, company: company ? companyRef(company) : d.companyId ? { companyId: d.companyId } : null };
    }) });
    return open.flatMap((d, i) => (stands[i] ? [{ ...d, company: seen.get(d.companyId ?? ""), ...stands[i] }] : []));
  }

  async function read(last: readonly Last[]): Promise<Found[]> {
    const { contacts, of, named } = await peopleOnDeals(ctx, caller, client, last.map((d) => ({ id: d.row.id, companyId: d.companyId })));
    const phoneOf = (id: string) => text(contacts.get(id)?.values.phone);
    const officeOf = (d: Last) => (office ? text(d.company?.values.phone) : null);
    const [rules, alone] = await Promise.all([callRules(ctx, orgId, of.flat(), phoneOf, last.map(officeOf)), toLeaveAlone(ctx, orgId, new Set([...of.flat(), ...last.flatMap((d) => d.members)]))]);
    const allAlone = (ids: readonly string[]) => ids.length > 0 && ids.every((id) => alone.has(id));
    // Everyone it could be about asked to be left alone, seen by the caller or not, so their company is not called instead.
    const askable = last.flatMap((d, i) => (allAlone(of[i]!) || allAlone(d.members) ? [] : [{ ...d, everyone: of[i]!, named: named[i]!, reach: whoToCall(of[i]!, phoneOf, officeOf(d), rules) }]));
    if (!askable.length) return [];

    const involved = (d: (typeof askable)[number]) => [d.row.id, ...d.everyone, ...d.members, ...(d.companyId ? [d.companyId] : [])];
    const ids = { dealId: askable.map((d) => d.row.id), contactId: [...new Set(askable.flatMap((d) => [...d.everyone, ...d.members]))], accountId: [...new Set(askable.flatMap((d) => d.companyId ?? []))] };
    const links = (["dealId", "contactId", "accountId"] as const).filter((f) => ids[f].length);
    // Someone on no company's deal may have another one going, or have bought since.
    const onNone = askable.flatMap((d) => (d.companyId ? [] : [...new Set([...d.everyone, ...d.members])]));
    // The day each says they were last contacted counts whether or not the caller may read it.
    const people = (await Promise.all(inBatches(ids.contactId, IDS_PER_READ).map((some) => rowsById(everything, orgId, "contact", some)))).flatMap((by) => [...by.values()]);
    const [history, pages, lostAt] = await Promise.all([
      contactHistory(ctx, anyone, everything, { dealIds: ids.dealId, contactIds: ids.contactId, companyIds: ids.accountId, rows: [...last.map((d) => d.row), ...people] }, now),
      asListError(() => everything.listBatch(orgId, links.map((field) => ({ kind: "projection" as const, object: "task", body: {
        filter: [{ field, op: "in" as const, value: ids[field] }, { field: "status", op: "neq" as const, value: "completed" }, { field: "dueDate", op: "gte" as const, value: overdueFrom(Date.parse(today)) }], sort: { field: "dueDate", dir: "asc" as const }, limit: LIST_LIMIT_MAX, skipCount: true,
      } })))),
      onNone.length ? ctx.runQuery(internal.dealCommittee.lostAtOf, { orgId, access: anyone.access, people: onNone.map((contactId) => ({ contactId })) }) : [],
    ]);
    const elsewhere = new Set(onNone.filter((_, i) => lostAt[i] === null));
    const planned = new Set(pages.flatMap((p) => p.rows).flatMap((t) => links.flatMap((f) => text(t.values[f]) ?? [])));
    const left = askable.flatMap((d) => {
      const about = involved(d);
      // A follow-up or a meeting says already when they come up again.
      if (about.some((id) => planned.has(id) || history.ahead.get(id)?.length) || about.some((id) => elsewhere.has(id))) return [];
      const lastContactAt = latestOf(history.last, about)?.at ?? null;
      const tried = latestOf(history.tried, about)?.at ?? 0;
      return !isQuiet(d, lastContactAt, now) || now - tried < HANDLED_MS ? [] : [d];
    });
    const toWrite = [...new Set(left.flatMap(({ reach }) => reach.personId ?? []))];
    // Nobody there is waiting to hear from us, so an unsubscribe counts too.
    const ways = new Map((await waysToWrite(ctx, orgId, toWrite.map((id) => ({ id, values: contacts.get(id)!.values })), true)).map((by, i) => [toWrite[i]!, by]));
    const whom = (id: string) => { const person = contacts.get(id)!; return { id, name: person.title || id, title: text(person.values.title) }; };
    return left.map((d): Found => {
      const { personId, phone, personMayCall, doNotCall } = d.reach, { company } = d, by = ways.get(personId ?? ""), write = by?.write;
      return {
        id: d.row.id, deal: { id: d.row.id, name: d.row.title, amount: d.amount, currency: d.currency, lostOn: d.closeDate, about: text(d.row.values.description) ?? text(d.row.values.nextStep) },
        reason: d.reason, ...(!d.reason && whyHidden && { reasonHidden: true as const }), back: backOn(d)!,
        company: company ? { id: company.id, name: company.title || company.id } : null,
        person: personId ? whom(personId) : null, people: d.named ? d.everyone.filter((id) => !rules.alone.has(id)).map(whom) : [],
        ...(personMayCall ? { phone: null, personMayCall } : reachOf(phone, by)), ...(doNotCall && { doNotCall }), ...(write && !(phone && write === "text") && { write }),
        mayAnswer: d.mayAnswer, reachable: Boolean(phone || write),
      };
    });
  }

  const found: Found[] = [];
  const enough = () => found.filter((r) => r.reachable).length > LISTED;
  let pages = 1;
  for (let wide = 1; !enough(); wide = WIDE) {
    while (waiting.length < wide * READ_AT_ONCE && next && pages < PAGES) {
      const more = await page(next);
      next = more.nextCursor ?? undefined;
      pages++;
      waiting.push(...await timely(more.rows));
    }
    if (!waiting.length) break;
    const last = (await Promise.all(inBatches(waiting.splice(0, wide * READ_AT_ONCE), READ_AT_ONCE).map(lastWord))).flat();
    // One deal a company: `standing` leaves only its last.
    for (const row of (await Promise.all(inBatches(last, READ_AT_ONCE).map(read))).flat()) {
      if (row.company && companiesDone.has(row.company.id)) continue;
      if (row.company) companiesDone.add(row.company.id);
      found.push(row);
    }
  }
  // Someone nobody can be reached at waits until there is nobody else.
  const rows = [...found.filter((r) => r.reachable), ...found.filter((r) => !r.reachable)].slice(0, LISTED);
  return {
    more: found.length > rows.length || waiting.length > 0 || next !== undefined, projectedThrough: null,
    rows: await Promise.all(rows.map(async ({ reachable: _reachable, ...row }): Promise<LostBuyer> => {
      const contactId = row.person?.id;
      const [{ entries }, written] = await Promise.all([
        saidEntries(ctx, caller, client, { dealId: row.id, ...(contactId ? { contactId } : {}) }, now), contactId ? writtenEntries(ctx, caller, client, contactId) : [],
      ]);
      const last = [...entries, ...written].filter((e) => e.words).sort((a, b) => b.at - a.at)[0];
      return { ...row, said: last ? sourceOf(last) : null };
    })),
  };
}

/** A lost deal the caller sees, with what was said of it. */
async function lostDeal(ctx: QueryCtx, user: Doc<"users">, id: Id<"canonEntities">) {
  const access = await accessFor(ctx, user);
  const deal = await dealOfStream(ctx, user.orgId, id);
  if (!deal || !isLost(deal) || !seesLosses(access) || !dealVisible(access, deal)) return null;
  const row = await ctx.db.query("lostDealAnswers").withIndex("by_orgId_and_dealId", (q) => q.eq("orgId", user.orgId).eq("dealId", id)).unique();
  return { deal, said: row, mayAnswer: maySay(user, access, deal) && !access.preview };
}

/** What was said about trying a lost deal again, for its page. Null for a deal that isn't lost, or that the caller can't see. */
export const answer = query({
  args: { id: v.id("canonEntities") },
  handler: async (ctx, { id }): Promise<{ said: { on: string | null; at: number; by: string | null } | null; mayAnswer: boolean } | null> => {
    const user = await getCurrentUser(ctx);
    const found = user && await lostDeal(ctx, user, id);
    if (!found) return null;
    const { said, mayAnswer } = found;
    return { said: said && { on: said.on, at: said.at, by: (await ctx.db.get(said.by))?.name ?? null }, mayAnswer };
  },
});

/** Bring a lost deal back on a day, or never (`on` null). `at` is for `takeBack`. */
export const tryAgain = mutation({
  args: { id: v.id("canonEntities"), on: v.union(v.string(), v.null()) },
  handler: async (ctx, { id, on }) => {
    const user = await requireUser(ctx);
    const found = await lostDeal(ctx, user, id);
    if (!found) throw new ConvexError("That deal is not lost any more, or not here.");
    if (!found.mayAnswer) throw new ConvexError("Your role can’t say when to try this deal again. Ask its owner, an admin or a manager.");
    // A calendar day is at most a day from the server's, wherever the caller is.
    if (on !== null && Date.parse(calendarDay(on)) < Date.now() - 86_400_000) throw new ConvexError("Choose a day that is still to come.");
    const { said } = found;
    const value = { on, at: Math.max(Date.now(), (said?.at ?? 0) + 1), by: user._id };
    if (said) await ctx.db.patch(said._id, { ...value, was: { on: said.on, at: said.at, by: said.by } });
    else await ctx.db.insert("lostDealAnswers", { orgId: user.orgId, dealId: id, ...value });
    return { at: value.at };
  },
});

/** Take an answer back, to what was said before it. False, with nothing changed, once someone said something else. */
export const takeBack = mutation({
  args: { id: v.id("canonEntities"), at: v.number() },
  handler: async (ctx, args): Promise<boolean> => {
    const user = await requireUser(ctx);
    const found = await lostDeal(ctx, user, args.id);
    if (!found?.mayAnswer || found.said?.at !== args.at) return false;
    const { _id, was } = found.said;
    if (was) await ctx.db.patch(_id, { ...was, was: undefined });
    else await ctx.db.delete(_id);
    return true;
  },
});
