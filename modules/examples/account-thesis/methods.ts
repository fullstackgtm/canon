import type { ReadDoc } from "../../kernel/calls.ts";

export type Method = { label: string; detects: string; source: "web.search" | "jobs" | "ads.library"; params: string[]; enabled: boolean; status: "proposed" | "approved" | "retired"; origin: "builtin" | "proposed" | "manual"; approvedBy?: string; approvedAt?: number };
export const BUILTINS: Array<Method & { key: string }> = [
  { key: "executive-and-earnings", label: "Executive and earnings language", detects: "Leadership describes an operational constraint.", source: "web.search", params: ["{company} earnings call transcript {year}", "{company} investor day marketing {year}"] },
  { key: "trade-press", label: "Trade press", detects: "Industry coverage describes a costly operational problem.", source: "web.search", params: ["{company} trade press operational challenges {year}"] },
  { key: "own-job-posts", label: "Own job mandates", detects: "The company is hiring to fix an operational gap.", source: "jobs", params: [] },
  { key: "ad-library", label: "Ad Library", detects: "Active creative volume and reuse suggest a creative operations problem.", source: "ads.library", params: ["ALL"] },
].map(m => ({ ...m, enabled: true, status: "approved", origin: "builtin", approvedBy: "builtin", approvedAt: 0 })) as Array<Method & { key: string }>;

export function methodInput(raw: Record<string, unknown>): Pick<Method, "label" | "detects" | "source" | "params"> {
  const label = String(raw.label ?? "").trim(), detects = String(raw.detects ?? "").trim();
  if (!label || label.length > 200 || !detects || detects.length > 500 || !["web.search", "jobs", "ads.library"].includes(String(raw.source))) throw new Error("Supply a label, a problem class and an available source.");
  const params = typeof raw.params === "string" ? raw.params.split("\n").map(s => s.trim()).filter(Boolean) : raw.params as string[];
  if (!Array.isArray(params) || params.length > 4 || params.some(p => typeof p !== "string" || !p.trim() || p.length > 200 || /[{}]/.test(p.replace(/\{(company|domain|year)\}/g, "")))) throw new Error("Use up to four templates with only {company}, {domain} and {year} placeholders.");
  if (raw.source === "web.search" && !params.length) throw new Error("Search needs a query template.");
  if (raw.source === "ads.library" && (params.length !== 1 || !/^(ALL|[A-Z]{2})$/.test(params[0]))) throw new Error("Ad Library params must be ALL or a two-letter country code.");
  return { label, detects, source: raw.source as Method["source"], params };
}
export type PlannedMethod = { key: string; label: string; detects: string; source: string; params: string[]; skipped: string };
export function researchPlan(docs: ReadDoc[], company: string, domain: string, year: number): PlannedMethod[] {
  let searches = 0, jobs = 0, ads = 0;
  const rank = (key: string) => { const i = BUILTINS.findIndex(m => m.key === key); return i < 0 ? BUILTINS.length : i; };
  return docs.filter(d => d.data.status === "approved" && d.data.enabled === true).sort((a,b) => rank(a.key)-rank(b.key) || a.key.localeCompare(b.key)).map(d => {
    const m = methodInput(d.data);
    const params = m.params.map(p => p.replace(/\{(company|domain|year)\}/g, (_, k: string) => ({company,domain,year:String(year)})[k]!).slice(0,200));
    let skipped = "";
    if (m.source === "web.search") { if (searches + params.length > 4) skipped = "Global four-query cap"; else searches += params.length; }
    if (m.source === "jobs" && jobs++) skipped = "Global one jobs query / ten rows cap";
    if (m.source === "ads.library" && ads++) skipped = "Global one Ad Library request cap";
    return { key: d.key, ...m, params, skipped };
  });
}
