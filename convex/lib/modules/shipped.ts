/** The modules Canon ships, and which of them a workspace starts with. Read by the nav, so it loads no installer. */
import type { Id } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";
import { MODULE_EXAMPLES } from "../../../modules/examples/_examples.generated.ts";
import type { ModuleManifest } from "../../../modules/kernel/manifest.ts";
import { enablementRow, packageRow } from "./packages";

export const canonExamples = () => Object.entries(MODULE_EXAMPLES).map(([slug, ex]) => ({
  slug, sha: ex.sha, text: ex.manifest, manifest: JSON.parse(ex.manifest) as ModuleManifest, bundle: ex.bundle,
}));

export type Example = ReturnType<typeof canonExamples>[number];

/** The default modules Canon ships, by slug. */
export const defaultExamples = (): Example[] => canonExamples().filter((ex) => ex.manifest.default);

/** Initial selection also gates delayed installs and pending navigation. */
export async function examplesForOrg(ctx: Pick<QueryCtx, "db">, orgId: Id<"organizations">): Promise<Example[]> {
  const org = await ctx.db.get(orgId);
  const plan = org?.startingPlan;
  if (!plan) return defaultExamples();
  const ids = new Set(plan.modules.map((m) => m.id));
  return canonExamples().filter((ex) => ids.has(ex.manifest.id));
}

/** Whether the workspace has never had the module: no package row and no on or off row. */
export async function neverHad(ctx: Pick<QueryCtx, "db">, orgId: Id<"organizations">, moduleId: string): Promise<boolean> {
  return !(await packageRow(ctx, orgId, moduleId)) && !(await enablementRow(ctx, orgId, moduleId));
}
