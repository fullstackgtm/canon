/** The Opportunities page's Value over time chart, from the overview the server counted (convex/lib/dealOverview.ts). Pure. */
import type { DealOverview, ValuePart } from "../../convex/lib/dealOverview.ts";
import { bucketLabel, type Presented } from "../../convex/lib/reports/present.ts";
import { formatCurrency } from "./utils.ts";

export type Grain = "month" | "quarter" | "year";
const GRAIN_MONTHS: Record<Grain, number> = { month: 1, quarter: 3, year: 12 };
/** The longest run of periods drawn with its empty ones; past it only periods with deals are. */
const PERIODS_MAX = 36;

/** The first day of the period after the one starting on `start`. */
function nextPeriod(start: string, months: number): string {
  const [y, m] = start.split("-").map(Number);
  const at = y * 12 + (m - 1) + months;
  return `${Math.floor(at / 12)}-${String((at % 12) + 1).padStart(2, "0")}-01`;
}

/** `split` names the parts: its title, and a part's label. Null draws one bar per period. */
export function dealValueChart(value: NonNullable<DealOverview["value"]>, grain: Grain, split: { title: string; label: (part: ValuePart) => string } | null): Presented | null {
  if (!value.periods.length) return null;
  const { currency } = value;
  const known = new Map(value.periods.map((p) => [p.period, p.cents]));
  const keys = [...known.keys()].sort();
  const last = keys[keys.length - 1];
  let periods: string[] = [];
  for (let at = keys[0]; at <= last && periods.length < PERIODS_MAX; at = nextPeriod(at, GRAIN_MONTHS[grain])) periods.push(at);
  if (periods[periods.length - 1] !== last) periods = keys;
  const cents = (p: string) => known.get(p) ?? 0;
  const label = (p: string) => bucketLabel(p, grain);
  const totals = periods.map((p) => ({ keys: [p], labels: [label(p)], values: [cents(p)] }));
  const shared = {
    measureLabels: [`Amount (${currency})`], total: [periods.reduce((n, p) => n + cents(p), 0)], truncated: false, additive: true, whole: false,
    format: (_: number, v: number | null) => (v === null ? "" : formatCurrency(v, currency)),
    formatCompact: (_: number, v: number) => new Intl.NumberFormat("en-US", { style: "currency", currency, notation: "compact", maximumFractionDigits: 1 }).format(v / 100),
  };
  if (!split) return { ...shared, keyLabels: [`Close ${grain}`], groups: totals, subtotals: [], rows: totals.length };
  // Parts that read the same (two pipelines' stages of one name) are one part.
  const parts = new Map<string, Map<string, number>>();
  for (const part of value.parts) {
    const name = split.label(part);
    const of = parts.get(part.period) ?? new Map<string, number>();
    of.set(name, (of.get(name) ?? 0) + part.cents);
    parts.set(part.period, of);
  }
  const groups = periods.flatMap((p) => [...(parts.get(p) ?? [])].sort(([a], [b]) => a.localeCompare(b)).map(([name, v]) => ({ keys: [p, name], labels: [label(p), name], values: [v] })));
  return { ...shared, keyLabels: [`Close ${grain}`, split.title], groups, subtotals: totals, rows: groups.length };
}
