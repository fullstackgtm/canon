import { fnv1a32 } from "../engine/src/portable/hash.ts";
import { internalAction } from "./_generated/server";

import { internal } from "./_generated/api";

// Page size for the cross-tenant due-scan. Each page is its own query call,
// so reads per query ≈ SYNC_SCAN_PAGE « the 4096-read cap, no matter how many
// tenants exist.
const SYNC_SCAN_PAGE = 200;

export const runScheduledSyncs = internalAction({
  args: {},
  handler: async (ctx): Promise<{ synced: number }> => {
    type DuePage = {
      due: Array<{
        orgId: any;
        provider: "hubspot" | "salesforce" | "gong" | "chorus" | "fathom" | "avoma" | "granola";
      }>;
      stranded: Array<{ integrationId: any; tokenExpiresAt?: number }>;
      continueCursor: string;
      isDone: boolean;
    };

    let synced = 0;
    let cursor: string | null = null;
    // Cursor-paginate the integrations table; each iteration is an
    // independent query transaction with its own read budget.
    for (;;) {
      const page: DuePage = await ctx.runQuery(
        internal.integrations.listDueForScheduledSync,
        { now: Date.now(), cursor, numItems: SYNC_SCAN_PAGE },
      );

      for (const connection of page.stranded) await ctx.runMutation(internal.connectionStops.crmStopped, connection);

      // Each sync is its own scheduled action: one org's slow or failing sync
      // neither eats this cron's time limit nor stops the orgs after it.
      for (const integration of page.due) {
        const delay = fnv1a32(integration.orgId) % 120_000;
        if (integration.provider === "hubspot") {
          await ctx.scheduler.runAfter(delay, internal.hubspotActions.syncAllInternal, {
            orgId: integration.orgId,
            trigger: "scheduled",
          });
        } else if (integration.provider === "salesforce") {
          await ctx.scheduler.runAfter(delay, internal.salesforceActions.syncAllInternal, {
            orgId: integration.orgId,
            trigger: "scheduled",
          });
        } else {
          await ctx.scheduler.runAfter(delay, internal.callProviderActions.syncProviderInternal, {
            orgId: integration.orgId,
            provider: integration.provider,
            trigger: "scheduled",
          });
        }
        synced += 1;
      }

      if (page.isDone) break;
      cursor = page.continueCursor;
    }

    return { synced };
  },
});
