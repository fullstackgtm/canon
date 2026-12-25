import type { Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { currencyCode } from "../../modules/kernel/text";

/** The workspace's currency: what a new deal is in when nothing that made it names one. */
export async function workspaceCurrency(ctx: Pick<QueryCtx, "db">, orgId: Id<"organizations">): Promise<string> {
  return currencyCode((await ctx.db.get(orgId))?.defaultCurrency);
}
