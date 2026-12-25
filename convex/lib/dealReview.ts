/**
 * Why an open deal needs a decision in the weekly deal review (convex/dealReview.ts). The date, stale and closing-soon
 * reasons are the audit's own checks (engine/src/rules.ts) on the workspace's own limits, asked of the last contact
 * Canon knows of. Pure.
 */
import { closeDatePassed, closingSoonIdle, staleFor } from "../../engine/src/rules.ts";
import type { GtmPolicy } from "../../engine/src/types.ts";
import { stageOf, type Pipeline } from "./pipelines.ts";

/** The audit rule's id, except `nothing-planned`, which only this review asks. */
export type ReviewReason = "past-close-date" | "closing-soon-inactive" | "stale-deal" | "nothing-planned";
const ORDER: readonly ReviewReason[] = ["past-close-date", "closing-soon-inactive", "stale-deal", "nothing-planned"];

/** A deal spoken about, or added, less than a week ago may still have nothing planned. */
export const QUIET_DAYS = 7;
/** How long "Still fine" holds. */
export const PUT_OFF_DAYS = 7;
const DAY = 86_400_000;

export type ReviewFacts = {
  closeDate: string | null;
  /** What Canon knows of the contact and plans on it; null when the reader's role hides some of that, so nothing is said about it. */
  activity: { lastContactAt: number | null; planned: boolean } | null;
  addedAt: number;
};

/** The reasons, most pressing first; none for a deal that is fine. `off`: the audit rules the workspace turned off. */
export function reviewReasons({ closeDate, activity, addedAt }: ReviewFacts, policy: GtmPolicy, off: readonly string[] = []): ReviewReason[] {
  const found = new Set<ReviewReason>();
  if (closeDatePassed({ closeDate: closeDate ?? undefined }, policy.today)) found.add("past-close-date");
  // With a follow-up or a meeting ahead, nobody forgot it.
  if (activity && !activity.planned) {
    const since = activity.lastContactAt ?? addedAt;
    const deal = { closeDate: closeDate ?? undefined, lastActivityAt: new Date(since).toISOString() };
    if (closingSoonIdle(deal, policy)) found.add("closing-soon-inactive");
    if (staleFor(deal, policy) !== null) found.add("stale-deal");
    if (Date.parse(policy.today) - Date.parse(deal.lastActivityAt.slice(0, 10)) >= QUIET_DAYS * DAY) found.add("nothing-planned");
  }
  return ORDER.filter((r) => found.has(r) && !off.includes(r));
}

/**
 * The save that puts a deal back as it was before a change of stage, or null when it would be refused or leave the deal
 * closed: a retired stage takes no deals, and only the forecast says a deal with no stage is open. `may`: the fields the
 * person can set.
 */
export function stageUndo(was: { stage: string | null; forecastCategory: string | null; probability: number | null }, pipelines: readonly Pipeline[], may: (field: string) => boolean): Record<string, string | number | null> | null {
  if (was.stage === null ? !may("forecastCategory") : !stageOf(pipelines, was.stage)?.stage.active) return null;
  return { stage: was.stage, ...(may("forecastCategory") && { forecastCategory: was.forecastCategory }), ...(may("probability") && { probability: was.probability }) };
}

/** The calendar day `days` after `day` (YYYY-MM-DD). */
export const dayAfter = (day: string, days: number) => new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10);

type Order = { id: string; reasons: readonly ReviewReason[]; closeDate: string | null; lastContactAt: number | null };
/** Passed close dates first, the longest passed on top, then the soonest to close, then whoever waited longest for contact. */
export function byUrgency(a: Order, b: Order): number {
  const place = (d: Order) => ORDER.indexOf(d.reasons[0]);
  const dated = a.reasons[0] === "past-close-date" || a.reasons[0] === "closing-soon-inactive";
  return place(a) - place(b) || (dated ? (a.closeDate ?? "").localeCompare(b.closeDate ?? "") : 0)
    || (a.lastContactAt ?? 0) - (b.lastContactAt ?? 0) || a.id.localeCompare(b.id);
}
