import type { ActionCtx } from "../../_generated/server";
import type { NetworkCompanyResult } from "../linkedin/networkValidators";
import { paidCallsAllowed, TregRefusal } from "../treg";
import { meter } from "./meter";
import { tregFor } from "./treg";

export const BLITZ_MAX_USD = 0.001;
export const FETCHIN_MAX_USD = 0.0015;

type Source = "blitz" | "fetchin";

function readHeadcount(body: unknown, source: Source): number | null | undefined {
  if (body === null) return null;
  if (!body || typeof body !== "object" || Array.isArray(body)) return undefined;
  if (Object.keys(body).length === 0) return null;
  let count: unknown;
  if (source === "blitz") {
    const data = body as { found?: boolean; company?: { employees_on_linkedin?: unknown } };
    if (data.found === false) return null;
    if (!data.company || typeof data.company !== "object" || Array.isArray(data.company)) return undefined;
    count = data.company.employees_on_linkedin;
  } else {
    const data = body as { employeeCount?: unknown; companyId?: unknown; id?: unknown };
    if (!("employeeCount" in data || data.companyId || data.id)) return undefined;
    count = data.employeeCount;
  }
  if (count == null || count === 0) return null;
  return typeof count === "number" && Number.isSafeInteger(count) && count > 0 ? count : undefined;
}

export async function fetchNetworkCompany(
  ctx: ActionCtx, orgId: string, companyId: string, key: string, onCost: (costMicro: number) => void,
): Promise<NetworkCompanyResult | null> {
  if (process.env.CANONCRM_LOCAL_STACK === "true" || process.env.CI === "true" || !paidCallsAllowed()) {
    throw new TregRefusal(402, "paid_calls_off", "Paid company lookups are switched off on this deployment.", null);
  }
  const url = `https://www.linkedin.com/company/${encodeURIComponent(companyId)}/`;
  let costMicro = 0, empty = 0;
  for (const source of ["blitz", "fetchin"] as const) {
    const endpoint = source === "blitz" ? "blitzapi.companies.enrich" : "fetchinio.linkedin.company.profile";
    try {
      const response = await tregFor(ctx, "company.enrich", {
        endpoint,
        ...(source === "blitz" ? { body: { company_linkedin_url: url } } : { query: { companyUrlOrUrn: url } }),
        meta: { customer: orgId, feature: "warm_paths" },
        maxCostUsd: source === "blitz" ? BLITZ_MAX_USD : FETCHIN_MAX_USD,
        baseUrl: process.env.TREG_BASE_URL, idempotencyKey: `${key}:${source}`,
        onResponse: async r => {
          costMicro += r.costMicro ?? 0;
          onCost(costMicro);
          await meter(ctx, { orgId, provider: "treg", capability: "company.enrich", feature: "warm_paths", endpoint, callId: r.callId, costMicro: r.costMicro ?? 0, outcome: r.status >= 200 && r.status < 300 ? "hit" : "miss" });
        },
      });
      if (response.status < 200 || response.status >= 300) continue;
      const headcount = readHeadcount(response.body, source);
      if (typeof headcount === "number") return { headcount, source };
      if (headcount === null) empty++;
    } catch (error) {
      if (error instanceof TregRefusal || source === "fetchin") throw error;
    }
  }
  return empty === 2 ? { headcount: null, source: "empty" } : null;
}
