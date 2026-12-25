/** What else a zone answers to in search: its raw IANA id and its long and short names ("Pacific Standard Time", "PST"). */
function zoneKeywords(zone: string): string[] {
  // January and July, so a zone answers to its standard and its daylight names (PST and PDT).
  const names = [Date.UTC(2026, 0, 15), Date.UTC(2026, 6, 15)].flatMap((at) => (["long", "short"] as const).map((timeZoneName) => {
    try {
      return new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName }).formatToParts(at).find((p) => p.type === "timeZoneName")?.value;
    } catch {
      return undefined;
    }
  }));
  return Array.from(new Set([zone, zone.replace(/_/g, " "), ...names.filter((n): n is string => !!n)]));
}
/** Every IANA zone the browser knows, grouped by region (America, Europe, ...), with the saved one kept if it isn't listed. */
export function timezoneOptions(current: string) {
  const zones: string[] = typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : [];
  const all = zones.includes(current) || !current ? zones : [current, ...zones];
  const region = (zone: string) => (zone.includes("/") ? zone.slice(0, zone.indexOf("/")) : "Other");
  return [...all]
    .sort((a, b) => region(a).localeCompare(region(b)) || a.localeCompare(b))
    .map((zone) => ({ value: zone, label: zone.replace(/_/g, " ").replace(/\//g, " / "), group: region(zone), keywords: zoneKeywords(zone) }));
}
