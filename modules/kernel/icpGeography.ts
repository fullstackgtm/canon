import { countryKey, COUNTRY_NAME_BY_ISO } from "./dimensions.ts";

const COUNTRY_NAMES = new Set(Object.values(COUNTRY_NAME_BY_ISO));
const REGION_TO_COUNTRIES: Record<string, string[]> = {
  "north america": ["united states", "canada"],
  europe: ["united kingdom", "germany", "france", "netherlands", "ireland", "spain", "italy", "sweden", "switzerland"],
  emea: ["united kingdom", "germany", "france", "netherlands", "ireland"],
  apac: ["australia", "singapore", "india", "japan", "new zealand"],
  "asia pacific": ["australia", "singapore", "india", "japan", "new zealand"],
};

export function icpGeosToCountries(geos: string[] | undefined): string[] {
  const out = new Set<string>();
  for (const geo of geos ?? []) {
    const g = countryKey(geo);
    if (COUNTRY_NAMES.has(g)) out.add(g);
    else REGION_TO_COUNTRIES[g]?.forEach((c) => out.add(c));
  }
  return [...out];
}

/** ICP geos (ISO codes, country names or regions) -> uppercase ISO country codes. */
export function icpGeosToIso(geos: string[] | undefined): string[] {
  const isoFor = new Map(Object.entries(COUNTRY_NAME_BY_ISO).map(([iso, name]) => [name, iso]));
  return [...new Set(icpGeosToCountries(geos).map((name) => isoFor.get(name)).filter((iso): iso is string => Boolean(iso)).map((iso) => iso.toUpperCase()))];
}
