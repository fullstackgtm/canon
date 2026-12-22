/**
 * What the Opportunities page draws over its list: the matching deals' count and money, the chart's cells (stage by
 * time) and the value closing per period. The record service counts them in one batch over every matching deal; this
 * plans the batch and folds its answers. Pure: no database access. The action is deals.overview.
 */
import { SINCE_BUCKETS, UNTIL_BUCKETS, type DayBucket } from "./chartBins.ts";
import type { ListFilter, ProjectedThrough, Scalar } from "./objects/listSpec.ts";
import type { AggregateGroup, AggregateRequest, AggregateResponse } from "./objects/reportSpec.ts";
import { dealMoney, type DealMoney } from "./pipelines.ts";

export const DEAL_GRAINS = ["month", "quarter", "year"] as const;
export const DEAL_SPLITS = ["none", "ownerId", "stage", "dealType"] as const;
/** The parts a split period names; the rest of its value is one remainder. The chart itself draws six. */
export const PARTS_MAX = 12;
const DAY = 86_400_000;

export type DealOverviewInput = {
  filter: ListFilter[];
  /** The reader's calendar day, which due dates count from. */
  today: string;
  now: number;
  grain: (typeof DEAL_GRAINS)[number];
  split: (typeof DEAL_SPLITS)[number];
  /** When each deal was last touched, by its stream. */
  touches: { id: string; at: number }[];
};
type Outcome = { stage: string | null; isClosed: boolean | null; isWon: boolean | null };
/** Deals in one stage and time bucket; `bucket` indexes the mode's buckets, -1 for deals with no such date. */
export type LaneCell = Outcome & { bucket: number; count: number };
/** Cents closing in a period for one part of the split. A closed deal's stage is its outcome; `rest` is every part not named. */
export type ValuePart = { period: string; part: Scalar | null; outcome?: "won" | "lost"; rest?: true; cents: number };
export type DealOverview = {
  count: number;
  /** Deals the reader sees with no filter at all. */
  all: number;
  /** Null when the reader may not see deal amounts. */
  money: DealMoney[] | null;
  /** The owners of those deals; null is unassigned. */
  owners: (string | null)[];
  chart: { mode: "since" | "until"; cells: LaneCell[] };
  /** Null when amounts or dates are hidden, or the deals mix currencies. */
  value: { currency: string; periods: { period: string; cents: number }[]; parts: ValuePart[] } | null;
  projectedThrough: ProjectedThrough;
};

/** Batches aggregates over the reader's deals. */
export type AggregateDeals = (requests: AggregateRequest[]) => Promise<AggregateResponse[]>;

const addDays = (day: string, days: number) => new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10);
const COUNT = { fn: "count" } as const;
const CENTS = { fn: "sum", field: "amount" } as const;

function dueFilter([from, to]: DayBucket, today: string): ListFilter[] {
  return [
    ...(Number.isFinite(from) ? [{ field: "closeDate", op: "gte" as const, value: addDays(today, from) }] : []),
    ...(Number.isFinite(to) ? [{ field: "closeDate", op: "lt" as const, value: addDays(today, to) }] : []),
  ];
}

/** The cells of `buckets`, and under -1 the deals of `all` that none of them holds. */
function laneCells(all: AggregateResponse, buckets: { bucket: number; res: AggregateResponse }[], fields: readonly string[]): LaneCell[] {
  const at = (g: AggregateGroup): Outcome => {
    const key = (f: string) => { const i = fields.indexOf(f); return i < 0 ? null : g.keys[i] ?? null; };
    return { stage: key("stage") as string | null, isClosed: key("isClosed") as boolean | null, isWon: key("isWon") as boolean | null };
  };
  // With every lane field hidden there is one lane: the total.
  const groups = (res: AggregateResponse) => (fields.length ? res.groups : res.rows ? [{ keys: [], values: res.total }] : []);
  const left = new Map(groups(all).map((g) => [JSON.stringify(g.keys), { ...at(g), bucket: -1, count: g.values[0] ?? 0 }]));
  const cells: LaneCell[] = [];
  for (const { bucket, res } of buckets) for (const g of groups(res)) {
    const count = g.values[0] ?? 0;
    cells.push({ ...at(g), bucket, count });
    const rest = left.get(JSON.stringify(g.keys));
    if (rest) rest.count -= count;
  }
  return [...cells, ...[...left.values()].filter((c) => c.count > 0)];
}

/**
 * Read the overview. `visible` says whether the reader's role sees a field: a hidden one is not asked for, so it
 * narrows the picture instead of failing it.
 */
export async function readDealOverview(aggregate: AggregateDeals, input: DealOverviewInput, visible: (field: string) => boolean): Promise<DealOverview> {
  const { filter, today, now, grain, split } = input;
  const canMoney = visible("amount") && visible("currency");
  const dated = visible("closeDate");
  const lanes = ["stage", "isClosed", "isWon"].filter(visible);
  const byLane = lanes.map((field) => ({ field }));
  const canSplit = split !== "none" && visible(split);
  const outcomes = canSplit && split === "stage" && visible("isClosed") && visible("isWon");

  const requests: AggregateRequest[] = [];
  const ask = (req: AggregateRequest) => requests.push(req) - 1;
  const money = ask({ filter, ...(canMoney ? { groupBy: [{ field: "currency" }], measures: [COUNT, CENTS] } : { measures: [COUNT] }) });
  const owners = ask({ filter: [], ...(visible("ownerId") ? { groupBy: [{ field: "ownerId" }], groupOrder: "firstMeasureDesc" as const } : {}), measures: [COUNT] });
  const lane = ask({ filter, groupBy: byLane, measures: [COUNT] });
  const due = dated ? UNTIL_BUCKETS.map((b, bucket) => ({ bucket, at: ask({ filter: [...filter, ...dueFilter(b, today)], groupBy: byLane, measures: [COUNT] }) })) : [];
  const touched = SINCE_BUCKETS.flatMap(([from, to], bucket) => {
    const ids = input.touches.filter((t) => { const days = Math.max(0, (now - t.at) / DAY); return days >= from && days < to; }).map((t) => t.id);
    return ids.length ? [{ bucket, at: ask({ filter: [...filter, { field: "id", op: "in", value: ids }], groupBy: byLane, measures: [COUNT] }) }] : [];
  });
  // A split by stage reads the open deals' stages, and won and lost apart, as the Stage column shows them.
  const priced: ListFilter[] = [...filter, { field: "currency", op: "notEmpty" }, { field: "closeDate", op: "notEmpty" }, { field: "amount", op: "notEmpty" }];
  const outcome = (isWon: boolean): ListFilter[] => [{ field: "isClosed", op: "eq", value: true }, { field: "isWon", op: "eq", value: isWon }];
  const partFilter = outcomes ? [...priced, { field: "isClosed", op: "eq" as const, value: false }] : priced;
  const valued = (by: AggregateRequest["groupBy"], where: ListFilter[]): AggregateRequest => ({ filter: where, groupBy: by, measures: [CENTS] });
  const period = { field: "closeDate", bucket: grain };
  const canValue = canMoney && dated;
  const periods = canValue ? ask(valued([period], priced)) : -1;
  const parts = canValue && canSplit ? ask(valued([period, { field: split }], partFilter)) : -1;
  const won = canValue && outcomes ? ask(valued([period], [...priced, ...outcome(true)])) : -1;
  const lost = canValue && outcomes ? ask(valued([period], [...priced, ...outcome(false)])) : -1;

  const res = await aggregate(requests);
  const count = res[money].rows;
  const totals = canMoney ? currencyTotals(res[money].groups) : null;
  const since = laneCells(res[lane], touched.map(({ bucket, at }) => ({ bucket, res: res[at] })), lanes);
  const seen = since.reduce((n, c) => n + (c.bucket < 0 ? 0 : c.count), 0);
  // Days since the last touch once a quarter of the deals have one; before that, days until the close date.
  const mode = seen > 0 && seen * 4 >= count ? "since" : "until";

  let value: DealOverview["value"] = null;
  if (canValue && totals?.length === 1) {
    let byPart = parts < 0 ? null : res[parts];
    if (byPart?.truncated) {
      // Too many parts to list them all: name the largest, and leave the others to the remainder.
      const [ranked] = await aggregate([{ filter: partFilter, groupBy: [{ field: split }], groupOrder: "firstMeasureDesc", measures: [CENTS] }]);
      const top = ranked.groups.flatMap((g) => (g.keys[0] === null ? [] : [g.keys[0]])).slice(0, PARTS_MAX);
      byPart = top.length ? (await aggregate([valued([period, { field: split }], [...partFilter, { field: split, op: "in", value: top }])]))[0] : null;
    }
    value = foldValue(totals[0].currency, res[periods], byPart, won < 0 ? null : res[won], lost < 0 ? null : res[lost]);
  }
  return {
    count, all: res[owners].rows, money: totals,
    owners: visible("ownerId") ? res[owners].groups.map((g) => g.keys[0] as string | null) : [],
    chart: { mode, cells: mode === "since" ? since : laneCells(res[lane], due.map(({ bucket, at }) => ({ bucket, res: res[at] })), lanes) },
    value, projectedThrough: res[money].projectedThrough,
  };
}

function currencyTotals(groups: readonly AggregateGroup[]): DealMoney[] {
  const out = new Map<string, number>();
  for (const g of groups) {
    const total = dealMoney({ amount: g.values[1], currency: g.keys[0] });
    if (total) out.set(total.currency, (out.get(total.currency) ?? 0) + total.cents);
  }
  return [...out].map(([currency, cents]) => ({ currency, cents }));
}

function foldValue(currency: string, periods: AggregateResponse, split: AggregateResponse | null, won: AggregateResponse | null, lost: AggregateResponse | null): DealOverview["value"] {
  const parts: ValuePart[] = [];
  for (const g of split?.groups ?? []) parts.push({ period: String(g.keys[0]), part: g.keys[1] ?? null, cents: g.values[0] ?? 0 });
  for (const g of won?.groups ?? []) parts.push({ period: String(g.keys[0]), part: null, outcome: "won", cents: g.values[0] ?? 0 });
  for (const g of lost?.groups ?? []) parts.push({ period: String(g.keys[0]), part: null, outcome: "lost", cents: g.values[0] ?? 0 });
  const listed = periods.groups.map((g) => ({ period: String(g.keys[0]), cents: g.values[0] ?? 0 }));
  if (split) {
    const named = new Map<string, number>();
    for (const p of parts) named.set(p.period, (named.get(p.period) ?? 0) + p.cents);
    for (const { period, cents } of listed) {
      const rest = cents - (named.get(period) ?? 0);
      if (rest !== 0) parts.push({ period, part: null, rest: true, cents: rest });
    }
  }
  return { currency, periods: listed, parts };
}
