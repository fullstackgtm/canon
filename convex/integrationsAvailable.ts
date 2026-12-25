import { v } from "convex/values";
import { query } from "./_generated/server";
import { INTEGRATIONS_AVAILABLE, integrationsAvailable, isSelfHost } from "./lib/integrationsAvailable.ts";
import { getCurrentUser } from "./lib";
import { tregSet } from "./lib/providers/key";

export const status = query({
  args: {},
  returns: v.object(Object.fromEntries(Object.keys(INTEGRATIONS_AVAILABLE).map((key) => [key, v.boolean()]))),
  handler: async (ctx) => {
    const available = integrationsAvailable();
    // A workspace on its own install may have saved its own data key (lib/providers/key.ts).
    if (!available.treg && isSelfHost()) {
      const user = await getCurrentUser(ctx);
      available.treg = Boolean(user && await tregSet(ctx, user.orgId));
    }
    return available;
  },
});
