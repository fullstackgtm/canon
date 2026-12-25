/**
 * The modules Canon ships, whole, and which of them a workspace starts with. Each call parses every manifest
 * (megabytes): a read that needs only titles and nav takes cardsForOrg (cards.ts).
 */
import type { Id } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";
import { MODULE_EXAMPLES } from "../../../modules/examples/_examples.generated.ts";
import type { ModuleManifest } from "../../../modules/kernel/manifest.ts";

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

export { neverHad } from "./packages";
