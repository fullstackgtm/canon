import { ConvexError } from "convex/values";
import type { Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";

export function healthCheck(ctx: QueryCtx, orgId: Id<"organizations">) {
  return ctx.db.query("healthChecks").withIndex("by_orgId", q => q.eq("orgId", orgId)).unique();
}

// The row ID is the lease. Replacing it invalidates every outstanding batch,
// even if a new check starts in the same millisecond.
export async function requireCheck(ctx: QueryCtx, args: { orgId: Id<"organizations">; checkId: Id<"healthChecks"> }) {
  const check = await ctx.db.get(args.checkId);
  if (!check || check.orgId !== args.orgId || check.startedAt === undefined) throw new ConvexError("This check has ended.");
  return { ...check, startedAt: check.startedAt };
}

export async function clearHealthCheck(ctx: MutationCtx, orgId: Id<"organizations">) {
  const check = await healthCheck(ctx, orgId);
  if (!check) return;
  if (check.job && (await ctx.db.system.get(check.job))?.state.kind === "pending") await ctx.scheduler.cancel(check.job);
  await ctx.db.delete(check._id);
}
