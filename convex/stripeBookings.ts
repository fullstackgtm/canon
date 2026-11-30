/**
 * Booking Stripe contracts as Canon deals, after review
 * (docs/revenue-contracts.md). The Stripe import mirrors one contract per
 * subscription; this file proposes, for each real one not booked yet, its
 * company (matched in the register by billing domain, then exact name, else
 * created) and ONE closed-won deal: close date = subscription start, amount =
 * MRR. A person approves the rows on the Stripe import page; the contract then
 * keeps its deal, so re-importing or new invoices never book again.
 */
import { ConvexError, v } from "convex/values";
import { action, internalMutation, internalQuery, type ActionCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { can, refusal } from "./lib/capabilities";
import { getCurrentUser } from "./lib";
import { clientFor } from "./records";
import { accessFor } from "./permissions";
import { may } from "./lib/access";
import { insertDeal, requireDealEdit, saveDealEdit } from "./deals";
import { orgPipelines } from "./pipelines";
import { planDealCreate } from "./lib/pipelines";
import { lookupCompanies, settle } from "./csvImports";
import { matchCompanies, type RegisterCompany } from "./lib/objects/csvImport";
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
    return { orgId: user.orgId, userId: user._id };
  },
});

/** Refuse unless the caller may create deals (and companies, when the booking needs new ones), as deals.create checks. */
export const requireBookingWrites = internalQuery({
  args: { userId: v.id("users"), createsCompanies: v.boolean() },
  handler: async (ctx, a) => {
    const user = await ctx.db.get(a.userId);
    if (!user) throw new ConvexError("User not found");
    if (!can(user, "deals.write")) throw new ConvexError(refusal("deals.write"));
    const access = await accessFor(ctx, user);
    if (access.preview) throw new ConvexError(`You are viewing as ${access.preview.asName}: changes are off until you exit the preview`);
    if (!may(access, "deal", "create")) throw new ConvexError("Your role cannot create deal records");
    if (a.createsCompanies && !may(access, "account", "create")) throw new ConvexError("Your role cannot create company records");
    return null;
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

async function planRows(ctx: ActionCtx, orgId: Id<"organizations">): Promise<BookingRow[]> {
  const contracts = await ctx.runQuery(internal.stripeBookings.pendingContracts, { orgId });
  const companies = contracts.map((c) => bookingCompany(c));
  // By domain first, then by the customer name, so a company named in Stripe but without a domain still matches.
  const cells = [...new Set(companies.flatMap((c) => (c ? [cellOf(c), c.name] : [])))];
  const found: RegisterCompany[] = cells.length ? await lookupCompanies(clientFor(ctx), orgId, cells) : [];
  const matches = matchCompanies(cells, found, true);
  const nameOf = new Map(found.map((c) => [c.id, c.name]));
  return contracts.map((c, i): BookingRow => {
    const want = companies[i];
    let company: CompanyPlan = { kind: "none" };
    if (want) {
      const byCell = matches.get(cellOf(want));
      const byName = matches.get(want.name);
      const linked = byCell?.kind === "linked" ? byCell : byName?.kind === "linked" ? byName : undefined;
      if (linked) company = { kind: "linked", companyId: linked.companyId, name: nameOf.get(linked.companyId) ?? want.name };
      else if (byName?.kind === "ambiguous" && !want.domain) company = { kind: "ambiguous", name: want.name, count: byName.count };
      else company = { kind: "create", name: want.name, ...(want.domain ? { domain: want.domain } : {}) };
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
}

/** What approving would book: the contracts not booked yet, each with its company and deal. Writes nothing. */
export const preview = action({
  args: {},
  handler: async (ctx): Promise<BookingRow[]> => {
    const who = await ctx.runQuery(internal.stripeBookings.reviewer, {});
    await ctx.runQuery(internal.permissions.requireUnrestrictedPrincipal, { orgId: who.orgId, userId: who.userId, what: "booking Stripe contracts" });
    return planRows(ctx, who.orgId);
  },
});

/** Book the approved contracts: create the companies they need, then one closed-won deal each. */
export const approve = action({
  args: { subscriptionIds: v.array(v.string()) },
  handler: async (ctx, { subscriptionIds }): Promise<{ booked: number; companiesCreated: number; failed: Array<{ subscriptionId: string; message: string }> }> => {
    const who = await ctx.runQuery(internal.stripeBookings.reviewer, {});
    await ctx.runQuery(internal.permissions.requireUnrestrictedPrincipal, { orgId: who.orgId, userId: who.userId, what: "booking Stripe contracts" });
    const wanted = new Set(subscriptionIds);
    const rows = (await planRows(ctx, who.orgId)).filter((r) => wanted.has(r.stripeSubscriptionId));
    const failed: Array<{ subscriptionId: string; message: string }> = [];
    const bookable = rows.filter((r) => {
      if (!r.deal.ok) failed.push({ subscriptionId: r.stripeSubscriptionId, message: r.deal.reason });
      else if (r.company.kind === "ambiguous") failed.push({ subscriptionId: r.stripeSubscriptionId, message: `${r.company.count} companies are named ${r.company.name}` });
      return r.deal.ok && r.company.kind !== "ambiguous";
    });

    // Companies first, through the ledger as a CSV import's are, then read back from the register.
    const toCreate = new Map<string, { name: string; domain?: string }>();
    for (const r of bookable) if (r.company.kind === "create") toCreate.set(cellOf(r.company), r.company);
    await ctx.runQuery(internal.stripeBookings.requireBookingWrites, { userId: who.userId, createsCompanies: toCreate.size > 0 });
    const created = new Map<string, string>();
    if (toCreate.size) {
      const importId = `stripe-${Date.now()}`;
      const writes = [...toCreate.values()].map((c, row) => ({
        kind: "create" as const, row, key: c.domain ?? null, values: (c.domain ? { name: c.name, domain: c.domain } : { name: c.name }) as Record<string, string>,
      }));
      for (let i = 0; i < writes.length; i += BOOK_BATCH) {
        const batch = writes.slice(i, i + BOOK_BATCH);
        await ctx.runMutation(internal.csvImports.writeBatch, { orgId: who.orgId, userId: who.userId, object: "account", importId, rows: batch });
      }
      const client = clientFor(ctx);
      await settle(ctx, client, who.orgId);
      const cells = [...toCreate.keys()];
      const found = matchCompanies(cells, await lookupCompanies(client, who.orgId, cells), false);
      for (const cell of cells) {
        const m = found.get(cell);
        if (m?.kind === "linked") created.set(cell, m.companyId);
      }
    }

    let booked = 0;
    const ready = bookable.flatMap((r) => {
      const companyId = r.company.kind === "linked" ? r.company.companyId : r.company.kind === "create" ? created.get(cellOf(r.company)) : null;
      if (companyId === undefined) {
        failed.push({ subscriptionId: r.stripeSubscriptionId, message: "Its new company did not reach the register; try again" });
        return [];
      }
      return [{ stripeSubscriptionId: r.stripeSubscriptionId, companyId, deal: (r.deal as { ok: true; deal: BookingDeal }).deal }];
    });
    for (let i = 0; i < ready.length; i += BOOK_BATCH) {
      const out = await ctx.runMutation(internal.stripeBookings.book, { orgId: who.orgId, userId: who.userId, rows: ready.slice(i, i + BOOK_BATCH) });
      booked += out.booked;
      failed.push(...out.failed);
    }
    return { booked, companiesCreated: created.size, failed };
  },
});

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

/** Insert one closed-won deal per contract through the deal save path, and link the contract to it. */
export const book = internalMutation({
  args: {
    orgId: v.id("organizations"),
    userId: v.id("users"),
    rows: v.array(v.object({ stripeSubscriptionId: v.string(), companyId: v.union(v.string(), v.null()), deal: bookingDealArg })),
  },
  handler: async (ctx, a) => {
    const pipelines = await orgPipelines(ctx, a.orgId);
    const won = pipelines.flatMap((p) => p.stages).find((s) => s.active && s.forecastCategory === "closed_won");
    const failed: Array<{ subscriptionId: string; message: string }> = [];
    let booked = 0;
    for (const row of a.rows) {
      const contract = await ctx.db
        .query("revenueContracts")
        .withIndex("by_orgId_and_stripeSubscriptionId", (q) => q.eq("orgId", a.orgId).eq("stripeSubscriptionId", row.stripeSubscriptionId))
        .unique();
      // Booked already (another approval won the race): never a second deal.
      if (!contract || contract.dealId) continue;
      if (!won) {
        failed.push({ subscriptionId: row.stripeSubscriptionId, message: "No pipeline has an active closed-won stage" });
        continue;
      }
      const plan = planDealCreate(pipelines, {
        name: row.deal.name, closeDate: row.deal.closeDate, stage: won.value, currency: row.deal.currency,
        dealType: row.deal.dealType, revenueType: "recurring",
        ...(row.deal.amountCents !== undefined ? { amount: row.deal.amountCents } : {}),
      });
      if (!plan.ok) {
        failed.push({ subscriptionId: row.stripeSubscriptionId, message: plan.error });
        continue;
      }
      const source = { kind: "csv", ref: `csv:stripe:${row.stripeSubscriptionId}`, actorId: a.userId } as const;
      const res = await insertDeal(ctx, {
        orgId: a.orgId, repId: a.userId, plan, source,
        values: { ...plan.deal, ...(row.companyId ? { companyId: row.companyId } : {}), ownerId: a.userId },
      });
      const problems = res.result.status === "invalid" ? res.result.errors : res.rejected;
      if (problems.length) {
        failed.push({ subscriptionId: row.stripeSubscriptionId, message: problems.map((p) => p.message).join("; ") });
        continue;
      }
      await ctx.db.patch(res.dealId, {
        ...(row.deal.mrrCents !== undefined ? { mrr: row.deal.mrrCents } : {}),
        ...(row.deal.arrCents !== undefined ? { arr: row.deal.arrCents } : {}),
        ...(row.deal.contractLengthMonths !== undefined ? { contractLengthMonths: row.deal.contractLengthMonths } : {}),
      });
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
  args: { orgId: v.id("organizations"), userId: v.id("users") },
  handler: async (ctx, a) => {
    // Importing is not permission to edit deals: a caller who may not edit them leaves the booked deals as they are.
    const user = await ctx.db.get(a.userId);
    if (!user || user.orgId !== a.orgId || !can(user, "deals.write")) return { updated: 0 };
    const access = await accessFor(ctx, user);
    if (access.preview || !may(access, "deal", "edit")) return { updated: 0 };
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
