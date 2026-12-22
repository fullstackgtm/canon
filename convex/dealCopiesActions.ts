"use node";

import { v } from "convex/values";
import { internalAction } from "./_generated/server";
import { internal } from "./_generated/api";
import { importClient } from "./hubspotImportActions";
import { writeInBatches } from "./lib/batchWrites";
import { bulkWaker } from "./lib/heldWakes";

/** The HubSpot deal property that holds the Salesforce opportunity's id. */
const OPPORTUNITY_ID = "hs_salesforceopportunityid";
/** Deals archived per transaction: each is a ledger write, after reading what is linked to it. */
const BATCH = 10;
/** How long one run goes on before it hands its place to the next, well inside the action limit. */
const RUN_MS = 4 * 60 * 1000;

/** After a sync of either CRM: archive the HubSpot copies of Salesforce deals (dealCopies.ts). The opportunity ids are read from HubSpot each time, as it can tie a deal to another one. */
export const archiveCopies = internalAction({
  args: { orgId: v.id("organizations"), cursor: v.optional(v.string()), changed: v.optional(v.boolean()) },
  handler: async (ctx, { orgId, cursor, changed }): Promise<null> => {
    const until = Date.now() + RUN_MS;
    const wakes = bulkWaker(ctx, orgId);
    let at: string | null = cursor ?? null;
    let archived = 0;
    let tied = 0;
    let connectedAt: number | undefined;
    let client: Awaited<ReturnType<typeof importClient>>["client"] | undefined;
    try {
      do {
        const page: { connectedAt: number; deals: string[]; cursor: string | null } | null =
          await ctx.runQuery(internal.dealCopies.candidates, { orgId, cursor: at });
        // After a reconnect the client may read another portal; the new connection's own sync starts over.
        if (!page || page.connectedAt !== (connectedAt ??= page.connectedAt)) { at = null; break; }
        if (page.deals.length) client ??= (await importClient(ctx, orgId)).client;
        const named = page.deals.length ? await client!.propertyOf("deals", page.deals, OPPORTUNITY_ID) : new Map<string, string>();
        tied += named.size;
        const deals = [...named].map(([crmId, salesforceId]) => ({ crmId, salesforceId }));
        await writeInBatches(deals, {
          size: BATCH,
          submit: async (batch) => { archived += await wakes.write(() => ctx.runMutation(internal.dealCopies.archive, { orgId, connectedAt: page.connectedAt, deals: batch })); },
        });
        at = page.cursor;
      } while (at && Date.now() < until);
    } finally {
      await wakes.finish();
    }
    console.log(`deal copies: HubSpot ties ${tied} live deals to a Salesforce opportunity; archived ${archived} as copies`);
    if (at) await ctx.scheduler.runAfter(0, internal.dealCopiesActions.archiveCopies, { orgId, cursor: at, changed: changed || archived > 0 });
    else if (changed || archived) await ctx.scheduler.runAfter(0, internal.healthSnapshots.captureForOrg, { orgId });
    return null;
  },
});
