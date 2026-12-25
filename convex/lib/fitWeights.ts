import { industryWeight } from "../../modules/kernel/industries.ts";
import type { IcpWeights } from "./recordContract.ts";

/**
 * Fit (0..1) of an account under ICP weights; the same model as the record
 * service (services/record-service ops.ts FIT_FROM and pdl.ts fitSql), used by
 * the fake client so dev and tests rank identically.
 */
export function fitUnderWeights(row: { industry?: string; country?: string; employees?: number }, w: IcpWeights): number {
  let pts = w.base ?? 0;
  const ctry = (row.country ?? "").toLowerCase();
  pts += industryWeight(w.industries, row.industry) ?? 0;
  for (const [k, v] of Object.entries(w.countries ?? {})) if (k.toLowerCase() === ctry) pts += v;
  if (row.employees !== undefined) for (const b of w.employeeBands ?? []) if (row.employees >= b.min && row.employees <= b.max) pts += b.weight;
  return Math.min(100, Math.max(0, pts)) / 100;
}
