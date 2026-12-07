import type { ReadDoc } from "../../kernel/calls.ts";
import type { Evidence } from "./gates.ts";
import type { PlannedMethod } from "./methods.ts";

export const TRIGGER_CLASSES = ["capacity", "cost", "compliance", "reliability", "handoff", "adoption", "leadership-change", "other"] as const;
export function triggerClass(value: unknown): string {
  const key = String(value ?? "").trim().toLowerCase().replace(/[ _]+/g, "-");
  return TRIGGER_CLASSES.some(c => c === key) ? key : "unclassified";
}
export function verifiedMethods(evidence: Evidence[], plan: PlannedMethod[]): string[] {
  return [...new Set(evidence.filter(e => e.verified).flatMap(e => plan.filter(m => !m.skipped && m.key === e.methodKey && (e.sourceKind === "ad_library" ? m.source === "ads.library" : m.source === "web.search")).map(m => m.key)))].sort();
}
export type LearningGroup = { key: string; label: string; kind: "trigger" | "method"; parts: string[]; known: boolean; written: number; graded: number; confirmed: number; disproved: number; untested: number; rate: number | null; rateText: string };
export function aggregateTheses(rows: ReadDoc[], visibleIds: readonly string[]) {
  const allowed = new Set(visibleIds);
  const versions = new Map<string, ReadDoc>();
  for (const row of rows) if (allowed.has(String(row.data.companyId))) versions.set(`${row.data.companyId}|${row.data.version}`, row);
  const groups = new Map<string, LearningGroup>();
  const members = new Map<string, ReadDoc[]>();
  let unknownMethods = 0;
  for (const row of versions.values()) {
    const d = row.data;
    const cls = triggerClass(d.triggerClass);
    const icps = Array.isArray(d.icpIds) ? [...new Set(d.icpIds.map(String))] : ["unknown"];
    const methods = Array.isArray(d.verifiedMethods) ? [...new Set(d.verifiedMethods.map(String))] : [];
    if (!Array.isArray(d.verifiedMethods)) unknownMethods++;
    const dimensions = [...(icps.length ? icps : ["none"]).map(icp => ({ kind: "trigger" as const, parts: [cls, icp], known: cls !== "unclassified" && icp !== "unknown", label: `${cls} × ${icp}` })), ...methods.map(method => ({ kind: "method" as const, parts: [method], known: true, label: method }))];
    for (const dim of dimensions) {
      const key = JSON.stringify([dim.kind, ...dim.parts]).split("").map(c => c.charCodeAt(0).toString(16).padStart(4, "0")).join("");
      const g = groups.get(key) ?? { key, label: dim.label, kind: dim.kind, parts: dim.parts, known: dim.known, written: 0, graded: 0, confirmed: 0, disproved: 0, untested: 0, rate: null, rateText: "" };
      g.written++;
      const grade = d.grade as { status?: string; by?: string; note?: string } | undefined;
      if (grade && grade.by && grade.by !== "system" && grade.note?.trim() && (grade.status === "confirmed" || grade.status === "disproved")) { g[grade.status]++; g.graded++; }
      else g.untested++;
      groups.set(key, g);
      members.set(key, [...(members.get(key) ?? []), row]);
    }
  }
  for (const g of groups.values()) {
    g.rate = g.known && g.graded >= 5 ? g.confirmed / g.graded : null;
    g.rateText = !g.known ? `Unknown class or ICP: ${g.confirmed}/${g.graded} graded` : g.rate === null ? `Thin: ${g.confirmed}/${g.graded} graded (need 5)` : `${Math.round(g.rate * 100)}% (${g.confirmed}/${g.graded} graded)`;
  }
  return { groups: [...groups.values()].sort((a,b) => (b.rate ?? -1) - (a.rate ?? -1) || a.key.localeCompare(b.key)), members, unknownMethods, versions: versions.size };
}
