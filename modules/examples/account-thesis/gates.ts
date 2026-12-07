import type { AdMetrics } from "../../kernel/ads.ts";
import { quoteFound } from "../../kernel/evidence.ts";

export type Strength = "strong" | "indirect" | "speculative";
export type Evidence = { quote: string; url: string; sourceKind: string; date?: string; verified: boolean; methodKey?: string };
export type Page = { url: string; text: string };

export function gateEvidence(evidence: Evidence[], strength: Strength, pages: Page[], ads: AdMetrics[] = []) {
  const checked = evidence.map((e) => ({ ...e, verified: /^https:\/\//.test(e.url) && (e.sourceKind === "ad_library" ? ads.some(a => a.sampled > 0 && a.url === e.url && a.metricLine === e.quote) : pages.some((p) => p.url === e.url && quoteFound(e.quote, p.text))) }));
  if (!checked.some((e) => e.verified)) throw new Error("No verbatim evidence from a fetched page or recorded ad metric. No thesis was saved.");
  return { evidence: checked, strength: strength === "strong" && (checked.some((e) => !e.verified) || !checked.some(e => e.verified && e.sourceKind !== "ad_library")) ? "indirect" as const : strength };
}

export function checkOpener(observation: string, question: string, productName: string): string[] {
  const text = `${observation} ${question}`.toLowerCase();
  const problems: string[] = [];
  if (!observation.trim() || !question.trim()) problems.push("An observation and diagnostic question are required.");
  const name = productName.trim().toLowerCase();
  if (!name) problems.push("Name the seller's product so the opener can leave it out.");
  else if (new RegExp(`(^|[^\\p{L}\\p{N}])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^\\p{L}\\p{N}])`, "u").test(text)) problems.push("Remove the seller product name from the opener.");
  if (/\b(demo|book a meeting|our (platform|solution|product)|we (help|offer)|revolutionize|unlock|supercharge|best.in.class)\b/i.test(text)) problems.push("Remove pitch language from the opener.");
  if (!/\bor (?:is (?:that|this) already (?:handled|solved|covered)|have you already (?:handled|solved|covered) (?:that|this)|am i (?:off|missing something))\?\s*$/i.test(question)) problems.push("End the question with an escape hatch, such as: or is that already handled?");
  return problems;
}

export function personGrade(status: unknown, note: unknown, userId: string, now: number) {
  if (userId === "system" || !["confirmed", "disproved"].includes(String(status))) throw new Error("A member must grade this thesis.");
  if (typeof note !== "string" || !note.trim()) throw new Error("Record the buyer's words or why you graded it.");
  return { status: status as "confirmed" | "disproved", note: note.trim(), by: userId, at: now };
}
