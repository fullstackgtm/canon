/** The shipped modules a workspace starts with, as the nav shows them. Every page reads this, so it never loads their manifests or bundles. */
import type { Doc, Id } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";
import { MODULE_CARDS } from "../../../modules/examples/_cards.generated.ts";
import { compareVersions } from "../../../modules/kernel/upgrade.ts";

export type ModuleCard = (typeof MODULE_CARDS)[string];

/** The modules examplesForOrg (shipped.ts) picks, in its order. */
export async function cardsForOrg(ctx: Pick<QueryCtx, "db">, orgId: Id<"organizations">): Promise<ModuleCard[]> {
  const plan = (await ctx.db.get(orgId))?.startingPlan;
  const cards = Object.values(MODULE_CARDS);
  if (!plan) return cards.filter((card) => card.default);
  const ids = new Set(plan.modules.map((m) => m.id));
  return cards.filter((card) => ids.has(card.id));
}

/**
 * The newer version Canon ships of a module it installed here, with what each version since brought, oldest first; null
 * when there is none or it is on its way in. A rebuild of the same version isn't news: only Customization offers it.
 */
export function updateOf(pkg: Pick<Doc<"modulePackages">, "source" | "version" | "pending">) {
  const slug = pkg.source.kind === "canon" ? pkg.source.id : null;
  const card = slug === null ? undefined : MODULE_CARDS[slug];
  if (!card || compareVersions(card.version, pkg.version) <= 0 || (pkg.pending && !pkg.pending.error)) return null;
  return { version: card.version, source: `canon:${slug}`, news: newsSince(slug!, pkg.version) };
}

/** What each version of a shipped module after `version` brought, oldest first: a fix to something new follows it. */
export const newsSince = (slug: string, version: string): string[] => Object.entries(MODULE_CARDS[slug]?.news ?? {})
  .filter(([v]) => compareVersions(v, version) > 0).sort(([a], [b]) => compareVersions(a, b)).map(([, text]) => text);
