/**
 * Whether the open deals make the quarter: what is won, what is open and due in it, and how far that is from the
 * target (convex/dealQuarter.ts). Amounts are added as they stand, in the workspace's currency only, and never weighted
 * by a chance of closing. What counts is what the Forecast module counts (its categoryOf and amountIn, which core can't
 * import; tests/callList.test.ts holds the two equal). Pure.
 */
import type { ListRow } from "./objects/listSpec.ts";
import { dealMoney } from "./pipelines.ts";

/** Why a deal is not in the totals. `earlier`: open, and its close date passed before the quarter began. */
export type LeftOutWhy = "earlier" | "no-date" | "no-amount" | "currency" | "omit";
export type NamedDeal = { id: string; name: string; closeDate: string | null; amount: number | null; currency: string | null };
/** `won`: these are won deals of the quarter; else open ones. `deals` names them, up to NAMED. */
export type LeftOut = { why: LeftOutWhy; won: boolean; count: number; deals: NamedDeal[] };
/** `amount` is null when the reader may not see amounts; then every deal counts. */
export type Side = { count: number; amount: number | null };
/**
 * What the target takes. `gap`: target less won, zero or less once reached. `short`: what is still missing if every open
 * deal due closes. `largest`: how many of the largest cover the gap; null when it is reached or they all fall short.
 */
export type Needs = { gap: number; short: number; largest: number | null };

/** Deals one reason names: more than anyone goes through by hand. */
export const NAMED = 100;

const day = (d: ListRow) => (typeof d.values.closeDate === "string" && d.values.closeDate ? d.values.closeDate : null);
const isWonDeal = (d: ListRow) => d.values.isWon === true;
/** Open, and told to stay out of the forecast. */
const isOmitted = (d: ListRow) => d.values.forecastCategory === "omit" || d.values.forecastCategory === "closed_lost";
const named = (d: ListRow): NamedDeal => {
  const price = dealMoney(d.values);
  return { id: d.id, name: d.title, closeDate: day(d), amount: price?.cents ?? null, currency: price?.currency ?? null };
};
/**
 * Why a deal is in no total, or null when it is in one. Every deal read has exactly one answer, so none can fall between
 * the totals and what they leave out. `currency` null: the reader sees no amounts, and none is missing one.
 */
export function leftOutWhy(d: ListRow, start: string, currency: string | null): LeftOutWhy | null {
  if (!isWonDeal(d)) {
    if (isOmitted(d)) return "omit";
    const closes = day(d);
    if (!closes) return "no-date";
    if (closes < start) return "earlier";
  }
  if (currency === null) return null;
  const price = dealMoney(d.values);
  return !price ? "no-amount" : price.currency === currency ? null : "currency";
}

const ORDER: ReadonlyArray<{ won: boolean; why: LeftOutWhy }> = [
  ...(["earlier", "no-date", "no-amount", "currency", "omit"] as const).map((why) => ({ won: false, why })),
  ...(["no-amount", "currency"] as const).map((why) => ({ won: true, why })),
];

/**
 * The quarter from the deals that bear on it: those won in it, the open ones due in it, before it or with no date. Added up in
 * `currency` (null: the reader sees no amounts). `unread`: open deals for a reason that are not among `deals`.
 * `due` is the open ones due, the largest first, those with no amount to count last; `counts` says which are in the total.
 */
export function quarterTotals(deals: readonly ListRow[], start: string, currency: string | null, unread: Partial<Record<LeftOutWhy, number>> = {}) {
  const placed = deals.map((d) => ({ d, won: isWonDeal(d), why: leftOutWhy(d, start, currency) }));
  const cents = (d: ListRow) => dealMoney(d.values)?.cents ?? 0;
  const side = (won: boolean): Side => {
    const counted = placed.filter((p) => p.won === won && p.why === null);
    return { count: counted.length, amount: currency === null ? null : counted.reduce((n, p) => n + cents(p.d), 0) };
  };
  const counted = new Set(placed.filter((p) => p.why === null).map((p) => p.d.id));
  const due = placed.filter((p) => !p.won && (p.why === null || p.why === "no-amount" || p.why === "currency")).map((p) => p.d)
    .sort((a, b) => Number(counted.has(b.id)) - Number(counted.has(a.id)) || (currency !== null && counted.has(a.id) ? cents(b) - cents(a) : 0)
      || (day(a) ?? "").localeCompare(day(b) ?? "") || a.id.localeCompare(b.id));
  return {
    won: side(true), open: side(false), due, counts: (d: ListRow) => counted.has(d.id),
    leftOut: ORDER.flatMap(({ won, why }): LeftOut[] => {
      const those = placed.filter((p) => p.won === won && p.why === why).map((p) => p.d);
      const count = those.length + (won ? 0 : unread[why] ?? 0);
      return count ? [{ why, won, count, deals: those.slice(0, NAMED).map(named) }] : [];
    }),
  };
}

/** `amounts`: the open deals in the total, the largest first. */
export function needsOf(target: number, won: number, amounts: readonly number[]): Needs {
  const gap = target - won;
  if (gap <= 0) return { gap, short: 0, largest: null };
  let sum = 0;
  for (const [i, amount] of amounts.entries()) if ((sum += amount) >= gap) return { gap, short: 0, largest: i + 1 };
  return { gap, short: gap - sum, largest: null };
}
