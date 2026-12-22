/**
 * What signup research already found about a workspace's own company, as the values of its first offering
 * (docs/offerings.md). Pure: no database access, no Node-only imports.
 */
import { v } from "convex/values";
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

export function yearlySeatPriceUsd({ pricingModel, startingPrice, billingPeriod }: Record<string, unknown>): number | null {
  if (pricingModel !== "per_seat" || typeof startingPrice !== "number" || !Number.isSafeInteger(startingPrice) || startingPrice <= 0) return null;
  if (billingPeriod === "month") return startingPrice * 12 / 100;
  if (billingPeriod === "year") return startingPrice / 100;
  return null;
}

export const PRICING_FIELDS = ["pricingModel", "startingPrice", "billingPeriod", "pricingNotes"] as const;
type PricingField = (typeof PRICING_FIELDS)[number];
export const REFRESH_FIELDS = [...PRICING_FIELDS, "competitors"] as const;
const PRICING_MODELS = ["per_seat", "usage", "flat", "tiered", "quote", "free"];
const BILLING_PERIODS = ["month", "year", "one_time"];
const QUOTE_MAX = 320;

export type WebsiteCapture = { url: string; text: string };
export type WebsiteFinding = { value: string | number; evidence: string };
export type WebsiteFindings = Partial<Record<(typeof REFRESH_FIELDS)[number], WebsiteFinding>>;

const priceValueSchemas = {
  pricingModel: { type: "string", enum: PRICING_MODELS },
  startingPrice: { type: "integer", minimum: 0, description: "Starting price in cents, in the requested currency" },
  billingPeriod: { type: "string", enum: BILLING_PERIODS },
  pricingNotes: { type: "string", description: "A brief description of pricing terms shown in the quote" },
} satisfies Record<PricingField, object>;

export const PRICING_SCHEMA = {
  type: "object",
  properties: Object.fromEntries(PRICING_FIELDS.map((field) => [field, {
    type: "object",
    properties: {
      value: priceValueSchemas[field],
      page: { type: "integer", description: "Zero-based index of the captured page" },
      quote: { type: "string", maxLength: QUOTE_MAX, description: "Exact text from that page supporting this field" },
    },
    required: ["value", "page", "quote"],
  }])),
};

function pricingValue(field: PricingField, value: unknown): string | number | null {
  if (field === "startingPrice") return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
  if (typeof value !== "string" || !value.trim()) return null;
  if (field === "pricingModel") return PRICING_MODELS.includes(value) ? value : null;
  if (field === "billingPeriod") return BILLING_PERIODS.includes(value) ? value : null;
  return value.trim().length <= 600 ? value.trim() : null;
}

/** The model chooses a capture by index. Both the verbatim text check and the receipt use that same capture. */
export function verifiedPricing(response: unknown, captures: readonly WebsiteCapture[]): WebsiteFindings {
  const findings: WebsiteFindings = {};
  if (!response || typeof response !== "object") return findings;
  for (const field of PRICING_FIELDS) {
    const raw = (response as Record<string, unknown>)[field];
    if (!raw || typeof raw !== "object") continue;
    const { value, page, quote } = raw as Record<string, unknown>;
    const capture = typeof page === "number" && Number.isInteger(page) ? captures[page] : undefined;
    if (!capture || typeof quote !== "string" || !quote.trim() || quote.length > QUOTE_MAX || !capture.text.includes(quote)) continue;
    const parsed = pricingValue(field, value);
    if (parsed !== null) findings[field] = { value: parsed, evidence: `"${quote}" (${capture.url})` };
  }
  return findings;
}

export function competitorFinding(vendors: readonly { name: string; url: string }[]): WebsiteFinding | undefined {
  const lines = vendors.flatMap(({ name, url }) => {
    const label = typeof name === "string" ? name.replace(/\s+/g, " ").trim() : "";
    return label ? [`${label.slice(0, 100)} (${new URL(url).hostname.replace(/^www\./, "")})`] : [];
  });
  const value = lines.join("\n");
  return value ? { value, evidence: `Market competitor discovery:\n${value}` } : undefined;
}

export function websiteRefreshPatch(current: Record<string, unknown>, findings: WebsiteFindings, overwrite: boolean) {
  const values: Record<string, string | number> = {};
  const evidenceByField: Record<string, string> = {};
  for (const field of REFRESH_FIELDS) {
    const finding = findings[field];
    const existing = current[field];
    const empty = existing == null || (typeof existing === "string" && !existing.trim());
    if (!finding || finding.value === existing || (!overwrite && !empty)) continue;
    if (!finding.evidence || finding.evidence.length > EVIDENCE_MAX) continue;
    values[field] = finding.value;
    evidenceByField[field] = finding.evidence;
  }
  return { values, evidenceByField };
}


export const websiteRefreshArgs = {
  id: v.string(),
  orgId: v.id("organizations"),
  userId: v.id("users"),
  overwrite: v.boolean(),
  automation: v.optional(v.object({ ruleId: v.string(), depth: v.number() })),
};
