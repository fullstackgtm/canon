/**
 * What closing or reopening a deal in Canon does to the rest of it (docs/record-api.md, "Closing a deal"). Every
 * edit a person, an agent or a rule makes passes here (convex/deals.ts saveDealEdit); a CRM's sync and a file's rows
 * keep the dates they carry. Pure: no database access, no clock.
 */
import type { FactValue } from "./canon/policy";

/** What an undo puts back: the fields a closing edit changes, itself or through its stage (`amount` only once the step after it set one). */
export const CLOSING_FIELDS = ["stage", "forecastCategory", "probability", "amount", "closeDate", "lossReason"] as const;
type Held = { stage?: string; forecastCategory?: string; probability?: number; amount?: number; closeDate?: string; lossReason?: string };
/**
 * `from`: the deal as the edit found it. `openCloseDate`: the day it was expected to close while it was open. `at` and
 * `version`: the save that closed it. `to`: the deal as that save, and the step after it, left it.
 */
export type Closing = { at?: number; version?: number; openCloseDate?: string; from: Held; to?: Held };
type ClosableDeal = Held & { closeDate: string; isClosed: boolean; isWon: boolean; closing?: Closing };
type Values = Record<string, FactValue>;

/** A deal's closing fields, without those it has no value for. */
export const heldOf = (deal: Held): Held => Object.fromEntries(CLOSING_FIELDS.flatMap((f) => (deal[f] === undefined ? [] : [[f, deal[f]]])));

const outcomeOf = (d: { isClosed: unknown; isWon: unknown }) => (d.isClosed ? (d.isWon ? "won" : "lost") : "open");
const categoryOutcome = (category: string | undefined) => (category === "closed_won" ? "won" : category === "closed_lost" ? "lost" : "open");

/**
 * `outcome` (`edit` with its stage's outcome, lib/pipelines.ts withStageOutcome) with what it leaves out. A date the
 * edit names always stands.
 * - Open to won or lost: it closed `today`.
 * - Won to lost or back: the day it closed stays.
 * - Reopened: it is expected when it was before it closed.
 * - Put back in the stage it was in before that: it has the category, probability and loss reason it had there, so an
 *   undo loses nothing its caller's role can't write.
 * - Not lost: it has no loss reason, whatever the edit says.
 * `closing` is absent when the edit does not change the outcome, and null when it reopens the deal.
 */
export function closeDeal(deal: ClosableDeal, edit: Values, outcome: Values, today: string): { values: Values; closing?: Closing | null } {
  const was = outcomeOf(deal), now = "isClosed" in outcome ? outcomeOf(outcome as { isClosed: unknown; isWon: unknown }) : was;
  if (now === was) return { values: outcome };
  const values = { ...outcome };
  const before = deal.closing?.from;
  if (before && ("stage" in edit ? edit.stage ?? undefined : deal.stage) === before.stage && categoryOutcome(before.forecastCategory) === now) {
    for (const f of ["forecastCategory", "probability", "lossReason"] as const) if (before[f] !== undefined && !(f in edit)) values[f] = before[f];
  }
  if (now !== "lost" && (deal.lossReason || values.lossReason)) values.lossReason = null;
  if (now === "open") {
    if (!("closeDate" in outcome) && deal.closing?.openCloseDate) values.closeDate = deal.closing.openCloseDate;
    return { values, closing: null };
  }
  if (was === "open" && !("closeDate" in outcome)) values.closeDate = today;
  const openCloseDate = was === "open" ? deal.closeDate : deal.closing?.openCloseDate;
  return {
    values,
    closing: {
      ...(openCloseDate ? { openCloseDate } : {}),
      from: heldOf(deal),
    },
  };
}
