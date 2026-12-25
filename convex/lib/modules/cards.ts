/** The shipped modules a workspace starts with, as the nav shows them. Every page reads this, so it never loads their manifests or bundles. */
import type { Id } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";
import { MODULE_CARDS } from "../../../modules/examples/_cards.generated.ts";

export type ModuleCard = (typeof MODULE_CARDS)[string];

/** The modules examplesForOrg (shipped.ts) picks, in its order. */
export async function cardsForOrg(ctx: Pick<QueryCtx, "db">, orgId: Id<"organizations">): Promise<ModuleCard[]> {
  const plan = (await ctx.db.get(orgId))?.startingPlan;
  const cards = Object.values(MODULE_CARDS);
  if (!plan) return cards.filter((card) => card.default);
  const ids = new Set(plan.modules.map((m) => m.id));
  return cards.filter((card) => ids.has(card.id));
}
