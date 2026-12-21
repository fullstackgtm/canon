import { query } from "./_generated/server";
import { can } from "./lib/capabilities";
import { getCurrentUser } from "./lib";
import { EMAIL_LOOKUPS_PER_DAY } from "./lib/providers/registry";
import { lookupAllowance } from "./lib/lookupAllowance";
import { byUsageSpend, utcMonthWindow } from "./lib/usage";
import { TREG_EMAIL_ENDPOINT } from "./lib/emailFinder";
import { paidLookupHits, providerUsage } from "./lib/providerCallUsage";

/** This UTC month's data activity for the caller's workspace. Admins and managers only. */
export const summary = query({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user || !can(user, "usage.view")) return null;
    const orgId = user.orgId as string;
    const now = Date.now();
    const { start, resetsAt } = utcMonthWindow(now);
    const totals = await providerUsage(ctx, orgId, now);
    const day = new Date(now).toISOString().slice(0, 10);
    const today = await ctx.db
      .query("emailLookups")
      .withIndex("by_orgId_and_day", (q) => q.eq("orgId", orgId).eq("day", day))
      .unique();
    // Never expose upstream provider COGS (costMicro / totalMicro) to customer workspaces.
    const categories = [...totals.categories].sort(byUsageSpend).map(({ feature, label, calls: count, hits }) => ({
      feature,
      label,
      calls: count,
      hits,
    }));
    return {
      monthStart: start,
      resetsAt,
      emailLookupsToday: today?.count ?? 0,
      emailLookupsPerDay: EMAIL_LOOKUPS_PER_DAY,
      categories,
      ...(totals.truncated ? { categoriesTruncated: true } : {}),
    };
  },
});

/** What is left of this month's paid email hits, for the cost preview before a bulk reveal. Any member. */
export const emailAllowance = query({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user) return null;
    const now = Date.now();
    const { resetsAt } = utcMonthWindow(now);
    const used = await paidLookupHits(ctx, user.orgId, TREG_EMAIL_ENDPOINT, now);
    const allowance = lookupAllowance(await ctx.db.get(user.orgId)).emailHits;
    return { used, allowance, remaining: Math.max(0, allowance - used), resetsAt };
  },
});
