import type { Doc } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { readBudget } from "./boundedRead";
import { TREG_EMAIL_ENDPOINT } from "./emailFinder";
import { TREG_PHONE_ENDPOINT } from "./phoneFinder";
import { PAID_EMAIL_HITS_PER_MONTH, PAID_PHONE_HITS_PER_MONTH, PHONE_LOOKUPS_PER_DAY } from "./providers/registry";
import { addUsageCategory, isPaidEmailHit, isPaidPhoneHit, utcMonthWindow } from "./usage";

type Call = Omit<Doc<"providerCalls">, "_id" | "_creationTime">;
type Totals = Pick<Doc<"providerCallMonthlyUsage">, "categories" | "paidEmailHits" | "paidPhoneHits" | "truncated">;
const MAX_FEATURES = 128;

const monthlyRow = (ctx: QueryCtx, orgId: string, monthStart: number) => ctx.db.query("providerCallMonthlyUsage")
  .withIndex("by_orgId_monthStart", (q) => q.eq("orgId", orgId).eq("monthStart", monthStart)).unique();

function addCall(totals: Totals, call: Call) {
  if (isPaidEmailHit(call)) totals.paidEmailHits++;
  if (isPaidPhoneHit(call)) totals.paidPhoneHits++;
  // The feature comes from internal meter call sites. Still bound the counter document if a caller introduces dynamic labels.
  if (call.feature.length <= 128 && (totals.categories.length < MAX_FEATURES || totals.categories.some((c) => c.feature === call.feature))) {
    addUsageCategory(totals.categories, call);
  } else totals.truncated = true;
}

async function legacyUsage(ctx: QueryCtx, orgId: string, month: ReturnType<typeof utcMonthWindow>): Promise<Totals> {
  const totals: Totals = { categories: [], paidEmailHits: 0, paidPhoneHits: 0, truncated: false };
  const withinBudget = readBudget(1000, 4 * 1024 * 1024);
  for await (const call of ctx.db.query("providerCalls").withIndex("by_orgId_and_at", (q) =>
    q.eq("orgId", orgId).gte("at", month.start).lt("at", month.resetsAt))) {
    if (!withinBudget(call)) {
      totals.truncated = true;
      break;
    }
    addCall(totals, call);
  }
  return totals;
}

export async function providerUsage(ctx: QueryCtx, orgId: string, now: number): Promise<Totals> {
  const month = utcMonthWindow(now);
  return await monthlyRow(ctx, orgId, month.start) ?? legacyUsage(ctx, orgId, month);
}

/** Seed from pre-counter receipts before inserting the first new receipt. Both writes commit together. */
export async function insertProviderCall(ctx: MutationCtx, call: Call) {
  const month = utcMonthWindow(call.at);
  const row = await monthlyRow(ctx, call.orgId, month.start);
  const { categories, paidEmailHits, paidPhoneHits, truncated } = row ?? await legacyUsage(ctx, call.orgId, month);
  const totals = { categories, paidEmailHits, paidPhoneHits, truncated };
  addCall(totals, call);
  if (row) await ctx.db.patch(row._id, totals);
  else await ctx.db.insert("providerCallMonthlyUsage", { orgId: call.orgId, monthStart: month.start, ...totals });
  return ctx.db.insert("providerCalls", call);
}

async function boundedEndpointCalls(ctx: QueryCtx, orgId: string, endpoint: string, outcome: Call["outcome"], start: number, end: number, cap: number) {
  const withinBudget = readBudget(cap, 2 * 1024 * 1024);
  let count = 0;
  for await (const call of ctx.db.query("providerCalls").withIndex("by_orgId_endpoint_outcome_at", (q) =>
    q.eq("orgId", orgId).eq("endpoint", endpoint).eq("outcome", outcome).gte("at", start).lt("at", end))) {
    if (!withinBudget(call)) return cap;
    if (++count === cap) break;
  }
  return count;
}

/** Legacy months use a targeted read, saturated at the quota, so partially counted history cannot grant more spend. */
export async function paidLookupHits(ctx: QueryCtx, orgId: string, endpoint: typeof TREG_EMAIL_ENDPOINT | typeof TREG_PHONE_ENDPOINT, now: number) {
  const month = utcMonthWindow(now);
  const row = await monthlyRow(ctx, orgId, month.start);
  const email = endpoint === TREG_EMAIL_ENDPOINT;
  if (row && !row.truncated) return email ? row.paidEmailHits : row.paidPhoneHits;
  return boundedEndpointCalls(ctx, orgId, endpoint, "hit", month.start, month.resetsAt,
    email ? PAID_EMAIL_HITS_PER_MONTH : PAID_PHONE_HITS_PER_MONTH);
}

export async function phoneCallsToday(ctx: QueryCtx, orgId: string, now: number) {
  const day = 86_400_000;
  const start = Math.floor(now / day) * day;
  const counts = await Promise.all((["hit", "miss"] as const).map((outcome) =>
    boundedEndpointCalls(ctx, orgId, TREG_PHONE_ENDPOINT, outcome, start, start + day, PHONE_LOOKUPS_PER_DAY)));
  return counts[0] + counts[1];
}
