export type AdsRequest = { name?: string; domain?: string; pageIds?: string[]; country: string };
export type Ad = { ad_archive_id: string; start_date: number; publisher_platform?: string[]; snapshot?: { display_format?: string; body?: { text?: string } } };
export type AdMetrics = { pageId: string; name: string; url: string; totalActive: number; sampled: number; under30: number; days30to90: number; over90: number; medianAge: number; oldestAge: number; distinctCopyRatio: number; repeatedLine: string; repeatedCount: number; formats: string; platforms: string; examples: string[]; metricLine: string; ageCounts: string };
export type AdsResult = { pages: AdMetrics[]; skipped: string };
export function adsRequest(raw: Record<string, unknown>): AdsRequest {
  const name = typeof raw.name === "string" ? raw.name.trim() : "", domain = typeof raw.domain === "string" ? raw.domain.trim() : "";
  const pageIds = raw.pageIds;
  if (pageIds !== undefined && (!Array.isArray(pageIds) || !pageIds.length || pageIds.length > 3 || pageIds.some(p => typeof p !== "string" || !/^\d{1,30}$/.test(p)))) throw new Error("Ad Library needs 1–3 numeric page ids.");
  if (!pageIds && !name && !domain) throw new Error("Ad Library needs a company name, domain or page ids.");
  if (name.length > 300 || domain.length > 253) throw new Error("Ad Library company is too long.");
  const country = raw.country ?? "ALL";
  if (typeof country !== "string" || !/^(ALL|[A-Z]{2})$/.test(country)) throw new Error("Ad Library country must be ALL or a two-letter code.");
  return { ...(name ? { name } : {}), ...(domain ? { domain } : {}), ...(pageIds ? { pageIds: [...new Set(pageIds as string[])] } : {}), country };
}
export function adMetrics(pageId: string, name: string, totalActive: number, ads: Ad[], now: number, country = "ALL"): AdMetrics {
  const unique = [...new Map(ads.filter(a => a.ad_archive_id && Number.isFinite(a.start_date) && a.start_date > 0 && a.start_date * 1000 <= now).map(a => [a.ad_archive_id, a])).values()];
  const ages = unique.map(a => Math.floor((now - a.start_date * 1000) / 86400000)).sort((a,b) => a-b);
  const copies = new Map<string, number>(), formats = new Map<string, number>();
  for (const a of unique) {
    const text = (a.snapshot?.body?.text ?? "").trim().replace(/\s+/g, " ");
    if (text) copies.set(text, (copies.get(text) ?? 0) + 1);
    const format = a.snapshot?.display_format ?? "unknown"; formats.set(format, (formats.get(format) ?? 0) + 1);
  }
  const repeated = [...copies].sort((a,b) => b[1]-a[1] || a[0].localeCompare(b[0]))[0];
  const under30 = ages.filter(a => a < 30).length, over90 = ages.filter(a => a > 90).length, days30to90 = ages.length-under30-over90;
  const oldestAge = ages.at(-1) ?? 0, medianAge = ages.length ? (ages[Math.floor((ages.length-1)/2)] + ages[Math.floor(ages.length/2)]) / 2 : 0;
  const oldest = [...unique].sort((a,b) => a.start_date-b.start_date)[0];
  const repeatedAd = unique.find(a => (a.snapshot?.body?.text ?? "").trim().replace(/\s+/g, " ") === repeated?.[0]);
  return { pageId, name: name.slice(0, 300), url: `https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=${country}&view_all_page_id=${pageId}`, totalActive, sampled: ages.length, under30, days30to90, over90, medianAge, oldestAge,
    distinctCopyRatio: copies.size / (unique.filter(a => a.snapshot?.body?.text?.trim()).length || 1), repeatedLine: (repeated?.[0] ?? "").slice(0, 1000), repeatedCount: repeated?.[1] ?? 0,
    formats: [...formats].map(([k,v]) => `${k}: ${v}`).join("; ").slice(0, 1000), platforms: [...new Set(unique.flatMap(a => a.publisher_platform ?? []))].sort().join(", ").slice(0, 1000),
    examples: [...new Set([oldest, repeatedAd, unique[0]].filter((a): a is Ad => !!a).map(a => `https://www.facebook.com/ads/library/?id=${encodeURIComponent(a.ad_archive_id)}`))],
    metricLine: `${totalActive} active ads; ${over90} of ${ages.length} sampled older than 90 days; oldest ${oldestAge} days`, ageCounts: `<30d: ${under30}; 30–90d: ${days30to90}; >90d: ${over90}` };
}
