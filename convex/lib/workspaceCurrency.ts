import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { currencyCode } from "../../modules/kernel/text";

/** The workspace's currency: what a new deal is in when nothing that made it names one. */
export async function workspaceCurrency(ctx: Pick<QueryCtx, "db">, orgId: Id<"organizations">): Promise<string> {
  return currencyCode((await ctx.db.get(orgId))?.defaultCurrency);
}

/**
 * The open pipeline the last CRM sync added up, or null when there is none in the workspace's currency of today. A sync
 * from before Canon kept its currency reads as the workspace's, as it did then, until the next one counts again.
 */
export function syncedPipeline(org: Doc<"organizations"> | null): number | null {
  const counts = org?.crmCounts;
  return counts && (counts.currency ?? currencyCode(org.defaultCurrency)) === currencyCode(org.defaultCurrency) ? counts.openPipeline : null;
}
