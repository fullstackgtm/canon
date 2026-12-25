import type { ActionCtx } from "../../_generated/server";
import { providerJobs } from "../linkedin/networkProvider";
import { TregRefusal } from "../treg";
import { tregFor } from "./treg";
import { meter } from "./meter";

export const BLITZ_MAX_USD = 0.001;
export const FETCHIN_MAX_USD = 0.0015;

export async function fetchNetworkHistory(ctx: ActionCtx, orgId: string, identifier: string, key: string, onCost?: (costMicro: number) => void, onConfirmedEmpty?: () => void) {
  let costMicro = 0, empty = 0;
  for (const source of ["blitz", "fetchin"] as const) {
    const endpoint = source === "blitz" ? "blitzapi.people.enrich" : "fetchinio.linkedin.user.profile";
    try {
      const response = await tregFor(ctx, "person.enrich", { endpoint,
        ...(source === "blitz" ? { body: { person_linkedin_url: `https://www.linkedin.com/in/${encodeURIComponent(identifier)}` } } : { query: { profileUrlOrUrn: `https://www.linkedin.com/in/${encodeURIComponent(identifier)}` } }),
        meta: { customer: orgId, feature: "warm_paths" }, maxCostUsd: source === "blitz" ? BLITZ_MAX_USD : FETCHIN_MAX_USD,
        baseUrl: process.env.TREG_BASE_URL, idempotencyKey: `${key}:${source}`,
        onResponse: async r => {
          costMicro += r.costMicro ?? 0;
          onCost?.(costMicro);
          await meter(ctx, { orgId, provider: "treg", capability: "person.enrich", feature: "warm_paths", endpoint, callId: r.callId, costMicro: r.costMicro ?? 0, outcome: r.status >= 200 && r.status < 300 ? "hit" : "miss" });
        },
      });
      const jobs = response.status >= 200 && response.status < 300 ? providerJobs(response.body, source) : [];
      if (jobs.length) return { jobs, source, costMicro };
      if (response.status >= 200 && response.status < 300) empty++;
    } catch (error) {
      if (error instanceof TregRefusal || source === "fetchin") throw error;
    }
  }
  // Only both providers answering successfully with no jobs is a real "no history"; anything else is a failed lookup.
  if (empty === 2) onConfirmedEmpty?.();
  return null;
}
