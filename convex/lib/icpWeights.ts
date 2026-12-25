/** An ICP as fit weights. Pages score with it, so it stays apart from researchPipeline.ts, which loads the record client and every recipe. */
import type { Icp } from "../../engine/src/icp.ts";
import { icpGeosToCountries } from "../../modules/kernel/icpGeography.ts";
import { industrySourceNames } from "../../modules/kernel/industries.ts";
import type { FitModel } from "../../recipes/models.ts";
import { icpIndustriesToLeadsforge } from "./leadsforge.ts";
import type { IcpWeights } from "./recordContract.ts";

/**
 * An ICP's industries as canonical keys plus every spelling the sources write for them
 * (industries.ts), with each key's rank. A record service from 1.17.0 matches the keys; the
 * spellings let an older one, and the PDL index, match the same accounts.
 */
export function icpIndustryTerms(industries: string[] | undefined): Array<{ key: string; names: string[] }> {
  return icpIndustriesToLeadsforge(industries).map((key) => ({ key, names: [...new Set([key, ...industrySourceNames(key)])] }));
}

export const BAND_ORDER = ["1-10", "11-50", "51-200", "201-500", "501-1000", "1001-5000", "5001-10000", "10001+"];

/** Employee range for a PDL size band ("10001+" is open-ended). */
function bandRange(band: string): { min: number; max: number } | null {
  const open = band.match(/^(\d+)\+$/);
  if (open) return { min: Number(open[1]), max: 1_000_000_000 };
  const m = band.match(/^(\d+)-(\d+)$/);
  return m ? { min: Number(m[1]), max: Number(m[2]) } : null;
}

/**
 * ICP -> fit weights for the record service's model: used to rank the shared
 * TAM search before signup and stored with /rescore after claim, so a
 * company's fit is the same on both sides. The points are the workspace's
 * scoring.fit settings (docs/recipes.md, "Model points").
 *
 * Secondary industries, countries and edge size bands score less, so rows that
 * all pass the ICP filter are still ordered by how central they are to it.
 */
export function icpToWeights(icp: Icp, fit: FitModel): IcpWeights {
  const rank = (list: readonly number[], i: number) => list[Math.min(i, list.length - 1)];
  const industries: Record<string, number> = {};
  // Each canonical industry, and every source's spelling of it, ranks the same.
  icpIndustryTerms(icp.firmographics.industries).forEach((t, i) => {
    for (const name of t.names) industries[name] = rank(fit.industryRanks, i);
  });
  const countries: Record<string, number> = {};
  icpGeosToCountries(icp.firmographics.geos).forEach((c, i) => (countries[c] = rank(fit.countryRanks, i)));
  const idx = (icp.firmographics.employeeBands ?? []).map((b) => BAND_ORDER.indexOf(b)).filter((i) => i >= 0).sort((a, b) => a - b);
  const employeeBands: NonNullable<IcpWeights["employeeBands"]> = [];
  if (idx.length) {
    const mid = (idx[0] + idx[idx.length - 1]) / 2;
    for (let i = 0; i < BAND_ORDER.length; i++) {
      const range = bandRange(BAND_ORDER[i]);
      if (!range) continue;
      const inside = idx.includes(i);
      const adjacent = !inside && (i === idx[0] - 1 || i === idx[idx.length - 1] + 1);
      // A band the ICP names or borders keeps its entry at weight 0: specGate reads a missing one as a size Canon doesn't list.
      if (inside || adjacent) employeeBands.push({ ...range, weight: inside ? (Math.abs(i - mid) <= 0.5 ? fit.bands.central : fit.bands.inside) : fit.bands.adjacent });
    }
  }
  return { base: fit.base, industries, countries, employeeBands };
}
