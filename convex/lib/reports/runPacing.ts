import { ConvexError } from "convex/values";
import { asListError } from "../../objects";
import { atLeastVersion } from "../recordClient";
import { CURRENCY_FIELD, joinScopes, type MoneyClient } from "./oneCurrency";
import type { MoneyScope } from "../../../modules/kernel/text";
import type { ViewFilter } from "../../../modules/kernel/reportValidators";
import type { ListFilter } from "../objects/listSpec";
import type { AggregateRequest, AggregateResponse } from "../objects/reportSpec";
import { cohorts, dayOf, periodOf, shiftPeriod, PACING_COMPARE_MAX, type Grain, type Period } from "../../../modules/kernel/pacing";
import type { Roster } from "../../targets";

const DAY_BUCKET = "1.32.0";
const NO_MATCHING_OWNER = "__none__";
export type PacingSource = { object: string; date: string; dateType: "date" | "datetime"; amount: string; filter: ListFilter[] };
export type PacingPlan = { year: number; fyStart?: number; total: number; coverage: number; repMonths: Record<string, number[]>; teamMonths: Record<string, number[]> };
export type PacingArgs = { grain: Grain; compare: number | "yoy"; split?: string; filter: ViewFilter[]; teamIds?: string[] };

export type PacingSeries = { period: string; key: string | null; daily: number[] };
export type PacingResult = {
  today: string;
  /** The month (1-12) the fiscal year starts in, which quarters and years follow. */
  fyStart: number;
  periods: Period[];
  /** The periods the chart compares, newest first; the rest feed the historical pace. */
  shown: string[];
  series: PacingSeries[];
  /** True when a period was read by week instead of by day. */
  approximate: boolean;
  teamNames: Record<string, string>;
  /**
   * The plan sets targets by team and rep only. With filters on other fields, `share` is the part of the last twelve
   * months they kept, and `splitShare` each split value's part, so a target can be estimated for them.
   */
  share: number | null;
  splitShare: Record<string, number> | null;
  /** The currency the amounts are in, and the deals they leave out. */
  money?: MoneyScope;
};

export async function runPacing(client: MoneyClient, orgId: string, source: PacingSource, args: PacingArgs, fyStart: number, roster: Roster, today = new Date().toISOString().slice(0, 10)): Promise<PacingResult> {
  if (typeof args.compare === "number" && (!Number.isInteger(args.compare) || args.compare < 0 || args.compare > PACING_COMPARE_MAX)) throw new ConvexError(`Compare with 0 to ${PACING_COMPARE_MAX} periods`);
  if (args.filter.some((f) => f.field === source.date || source.filter.some((own) => own.field === f.field))) throw new ConvexError("Pacing sets its dates and source filters itself");
  const grain: Grain = args.grain;
  const now = periodOf(today, grain, fyStart);
  const back = (n: number) => shiftPeriod(now, grain, -n, fyStart);
  const shown = args.compare === "yoy" ? [now, back(grain === "month" ? 12 : grain === "quarter" ? 4 : 1)] : cohorts(today, grain, args.compare + 1, fyStart);
  const periods = [...new Map([...shown, ...[1, 2, 3, 4].map(back)].map((p) => [p.key, p])).values()];

  const filter: ListFilter[] = [...source.filter, ...args.filter];
  if (args.teamIds?.length) {
    const owners = roster.reps.filter((r) => args.teamIds!.includes(r.team)).map((r) => r.id);
    filter.push(owners.length ? { field: "ownerId", op: "in", value: owners } : { field: "ownerId", op: "eq", value: NO_MATCHING_OWNER });
  }

  const byDay = atLeastVersion(await client.contractVersion(), DAY_BUCKET);
  let approximate = !byDay;
  const splitField = args.split === "team" ? "ownerId" : args.split;

  const targetFilters = filter.filter((f) => f.field === "ownerId" || source.filter.some((own) => own.field === f.field));
  const extraFilters = filter.length > targetFilters.length;
  const planned = !splitField || splitField === "ownerId";
  const rollingYear: Period = { key: "last-12", label: "Last 12 months", start: new Date(Date.parse(`${today}T00:00:00Z`) - 364 * 86_400_000).toISOString().slice(0, 10), days: 365 };
  const measures = [{ fn: "sum" as const, field: source.amount }];
  const buckets: { period: Period; field?: string }[] = periods.map((period) => ({ period }));
  if (splitField) buckets.push({ period: now, field: splitField });
  const periodRequest = ({ period, field }: typeof buckets[number], bucket: "day" | "week"): AggregateRequest => ({
    filter: [...filter, ...datesOf(source, period)],
    groupBy: [{ field: source.date, bucket }, ...(field ? [{ field }] : [])],
    measures,
  });
  const requests = buckets.map((item) => periodRequest(item, byDay ? "day" : "week"));
  const addTotal = (f: ListFilter[], field?: string) => requests.push({
    filter: [...f, ...datesOf(source, rollingYear)], groupBy: field ? [{ field }] : [], measures,
  }) - 1;
  const baseIndex = extraFilters || !planned ? addTotal(targetFilters) : null;
  const keptIndex = extraFilters ? addTotal(filter) : null;
  const splitIndex = !planned ? addTotal(filter, splitField) : null;
  const batch = (queries: AggregateRequest[]) => asListError(() => client.aggregateBatch(orgId, source.object, queries));
  const results = await batch(requests);
  const retry = buckets.flatMap((_, i) => byDay && results[i].truncated ? [i] : []);
  if (retry.length) {
    approximate = true;
    const weekly = await batch(retry.map((i) => periodRequest(buckets[i], "week")));
    retry.forEach((index, i) => { results[index] = weekly[i]; });
  }

  const totalOf = (index: number | null) => {
    if (index === null) return null;
    const res = results[index];
    return { total: res.total[0] ?? 0, by: new Map(res.groups.map((g) => [g.keys[0] === null ? "" : String(g.keys[0]), g.values[0] ?? 0])) };
  };
  const base = totalOf(baseIndex);
  const kept = totalOf(keptIndex);
  const bySplit = totalOf(splitIndex);
  const series: PacingSeries[] = periods.map((p, i) => ({
    period: p.key, key: null, daily: periodAmounts(results[i], p).get(null) ?? new Array(p.days).fill(0),
  }));
  const split = splitField ? periodAmounts(results[periods.length], now, splitField) : null;
  if (split) {
    const team = new Map(roster?.reps.map((r) => [r.id, r.team]) ?? []);
    const teamOf = (owner: string | null) => owner === null ? null : team.get(owner) ?? null;
    const folded = new Map<string | null, number[]>();
    for (const [k, daily] of split) {
      const key = args.split === "team" ? teamOf(k) : k;
      const into = folded.get(key) ?? new Array(now.days).fill(0);
      daily.forEach((v, i) => (into[i] += v));
      folded.set(key, into);
    }
    for (const [key, daily] of folded) series.push({ period: now.key, key: key ?? "", daily });
  }
  // The deals left out of the current period; when there are none, of the periods it is compared with.
  const current = results[periods.findIndex((p) => p.key === now.key)].money;
  const money = current?.left.length ? current : joinScopes(results.map((r) => r.money));
  // The target is in the workspace's currency: a source, filter or split in another one has no part of it.
  const inPlanCurrency = (at: number) => { const code = results[at].money?.currency; return code === undefined || code === client.currency; };
  const partOf = (amount: number, inPlan: boolean) => (base?.total && inPlan ? amount / base.total : 0);
  return {
    ...(money ? { money } : {}),
    today, fyStart, periods, shown: shown.map((p) => p.key), series, approximate,
    teamNames: Object.fromEntries((roster?.teams ?? []).map((t) => [t.id, t.name])),
    share: base && kept ? partOf(kept.total, inPlanCurrency(keptIndex!)) : inPlanCurrency(0) ? null : 0,
    splitShare: base && bySplit ? Object.fromEntries([...bySplit.by].map(([k, v]) => [k, partOf(v, splitField === CURRENCY_FIELD && source.object === "deal" ? k.toUpperCase() === client.currency : inPlanCurrency(splitIndex!))])) : null,
  };
}

function datesOf(source: PacingSource, p: Period): ListFilter[] {
  const start = Date.parse(`${p.start}T00:00:00Z`);
  const end = start + p.days * 86_400_000;
  if (source.dateType === "datetime") return [{ field: source.date, op: "gte", value: start }, { field: source.date, op: "lt", value: end }];
  return [{ field: source.date, op: "gte", value: p.start }, { field: source.date, op: "lte", value: new Date(end - 86_400_000).toISOString().slice(0, 10) }];
}

function periodAmounts(res: AggregateResponse, p: Period, field?: string) {
  const rows = new Map<string | null, number[]>();
  for (const g of res.groups) {
    const key = field ? (g.keys[1] === null ? null : String(g.keys[1])) : null;
    const daily = rows.get(key) ?? new Array<number>(p.days).fill(0);
    const firstDayInPeriod = Math.max(0, dayOf(String(g.keys[0]), p));
    daily[firstDayInPeriod] += g.values[0] ?? 0;
    rows.set(key, daily);
  }
  return rows;
}
