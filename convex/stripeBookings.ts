/**
 * Booking Stripe contracts as Canon deals, after review
 * (docs/revenue-contracts.md). The Stripe import mirrors one contract per
 * subscription; this file proposes, for each real one not booked yet, its
 * company (matched in the register by billing domain, then exact name, else
 * created) and ONE closed-won deal: close date = subscription start, amount =
 * MRR. A person approves the rows on the Stripe import page; the contract then
 * keeps its deal, so re-importing or new invoices never book again.
 */
import { bulkWaker, holdWakes } from "./lib/heldWakes";
import { ConvexError, v } from "convex/values";
import { action, internalMutation, internalQuery, type ActionCtx, type MutationCtx, type QueryCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { can, refusal } from "./lib/capabilities";
import { getCurrentUser, memberInOrg } from "./lib";
import { clientFor } from "./records";
import { accessFor } from "./permissions";
import { may, narrowsReads, refuseLockedWrite, refuseNarrowed } from "./lib/access";
import { artifactSha256, canonicalJson } from "./lib/artifactVersioning";
import { convexLedgerStore } from "./canon";
import { ID, normalizeDomain } from "./lib/canon/identity";
import { resubmitUnprocessed } from "./lib/canon/partyLedger";
import { mergedAwayEntity } from "./lib/mergedAway";
import { GET_FOLD_CAP, registerStreamOf, view } from "./objects";
import { insertDeal, requireDealEdit, saveDealEdit } from "./deals";
import { orgPipelines } from "./pipelines";
import { planDealCreate } from "./lib/pipelines";
import { lookupCompanies, settle, writePartyBatch } from "./csvImports";
import { cellDomain, matchCompanies, type RegisterCompany } from "./lib/objects/csvImport";
import { bookingCompany, bookingDeal, type BookingDeal } from "../engine/src/revenueContracts.ts";

/** Contracts one booking mutation writes: each is a deal insert plus its ledger entry. */
const BOOK_BATCH = 20;
/** Contracts one review lists; approving them brings the next ones up. */
const PENDING_MAX = 500;

type CompanyPlan =
  | { kind: "linked"; companyId: string; name: string }
  | { kind: "create"; name: string; domain?: string }
  | { kind: "ambiguous"; name: string; count: number }
  | { kind: "none" };

export type BookingRow = {
  stripeSubscriptionId: string;
  customerName?: string;
  customerDomain?: string;
  status: string;
  stripeStatus: string;
  startDate?: string;
  endDate?: string;
  currency?: string;
  mrr?: number;
  billingInterval?: string;
  invoiceCount: number;
  collected: number;
  outstanding: number;
  company: CompanyPlan;
  deal: { ok: true; deal: BookingDeal } | { ok: false; reason: string };
};

/** A real commitment: it is running or it collected money (as bookableContracts decides). */
const isBookable = (c: Doc<"revenueContracts">) =>
  c.collected > 0 || c.stripeStatus === "active" || c.stripeStatus === "trialing" || c.stripeStatus === "past_due";

export const reviewer = internalQuery({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user) throw new ConvexError("User not found");
    if (!can(user, "integrations.manage")) throw new ConvexError(refusal("integrations.manage"));
    refuseNarrowed(await accessFor(ctx, user), "booking Stripe contracts");
    return { orgId: user.orgId, userId: user._id };
  },
});

const scope = { orgId: v.id("organizations"), userId: v.id("users") };
type Scope = { orgId: Id<"organizations">; userId: Id<"users"> };
const bookingDealArg = v.object({
  name: v.string(),
  closeDate: v.string(),
  currency: v.string(),
  amountCents: v.optional(v.number()),
  mrrCents: v.optional(v.number()),
  arrCents: v.optional(v.number()),
  contractLengthMonths: v.optional(v.number()),
  dealType: v.union(v.literal("new_business"), v.literal("renewal")),
});
const newCompany = v.object({ name: v.string(), domain: v.optional(v.string()) });
const subscription = { stripeSubscriptionId: v.string(), deal: bookingDealArg, customerDomain: v.optional(v.string()) };
const booking = v.object({ ...subscription, company: v.union(v.string(), newCompany, v.null()) });

async function pendingAtWrite(ctx: QueryCtx, orgId: Id<"organizations">, row: Omit<typeof booking.type, "company">) {
  const contract = await ctx.db
    .query("revenueContracts")
    .withIndex("by_orgId_and_stripeSubscriptionId", (q) => q.eq("orgId", orgId).eq("stripeSubscriptionId", row.stripeSubscriptionId))
    .unique();
  if (!contract || contract.dealId) return null;
  const current = bookingDeal(contract);
  if (!isBookable(contract) || !current.ok || contract.customerDomain !== row.customerDomain || canonicalJson(current.deal) !== canonicalJson(row.deal)) {
    throw new ConvexError("The subscription changed. Review it again.");
  }
  return contract;
}

async function bookingPlanner(ctx: QueryCtx, who: Scope) {
  const actor = await memberInOrg(ctx, who.userId, who.orgId);
  if (!actor || !can(actor, "integrations.manage")) throw new ConvexError(refusal("integrations.manage"));
  if (!can(actor, "deals.write")) throw new ConvexError(refusal("deals.write"));
  const access = await accessFor(ctx, actor);
  refuseNarrowed(access, "booking Stripe contracts");
  if (!may(access, "deal", "create")) throw new ConvexError("Your role cannot create deal records");
  const pipelines = await orgPipelines(ctx, who.orgId);
  const won = pipelines.flatMap((p) => p.stages).find((s) => s.active && s.forecastCategory === "closed_won");

  function prepare(deal: BookingDeal, company: (typeof booking.type)["company"]) {
    if (!won) return { ok: false, error: "No pipeline has an active closed-won stage" } as const;
    const plan = planDealCreate(pipelines, {
      name: deal.name, closeDate: deal.closeDate, stage: won.value, currency: deal.currency,
      dealType: deal.dealType, revenueType: "recurring",
      ...(deal.amountCents !== undefined ? { amount: deal.amountCents } : {}),
    }, deal.currency);
    if (!plan.ok) return plan;
    const values = {
      ...plan.deal, ownerId: who.userId,
      ...(company === null ? {} : { companyId: typeof company === "string" ? company : null }),
    };
    const columns = {
      ...(deal.mrrCents !== undefined ? { mrr: deal.mrrCents } : {}),
      ...(deal.arrCents !== undefined ? { arr: deal.arrCents } : {}),
      ...(deal.contractLengthMonths !== undefined ? { contractLengthMonths: deal.contractLengthMonths } : {}),
    };
    refuseLockedWrite(access, "deal", [...Object.keys(values), "revenueType", ...Object.keys(columns)]);
    if (company && typeof company !== "string") {
      if (!may(access, "account", "create")) throw new ConvexError("Your role cannot create company records");
      refuseLockedWrite(access, "account", Object.keys(company));
    }
    return { ok: true, plan, values, columns } as const;
  }
  return { access, prepare };
}

export const requireBookingWrites = internalQuery({
  args: { ...scope, rows: v.array(booking) },
  handler: async (ctx, a) => {
    const { prepare } = await bookingPlanner(ctx, a);
    return a.rows.flatMap((row) => {
      const result = prepare(row.deal, row.company);
      return result.ok ? [] : [{ subscriptionId: row.stripeSubscriptionId, message: result.error }];
    });
  },
});

export const pendingContracts = internalQuery({
  args: { orgId: v.id("organizations") },
  handler: async (ctx, { orgId }) => {
    // Booked contracts are skipped while reading, so contracts past the first page still come up for review.
    const pending: Doc<"revenueContracts">[] = [];
    for await (const c of ctx.db.query("revenueContracts").withIndex("by_orgId_and_stripeSubscriptionId", (q) => q.eq("orgId", orgId))) {
      if (!c.dealId && isBookable(c)) pending.push(c);
      if (pending.length >= PENDING_MAX) break;
    }
    return pending;
  },
});

/** The cell a contract's company is matched by: its domain when it has a company domain, else its name. */
const cellOf = (company: { name: string; domain?: string }) => company.domain ?? company.name;

const companyMatch = v.object({ field: v.union(v.literal("domain"), v.literal("name")), value: v.string() });
type CompanyMatch = typeof companyMatch.type;
const matchesValue = (match: CompanyMatch, value: unknown) =>
  typeof value === "string" && (match.field === "domain" ? normalizeDomain(value) : value) === match.value;

async function planRows(ctx: ActionCtx, orgId: Id<"organizations">) {
  const contracts = await ctx.runQuery(internal.stripeBookings.pendingContracts, { orgId });
  const companies = contracts.map((c) => bookingCompany(c));
  // By domain first, then by the customer name, so a company named in Stripe but without a domain still matches.
  const cells = [...new Set(companies.flatMap((c) => (c ? [cellOf(c), c.name] : [])))];
  const found: RegisterCompany[] = cells.length ? await lookupCompanies(clientFor(ctx), orgId, cells) : [];
  const matches = matchCompanies(cells, found, true);
  const byId = new Map(found.map((c) => [c.id, c]));
  const matchedBy = new Map<string, CompanyMatch>();
  const rows = contracts.map((c, i): BookingRow => {
    const want = companies[i];
    let company: CompanyPlan = { kind: "none" };
    if (want) {
      const byCell = matches.get(cellOf(want));
      const byName = matches.get(want.name);
      const linked = byCell?.kind === "linked" ? byCell : byName?.kind === "linked" ? byName : undefined;
      if (linked) {
        const account = byId.get(linked.companyId)!;
        const cell = byCell?.kind === "linked" ? cellOf(want) : want.name;
        const domain = cellDomain(cell);
        matchedBy.set(c.stripeSubscriptionId, domain && normalizeDomain(account.domain) === domain
          ? { field: "domain", value: domain } : { field: "name", value: cell });
        company = { kind: "linked", companyId: linked.companyId, name: account.name };
      } else if (byName?.kind === "ambiguous" && !want.domain) company = { kind: "ambiguous", name: want.name, count: byName.count };
      else {
        matchedBy.set(c.stripeSubscriptionId, want.domain
          ? { field: "domain", value: normalizeDomain(want.domain) } : { field: "name", value: want.name });
        company = { kind: "create", name: want.name, ...(want.domain ? { domain: want.domain } : {}) };
      }
    }
    return {
      stripeSubscriptionId: c.stripeSubscriptionId,
      customerName: c.customerName,
      customerDomain: c.customerDomain,
      status: c.status,
      stripeStatus: c.stripeStatus,
      startDate: c.startDate,
      endDate: c.endDate,
      currency: c.currency,
      mrr: c.mrr,
      billingInterval: c.billingInterval,
      invoiceCount: c.invoiceCount,
      collected: c.collected,
      outstanding: c.outstanding,
      company,
      deal: bookingDeal(c),
    };
  });
  return { rows, matchedBy };
}

/** What approving would book: the contracts not booked yet, each with its company and deal. Writes nothing. */
export const preview = action({
  args: {},
  handler: async (ctx): Promise<BookingRow[]> => {
    const who = await ctx.runQuery(internal.stripeBookings.reviewer, {});
    return (await planRows(ctx, who.orgId)).rows;
  },
});

const companyRequest = v.object({ row: v.number(), company: newCompany, subscriptions: v.array(v.object(subscription)) });
const companyKey = (c: typeof newCompany.type) => c.domain ? `domain:${normalizeDomain(c.domain)}` : `name:${c.name}`;

export const writeCompanies = internalMutation({
  args: { hold: v.optional(v.boolean()), ...scope, rows: v.array(companyRequest) },
  handler: async (ctx, a) => {
    if (a.hold) holdWakes(ctx);
    const { access, prepare } = await bookingPlanner(ctx, a);
    const rows = await Promise.all(a.rows.map(async ({ row, company, subscriptions }) => {
      const pending = await Promise.all(subscriptions.map((s) => pendingAtWrite(ctx, a.orgId, s)));
      if (!pending.some(Boolean)) return null;
      for (const s of subscriptions) {
        const result = prepare(s.deal, company);
        if (!result.ok) throw new ConvexError(result.error);
      }
      return {
        kind: "create" as const, row, key: company.domain ?? null, values: company,
        createOnce: await artifactSha256(companyKey(company)),
      };
    }));
    const pendingRows = rows.filter(r => r !== null);
    if (!pendingRows.length) return { created: 0, streams: [], unprocessed: [] };
    const out = await writePartyBatch(ctx, { ...a, object: "account", importId: "stripe", rows: pendingRows }, access);
    if (out.failed.length) throw new ConvexError(out.failed[0].message);
    return { created: out.created, streams: out.streams, unprocessed: out.unprocessed };
  },
});

async function prepareCompanies(ctx: ActionCtx, who: Scope, rows: (typeof booking.type)[]) {
  const requests = new Map<string, typeof companyRequest.type>();
  const linked = new Set<string>();
  for (const { company, ...reviewed } of rows) {
    if (typeof company === "string") linked.add(company);
    else if (company) {
      const key = companyKey(company);
      const group = requests.get(key);
      if (group) group.subscriptions.push(reviewed);
      else requests.set(key, { row: requests.size, company, subscriptions: [reviewed] });
    }
  }
  const writes = [...requests.values()];
  const streams = new Map<string, string>();
  let companiesCreated = 0;
  const wakes = bulkWaker(ctx, who.orgId, who.userId);
  try {
    for (let i = 0; i < writes.length; i += BOOK_BATCH) {
      await resubmitUnprocessed(writes.slice(i, i + BOOK_BATCH), async (batch) => {
        const out = await wakes.write(() => ctx.runMutation(internal.stripeBookings.writeCompanies, { ...who, hold: true, rows: batch }));
        companiesCreated += out.created;
        for (const { row, streamId } of out.streams) streams.set(companyKey(writes[row].company), streamId);
        return batch.filter((r) => out.unprocessed.includes(r.row));
      });
    }
  } finally {
    await wakes.finish();
  }

  const registered = new Map<string, RegisterCompany & { stream: string | null }>();
  if (!writes.length && !linked.size) return { registered, companiesCreated };
  const client = clientFor(ctx);
  if (writes.length) await settle(ctx, client, who.orgId);
  const domains = writes.flatMap(({ company }) => company.domain ? [normalizeDomain(company.domain)] : []);
  const names = writes.flatMap(({ company }) => company.domain ? [] : [company.name]);
  for (const [field, keys] of [["id", [...linked]], ["domain", domains], ["name", names]] as const) {
    for (let i = 0; i < keys.length; i += 100) {
      const page = await client.listRegister(who.orgId, "account", { filter: [{ field, op: "in", value: keys.slice(i, i + 100) }], limit: 200 });
      for (const row of page.rows) {
        const account = {
          id: row.id, stream: row.stream, name: String(row.values.name ?? row.title ?? ""),
          domain: normalizeDomain(String(row.values.domain ?? "")),
        };
        if (field === "id") registered.set(row.id, account);
        else {
          const key = `${field}:${account[field]}`;
          if (row.stream && streams.get(key) === row.stream) registered.set(key, account);
        }
      }
    }
  }
  return { registered, companiesCreated };
}

/** Book the approved contracts: create the companies they need, then one closed-won deal each. */
export const approve = action({
  args: { subscriptionIds: v.array(v.string()) },
  handler: async (ctx, { subscriptionIds }): Promise<{ booked: number; companiesCreated: number; failed: Array<{ subscriptionId: string; message: string }> }> => {
    const who = await ctx.runQuery(internal.stripeBookings.reviewer, {});
    const wanted = new Set(subscriptionIds);
    const rows: (typeof booking.type)[] = [];
    const failed: Array<{ subscriptionId: string; message: string }> = [];
    const { rows: planned, matchedBy } = await planRows(ctx, who.orgId);
    for (const { stripeSubscriptionId, company, deal, customerDomain } of planned) {
      if (!wanted.has(stripeSubscriptionId)) continue;
      if (!deal.ok) failed.push({ subscriptionId: stripeSubscriptionId, message: deal.reason });
      else if (company.kind === "ambiguous") failed.push({ subscriptionId: stripeSubscriptionId, message: `${company.count} companies are named ${company.name}` });
      else rows.push({
        stripeSubscriptionId, deal: deal.deal, customerDomain,
        company: company.kind === "linked" ? company.companyId : company.kind === "none" ? null
          : { name: company.name, ...(company.domain ? { domain: company.domain } : {}) },
      });
    }
    failed.push(...await ctx.runQuery(internal.stripeBookings.requireBookingWrites, { ...who, rows }));
    const invalid = new Set(failed.map((f) => f.subscriptionId));
    const approved = rows.filter((row) => !invalid.has(row.stripeSubscriptionId));
    const { registered, companiesCreated } = await prepareCompanies(ctx, who, approved);
    const ready = approved.flatMap(({ company, ...reviewed }) => {
      const account = company === null ? null : registered.get(typeof company === "string" ? company : companyKey(company));
      const match = matchedBy.get(reviewed.stripeSubscriptionId) ?? null;
      if (company !== null && (!account || !match || account[match.field] !== match.value)) {
        failed.push({ subscriptionId: reviewed.stripeSubscriptionId, message: "Its company no longer matches the register. Review it again." });
        return [];
      }
      return [{ ...reviewed, companyId: account?.id ?? null, stream: account?.stream ?? null, match }];
    });
    let booked = 0;
    const wakes = bulkWaker(ctx, who.orgId, who.userId);
    try {
      for (let i = 0; i < ready.length; i += BOOK_BATCH) {
        await resubmitUnprocessed(ready.slice(i, i + BOOK_BATCH), async (batch) => {
          try {
            const out = await wakes.write(() => ctx.runMutation(internal.stripeBookings.book, { ...who, hold: true, rows: batch }));
            booked += out.booked;
            failed.push(...out.failed);
            return [];
          } catch (error) {
            if (!(error instanceof ConvexError) || error.data?.kind !== "stripeBookingRejected") throw error;
            const { subscriptionId, message } = error.data;
            const remaining = batch.filter((row) => row.stripeSubscriptionId !== subscriptionId);
            if (remaining.length === batch.length) throw error;
            failed.push({ subscriptionId, message });
            return remaining;
          }
        });
      }
    } finally {
      await wakes.finish();
    }
    return { booked, companiesCreated, failed };
  },
});

async function companyStillMatches(ctx: MutationCtx, orgId: Id<"organizations">, id: string, stream: string | null, match: CompanyMatch | null) {
  if (!match || !id.startsWith("acc_") || await mergedAwayEntity(ctx, orgId, "account", id)) return false;
  const named = await registerStreamOf(ctx, orgId, "account", id);
  const linked = stream ? ctx.db.normalizeId("canonEntities", stream) : null;
  if (stream && (!linked || (named && named !== linked))) return false;
  const streamId = named ?? linked;
  if (match.field === "domain") {
    const holder = await convexLedgerStore(ctx).findEntityByExternalId(orgId, ID.domain, match.value);
    if (holder && holder !== streamId) return false;
  }
  if (!streamId) return true;
  const entity = await ctx.db.get(streamId);
  if (!entity || entity.orgId !== orgId || entity.entityType !== "account" || entity.mergedInto) return false;
  const record = await view(ctx, orgId, streamId, GET_FOLD_CAP, new Map(), true);
  if (!record) return true;
  if (!record.complete || record.lifecycle.status !== "active") return false;
  return !record.meta[match.field]?.factId || matchesValue(match, record.values[match.field]);
}

/** Insert one closed-won deal per contract through the deal save path, and link the contract to it. */
export const book = internalMutation({
  args: {
    hold: v.optional(v.boolean()),
    ...scope,
    rows: v.array(v.object({
      ...subscription, companyId: v.union(v.string(), v.null()), stream: v.union(v.string(), v.null()), match: v.union(companyMatch, v.null()),
    })),
  },
  handler: async (ctx, a) => {
    if (a.hold) holdWakes(ctx);
    const { prepare } = await bookingPlanner(ctx, a);
    const failed: Array<{ subscriptionId: string; message: string }> = [];
    let booked = 0;
    for (const row of a.rows) {
      const contract = await pendingAtWrite(ctx, a.orgId, row);
      if (!contract) continue;
      const result = prepare(row.deal, row.companyId);
      if (!result.ok) {
        failed.push({ subscriptionId: row.stripeSubscriptionId, message: result.error });
        continue;
      }
      if (row.companyId !== null && !await companyStillMatches(ctx, a.orgId, row.companyId, row.stream, row.match)) {
        failed.push({ subscriptionId: row.stripeSubscriptionId, message: "The company changed. Review it again." });
        continue;
      }
      const source = { kind: "csv", ref: `csv:stripe:${row.stripeSubscriptionId}`, actorId: a.userId } as const;
      const res = await insertDeal(ctx, { orgId: a.orgId, repId: a.userId, plan: result.plan, source, values: result.values });
      const problems = res.result.status === "invalid" ? res.result.errors : res.rejected;
      if (problems.length || res.result.status !== "applied") {
        throw new ConvexError({
          kind: "stripeBookingRejected", subscriptionId: row.stripeSubscriptionId,
          message: problems.map((p) => p.message).join("; ") || "The deal could not be saved",
        });
      }
      await ctx.db.patch(res.dealId, result.columns);
      await ctx.db.patch(contract._id, { dealId: res.dealId, dealStreamId: res.entityId, ...(row.companyId ? { companyId: row.companyId } : {}), bookedAt: Date.now() });
      booked += 1;
    }
    return { booked, failed };
  },
});

/**
 * After an import, bring the deals already booked in line with their
 * contracts: the amount (MRR at the start, in cents), MRR, ARR and whether it
 * is a renewal. Written as the import's own source, so a value a person set on
 * the deal keeps winning (lib/canon/personHold.ts).
 */
export const refreshBooked = internalMutation({
  args: scope,
  handler: async (ctx, a) => {
    // Importing is not permission to edit deals: a caller who may not edit them leaves the booked deals as they are.
    const user = await memberInOrg(ctx, a.userId, a.orgId);
    if (!user || !can(user, "integrations.manage") || !can(user, "deals.write")) return { updated: 0 };
    const access = await accessFor(ctx, user);
    if (access.preview || narrowsReads(access) || !may(access, "deal", "edit")) return { updated: 0 };
    let updated = 0;
    for await (const contract of ctx.db.query("revenueContracts").withIndex("by_orgId_and_stripeSubscriptionId", (q) => q.eq("orgId", a.orgId))) {
      if (!contract.dealId) continue;
      const deal = await ctx.db.get(contract.dealId);
      if (!deal || deal.orgId !== a.orgId || deal.archivedAt) continue;
      const planned = bookingDeal(contract);
      if (!planned.ok) continue;
      const want = planned.deal;
      const edits: Record<string, string | number> = {};
      if (want.amountCents !== undefined && deal.amount !== want.amountCents) edits.amount = want.amountCents;
      if (deal.dealType !== want.dealType) edits.dealType = want.dealType;
      const columns = {
        ...(want.mrrCents !== undefined && deal.mrr !== want.mrrCents ? { mrr: want.mrrCents } : {}),
        ...(want.arrCents !== undefined && deal.arr !== want.arrCents ? { arr: want.arrCents } : {}),
      };
      if (!Object.keys(edits).length && !Object.keys(columns).length) continue;
      // A deal this caller may not see, or a field their role locks, stays as it is.
      try {
        requireDealEdit(access, deal, [...Object.keys(edits), ...Object.keys(columns)]);
      } catch {
        continue;
      }
      if (Object.keys(edits).length) {
        await saveDealEdit(ctx, deal, { kind: "csv", ref: `csv:stripe:${contract.stripeSubscriptionId}`, actorId: a.userId }, edits);
      }
      if (Object.keys(columns).length) await ctx.db.patch(deal._id, columns);
      updated += 1;
    }
    return { updated };
  },
});
