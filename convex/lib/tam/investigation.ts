export const INVESTIGATION_TRIGGERS = {
  manual: { planningMoves: ["awaiting_start", "done", "failed"], planned: "awaiting_start", freeOnly: false, capCredits: 500 },
  signup: { planningMoves: ["running", "done", "failed"], planned: "running", freeOnly: true, capCredits: 500 },
} as const;
export type InvestigationTrigger = keyof typeof INVESTIGATION_TRIGGERS;
export const INVESTIGATION_MOVES = {
  planning: ["awaiting_start", "done", "failed"],
  awaiting_start: ["running", "done", "failed"],
  running: ["paused_at_cap", "done", "failed"],
  paused_at_cap: ["running", "done", "failed"],
  done: [], failed: [],
} as const;
export type InvestigationStatus = keyof typeof INVESTIGATION_MOVES;
export type PlanSource = { kind: "directory" | "people_phrase" | "catalog"; ref: string; label: string; estimatedCompanies: number };
export type InvestigationCounts = { found: number; duplicates: number; rejected: number; kept: number };
export type InvestigationEvent = { at: number; stage: string; message: string };
export function transition(from: InvestigationStatus, to: InvestigationStatus, trigger: InvestigationTrigger = "manual"): InvestigationStatus {
  const moves: readonly string[] = from === "planning" ? INVESTIGATION_TRIGGERS[trigger].planningMoves : INVESTIGATION_MOVES[from];
  if (!moves.includes(to)) throw new Error(`Invalid investigation transition ${from} to ${to}`);
  return to;
}
/** Shown in place of a link: evidence from a job title has no page a person can open. */
export const TITLE_EVIDENCE = "Someone there has this job title";
export const PLAN_DROPPED = "Dropped before it started. Nothing was charged.";
/** Why a plan has nothing to read, and what would help. Null `searchOff` = the workspace has a key to search with. */
export function emptyPlanReason(a: { paid: boolean; model: boolean; searchOff: string | null }): string {
  const other = a.searchOff ?? 'You can still press "Find companies and buyers" on the ICP.';
  if (!a.paid) return `Canon can't map a market here. It checks each company's website with paid lookups, and those are off. Whoever runs this Canon can turn them on. ${other}`;
  if (!a.model) return `Canon can't map a market here. It checks each company's website with an AI model, and this Canon has none set up. ${other}`;
  return a.searchOff ?? 'Canon found no directory, job title or public register to look for these companies in. Add job titles to the ICP, or press "Find directories" on the ICPs page, then map again.';
}
export function endedReason(c: InvestigationCounts, spent: number): string {
  const companies = (n: number) => `${n} ${n === 1 ? "company" : "companies"}`;
  if (c.kept) return `${companies(c.kept)} kept for review. ${spent} ${spent === 1 ? "credit" : "credits"} charged. Unused reserved credits returned.`;
  if (!c.found) return "The sources in this plan returned no companies. Nothing was charged. Change the ICP's job titles or market, then map again.";
  return `Canon found ${companies(c.found)} but kept none: ${c.duplicates} already in your workspace or listed twice, ${c.rejected} without a website it could confirm. Nothing was charged. Change the ICP's job titles or market, then map again.`;
}
export function creditReservation(estimate: number, cap: number, spent = 0): number {
  if (![estimate, cap, spent].every((n) => Number.isSafeInteger(n) && n >= 0) || cap < 1) throw new Error("Invalid credit budget");
  return Math.max(0, Math.min(estimate - spent, cap - spent));
}
export function appendEvent(events: readonly InvestigationEvent[], event: InvestigationEvent): InvestigationEvent[] {
  return [...events, { ...event, message: event.message.slice(0, 600) }].slice(-48);
}
