import { canonIndustry } from "../../modules/kernel/industries.ts";
import { icpGeosToCountries } from "../../modules/kernel/icpGeography.ts";
import { gatedFit, type GateRow } from "./icpGates.ts";
import type { IcpGate } from "./recordContract.ts";
import { normalizeDomain } from "./recordClient.ts";

export type CompanyInput = { domain: string; name?: string; employees?: number; industry?: string; country?: string; authorTitle?: string };
/** The preview is about the company: no titles, so a gate's buyer is not checked (an empty list would fail every ICP that names one). */
export function companyRow(company: CompanyInput): GateRow {
  const countries = icpGeosToCountries(company.country ? [company.country] : []);
  return {
    industry: canonIndustry(company.industry) ?? undefined,
    country: countries.length === 1 ? countries[0] : undefined,
    employees: company.employees !== undefined && Number.isFinite(company.employees) && company.employees >= 0 ? company.employees : undefined,
  };
}
export function previewScore(row: GateRow, gates: readonly IcpGate[]) {
  const score = gatedFit(row, gates, false);
  return "unknown" in score ? { status: "unknown" as const, icpIds: [] } : { status: score.icpIds.length ? "fits" as const : "no" as const, ...score };
}
export function missingFields(row: GateRow, gates: readonly IcpGate[], labels: Record<string, string>) {
  return [...new Set(gates.flatMap((g) => [
    ...(Object.keys(g.industries).length && !row.industry ? ["industry"] : []),
    ...(Object.keys(g.countries).length && !row.country ? ["country"] : []),
    ...(g.employees.length && row.employees === undefined ? ["employees"] : []),
    ...g.custom.map((c) => labels[c.key] ?? c.key),
  ]))];
}
export function researchArgs(input: CompanyInput & { handle?: string; postUrl?: string; evidence?: string }, orgId: string) {
  const domain = normalizeDomain(input.domain);
  return {
    domain, source: "extension" as const, externalId: `ext:${orgId}:${domain}`,
    triggerMeta: {
      ...(input.handle?.trim() ? { handle: input.handle.trim().slice(0, 100) } : {}),
      ...(input.postUrl?.trim() ? { postUrl: input.postUrl.trim().slice(0, 2000) } : {}),
      ...(input.evidence?.trim() ? { evidence: input.evidence.trim().slice(0, 1000) } : {}),
    },
  };
}
export function runBelongsToOrg(run: { orgId?: string } | null, orgId: string): boolean {
  return run?.orgId === orgId;
}
export function prospectStatus(status: string): "running" | "ready" | "failed" {
  return status === "completed" ? "ready" : status === "failed" ? "failed" : "running";
}

/** Only positive ICP membership predicates name an audience's target ICPs. */
export function audienceIcpIds(audience: {filter: readonly {field: string; op: string; value?: unknown}[]; related?: readonly {filter: readonly {field: string; op: string; value?: unknown}[]}[]}): string[] {
  return [...new Set([...audience.filter, ...(audience.related ?? []).flatMap(r => r.filter)].flatMap(c => {
    if (c.field !== "accountIcpIds" || !["hasAny", "eq", "equals"].includes(c.op)) return [];
    return (Array.isArray(c.value) ? c.value : [c.value]).filter((v): v is string => typeof v === "string");
  }))];
}
