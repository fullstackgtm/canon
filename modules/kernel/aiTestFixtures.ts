import type { ReadValue } from "./calls.ts";

/** Explicit no-network model fixtures, selected only by fakeAnswer, never the live transport. */
export function accountThesisFixture(reads: Record<string, ReadValue>): Record<string, unknown> {
  const page = (reads.pages as Array<{ url: string; text: string }> ?? [])[0];
  const ad = (reads.ads as { pages?: Array<{ metricLine: string; url: string }> } | undefined)?.pages?.[0];
  return {
    watchNext: Array.from({ length: 3 }, (_, i) => {
      const run = reads.run as { data?: Record<string, unknown> } | undefined;
      const plan = run?.data?.researchPlan as Array<{ key: string; source: string; skipped: string }> | undefined;
      const method = plan?.find(m => !m.skipped && m.source === "web.search") ?? plan?.find(m => !m.skipped);
      return { methodKey: method?.key ?? "executive-and-earnings", lookFor: `Test fixture: purchasing mandate changes ${i + 1}`, meaning: "weakens", evidenceUrl: method?.source === "jobs" || method?.source === "ads.library" ? "" : page?.url ?? "" };
    }),
    triggerClass: "handoff",
    trigger: "Test fixture: inventory replenishment decisions span manufacturing teams. No AI ran.",
    strength: "indirect",
    ownerPersona: "Test fixture: operations manager",
    costOfInaction: "Test fixture: stock decisions may wait for purchasing handoffs.",
    whyNow: "Test fixture only; no real timing has been established.",
    observation: "Test fixture: regional manufacturing teams manage stock and purchasing.",
    question: "Test fixture: do replenishment decisions wait on purchasing handoffs, or is that already handled?",
    disproofs: ["Replenishment is already coordinated across teams.", "Purchasing handoffs do not delay stock decisions."],
    candidates: [{ trigger: "Test fixture: factory scheduling may be the constraint instead.", strength: "speculative" }],
    evidence: page ? [{ quote: page.text.split("\n")[0].slice(0, 150), url: page.url, sourceKind: "test-fixture", methodKey: "executive-and-earnings", verified: false }, ...(ad ? [{ quote: ad.metricLine, url: ad.url, sourceKind: "ad_library", methodKey: "ad-library", verified: false }] : [])] : [],
  };
}
