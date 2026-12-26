/**
 * Whether a text can go to a number as it is written, and to which full number (docs/gmail-sending.md, "Text or
 * WhatsApp, by hand"). One without its country opens somebody else's chat, so it is completed only when it reads as a
 * mobile number of the country Canon has reason to expect; else a person says which country it is. Pure.
 */
/** The two apps on the member's own phone. */
export const TEXT_APPS = ["sms", "whatsapp"] as const;
export type TextApp = (typeof TEXT_APPS)[number];
export const TEXT_APP_LABEL: Record<TextApp, string> = { sms: "Text", whatsapp: "WhatsApp" };

/** Not a toll-free one, nor one no area code or exchange reads as. */
const NORTH_AMERICAN = /^(?!8(?:00|33|44|55|66|77|88))[2-9](?!9|11)\d\d[2-9](?!11)\d{6}$/;
/** By country: its dialing code, how its mobile numbers read after that, and what is dialed before one at home ("0" unless said). No dialing code begins another. */
const COUNTRIES: Readonly<Record<string, readonly [dial: string, mobile: RegExp, trunk?: string]>> = {
  AE: ["971", /^5\d{8}$/], AR: ["54", /^9\d{10}$/], AT: ["43", /^6[5-9]\d{6,10}$/], AU: ["61", /^4\d{8}$/], BD: ["880", /^1[3-9]\d{8}$/], BE: ["32", /^4[5-9]\d{7}$/], BG: ["359", /^8[7-9]\d{7}$/],
  BR: ["55", /^[1-9]{2}9\d{8}$/], CA: ["1", NORTH_AMERICAN, "1"], CH: ["41", /^7[5-9]\d{7}$/], CL: ["56", /^9\d{8}$/], CN: ["86", /^1[3-9]\d{9}$/], CO: ["57", /^3\d{9}$/], CR: ["506", /^[5-8]\d{7}$/, ""],
  CZ: ["420", /^[67]\d{8}$/, ""], DE: ["49", /^1[5-7]\d{8,9}$/], DK: ["45", /^[2-9]\d{7}$/, ""], EE: ["372", /^5\d{6,7}$/, ""], EG: ["20", /^1[0-25]\d{8}$/], ES: ["34", /^[67]\d{8}$/, ""], FI: ["358", /^(?:4\d|50)\d{5,8}$/],
  FR: ["33", /^[67]\d{8}$/], GB: ["44", /^7(?:[1-57-9]\d\d|624)\d{6}$/], GH: ["233", /^[25]\d{8}$/], GR: ["30", /^69\d{8}$/, ""], HK: ["852", /^[4-79]\d{7}$/, ""], HR: ["385", /^9\d{7,8}$/], HU: ["36", /^(?:[237]0|31|50)\d{7}$/, "06"],
  ID: ["62", /^8\d{8,10}$/], IE: ["353", /^8[35-9]\d{7}$/], IL: ["972", /^5\d{8}$/], IN: ["91", /^[6-9]\d{9}$/], IS: ["354", /^[678]\d{6}$/, ""], IT: ["39", /^3\d{8,9}$/, ""], JP: ["81", /^[789]0\d{8}$/], KE: ["254", /^[17]\d{8}$/],
  KR: ["82", /^10\d{8}$/], KW: ["965", /^[569]\d{7}$/, ""], LK: ["94", /^7\d{8}$/], LT: ["370", /^6\d{7}$/], LU: ["352", /^6\d{8}$/, ""], LV: ["371", /^2\d{7}$/, ""], MA: ["212", /^[67]\d{8}$/], MT: ["356", /^[79]\d{7}$/, ""],
  MX: ["52", /^[1-9]\d{9}$/], MY: ["60", /^1\d{8,9}$/], NG: ["234", /^[789][01]\d{8}$/], NL: ["31", /^6\d{8}$/], NO: ["47", /^[49]\d{7}$/, ""], NZ: ["64", /^2\d{7,9}$/], PE: ["51", /^9\d{8}$/], PH: ["63", /^9\d{9}$/],
  PK: ["92", /^3\d{9}$/], PL: ["48", /^(?:45|5[0137]|6[069]|7[2389]|88)\d{7}$/, ""], PT: ["351", /^9[1236]\d{7}$/, ""], QA: ["974", /^[3567]\d{7}$/, ""], RO: ["40", /^7\d{8}$/], RS: ["381", /^6\d{7,8}$/], SA: ["966", /^5\d{8}$/],
  SE: ["46", /^7[02369]\d{7}$/], SG: ["65", /^[89]\d{7}$/, ""], SI: ["386", /^(?:[37][01]|4[01]|51|6[489])\d{6}$/], SK: ["421", /^9\d{8}$/], TH: ["66", /^[689]\d{8}$/], TR: ["90", /^5\d{9}$/], TW: ["886", /^9\d{8}$/],
  UA: ["380", /^(?:39|50|6[36-8]|7[37]|9[1-9])\d{7}$/], US: ["1", NORTH_AMERICAN, "1"], UY: ["598", /^9\d{7}$/], VN: ["84", /^[35789]\d{8}$/], ZA: ["27", /^(?:[67]\d|8[1-4])\d{7}$/],
};
export const dialCodeOf = (country: string): string | undefined => COUNTRIES[country]?.[0];

const names = new Intl.DisplayNames(["en"], { type: "region" });
export const countryName = (country: string) => names.of(country) ?? country;
/** The countries a person can choose from, by name. */
export const TEXT_COUNTRIES: ReadonlyArray<{ code: string; name: string; dial: string }> = Object.entries(COUNTRIES)
  .map(([code, [dial]]) => ({ code, name: countryName(code), dial })).sort((a, b) => a.name.localeCompare(b.name, "en"));
const NAMED: ReadonlyMap<string, string> = new Map([
  ...TEXT_COUNTRIES.flatMap(({ code, name }): Array<[string, string]> => [[code.toLowerCase(), code], [name.toLowerCase(), code]]),
  ["uk", "GB"], ["great britain", "GB"], ["england", "GB"], ["usa", "US"], ["u.s.", "US"], ["united states of america", "US"], ["turkey", "TR"], ["czech republic", "CZ"], ["the netherlands", "NL"], ["hong kong", "HK"],
]);
/** The country a record names ("Germany", "DE"), or null when it names none of these. */
export const countryCalled = (name: string | null | undefined): string | null => NAMED.get(name?.trim().toLowerCase() ?? "") ?? null;

/** Letters, or anything after a hash or a comma, are an extension or a note: not a number to text. */
const PLAIN = /^[\d\s()+./\-\u00a0\u2010-\u2015]+$/;
/** The digits of a number that says its country, as "+447700900123", and whether it can be a mobile there. One of a country not listed here can. */
function international(raw: string): { to: string; mobile: boolean } | null {
  // "+44 (0)7700 900123": the zero is for dialing at home.
  const digits = raw.replace(/\(0\)/g, "").replace(/[^\d+]/g, "").replace(/^00/, "+");
  if (!/^\+[1-9]\d{7,14}$/.test(digits)) return null;
  const [dial = "", mobile, trunk = "0"] = Object.values(COUNTRIES).find(([d]) => digits.startsWith(`+${d}`)) ?? [];
  let own = digits.slice(dial.length + 1);
  if (mobile && trunk === "0" && own.startsWith("0")) own = own.slice(1);
  // Mexico's mobiles were dialed with a 1 from abroad until 2019, and are still written so.
  if (dial === "52" && /^1\d{10}$/.test(own)) own = own.slice(1);
  return { to: `+${dial}${own}`, mobile: !mobile || mobile.test(own) };
}

/** Any number in full, a desk's too, as a do-not-call list may have it: to compare with, never to send to. Null where nothing says its country. */
export function inFullAnywhere(raw: string, country: string | null): string | null {
  if (/^\s*\(?(?:\+|00)/.test(raw)) return international(raw)?.to ?? null;
  const [dial, , trunk = "0"] = COUNTRIES[country ?? ""] ?? [], digits = raw.replace(/\D/g, "");
  return dial ? `+${dial}${trunk && digits.startsWith(trunk) ? digits.slice(trunk.length) : digits}` : null;
}

/** This number in full if it is a mobile of that country. */
export function inCountry(raw: string, country: string): string | null {
  const [dial, mobile, trunk = "0"] = COUNTRIES[country] ?? [];
  if (!dial || !mobile || !PLAIN.test(raw.trim())) return null;
  const digits = raw.replace(/\D/g, "");
  const local = trunk && digits.startsWith(trunk) ? digits.slice(trunk.length) : digits;
  // Written with the country's code and no plus.
  const bare = digits.startsWith(dial) && mobile.test(digits.slice(dial.length)) && !mobile.test(local) ? digits.slice(dial.length) : local;
  return mobile.test(bare) ? `+${dial}${bare}` : null;
}

/**
 * The full number to text, or what stands in the way. `line`: it rings at a desk, or takes calls only. `country`:
 * nothing says which country it is in. `expected`: the one Canon has reason to think it is in. A number that doesn't
 * read as a mobile there may be anyone's.
 */
export function textNumber(raw: string, expected: string | null): { to: string } | { problem: "line" | "country" } {
  if (!PLAIN.test(raw.trim()) || raw.replace(/\D/g, "").length < 6) return { problem: "line" };
  if (/^\s*(?:\+|00)/.test(raw)) {
    const said = international(raw);
    return said?.mobile ? { to: said.to } : { problem: "line" };
  }
  const to = expected && inCountry(raw, expected);
  if (to) return { to };
  return expected && dialCodeOf(expected) === "1" && /^\D*1?\D*8(\d)\1/.test(raw) ? { problem: "line" } : { problem: "country" };
}

/** The link that opens a message to this number, filled in, in the person's own app. */
export const textHref = (app: TextApp, to: string, body: string) => app === "whatsapp"
  ? `https://wa.me/${to.slice(1)}?text=${encodeURIComponent(body)}`
  : `sms:${to}?&body=${encodeURIComponent(body)}`;
