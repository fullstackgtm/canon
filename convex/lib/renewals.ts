/**
 * When a customer comes back to the person: a month before what they bought ends or comes up again. Pure.
 *
 * The day is what someone said last: the account field `renewalDate`, or the day given when a deal was won, which stays
 * on that deal. Else it is the end of a won deal's contract, worked out from its close date and length. Both are read
 * from deals that are won now, so a win that is undone takes its day back by itself. A contract that ends no
 * later than the day someone said is not asked about again. With neither, nothing is said. docs/customers.md has the rules.
 */
import { overdueFrom } from "./callList.ts";

/** How many days ahead of the day Home says it. */
export const RENEWAL_LEAD_DAYS = 30;

/** `day` moved by days or months; a month too short for the day ends on its last. */
export function later(day: string, by: { days?: number; months?: number }): string {
  const d = new Date(`${day}T00:00:00Z`);
  if (by.days) d.setUTCDate(d.getUTCDate() + by.days);
  if (by.months) {
    const date = d.getUTCDate();
    d.setUTCMonth(d.getUTCMonth() + by.months);
    if (d.getUTCDate() !== date) d.setUTCDate(0);
  }
  return d.toISOString().slice(0, 10);
}

/** The first day Home says that something comes up on `date`. */
export const saidFrom = (date: string) => later(date, { days: -RENEWAL_LEAD_DAYS });
/** The days that are said on `today`: one long past was left, as a follow-up is (lib/callList.ts). */
export const renewalWindow = (today: string) => ({ from: overdueFrom(Date.parse(today)), to: later(today, { days: RENEWAL_LEAD_DAYS }) });

/** Longer than any contract, so a length typed in the wrong unit is no date. */
export const CONTRACT_MONTHS_MAX = 240;

export type RenewalDeal = {
  id: string; isClosed: boolean; isWon: boolean; dealType: string | null; revenueType: string | null; closeDate: string | null; contractLengthMonths: number | null;
  /** The calendar day it was added here. */
  addedOn: string;
  /** The day given when it was won, and when that was said. */
  comesUp: { date: string; at: number; on: string } | null;
};

/** The day a won deal's contract ends. Null without a length, and for a one-time sale. */
export function contractEnd(d: Pick<RenewalDeal, "isWon" | "dealType" | "revenueType" | "closeDate" | "contractLengthMonths">): string | null {
  const months = d.contractLengthMonths;
  if (!d.isWon || !d.closeDate || !months || !Number.isInteger(months) || months < 0 || months > CONTRACT_MONTHS_MAX || d.dealType === "one_time" || d.revenueType === "one_time") return null;
  return later(d.closeDate, { months });
}

/** Whether the next sale is under way or settled: a renewal, or any deal opened, or won other than as an extra, since the day came near. `after`: the day the date was set or the contract began. */
function answered(date: string, after: string | null, deals: readonly RenewalDeal[]): boolean {
  // The day a deal was added is the workspace's and today is the reader's: they can be one apart.
  const near = saidFrom(date), opened = later(near, { days: -1 });
  return deals.some((d) => {
    if (!d.isClosed) return d.dealType === "renewal" || d.addedOn >= opened;
    if (!d.closeDate || d.closeDate <= (after ?? near)) return false;
    return d.dealType === "renewal" || (d.isWon && d.dealType === "new_business" && d.closeDate >= near);
  });
}

/** The account's own date, when it was set (`setAt`, with its calendar day), where that is known. */
export type Said = { date: string | null; setAt: number | null; setOn: string | null };

/** What comes up at a customer on `today`, from its own date and the deals the reader sees there. `from`: the deal it follows from. `contract`: it is the end of that deal's contract. `saidAt`: when the day was said. */
export function renewalOf<D extends RenewalDeal>(said: Said, deals: readonly D[], today: string): { date: string; from: D | null; contract: boolean; saidAt: number } | null {
  const { from, to } = renewalWindow(today);
  const near = (day: string) => day >= from && day <= to;
  // The last word counts, so a later date set on the account replaces the one a win gave, and the other way round.
  const last = [
    ...(said.date ? [{ date: said.date, at: said.setAt ?? 0, on: said.setOn, deal: null as D | null }] : []),
    ...deals.flatMap((d) => (d.isWon && d.comesUp ? [{ ...d.comesUp, deal: d as D | null }] : [])),
  ].sort((a, b) => b.at - a.at)[0];
  if (last && near(last.date) && !answered(last.date, last.on, deals)) return { date: last.date, from: last.deal, contract: false, saidAt: last.at };
  const ends = deals.flatMap((d) => { const date = contractEnd(d); return date && near(date) && date > (last?.date ?? "") && !answered(date, d.closeDate, deals) ? [{ date, from: d, contract: true, saidAt: 0 }] : []; });
  return ends.sort((a, b) => a.date.localeCompare(b.date))[0] ?? null;
}
