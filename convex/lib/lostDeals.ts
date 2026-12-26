/**
 * When a lost buyer is worth trying again (docs/lost-deals.md has the rule in words). Pure.
 *
 * The day a person said comes first. Without one it is the deal's close date plus a wait that depends on the words on
 * record for the loss, and only on those: nothing is worked out from anything else. Either way nobody is chased who was
 * spoken with lately.
 */
import { hiddenFields, may, type Access } from "./access.ts";
import { later } from "./renewals.ts";

/** Months left alone after a loss, by what its reason says. `unknown`: no reason, or one that says neither. */
export const WAIT_MONTHS = { timing: 3, unknown: 6, competitor: 10 } as const;
/** A loss longer ago than this is only listed on a day someone said. */
export const LOST_MONTHS_MAX = 24;
/** Nobody anyone was in touch with in this many days is listed. */
export const QUIET_DAYS = 90;

export type Wait = keyof typeof WAIT_MONTHS;

const NEVER = /\b(?:duplicate|dup|dupe|test|spam|junk|created (?:by|in) (?:mistake|error)|out of business|went bankrupt|bankrupt(?:cy)?|closed down|ceased trading|not a (?:good )?fit|bad fit|poor fit|no fit|not qualified|unqualified|disqualified)\b/i;
const COMPETITOR = /\b(?:competitors?|competition|incumbent|status quo|(?:went|gone|going|signed|stayed|staying|chose|choosing) with|other vendor|another (?:vendor|provider|supplier|tool|solution)|existing (?:vendor|provider|supplier|tool|solution))\b/i;
const TIMING = /\b(?:timing|bad time|not (?:right )?now|no decision|undecided|postponed?|delayed|on hold|later|budgets?|no money|funding|froze|frozen|freeze|next (?:year|quarter)|(?:went|gone|going) (?:dark|silent|quiet)|no (?:response|answer|reply)|unresponsive|non[- ]?responsive|priorit(?:y|ies))\b/i;

/** What the words on record say about trying again; null: not to, by themselves. */
export function waitOf(reason: string | null): Wait | null {
  if (!reason) return "unknown";
  // A CRM's own value for a choice: "went_with_competitor".
  const words = reason.replace(/[_/]+/g, " ");
  if (NEVER.test(words)) return null;
  // A buyer who has just bought elsewhere has a contract to see out, whatever else is said.
  return COMPETITOR.test(words) ? "competitor" : TIMING.test(words) ? "timing" : "unknown";
}

/** What a person said about trying a deal again: the day, or null for never. */
export type TryAgain = { on: string | null; at: number };
export type LostDeal = { closeDate: string; reason: string | null; tryAgain: TryAgain | null };

/** The first day a loss is worth going back to, `said` when a person chose it; null: never. */
export function backOn({ closeDate, reason, tryAgain }: LostDeal): { on: string; said: boolean } | null {
  if (tryAgain) return tryAgain.on === null ? null : { on: tryAgain.on, said: true };
  const wait = waitOf(reason);
  return wait && { on: later(closeDate, { months: WAIT_MONTHS[wait] }), said: false };
}

/** The close dates a loss with no day said can have to be listed on `today`. `to` is up to three days late, as November 30 and three months is February 28: `isTime` decides. */
export const lostWindow = (today: string) => ({ from: later(today, { months: -LOST_MONTHS_MAX }), to: later(later(today, { months: -Math.min(...Object.values(WAIT_MONTHS)) }), { days: 3 }) });

/** Whether it is time on `today`, before asking when anyone last spoke with them. */
export function isTime(deal: LostDeal, today: string): boolean {
  const back = backOn(deal);
  return back !== null && back.on <= today && (back.said || deal.closeDate >= lostWindow(today).from);
}

/** Whether they were left alone long enough. Being in touch since the day someone said answers it, for as long. */
export function isQuiet(deal: LostDeal, lastContactAt: number | null, now: number): boolean {
  if (lastContactAt === null || now - lastContactAt >= QUIET_DAYS * 86_400_000) return true;
  const back = backOn(deal);
  return Boolean(back?.said && lastContactAt < Date.parse(back.on));
}

const NEEDED = ["isClosed", "isWon", "stage", "forecastCategory", "closeDate", "companyId"];
/** Whether a role may be told which deals are lost. One that can't tell which, when, or at which company is told nothing. */
export const seesLosses = (access: Access) => may(access, "deal", "read") && !hiddenFields(access, "deal").some((f) => NEEDED.includes(f));

/** Header words of a field that keeps why a deal was lost, as a file's columns are matched (lib/objects/csvMove.ts). */
const REASON_FIELD = /^(?:deal|opportunity)?(?:closed?)?(?:lost|loss)reasons?$|^reasons?(?:for)?(?:closed)?(?:lost|loss)$|^whylost$/;
/** Whether a custom deal field's label or name says that it keeps the reason. */
export const isReasonField = (field: { apiName: string; label: string }) =>
  [field.label, field.apiName.replace(/^custom\./, "")].some((name) => REASON_FIELD.test(name.toLowerCase().replace(/[^a-z]/g, "")));

/** A field of the workspace's own that keeps why a deal was lost, with its choices' labels. A CRM's own reason field arrives as one. */
export type ReasonField = { field: string; words: Record<string, string> };
/** Why a deal was lost, in the words on record: Canon's own field first. */
export function reasonOf(values: Readonly<Record<string, unknown>>, fields: readonly ReasonField[]): string | null {
  const text = (x: unknown) => (typeof x === "string" && x.trim() ? x.trim() : null);
  for (const said of [text(values.lossReason), ...fields.map(({ field, words }) => { const x = text(values[field]); return x && (words[x] ?? x); })]) if (said) return said;
  return null;
}
