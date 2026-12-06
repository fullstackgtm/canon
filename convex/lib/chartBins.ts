/**
 * List charts as bubbles (#universe-views): a list's whole filtered set folded into a few cells, so a 10,000-account
 * TAM draws as a few dozen bubbles instead of a page of dots. Pure, shared by the accounts action and the deals page.
 */

/** One cell: where it sits on each axis (band index), how many records it holds, and how they split by ring. */
export type ChartBin = { x: number; y: number; count: number; weight: number; rings: number[] };

/** A band on an axis: its label and the half-open range [from, to) of the axis value it holds. */
export type Band = { label: string; from: number; to: number };

/** ICP fit in tenths (0–1); the last band takes 1.0 too. */
export const FIT_BANDS: Band[] = Array.from({ length: 10 }, (_, i) => ({ label: `${i * 10}–${i * 10 + 10}`, from: i / 10, to: i === 9 ? 1.0001 : (i + 1) / 10 }));
/** Employees, in the bands people say out loud. */
export const SIZE_BANDS: Band[] = [
  { label: "1–10", from: 1, to: 11 }, { label: "11–50", from: 11, to: 51 }, { label: "51–200", from: 51, to: 201 },
  { label: "201–1k", from: 201, to: 1001 }, { label: "1k–5k", from: 1001, to: 5001 }, { label: "5k–10k", from: 5001, to: 10_001 },
  { label: "10k+", from: 10_001, to: Infinity },
];
/** Heat (0–100) in fifths. */
export const HEAT_BANDS: Band[] = Array.from({ length: 5 }, (_, i) => ({ label: `${i * 20}–${i * 20 + 20}`, from: i * 20, to: i === 4 ? 100.0001 : (i + 1) * 20 }));

export function bandOf(bands: readonly Band[], value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return -1;
  return bands.findIndex((b) => value >= b.from && value < b.to);
}

/**
 * Fold records into cells by their two band indexes. A record with either index below 0 is left out and counted in
 * `skipped`. Cells come in a stable order (x, then y).
 */
export function binRecords<T>(rows: Iterable<T>, of: (row: T) => { x: number; y: number; ring: number; weight?: number }, rings: number): { bins: ChartBin[]; skipped: number } {
  const cells = new Map<string, ChartBin>();
  let skipped = 0;
  for (const row of rows) {
    const { x, y, ring, weight } = of(row);
    if (x < 0 || y < 0) { skipped++; continue; }
    const key = `${x}:${y}`;
    let cell = cells.get(key);
    if (!cell) cells.set(key, cell = { x, y, count: 0, weight: 0, rings: Array.from({ length: rings }, () => 0) });
    cell.count++;
    cell.weight += weight ?? 0;
    if (ring >= 0 && ring < rings) cell.rings[ring]++;
  }
  return { bins: [...cells.values()].sort((a, b) => a.x - b.x || a.y - b.y), skipped };
}

/** The ring most of a cell's records are in (the lowest index on a tie). */
export function majorityRing(bin: ChartBin): number {
  let best = 0;
  bin.rings.forEach((n, i) => { if (n > bin.rings[best]) best = i; });
  return best;
}

/** Account statuses in ring order, closest first (the accounts chart's legend order). */
export const ACCOUNT_RING_STATUSES = ["qualified", "working", "new", "disqualified"] as const;
