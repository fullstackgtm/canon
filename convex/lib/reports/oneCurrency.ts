/**
 * Deal money that adds up. An aggregate sums cents whatever currency they are in, so €12,000 and $12,000 would read as
 * 24,000 of one. Here a deal's money is measured over the deals in the workspace's currency only, and the answer names
 * the deals it left out (`money`, said by modules/kernel/text.ts moneyScopeText). Everything else (counts, days) still
 * covers every deal. Nothing is converted: Canon has no exchange rates.
 */
import type { RecordClient } from "../recordClient";
import type { AggregateRequest, AggregateResponse, ReportMeasure } from "../objects/reportSpec";
import { FILTERS_MAX, filterGroups, type ListFilter } from "../objects/listSpec.ts";
import { NO_KEY, type MoneyScope } from "../../../modules/kernel/text.ts";

type Client = Pick<RecordClient, "aggregate" | "aggregateBatch">;
/** A record client whose totals of deal money are in one currency. */
export type MoneyClient = Omit<RecordClient, "aggregate" | "aggregateBatch"> & {
  /** The workspace's. */
  currency: string;
  aggregate(...args: Parameters<RecordClient["aggregate"]>): Promise<MoneyResponse>;
  aggregateBatch(...args: Parameters<RecordClient["aggregateBatch"]>): Promise<MoneyResponse[]>;
};
export const oneCurrency = (client: RecordClient, rules: DealMoneyRules): MoneyClient => ({
  ...client,
  currency: rules.currency,
  aggregate: async (ws, object, req) => (await aggregateMoney(client, ws, object, [req], rules))[0],
  aggregateBatch: (ws, object, reqs) => aggregateMoney(client, ws, object, reqs, rules),
});
/** Requests one record-service batch takes. */
const BATCH_MAX = 20;
/** `currency`: the workspace's. `isMoney`: whether a deal field holds money. `hidden`: the caller's role can't see a deal's currency, so its amounts can't be told apart. */
export type DealMoneyRules = { currency: string; isMoney: (field: string) => boolean; hidden?: boolean };

export type MoneyResponse = AggregateResponse & { money?: MoneyScope };

export const CURRENCY_FIELD = "currency";
/** How many of a request's deals hold money in `field`, by currency. A request with no room for one more filter counts them all. */
const currencyCensus = (filter: readonly ListFilter[], field: string): AggregateRequest => ({
  filter: filter.length < FILTERS_MAX ? [...filter, { field, op: "notEmpty" }] : [...filter], groupBy: [{ field: CURRENCY_FIELD }], measures: [{ fn: "count" }],
});
const codeOf = (key: unknown) => (typeof key === "string" ? key.trim().toUpperCase() : "");

/** A census as what the workspace's currency leaves out, largest first. */
export function moneyScope(census: AggregateResponse, currency: string): MoneyScope {
  const by = new Map<string, number>();
  for (const g of census.groups) {
    const code = codeOf(g.keys[0]);
    if (code !== currency) by.set(code, (by.get(code) ?? 0) + (g.values[0] ?? 0));
  }
  return { currency, left: [...by].map(([code, deals]) => ({ currency: code || null, deals })).filter((l) => l.deals > 0).sort((a, b) => b.deals - a.deals) };
}

/** What a report made of several answers covers. Two answers may hold the same deals, so their counts are not added. */
export function joinScopes(scopes: readonly (MoneyScope | undefined)[]): MoneyScope | undefined {
  const money = scopes.filter((s) => s !== undefined);
  if (new Set(money.map((s) => s.currency)).size > 1) return { currency: null, left: [], key: NO_KEY };
  const short = money.filter((s) => s.left.length);
  if (short.length < 2) return short[0] ?? money[0];
  return { ...short[0], left: [...new Set(short.flatMap((s) => s.left.map((l) => l.currency)))].map((currency) => ({ currency, deals: null })) };
}

/** The one currency a request's own filter keeps, whatever else it asks, or null. */
function filteredCurrency(filter: readonly ListFilter[] = []): string | null {
  for (const f of filterGroups(filter).required) {
    if (f.field !== CURRENCY_FIELD || (f.op !== "eq" && f.op !== "in")) continue;
    const codes = new Set((Array.isArray(f.value) ? f.value : [f.value]).map(codeOf));
    const [code] = codes;
    if (codes.size === 1 && /^[A-Z]{3}$/.test(code)) return code;
  }
  return null;
}

/**
 * One report out of two answers: everything but money over every deal (`all`), money over the workspace's (`own`). One of
 * them says which groups there are and in what order: `own` when the report ranks by money (or is only money and `all`
 * was cut short), else `all`. Each value then comes from its own answer, and is empty where that answer, listing at most
 * GROUPS_MAX groups, left the group out: never the other answer's figure.
 */
function beside(req: AggregateRequest, isMoney: (m: ReportMeasure) => boolean, all: AggregateResponse, own: AggregateResponse): AggregateResponse {
  const { measures } = req;
  const onlyMoney = measures.every(isMoney);
  const ranked = req.groupOrder === "firstMeasureDesc" && isMoney(measures[0]);
  const lead = ranked || (onlyMoney && all.truncated) ? own : all;
  const join = (pick: (r: AggregateResponse) => AggregateResponse["groups"]) => {
    const [a, o] = [all, own].map((r) => new Map(pick(r).map((g) => [JSON.stringify(g.keys), g.values])));
    const listed = new Set(pick(lead).map((g) => JSON.stringify(g.keys)));
    // Groups with no deal in the workspace's currency come last in a ranking by it, when `own` was not cut short itself.
    const rest = lead === own && !own.truncated && !(onlyMoney && all.truncated) ? pick(all).filter((g) => !listed.has(JSON.stringify(g.keys))) : [];
    return [...pick(lead), ...rest].map(({ keys }) => { const k = JSON.stringify(keys); return { keys, values: measures.map((m, i) => (isMoney(m) ? o : a).get(k)?.[i] ?? null) }; });
  };
  return {
    ...all, groups: join((r) => r.groups), subtotals: join((r) => r.subtotals),
    total: measures.map((m, i) => (isMoney(m) ? own : all).total[i] ?? null),
    truncated: onlyMoney ? own.truncated : all.truncated,
  };
}

/** Answer each request with its deal money in one currency. Requests for other objects, or without money, run as they are. */
async function aggregateMoney(client: Client, ws: string, object: string, reqs: readonly AggregateRequest[], rules: DealMoneyRules): Promise<MoneyResponse[]> {
  /** Each list of requests is answered from one read of the records, as long as it fits a batch. */
  const ask = async (lists: AggregateRequest[][]): Promise<AggregateResponse[][]> => {
    if (lists.length === 1 && lists[0].length === 1) return [[await client.aggregate(ws, object, lists[0][0])]];
    const batches: AggregateRequest[][][] = [];
    for (const list of lists) {
      const last = batches.at(-1);
      if (last && last.flat().length + list.length <= BATCH_MAX) last.push(list);
      else batches.push([list]);
    }
    return (await Promise.all(batches.map(async (batch) => {
      const answers = await client.aggregateBatch(ws, object, batch.flat());
      return batch.map((list) => answers.splice(0, list.length));
    }))).flat();
  };
  const money = (m: ReportMeasure) => object === "deal" && m.fn !== "count" && m.field !== undefined && rules.isMoney(m.field);
  const plans = reqs.map((req) => {
    const fields = [...new Set(req.measures.filter(money).map((m) => m.field!))];
    if (!fields.length) return { kind: "plain" as const };
    if (rules.hidden) return { kind: "hidden" as const };
    const own = filteredCurrency(req.filter);
    if (own) return { kind: "own" as const, currency: own };
    const at = (req.groupBy ?? []).findIndex((g) => g.field === CURRENCY_FIELD && !g.via);
    return at >= 0 ? { kind: "grouped" as const, at, fields } : { kind: "one" as const, fields };
  });
  // Each report with its censuses beside it, so a workspace with one currency pays one round trip.
  const censusesOf = (i: number) => { const p = plans[i]; return p.kind === "one" || p.kind === "grouped" ? p.fields.map((f) => currencyCensus(reqs[i].filter ?? [], f)) : []; };
  const answers = await ask(reqs.map((req, i) => [req, ...censusesOf(i)]));
  const again: { i: number; codes: string[] }[] = [];
  const out = answers.map(([res, ...censuses], i): MoneyResponse => {
    const p = plans[i], req = reqs[i];
    const without = (values: (number | null)[]) => values.map((v, m) => (money(req.measures[m]) ? null : v));
    const blank = (groups: AggregateResponse["groups"]) => groups.map((g) => ({ ...g, values: without(g.values) }));
    if (p.kind === "plain") return res;
    if (p.kind === "own") return { ...res, money: { currency: p.currency, left: [] } };
    if (p.kind === "hidden") return { ...res, groups: blank(res.groups), subtotals: blank(res.subtotals), total: without(res.total), money: { currency: null, left: [] } };
    const scope = joinScopes(censuses.map((c) => moneyScope(c, rules.currency)))!;
    if (p.kind === "grouped") {
      // Each group holds one currency; what spans them does not, unless every deal with an amount is in the same one.
      const codes = new Set(censuses.flatMap((c) => c.groups.filter((g) => g.values[0]).map((g) => codeOf(g.keys[0]))));
      const [only] = codes;
      if (codes.size <= 1 && only !== "") return { ...res, money: { currency: only ?? rules.currency, left: [] } };
      return { ...res, subtotals: p.at === req.groupBy!.length - 1 ? blank(res.subtotals) : res.subtotals, total: without(res.total), money: { currency: null, left: [], key: p.at } };
    }
    // The spellings of the workspace's code its deals hold ("EUR", "eur").
    if (scope.left.length) again.push({ i, codes: [...new Set([rules.currency, ...censuses.flatMap((c) => c.groups.map((g) => g.keys[0]).filter((k): k is string => codeOf(k) === rules.currency))])] });
    return { ...res, money: scope };
  });
  if (!again.length) return out;
  // Both answers and what they leave out come from one read, so a deal changed since the first one can't part them.
  const joined = await ask(again.map(({ i, codes }) => [reqs[i], { ...reqs[i], filter: [...(reqs[i].filter ?? []), { field: CURRENCY_FIELD, op: "in", value: codes }] }, ...censusesOf(i)]));
  again.forEach(({ i }, k) => {
    const [all, own, ...censuses] = joined[k];
    out[i] = { ...beside(reqs[i], money, all, own), money: joinScopes(censuses.map((c) => moneyScope(c, rules.currency))) };
  });
  return out;
}
