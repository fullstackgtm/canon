/**
 * Times offered to a buyer (docs/calendar-meetings.md, "Offering times"): how each reads in an email, and where the
 * buyer is when Canon can tell. The words are made here and not by Intl, whose spaces and names differ between a
 * browser and the server: an offered time is found again by its line in the email. Pure: no Node-only imports.
 */
import { zonesFor } from "../dialer/hours.ts";
import { localTime, validTimezone } from "../timeZone.ts";

export const TIMES_MAX = 5;
export const OFFER_MINUTES = [15, 30, 45, 60, 90, 120];

export type Offer = { times: number[]; minutes: number; zone: string; theirZone?: string; location?: string };

/** Why these can't be offered, or null. */
export function offerProblem(o: Offer): string | null {
  if (o.times.length > TIMES_MAX) return `Offer at most ${TIMES_MAX} times.`;
  if (o.times.some((at) => !Number.isFinite(at) || Math.abs(at) > 8e15) || !OFFER_MINUTES.includes(o.minutes)) return `Give each time as epoch milliseconds, and a length of ${OFFER_MINUTES.join(", ")} minutes.`;
  if (![o.zone, ...(o.theirZone === undefined ? [] : [o.theirZone])].every(validTimezone)) return "That time zone isn't one Canon knows.";
  return null;
}

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

const clock = (minute: number) => `${Math.floor(minute / 60) % 12 || 12}:${String(minute % 60).padStart(2, "0")} ${minute < 720 ? "AM" : "PM"}`;
/** "9:00 AM", on the clock of a zone. */
export const clockIn = (at: number, zone: string) => clock(localTime(at, zone).minute);
/** "Tuesday, January 5". */
export function dayIn(at: number, zone: string): string {
  const { date, weekday } = localTime(at, zone);
  return `${DAYS[weekday]}, ${MONTHS[Number(date.slice(5, 7)) - 1]} ${Number(date.slice(8))}`;
}
/** "London time (GMT+1)": the city a zone is named after, and its clock on that day. */
function zoneIn(at: number, zone: string): string {
  const { date, minute } = localTime(at, zone);
  const off = Math.round((Date.parse(`${date}T00:00:00Z`) + minute * 60_000 - Math.floor(at / 60_000) * 60_000) / 60_000);
  const gmt = `GMT${off ? `${off < 0 ? "-" : "+"}${Math.floor(Math.abs(off) / 60)}${off % 60 ? `:${String(Math.abs(off) % 60).padStart(2, "0")}` : ""}` : ""}`;
  return zone.includes("/") && !zone.startsWith("Etc/") ? `${cityOf(zone)} time (${gmt})` : gmt;
}
/** "New York", for America/New_York. */
export const cityOf = (zone: string) => zone.slice(zone.lastIndexOf("/") + 1).replace(/_/g, " ");

/** "Tuesday, January 5, 9:00 AM to 9:30 AM New York time (GMT-5), 2:00 PM London time (GMT)": the buyer's own time first, when it is known. */
export function timeLine(startAt: number, minutes: number, zone: string, theirZone?: string): string {
  const main = theirZone ?? zone;
  const start = localTime(startAt, main), end = localTime(startAt + minutes * 60_000, main);
  const line = `${dayIn(startAt, main)}, ${clock(start.minute)} to ${clock(end.minute)} ${zoneIn(startAt, main)}`;
  const own = localTime(startAt, zone);
  if (own.date === start.date && own.minute === start.minute) return line;
  return `${line}, ${own.date === start.date ? "" : `${dayIn(startAt, zone)}, `}${clock(own.minute)} ${zoneIn(startAt, zone)}`;
}

const lineOf = (offer: Offer) => (at: number) => timeLine(at, offer.minutes, offer.zone, offer.theirZone);
/** The offer as lines of an email. */
export const offerLines = (offer: Offer) => [...offer.times].sort((a, b) => a - b).map((at) => `- ${lineOf(offer)(at)}`).join("\n");
/** The times an email still offers, whatever was edited around them. */
export const timesIn = (body: string, offer: Offer) => [...new Set(offer.times)].filter((at) => body.includes(lineOf(offer)(at))).sort((a, b) => a - b);

/** Where a draft leaves the times to the person: "[two times that suit you]". */
const GAP = /[ \t]*\[[^\]\n]*\btimes?\b[^\]\n]*\][.:]?/i;
/** Whether a message still leaves its times to be picked. */
export const leavesTimes = (body: string) => GAP.test(body);
const ASKS = "Would one of these times suit you?";
/** A message with these times in it: in place of the ones it offered before, or of a draft's gap for them, else at its end. */
export function withTimes(body: string, offer: Offer, before: Offer | null): string {
  const lines = offerLines(offer), held = before && offerLines(before);
  if (!offer.times.length) return held ? body.replace(`${ASKS}\n\n${held}`, "").replace(held, "").replace(/\n{3,}/g, "\n\n").trim() : body;
  if (held && body.includes(held)) return body.replace(held, () => lines);
  if (GAP.test(body)) return body.replace(GAP, () => `\n\n${lines}\n\n`).replace(/\n{3,}/g, "\n\n").replace(/\n\n[ \t]+/g, "\n\n").trim();
  return `${body.trimEnd()}${body.trim() ? "\n\n" : ""}${ASKS}\n\n${lines}`;
}

/** Countries that keep one clock, by their dialing code. Those with several (Spain and Portugal have islands) say nothing. */
const ONE_CLOCK: Readonly<Record<string, readonly [dial: string, zone: string]>> = {
  AE: ["971", "Asia/Dubai"], AR: ["54", "America/Argentina/Buenos_Aires"], AT: ["43", "Europe/Vienna"], BD: ["880", "Asia/Dhaka"], BE: ["32", "Europe/Brussels"], BG: ["359", "Europe/Sofia"],
  CH: ["41", "Europe/Zurich"], CO: ["57", "America/Bogota"], CR: ["506", "America/Costa_Rica"], CZ: ["420", "Europe/Prague"], DE: ["49", "Europe/Berlin"], DK: ["45", "Europe/Copenhagen"], EE: ["372", "Europe/Tallinn"],
  EG: ["20", "Africa/Cairo"], FI: ["358", "Europe/Helsinki"], FR: ["33", "Europe/Paris"], GB: ["44", "Europe/London"], GH: ["233", "Africa/Accra"], GR: ["30", "Europe/Athens"], HK: ["852", "Asia/Hong_Kong"], HR: ["385", "Europe/Zagreb"],
  HU: ["36", "Europe/Budapest"], IE: ["353", "Europe/Dublin"], IL: ["972", "Asia/Jerusalem"], IN: ["91", "Asia/Kolkata"], IS: ["354", "Atlantic/Reykjavik"], IT: ["39", "Europe/Rome"], JP: ["81", "Asia/Tokyo"], KE: ["254", "Africa/Nairobi"],
  KR: ["82", "Asia/Seoul"], KW: ["965", "Asia/Kuwait"], LK: ["94", "Asia/Colombo"], LT: ["370", "Europe/Vilnius"], LU: ["352", "Europe/Luxembourg"], LV: ["371", "Europe/Riga"], MA: ["212", "Africa/Casablanca"], MT: ["356", "Europe/Malta"],
  MY: ["60", "Asia/Kuala_Lumpur"], NG: ["234", "Africa/Lagos"], NL: ["31", "Europe/Amsterdam"], NO: ["47", "Europe/Oslo"], PE: ["51", "America/Lima"], PH: ["63", "Asia/Manila"], PK: ["92", "Asia/Karachi"], PL: ["48", "Europe/Warsaw"],
  QA: ["974", "Asia/Qatar"], RO: ["40", "Europe/Bucharest"], RS: ["381", "Europe/Belgrade"], SA: ["966", "Asia/Riyadh"], SE: ["46", "Europe/Stockholm"], SG: ["65", "Asia/Singapore"], SI: ["386", "Europe/Ljubljana"], SK: ["421", "Europe/Bratislava"],
  TH: ["66", "Asia/Bangkok"], TR: ["90", "Europe/Istanbul"], TW: ["886", "Asia/Taipei"], UY: ["598", "America/Montevideo"], VN: ["84", "Asia/Ho_Chi_Minh"], ZA: ["27", "Africa/Johannesburg"],
};

const zoneOfNumber = (phone: string): string | null => {
  const number = phone.replace(/[^\d+]/g, "").replace(/^00/, "+");
  if (!number.startsWith("+")) return null;
  const american = zonesFor(number);
  if (american) return american.length === 1 ? american[0] : null;
  // No dialing code begins another.
  return Object.values(ONE_CLOCK).find(([dial]) => number.startsWith(`+${dial}`))?.[1] ?? null;
};

/** The buyer's time zone, when every number of theirs is from one country that keeps one clock. Null: Canon can't tell. */
export function zoneOfNumbers(phones: readonly string[]): string | null {
  const zones = new Set(phones.filter((p) => /\d/.test(p)).map(zoneOfNumber));
  const [zone] = zones;
  return zones.size === 1 && zone ? zone : null;
}

/** The clock of a country as a record names it ("Germany", "DE"). Where a company is says nothing sure about one of its people, so it is only offered. */
export function zoneOfCountry(country: string | null): string | null {
  const named = country?.trim().toLowerCase();
  if (!named) return null;
  const names = new Intl.DisplayNames(["en"], { type: "region" });
  const code = named === "uk" ? "GB" : Object.keys(ONE_CLOCK).find((c) => c.toLowerCase() === named || names.of(c)?.toLowerCase() === named);
  return (code && ONE_CLOCK[code]?.[1]) || null;
}
