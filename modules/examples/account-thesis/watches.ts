import { quoteFound } from "../../kernel/evidence.ts";
import type { Evidence, Page } from "./gates.ts";
import type { PlannedMethod } from "./methods.ts";

export type WatchProposal = { methodKey: string; lookFor: string; meaning: "strengthens" | "weakens" | "retires"; evidenceUrl: string };
export type Watch = WatchProposal & { thesisVersion: number; source: string; params: string[]; baseline: string[]; active: boolean; lastChecked: number; change: string; lastResult?: string };
const titles = (jobs: Page[], keywords: string[]) => [...new Set(jobs.map(j => j.text.split("\n")[0].trim()).filter(t => !keywords.length || keywords.some(k => t.toLowerCase().includes(k.toLowerCase()))))].sort();

export function deriveWatches(proposals: unknown, plan: PlannedMethod[], evidence: Evidence[], jobs: Page[], version: number): { watches: Watch[]; note: string } {
  if (!Array.isArray(proposals)) return { watches: [], note: "No usable watch proposals were returned. Run the thesis again to derive watches." };
  const watches: Watch[] = [], dropped: string[] = [];
  for (const [i, raw] of proposals.entries()) {
    const p = raw as Partial<WatchProposal> | null;
    const method = p && plan.find(m => m.key === p.methodKey && !m.skipped);
    const quotes = evidence.filter(e => e.verified && e.url === p?.evidenceUrl && e.sourceKind !== "ad_library");
    let reason = "";
    if (!method || !["web.search", "jobs", "ads.library"].includes(method.source)) reason = "method did not run";
    else if (typeof p?.lookFor !== "string" || !p.lookFor.trim() || !["strengthens", "weakens", "retires"].includes(String(p.meaning))) reason = "missing change or meaning";
    else if (method.source === "web.search" && !quotes.length) reason = "URL has no verified evidence from this run";
    else if (watches.length === 6) reason = "six-watch cap";
    if (reason) { dropped.push(`Watch ${i + 1} dropped: ${reason}.`); continue; }
    const proposal: WatchProposal = { methodKey: method!.key, lookFor: p!.lookFor!, meaning: p!.meaning!, evidenceUrl: typeof p!.evidenceUrl === "string" ? p!.evidenceUrl : "" };
    watches.push({ ...proposal, thesisVersion: version, source: method!.source, params: method!.source === "web.search" ? [proposal.evidenceUrl] : method!.params, baseline: method!.source === "jobs" ? titles(jobs, method!.params) : method!.source === "web.search" ? quotes.map(e => e.quote) : evidence.filter(e => e.verified && e.sourceKind === "ad_library").map(e => e.quote), active: true, lastChecked: 0, change: "", lastResult: "" });
  }
  if (proposals.length < 3) dropped.push("Fewer than three watches were proposed; valid watches were kept.");
  if (!watches.length) dropped.push("No active watches. Run the thesis again to derive watches.");
  return { watches, note: dropped.join(" ").slice(0, 2000) };
}

export function lifecycle(watches: Watch[], version: number, stopped: boolean): Watch[] {
  return watches.map(w => ({ ...w, active: w.active && w.thesisVersion === version && !stopped }));
}
export function watchInputs(watches: Watch[], domain: string) {
  const active = watches.filter(w => w.active);
  return { checkUrls: [...new Set(active.filter(w => w.source === "web.search").flatMap(w => w.params))].slice(0, 6), checkDomain: active.some(w => w.source === "jobs") ? domain : "" };
}
export function diffWatches(watches: Watch[], rows: Array<Page & { kind: string }>, now: number): { watches: Watch[]; hits: Watch[] } {
  const hits: Watch[] = [];
  const checked = watches.map(w => {
    if (!w.active || w.source === "ads.library") return w;
    let detail = "";
    if (w.source === "jobs") {
      if (!rows.some(r => r.kind === "jobs-read")) return { ...w, lastChecked: now, change: w.change || "Jobs unavailable; baseline retained." };
      const current = titles(rows.filter(r => r.kind === "job"), w.params);
      const added = current.filter(t => !w.baseline.includes(t));
      const removed = w.baseline.filter(t => !current.includes(t));
      if (added.length || removed.length) detail = `Sampled titles added: ${added.join("; ") || "none"}. Removed: ${removed.join("; ") || "none"}.`;
    } else {
      const page = rows.find(r => r.kind === "page" && r.url === w.params[0]);
      if (!page) return { ...w, lastChecked: now, change: w.change || "Evidence page unavailable; baseline retained." };
      const missing = w.baseline.filter(q => !quoteFound(q, page.text));
      if (missing.length) detail = `Quotes no longer found: ${missing.join("; ")}`;
    }
    const lastResult = detail ? `${w.meaning}: ${w.lookFor}. ${detail}`.slice(0, 2000) : "";
    const checked = { ...w, lastChecked: now, lastResult, change: lastResult || w.change };
    if (lastResult && lastResult !== (w.lastResult ?? w.change)) hits.push(checked);
    return checked;
  });
  return { watches: checked, hits };
}
export function expired(whyNow: string, now: number): boolean {
  return [...whyNow.matchAll(/\b\d{4}-\d{2}-\d{2}\b/g)].some(([date]) => Number.isFinite(Date.parse(date)) && Date.parse(date) + 86400000 <= now);
}
