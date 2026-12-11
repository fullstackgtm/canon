/**
 * What signup research already found about a workspace's own company, as the values of its first offering
 * (docs/offerings.md). Pure: no database access, no Node-only imports.
 */
import type { CompanyFinding, Evidence } from "./startingPlan.ts";
import type { OnboardingBrief } from "./onboardingBrief.ts";

/** Named customers and alternatives an offering takes from research, each one line. */
export const RESEARCH_LINES_MAX = 25;
/** The evidence one save carries (objects.ts caps a caller's evidence the same way). */
export const EVIDENCE_MAX = 4000;

export type ResearchFindings = {
  domain?: string;
  companyFinding?: CompanyFinding;
  /** The summary as the visitor corrected it on the signup page, which wins over the model's. */
  companySummaryEdit?: string;
  brief?: Pick<OnboardingBrief, "positioning">;
};

export type OfferingDraft = { values: Record<string, string | boolean>; evidence: string };

const lines = (items: readonly string[]) => {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    const item = raw.replace(/\s+/g, " ").trim();
    if (!item || seen.has(item.toLowerCase())) continue;
    seen.add(item.toLowerCase());
    out.push(item);
    if (out.length === RESEARCH_LINES_MAX) break;
  }
  return out.join("\n");
};

const quoted = (evidence: readonly Evidence[]) =>
  evidence.filter((e) => e.quote.trim()).map((e) => `"${e.quote.trim()}"${e.url ? ` (${e.url})` : ""}`);

/**
 * The offering research describes, or null when research found no company. Only what research found with a source is
 * filled; pricing and competitors stay empty until something reads them (docs/offerings.md, step 2).
 */
export function offeringFromResearch(r: ResearchFindings): OfferingDraft | null {
  const company = r.companyFinding;
  const name = company?.name.trim();
  if (!company || !name) return null;
  const summary = (r.companySummaryEdit ?? company.summary).trim();
  const alternatives = (r.brief?.positioning ?? []).filter((p) => p.kind === "alternative");
  const values: Record<string, string | boolean> = { name, active: true };
  if (summary) values.summary = summary;
  const domain = r.domain?.trim();
  if (domain) values.website = `https://${domain}`;
  const customers = lines((company.brand?.customers ?? []).map((c) => c.name));
  if (customers) values.customers = customers;
  const alternativeLines = lines(alternatives.map((a) => a.text));
  if (alternativeLines) values.alternatives = alternativeLines;
  const evidence = [...quoted(company.evidence), ...alternatives.flatMap((a) => quoted(a.evidence))].join("\n").slice(0, EVIDENCE_MAX);
  return { values, evidence };
}
