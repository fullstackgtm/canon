/**
 * What becomes of a call, note or meeting a person logs in Canon while a CRM is connected: it stays in Canon.
 * Kept light: every log form asks this as it opens.
 */
import { v } from "convex/values";
import { query } from "./_generated/server";
import { getCurrentUser } from "./lib";
import { crmConnection, crmProvider } from "./lib/crmHistory";

/** The connected CRMs, none of which gets what is logged here. */
export const keptFrom = query({
  args: {},
  returns: v.array(crmProvider),
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user) return [];
    const found = await Promise.all((["hubspot", "salesforce"] as const).map(async (provider) => ((await crmConnection(ctx, user.orgId, provider))?.isActive ? [provider] : [])));
    return found.flat();
  },
});
