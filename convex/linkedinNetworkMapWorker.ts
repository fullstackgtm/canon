import { v } from "convex/values";
import { internalAction } from "./_generated/server";
import { internal } from "./_generated/api";
import { linkedinClientOrThrow, localRelationsClient } from "./lib/providers/linkedin";
import { fetchNetworkHistory } from "./lib/providers/networkHistory";
import type { FunctionReturnType } from "convex/server";

export const step = internalAction({ args: { id: v.id("linkedinNetworkMaps") }, handler: async (ctx, { id }): Promise<void> => {
  const work: FunctionReturnType<typeof internal.linkedinNetworkMap.claim> = await ctx.runMutation(internal.linkedinNetworkMap.claim, { id });
  if (!work) return;
  let costMicro = 0;
  try {
    if (work.kind === "relations") {
      const client = process.env.CANONCRM_LOCAL_STACK === "true" ? localRelationsClient() : linkedinClientOrThrow("linkedin.read").client;
      const page = await client.relations(work.account.unipileAccountId, work.job.cursor);
      if (page.cursor && page.cursor === work.job.cursor) throw new Error("Relations cursor did not advance");
      await ctx.runMutation(internal.linkedinNetworkMap.page, { id, lease: work.lease, ...(page.cursor ? { cursor: page.cursor } : {}), items: page.items.flatMap(r => r.publicIdentifier ? [{ publicIdentifier: r.publicIdentifier, ...(r.headline !== undefined ? { headline: r.headline } : {}) }] : []) });
      return;
    }
    let confirmedEmpty = false;
    const result = await fetchNetworkHistory(ctx, work.job.orgId, work.identifier, work.ref, cost => { costMicro = cost; }, () => { confirmedEmpty = true; });
    // A confirmed empty answer is saved too (saveProfile keeps any stored jobs), so mapping again does not pay for it until it goes stale.
    if (result?.jobs.length || confirmedEmpty) await ctx.runMutation(internal.linkedinNetwork.saveProfile, { orgId: work.job.orgId, profile: { publicIdentifier: work.identifier, jobs: result?.jobs ?? [], source: result?.source ?? "fetchin", ...(work.headline !== undefined ? { headline: work.headline } : {}) } });
    await ctx.runMutation(internal.linkedinNetworkMap.finish, { id, lease: work.lease, ref: work.ref, costMicro, failed: !result });
  } catch {
    await ctx.runMutation(internal.linkedinNetworkMap.finish, { id, lease: work.lease, ...(work.kind === "enrich" ? { ref: work.ref } : { fatal: true }), costMicro, failed: true });
  }
} });
