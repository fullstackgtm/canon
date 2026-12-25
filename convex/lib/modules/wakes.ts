/**
 * What the one-minute sweep (convex/moduleJobs.ts) needs of each installed module, in a small row of its own
 * (moduleWakes). The sweep read every package whole, manifest included (up to half a megabyte), to learn that a module
 * had nothing due: a quarter of dev's database reads (Dec 2026).
 *
 * - A row's `plan` comes from its package alone, so it holds until the package changes. Every such change goes through
 *   activityCapture.ts (tests/moduleSurfaces.test.ts), which drops the plan in the same transaction (dropWakePlan); the
 *   next sweep reads the package once and plans again.
 * - Whether the module is on, and what is due, are never kept here: the sweep reads those each time.
 */
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";

/**
 * Raise this when Canon plans a manifest differently, starts its cursors differently, or comes back after a release
 * that did not drop plans (a revert of this file): the next sweep then walks every package and plans it again.
 */
export const WAKE_VERSION = 1;
export type WakePlan = Omit<NonNullable<Doc<"moduleWakes">["plan"]>, "version">;

/** The package is new or changed: the next sweep reads it again. Its row is added when it has none. */
export async function dropWakePlan(ctx: MutationCtx, pkg: Pick<Doc<"modulePackages">, "_id" | "orgId" | "moduleId">): Promise<Id<"moduleWakes">> {
  const row = await ctx.db.query("moduleWakes").withIndex("by_packageId", (q) => q.eq("packageId", pkg._id)).unique();
  if (!row) return ctx.db.insert("moduleWakes", { orgId: pkg.orgId, moduleId: pkg.moduleId, packageId: pkg._id });
  if (row.plan) await ctx.db.patch(row._id, { plan: undefined });
  return row._id;
}

/** The row's plan, or null when its package has to be read. */
export const wakePlanOf = (row: Doc<"moduleWakes">): WakePlan | null => (row.plan?.version === WAKE_VERSION ? row.plan : null);

export async function keepWakePlan(ctx: MutationCtx, row: Doc<"moduleWakes">, plan: WakePlan) {
  await ctx.db.patch(row._id, { plan: { version: WAKE_VERSION, ...plan } });
}

/** Whether the last whole walk over the packages (moduleJobs.walkWakes) is older than `since`, or this version made none. */
export async function walkDue(ctx: MutationCtx, since: number): Promise<boolean> {
  const row = await ctx.db.query("moduleWakeWalks").first();
  return row?.version !== WAKE_VERSION || row.at <= since;
}

export async function walked(ctx: MutationCtx, at: number) {
  const row = await ctx.db.query("moduleWakeWalks").first();
  if (row) await ctx.db.patch(row._id, { version: WAKE_VERSION, at });
  else await ctx.db.insert("moduleWakeWalks", { version: WAKE_VERSION, at });
}
