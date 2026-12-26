/**
 * Where a workspace is: the clock and the money it starts with. A new workspace starts as nobody's choice, takes the
 * time zone of the first browser that opens it and the currency people there use, then the currency its CRM is in. What
 * a person chose stays (organizations.updateSettings). Pure: no database access, no Node-only imports.
 */
import { v } from "convex/values";

/** Who says what the workspace's currency or time zone is: nobody yet, a browser, the connected CRM, or a person. */
const source = v.union(v.literal("default"), v.literal("browser"), v.literal("crm"), v.literal("person"));
export const regionSourceValidator = v.object({ currency: source, timezone: source });
/** What a workspace is made with. */
export const NOBODY_CHOSE = { currency: "default", timezone: "default" } as const;

/** Whether a CRM connection's own currency is known: read on this connection, not one it replaced. */
export const currencyRead = (row: { connectedAt?: number; currency?: { connectedAt?: number } }) => !!row.currency && row.currency.connectedAt === row.connectedAt;

const words = (s: string) => s.split(" ");
/** Countries by the currency people there are paid in. */
const COUNTRIES: Readonly<Record<string, readonly string[]>> = {
  USD: words("US PR EC SV PA"), EUR: words("AD AT BE BG CY DE EE ES FI FR GR HR IE IT LT LU LV MC ME MT NL PT SI SK SM VA XK"),
  GBP: words("GB IM JE GG"), CAD: ["CA"], AUD: ["AU"], NZD: ["NZ"], CHF: words("CH LI"), SEK: ["SE"], NOK: ["NO"], DKK: words("DK GL FO"), ISK: ["IS"],
  PLN: ["PL"], CZK: ["CZ"], HUF: ["HU"], RON: ["RO"], RSD: ["RS"], UAH: ["UA"], TRY: ["TR"], ILS: ["IL"], AED: ["AE"], SAR: ["SA"], QAR: ["QA"], KWD: ["KW"],
  EGP: ["EG"], MAD: ["MA"], NGN: ["NG"], KES: ["KE"], GHS: ["GH"], ZAR: ["ZA"], INR: ["IN"], PKR: ["PK"], BDT: ["BD"], LKR: ["LK"],
  SGD: ["SG"], HKD: ["HK"], JPY: ["JP"], KRW: ["KR"], CNY: ["CN"], TWD: ["TW"], MYR: ["MY"], THB: ["TH"], IDR: ["ID"], PHP: ["PH"], VND: ["VN"],
  MXN: ["MX"], BRL: ["BR"], ARS: ["AR"], CLP: ["CL"], COP: ["CO"], PEN: ["PE"], UYU: ["UY"], CRC: ["CR"],
};
/** Time zones by the country they are in, by the city the zone is named after, old names included. A zone not listed says nothing, and the browser's languages decide. */
const ZONES: Readonly<Record<string, string>> = {
  AD: "Andorra", AT: "Vienna", BE: "Brussels", BG: "Sofia", CY: "Nicosia Famagusta", DE: "Berlin Busingen", EE: "Tallinn", ES: "Madrid Ceuta Canary", FI: "Helsinki Mariehamn", FR: "Paris",
  GR: "Athens", HR: "Zagreb", IE: "Dublin", IT: "Rome", LT: "Vilnius", LU: "Luxembourg", LV: "Riga", ME: "Podgorica", MT: "Malta", NL: "Amsterdam",
  PT: "Lisbon Madeira Azores", SI: "Ljubljana", SK: "Bratislava", SM: "San_Marino", VA: "Vatican",
  GB: "London Belfast", IM: "Isle_of_Man", JE: "Jersey", GG: "Guernsey", CH: "Zurich", LI: "Vaduz", SE: "Stockholm", NO: "Oslo", DK: "Copenhagen", IS: "Reykjavik",
  PL: "Warsaw", CZ: "Prague", HU: "Budapest", RO: "Bucharest", RS: "Belgrade", UA: "Kyiv Kiev", TR: "Istanbul", IL: "Jerusalem Tel_Aviv", AE: "Dubai", SA: "Riyadh", QA: "Qatar", KW: "Kuwait",
  EG: "Cairo", MA: "Casablanca", NG: "Lagos", KE: "Nairobi", GH: "Accra", ZA: "Johannesburg", IN: "Kolkata Calcutta", PK: "Karachi", BD: "Dhaka", LK: "Colombo",
  SG: "Singapore", HK: "Hong_Kong", JP: "Tokyo", KR: "Seoul", CN: "Shanghai Urumqi", TW: "Taipei", MY: "Kuala_Lumpur Kuching", TH: "Bangkok", ID: "Jakarta Makassar Jayapura Pontianak", PH: "Manila", VN: "Ho_Chi_Minh Saigon",
  AU: "Sydney Melbourne Brisbane Perth Adelaide Hobart Darwin Canberra Lindeman Broken_Hill Eucla Lord_Howe", NZ: "Auckland Chatham",
  CA: "Toronto Vancouver Montreal Edmonton Winnipeg Halifax St_Johns Regina Moncton Whitehorse Yellowknife Iqaluit Goose_Bay Glace_Bay Thunder_Bay Nipigon Rainy_River Rankin_Inlet Resolute Swift_Current Cambridge_Bay Inuvik Dawson Dawson_Creek Fort_Nelson Creston Atikokan Blanc-Sablon Pangnirtung",
  US: "New_York Adak Menominee Metlakatla Nome Sitka Yakutat Knox Marengo Petersburg Tell_City Vevay Vincennes Winamac Monticello Beulah Center New_Salem Chicago Denver Los_Angeles Phoenix Anchorage Detroit Boise Juneau Honolulu Louisville Indianapolis Puerto_Rico",
  EC: "Guayaquil Galapagos", PA: "Panama", SV: "El_Salvador",
  MX: "Mexico_City Monterrey Tijuana Cancun Merida Chihuahua Ciudad_Juarez Hermosillo Mazatlan Matamoros Ojinaga Bahia_Banderas",
  BR: "Sao_Paulo Rio_Branco Manaus Fortaleza Recife Bahia Belem Cuiaba Campo_Grande Porto_Velho Boa_Vista Maceio Araguaina Santarem Noronha Eirunepe",
  AR: "Buenos_Aires Cordoba Mendoza Salta Tucuman", CL: "Santiago Punta_Arenas", CO: "Bogota", PE: "Lima", UY: "Montevideo", CR: "Costa_Rica",
};
const flip = (table: Readonly<Record<string, readonly string[]>>) => new Map(Object.entries(table).flatMap(([to, froms]) => froms.map((from) => [from, to] as const)));
const currencyOf = flip(COUNTRIES);
const countryOf = flip(Object.fromEntries(Object.entries(ZONES).map(([country, cities]) => [country, words(cities)])));

/** The country a language tag names ("en-GB"). "de" alone names none: it is read in several. */
function countryNamed(language: string): string | undefined {
  try { return new Intl.Locale(language).region; } catch { return undefined; }
}

/** The country a time zone is in, or undefined for one that names none. */
const countryAt = (timezone: string) => (timezone.startsWith("US/") ? "US" : countryOf.get(timezone.slice(timezone.lastIndexOf("/") + 1)));

/** The country a workspace is in, by its clock: null while nobody has said, or where the clock names none. */
export const countryOfWorkspace = (org: { timezone?: string; regionSource?: { timezone: string } } | null): string | null =>
  !org || org.regionSource?.timezone === "default" ? null : countryAt(org.timezone ?? "") ?? null;

/** The currency people where a browser is most likely use: by its clock, which its owner keeps right, then its languages. USD when neither says. */
export function currencyAt(timezone: string, languages: readonly string[] = []): string {
  const country = [countryAt(timezone), ...languages.map(countryNamed)].find((c) => c && currencyOf.has(c));
  return (country && currencyOf.get(country)) || "USD";
}

/** Dollars on a clock of the United States: what a workspace starts with, so there is nothing to check. */
export const isAmerican = (currency: string, timezone: string): boolean =>
  currency === "USD" && countryAt(timezone) === "US";

/** Which number of 11/01 is the day: the second ("month" first) or the first ("day"). */
export type DayOrder = "month" | "day";
/** Where people write it both ways, or put the year first. */
const EITHER_WAY = new Set(words("CA PH JP KR CN TW HK"));
/** How people where the workspace is write 11/01. Null where that doesn't settle it, or nobody has said yet where that is. */
export function dayOrder(org: { defaultCurrency?: string; timezone?: string; regionSource?: { timezone: string } } | null): DayOrder | null {
  if (!org || org.regionSource?.timezone === "default") return null;
  const country = countryAt(org.timezone ?? "");
  if (country) return country === "US" ? "month" : EITHER_WAY.has(country) ? null : "day";
  const countries = COUNTRIES[(org.defaultCurrency || "USD").toUpperCase()] ?? [];
  return countries.some((c) => EITHER_WAY.has(c)) || !countries.length ? null : countries.includes("US") ? "month" : "day";
}
