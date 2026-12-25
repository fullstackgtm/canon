/**
 * Whether the quarter will make it: the caller's won deals and the open ones due in this fiscal quarter, against the
 * target in the year's plan, and the open deals that decide it with what is wrong with each (lib/dealQuarter.ts). Reports,
 * /dashboard/revenue and agents read the same answer. It needs no AI plan and estimates nothing. The Forecast module adds
 * weekly calls on top.
 */
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { action, internalQuery } from "./_generated/server";
import { inBatches } from "./contactHistory";
import { calendarDay, dealFacts, DEALS_AT_ONCE, type ReviewRow } from "./dealReview";
import { canReadDealMoney, hiddenFields, isRestricted, may, ownerScope } from "./lib/access";
import { lowestThrough } from "./lib/collections";
import { needsOf, quarterTotals, type LeftOut, type Needs, type Side } from "./lib/dealQuarter";
import { LIST_LIMIT_MAX, type ListFilter, type ListRequest, type ProjectedThrough } from "./lib/objects/listSpec";
import { dealMoney } from "./lib/pipelines";
import { asListError } from "./objects";
import { callerClient, requireCaller } from "./records";
import { fyStartOf } from "./targets";
import { fiscalMonth, fiscalYearName, lastDay, periodOf } from "../modules/kernel/pacing";
import { savedPlan, targetFor } from "../modules/kernel/targets";
import { currencyCode } from "../modules/kernel/text";

/** Pages of LIST_LIMIT_MAX deals added up. A quarter with more says that its totals leave some out. */
const PAGES = 5;
/** Open deals due that are listed with what is wrong with each: more than one person works in a quarter. */
const LISTED = 120;
const FIELDS = ["isWon", "companyId", "ownerId", "amount", "currency", "stage", "closeDate", "forecastCategory", "probability", "nextStep"];

export type DealQuarter = {
  /** The fiscal quarter `today` is in, "Q4 2026", with its first and last day. `year` is the plan's fiscal year, `quarter` 0 to 3. */
  label: string; start: string; end: string; year: number; yearLabel: string; quarter: number;
  /** Whose deals: the caller's own, everyone's they see, or one member's id. */
  whose: string;
  /** Whether the caller may ask for someone else's. */
  choose: boolean;
  /** Every deal of the workspace, so the target is the whole company's: only there does one number set it. */
  company: boolean;
  /** The caller's role hides the forecast category, so deals set to omit can't be told apart and are counted. */
  omitHidden: boolean;
  /** The currency of every total; null when the caller's role hides amounts, and then deals are only counted. */
  currency: string | null;
  won: Side;
  /** Open deals with a close date in the quarter. */
  open: Side;
  /** Those deals' target for the quarter, and for the year. Null when none is set. */
  target: { quarter: number; year: number } | null;
  needs: Needs | null;
  /** The open deals due, the largest first, each with why it needs a decision. `counts`: it is in the total. */
  rows: Array<ReviewRow & { counts: boolean }>;
  /** Open deals due that `rows` leaves out. */
  more: number;
  /** Deals in none of the totals, by why. */
  leftOut: LeftOut[];
  /** Open deals due after the quarter, and the first of them. */
  later: { count: number; next: { id: string; name: string; closeDate: string } | null };
  /** There are more deals than were added up. */
  partial: boolean;
  /** Whether the caller's role shows what contact and plans rest on. `some`: only the records they see count. */
  activity: "all" | "some" | "none";
  projectedThrough: ProjectedThrough;
};

/** The workspace's currency, fiscal year and saved plan for the fiscal year holding `today`. */
export const workspacePlan = internalQuery({
  args: { orgId: v.id("organizations"), today: v.string() },
  handler: async (ctx, { orgId, today }) => {
    const [org, fyStart] = [await ctx.db.get(orgId), await fyStartOf(ctx, orgId)];
    const plan = await ctx.db.query("targetPlans").withIndex("by_orgId_and_year", (q) => q.eq("orgId", orgId).eq("year", fiscalMonth(today, fyStart).fy)).unique();
    return {
      currency: currencyCode(org?.defaultCurrency), fyStart,
      plan: plan && { year: plan.year, fyStart: plan.fyStart, total: plan.total, repMonths: plan.repMonths, teamMonths: plan.teamMonths },
    };
  },
});

export const outlook = action({
  args: {
    /** The caller's calendar day (YYYY-MM-DD): what the quarter and "passed" count from. */
    today: v.string(),
    /** `mine`, `everyone` or a member's id. Without it, a rep's own, else everyone's. */
    owner: v.optional(v.string()),
  },
  handler: async (ctx, args): Promise<DealQuarter | null> => {
    const today = calendarDay(args.today);
    const caller = await requireCaller(ctx, { read: true });
    const { access } = caller;
    const orgId = caller.orgId as Id<"organizations">;
    const hidden = new Set(hiddenFields(access, "deal"));
    if (!may(access, "deal", "read") || ["isClosed", "isWon", "closeDate"].some((f) => hidden.has(f))) return null;
    const { currency: unit, fyStart, plan } = await ctx.runQuery(internal.dealQuarter.workspacePlan, { orgId, today });
    const currency = canReadDealMoney(access) ? unit : null;
    const quarter = periodOf(today, "quarter", fyStart);
    const end = lastDay(quarter);

    const scope = ownerScope(access, "deal", true);
    const choose = !hidden.has("ownerId") && scope === null;
    const mine = access.role === "rep" || scope?.owners.length === 1;
    const whose = hidden.has("ownerId") ? "everyone" : choose ? args.owner ?? (mine ? "mine" : "everyone") : mine ? "mine" : "everyone";
    const owner = whose === "everyone" ? null : whose === "mine" ? access.userId : whose;

    const client = callerClient(ctx, caller);
    const through: ProjectedThrough[] = [];
    const fields = FIELDS.filter((f) => !hidden.has(f));
    const read = async (requests: ListRequest[]) => {
      const pages = await asListError(() => client.listBatch(orgId, requests.map((r) => ({
        kind: "projection" as const, object: "deal", body: { fields, limit: LIST_LIMIT_MAX, ...r, filter: [...(owner ? [{ field: "ownerId", op: "eq" as const, value: owner }] : []), ...(r.filter ?? [])] },
      }))));
      through.push(...pages.map((p) => p.projectedThrough));
      return pages;
    };
    const isOpen: ListFilter = { field: "isClosed", op: "eq", value: false };
    const due: ListFilter[] = [{ field: "closeDate", op: "gte", value: quarter.start }, { field: "closeDate", op: "lte", value: end }];
    const sides: ListRequest[] = [
      { filter: [{ field: "isWon", op: "eq", value: true }, ...due] },
      { filter: [isOpen, ...due], sort: currency ? { field: "amount", dir: "desc" } : { field: "closeDate", dir: "asc" } },
    ];
    const [won, open, earlier, undated, later] = await read([...sides,
      { filter: [isOpen, { field: "closeDate", op: "lt", value: quarter.start }], sort: { field: "closeDate", dir: "desc" } },
      { filter: [isOpen, { field: "closeDate", op: "empty" }] },
      { filter: [isOpen, { field: "closeDate", op: "gt", value: end }], sort: { field: "closeDate", dir: "asc" }, limit: 1 },
    ]);
    const found = [won, open].map((page) => ({ rows: [...page.rows], cursor: page.nextCursor }));
    for (let page = 1; page < PAGES && found.some((f) => f.cursor); page++) {
      const rest = found.flatMap((f, i) => (f.cursor ? [{ f, request: { ...sides[i], cursor: f.cursor } }] : []));
      for (const [i, next] of (await read(rest.map((r) => r.request))).entries()) {
        rest[i].f.rows.push(...next.rows);
        rest[i].f.cursor = next.nextCursor;
      }
    }

    const totals = quarterTotals([...found[0].rows, ...found[1].rows, ...earlier.rows, ...undated.rows], quarter.start, currency,
      { earlier: earlier.total - earlier.rows.length, "no-date": undated.total - undated.rows.length });
    const facts = dealFacts(ctx, caller, client, today, await ctx.runQuery(internal.hygiene.modelFor, { orgId }), through);
    const listed = totals.due.slice(0, LISTED);
    const rows: ReviewRow[] = [];
    for (const batch of inBatches(listed, DEALS_AT_ONCE)) rows.push(...await facts.read(batch));

    // The target of the owners looked at: a member who sees only some of them is measured against theirs alone.
    const reps = owner ? [owner] : scope ? scope.owners : null;
    const months = plan && savedPlan(plan);
    const cut = reps ? { reps } : {};
    const target = months && currency ? targetFor(months, quarter, cut) : null;
    const next = later.rows[0];
    return {
      label: quarter.label, start: quarter.start, end, year: fiscalMonth(today, fyStart).fy, yearLabel: fiscalYearName(fiscalMonth(today, fyStart).fy, fyStart), quarter: Math.floor(fiscalMonth(today, fyStart).m / 3),
      whose, choose, company: !owner && scope === null, omitHidden: hidden.has("forecastCategory"), currency, won: totals.won, open: totals.open,
      target: target ? { quarter: target, year: targetFor(months!, periodOf(today, "year", fyStart), cut) ?? target } : null,
      needs: target ? needsOf(target, totals.won.amount ?? 0, totals.due.filter(totals.counts).map((d) => dealMoney(d.values)?.cents ?? 0)) : null,
      rows: rows.map((r, i) => ({ ...r, counts: totals.counts(listed[i]) })), more: totals.due.length - rows.length,
      leftOut: totals.leftOut,
      later: { count: later.total, next: next ? { id: next.id, name: next.title, closeDate: String(next.values.closeDate) } : null },
      partial: found.some((f) => f.cursor !== null),
      activity: !facts.readable ? "none" : isRestricted(access) ? "some" : "all",
      projectedThrough: lowestThrough(through),
    };
  },
});
