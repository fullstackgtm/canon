/**
 * Why a record a search found is in its review: each fact the CRM would get, beside whether it is what the search
 * asked for. A source can answer with neighbours of what was asked, so a miss is shown rather than hidden. Pure and
 * Node-free (the review page imports it).
 */
import { sameIndustry } from "../../modules/kernel/industries.ts";
import { sizeBandOf } from "../../modules/kernel/dimensions.ts";
import type { IcpSpec } from "../../modules/kernel/icpSpec.ts";
import { DEPARTMENT, SENIORITY, classifyTitle } from "../../modules/kernel/titles.ts";
import { LEVELS } from "../../modules/kernel/icpVocabulary.ts";
import { isBuyer } from "./icpGates.ts";
import { emptyExclude, specBuyer } from "./icps.ts";
import { icpGeosToCountries, icpIndustryTerms } from "./researchPipeline.ts";

/** `any`: the search didn't ask. `unknown`: it did, and the source didn't say. */
export type Fit = "match" | "miss" | "unknown" | "any";
export type StagedFacts = { title: string | null; industry: string | null; employees: number | null; country: string | null };
export type StagedFit = Record<keyof StagedFacts, Fit>;

/** Who a search with no level picked looks for: directors and above, as the search sentence says. */
const BUYER_LEVELS = ["cxo", "vp", "head", "director"];

const askedBuyer = (persona: IcpSpec["persona"]) =>
  specBuyer({ market: { industries: [], employeeBands: [], countries: [] }, persona, exclude: emptyExclude() }, BUYER_LEVELS);

/** Why a person is, or isn't, who the search asked for, in words a person can check against the title. */
export function whyBuyer(title: string | null, persona: IcpSpec["persona"]): string {
  if (!title) return "The source gave no title";
  const buyer = askedBuyer(persona);
  if (!isBuyer(title, buyer)) return "Not the role you asked for";
  const lower = title.toLowerCase();
  const named = buyer.titles.find((t) => lower.includes(t));
  if (named) return `Title has “${persona.titles.find((t) => t.trim().toLowerCase() === named)?.trim() ?? named}”`;
  const level = LEVELS.find((l) => l.value === classifyTitle(SENIORITY, title))?.label;
  const department = classifyTitle(DEPARTMENT, title);
  const area = (department && buyer.departments.includes(department.toLowerCase()) ? department : buyer.topics.find((t) => lower.includes(t))) ?? department;
  return buyer.departments.length || buyer.topics.length ? `${level} in ${area}, as you asked` : `${level}, a level you asked for`;
}

/** A checker for one search; `null` (a run that kept no search) answers `any` for everything. */
export function fitChecker(asked: Pick<IcpSpec, "market" | "persona"> | null): (facts: StagedFacts) => StagedFit {
  if (!asked) return () => ({ title: "any", industry: "any", employees: "any", country: "any" });
  const { market, persona } = asked;
  const industries = [...market.industries, ...icpIndustryTerms(market.industries).flatMap((t) => t.names)];
  const countries = new Set(icpGeosToCountries(market.countries));
  const buyer = askedBuyer(persona);
  const judge = <T>(asks: boolean, value: T | null, passes: (value: T) => boolean): Fit =>
    !asks ? "any" : value === null || value === "" ? "unknown" : passes(value) ? "match" : "miss";
  return (facts) => ({
    title: judge(true, facts.title, (title) => isBuyer(title, buyer)),
    industry: judge(industries.length > 0, facts.industry, (industry) => industries.some((i) => sameIndustry(i, industry))),
    employees: judge(market.employeeBands.length > 0, facts.employees, (n) => market.employeeBands.includes(sizeBandOf(n))),
    country: judge(countries.size > 0, facts.country, (country) => icpGeosToCountries([country]).some((c) => countries.has(c))),
  });
}
