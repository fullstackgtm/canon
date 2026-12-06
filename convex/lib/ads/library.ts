"use node";
import { adMetrics, adsRequest, type Ad, type AdMetrics } from "../../../modules/kernel/ads.ts";
import { tregCall, paidCallsAllowed, type TregReceipt } from "../treg";
const obj = (v: unknown): Record<string, unknown> => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};
export const ADS_CALL_USD = 0.003;
export const ADS_MAX_CALLS = 13;
export async function readAdLibrary(raw: Record<string, unknown>, opts: { fake: boolean; orgId: string; token?: string; now?: number; fetchImpl?: typeof fetch; onPaid?: (receipt: TregReceipt) => Promise<void> }): Promise<AdMetrics[]> {
  const request = adsRequest(raw), now = opts.now ?? Date.now();
  if (opts.fake) return [adMetrics(request.pageIds?.[0] ?? "100001", request.name ?? "Fable Orchard", 112, [10,40,100,164].map((age,i) => ({ ad_archive_id: `90000${i}`, start_date: now/1000-age*86400, publisher_platform: ["facebook", "instagram"], snapshot: { display_format: "VIDEO", body: { text: i < 3 ? "Grow a brighter morning" : "Pick your next adventure" } } })), now, request.country)];
  if (!paidCallsAllowed()) throw new Error("Ad Library paid sources are off on this deployment.");
  if (!opts.token) throw new Error("Ad Library requires the treg token.");
  let calls = 0;
  const call = async (endpoint: string, args: { body?: unknown; query?: Record<string,string> }) => {
    if (++calls > ADS_MAX_CALLS) throw new Error("Ad Library run ceiling reached.");
    const res = await tregCall({ token: opts.token!, endpoint, ...args, meta: { customer: opts.orgId, feature: "ads_library" }, maxCostUsd: ADS_CALL_USD, baseUrl: process.env.TREG_BASE_URL, fetchImpl: opts.fetchImpl, onResponse: opts.onPaid });
    if (res.status < 200 || res.status >= 300) throw new Error(`Ad Library provider failed (${res.status}).`);
    return obj(res.body);
  };
  let pages = request.pageIds?.map(pageId => ({ pageId, name: request.name ?? pageId }));
  if (!pages) {
    const query = request.name || request.domain!.replace(/^www\./, "").split(".")[0];
    const body = await call("anyapi.facebook.search_companies", { body: { query } });
    const output = obj(body.output);
    const rows = output.found === false ? [] : obj(output.data).companies;
    if (!Array.isArray(rows)) throw new Error("Ad Library company search returned an invalid response.");
    const normalize = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
    pages = rows.map(obj).filter(p => p.verification === "BLUE_VERIFIED" || p.verification_status === "BLUE_VERIFIED" || p.is_verified === "BLUE_VERIFIED").filter(p => normalize(String(p.name ?? "")) === normalize(query)).map(p => ({ pageId: String(p.pageId ?? ""), name: String(p.name) })).filter(p => /^\d{1,30}$/.test(p.pageId));
    pages = [...new Map(pages.map(p => [p.pageId,p])).values()].slice(0,3);
  }
  const result: AdMetrics[] = [];
  for (const page of pages) {
    const ads: Ad[] = []; let cursor = "", total: number | undefined;
    const seen = new Set<string>();
    for (let i = 0; i < 4; i++) {
      const body = await call("scrapecreators.x.v1-facebook-adlibrary-company-ads", { query: { pageId: page.pageId, status: "ACTIVE", trim: "true", country: request.country, ...(cursor ? { cursor } : {}) } });
      if (!Array.isArray(body.results)) throw new Error("Ad Library returned invalid ads.");
      if (i === 0) { total = typeof body.searchResultsCount === "number" ? body.searchResultsCount : undefined; if (!Number.isSafeInteger(total) || total! < 0) throw new Error("Ad Library returned no active count."); }
      for (const value of body.results.slice(0,1000)) {
        const raw = obj(value), snapshot = obj(raw.snapshot), body = obj(snapshot.body);
        if (!/^[0-9]+$/.test(String(raw.ad_archive_id ?? "")) || typeof raw.start_date !== "number") continue;
        ads.push({ ad_archive_id: String(raw.ad_archive_id), start_date: raw.start_date,
          publisher_platform: Array.isArray(raw.publisher_platform) ? raw.publisher_platform.filter((p): p is string => typeof p === "string") : [],
          snapshot: { display_format: typeof snapshot.display_format === "string" ? snapshot.display_format : "unknown", body: { text: typeof body.text === "string" ? body.text : "" } } });
      }
      cursor = typeof body.cursor === "string" ? body.cursor : "";
      if (!cursor || seen.has(cursor)) break;
      seen.add(cursor);
    }
    result.push(adMetrics(page.pageId, page.name, total!, ads, now, request.country));
  }
  return result;
}
