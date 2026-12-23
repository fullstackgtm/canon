import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";

type OrgId = Id<"organizations">;
export type MergeState = Doc<"automaticMergeSettings">["state"];

function row(ctx: QueryCtx, orgId: OrgId) {
  return ctx.db.query("automaticMergeSettings").withIndex("by_orgId", q => q.eq("orgId", orgId)).unique();
}

export async function mergeState(ctx: QueryCtx, orgId: OrgId): Promise<MergeState> {
  return (await row(ctx, orgId))?.state ?? { enabled: true, ready: false };
}

export async function saveMergeState(ctx: MutationCtx, orgId: OrgId, state: MergeState) {
  const existing = await row(ctx, orgId);
  if (existing) await ctx.db.patch(existing._id, { state });
  else await ctx.db.insert("automaticMergeSettings", { orgId, state });
}
