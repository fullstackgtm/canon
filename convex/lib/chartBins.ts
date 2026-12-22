/**
 * List charts as bubbles (#universe-views): a list's whole filtered set folded into a few cells, so a 100,000-account
 * TAM draws as a few dozen bubbles instead of a page of dots. The record service counts the cells in one query
 * (account facets grouped by `fitChart`); this folds its groups into bubbles. Pure, shared by Convex and the page.
 */
import { NONE, SIZE_BANDS as KERNEL_SIZE_BANDS } from "../../modules/kernel/dimensions.ts";

/** One cell: where it sits on each axis (band index), how many records it holds, and how they split by ring. */
export type ChartBin = { x: number; y: number; count: number; rings: number[] };

/** A band on an axis: its label, and the filter that lists its records. */
export type Band = { label: string; key: string };

/** ICP fit in tenths; the top band takes 100 too. `key` is the band's index, as the service keys it. */
export const FIT_BANDS: Band[] = Array.from({ length: 10 }, (_, i) => ({ label: `${i * 10}–${i * 10 + 10}`, key: String(i) }));
/** Employees, by the kernel's size bands (the accounts list filters on the same keys). */
export const SIZE_BANDS: Band[] = KERNEL_SIZE_BANDS.map((b) => ({ label: b.label, key: b.key }));

/** Account statuses in ring order, closest first (the accounts chart's legend order). */
export const ACCOUNT_RING_STATUSES = ["qualified", "working", "new", "disqualified"] as const;

export type AccountsChart = { bins: ChartBin[]; total: number; unscored: number; unsized: number };

/**
 * Fold `fitChart` facet groups ("fitBand|sizeBand|status" → count) into bubbles. Accounts with no fit score or no
 * size have no place on the chart and are counted apart.
 */
export function foldFitChart(groups: readonly { key: string; count: number }[], total: number): AccountsChart {
  const cells = new Map<string, ChartBin>();
  let unscored = 0, unsized = 0;
  for (const { key, count } of groups) {
    const [fit, size, status] = key.split("|");
    const x = fit === NONE ? -1 : Number(fit);
    const y = SIZE_BANDS.findIndex((b) => b.key === size);
    if (x < 0 || !Number.isInteger(x) || x > 9) { unscored += count; continue; }
    if (y < 0) { unsized += count; continue; }
    const id = `${x}:${y}`;
    let cell = cells.get(id);
    if (!cell) cells.set(id, cell = { x, y, count: 0, rings: ACCOUNT_RING_STATUSES.map(() => 0) });
    cell.count += count;
    const ring = ACCOUNT_RING_STATUSES.indexOf(status as (typeof ACCOUNT_RING_STATUSES)[number]);
    cell.rings[ring < 0 ? 2 : ring] += count;
  }
  return { bins: [...cells.values()].sort((a, b) => a.x - b.x || a.y - b.y), total, unscored, unsized };
}

/** A run of days on a chart's time axis: from (inclusive), to (exclusive), and how it reads. */
export type DayBucket = readonly [from: number, to: number, label: string];
/** The deals chart's time buckets: days since the last touch, or days until the close date. */
export const SINCE_BUCKETS: readonly DayBucket[] = [[0, 1, "under a day"], [1, 7, "1–7 days"], [7, 30, "7–30 days"], [30, 90, "30–90 days"], [90, 365, "90 days–1 year"], [365, Infinity, "over a year"]];
export const UNTIL_BUCKETS: readonly DayBucket[] = [[-Infinity, 0, "overdue"], [0, 7, "0–7 days"], [7, 30, "7–30 days"], [30, 90, "30–90 days"], [90, 365, "90 days–1 year"], [365, Infinity, "over a year"]];

/** The ring most of a cell's records are in (the lowest index on a tie). */
export function majorityRing(bin: ChartBin): number {
  let best = 0;
  bin.rings.forEach((n, i) => { if (n > bin.rings[best]) best = i; });
  return best;
}
