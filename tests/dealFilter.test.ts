import assert from "node:assert/strict";
import { test } from "node:test";
import type { DealSearch } from "../convex/lib/dealSearch.ts";
import { readDealOverview, type DealOverviewInput } from "../convex/lib/dealOverview.ts";
import { compileListRequest, listFilterPredicate, type ListFilter, type ListRow } from "../convex/lib/objects/listSpec.ts";
import { resolveObjectDef, STANDARD_OBJECTS } from "../convex/lib/objects/registry.ts";
import { aggregateRowsInMemory, compileAggregateRequest } from "../convex/lib/objects/reportSpec.ts";
import { DEAL_FILTER_DEFAULTS, dealListFilter, dealListSort, dealStageText, isDefaultDealFilter, NO_OWNER } from "../src/lib/deal-filter.ts";
import { parseUrlState, serializeUrlState } from "../src/lib/url-state-core.ts";

const def = resolveObjectDef(STANDARD_OBJECTS.deal);
const all = () => true;
const row = (id: string, values: ListRow["values"]): ListRow =>
  ({ id, object: "deal", version: 1, status: "active", title: String(values.name ?? id), createdAt: 0, updatedAt: 0, deletedAt: null, values: { name: id, currency: "USD", ...values } });
const open = { isClosed: false, isWon: false }, won = { isClosed: true, isWon: true }, lost = { isClosed: true, isWon: false };
const deals = [
  row("overdue", { ...open, stage: "a", ownerId: "u1", amount: 100, closeDate: "2026-12-20" }),
  row("today", { ...open, stage: "a", ownerId: "u1", amount: 200, closeDate: "2026-12-21" }),
  row("next", { ...open, stage: "b", ownerId: "u2", amount: 400, closeDate: "2026-12-28", companyId: "acc_1" }),
  row("undated", { ...open, stage: "b", closeDate: null, amount: 50 }),
  row("won", { ...won, stage: "c", ownerId: "u1", amount: 800, closeDate: "2026-11-02" }),
  row("lost", { ...lost, stage: "a", ownerId: "u2", closeDate: "2026-11-03" }),
];
const NONE = { status: "all", owner: "", type: "", pipeline: "", stage: "", from: "", to: "" };
const NO_SEARCH: DealSearch = { q: "", companyIds: [], dealIds: [] };
const STAGES = [{ value: "a", label: "Discovery", pipeline: "New" }, { value: "b", label: "Discovery", pipeline: "Renewals" }, { value: "c", label: "Closed won", pipeline: "New" }];
const listed = (filter: ListFilter[]) => deals.filter(listFilterPredicate(compileListRequest(def, { filter }).filters)).map((d) => d.id);
const shown = (state: Partial<typeof NONE>, search = NO_SEARCH, visible: (f: string) => boolean = all) => listed(dealListFilter({ ...NONE, ...state }, search, STAGES, visible));

test("Deals filters list what they name", () => {
  assert.deepEqual(shown({ status: "open" }), ["overdue", "today", "next", "undated"]);
  assert.deepEqual([shown({ status: "won" }), shown({ status: "lost" })], [["won"], ["lost"]]);
  assert.deepEqual(shown({ owner: NO_OWNER }), ["undated"]);
  // A chart lane lists every pipeline's stages of its name; a pipeline narrows them; one that is gone lists nothing.
  assert.deepEqual(shown({ status: "open", stage: "name:Discovery" }), ["overdue", "today", "next", "undated"]);
  assert.deepEqual(shown({ status: "open", stage: "name:Discovery", pipeline: "Renewals" }), ["next", "undated"]);
  assert.deepEqual(shown({ pipeline: "Gone" }), []);
  // A search finds a deal by its name or by its account's.
  assert.deepEqual(shown({}, { q: "TODAY", companyIds: ["acc_1"], dealIds: ["won"] }), ["today", "next", "won"]);
  // A hidden field is left out, not refused.
  assert.deepEqual(dealListFilter({ ...NONE, owner: "u1", from: "2026-01-01" }, NO_SEARCH, STAGES, () => false), []);
  assert.deepEqual([dealListSort("-amount", all), dealListSort("owner", all)], [{ field: "amount", dir: "desc" }, { field: "closeDate", dir: "asc" }]);
});

/** The overview over `rows`, with the record service's in-memory aggregate; `cap` cuts a split as the service's group limit does. */
const overview = (input: Partial<DealOverviewInput>, visible: (f: string) => boolean = all, rows = deals, cap = Infinity) =>
  readDealOverview(async (requests) => requests.map((req) => {
    const res = aggregateRowsInMemory(compileAggregateRequest("deal", def, req, () => undefined), rows, () => new Map(), {});
    return (req.groupBy?.length ?? 0) > 1 && res.groups.length > cap ? { ...res, groups: res.groups.slice(0, cap), truncated: true } : res;
  }), { filter: [], today: "2026-12-21", now: Date.parse("2026-12-21T12:00:00Z"), grain: "month", split: "none", touches: [], ...input }, visible);

test("The deals overview places every matching deal once and adds up", async () => {
  const o = await overview({ split: "stage" });
  assert.equal(o.chart.mode, "until");
  const at = (bucket: number) => o.chart.cells.filter((c) => c.bucket === bucket).reduce((n, c) => n + c.count, 0);
  // Overdue ends yesterday; a deal closing today, or in 6 days, is due within the week; one in 7 days is not.
  assert.deepEqual([-1, 0, 1, 2].map(at), [1, 3, 1, 1]);
  assert.equal(o.chart.cells.reduce((n, c) => n + c.count, 0), o.count);
  assert.deepEqual(o.money, [{ currency: "USD", cents: 1550 }]);
  assert.deepEqual(o.owners, ["u1", "u2", null]);
  assert.deepEqual(o.value!.periods, [{ period: "2026-11-01", cents: 800 }, { period: "2026-12-01", cents: 700 }]);
  assert.deepEqual(o.value!.parts.map((p) => [p.outcome ?? p.part, p.cents]), [["a", 300], ["b", 400], ["won", 800]]);

  // Touched a quarter of them: the chart turns to days since the last touch, and the rest read as never.
  const since = await overview({ touches: [{ id: "today", at: Date.parse("2026-12-19T12:00:00Z") }, { id: "won", at: 0 }, { id: "elsewhere", at: 0 }] });
  assert.deepEqual([since.chart.mode, since.chart.cells.filter((c) => c.bucket >= 0).map((c) => c.bucket), since.chart.cells.reduce((n, c) => n + c.count, 0)], ["since", [1, 5], 6]);
});

test("A split too long to list keeps its largest parts and the whole of each period", async () => {
  const many = Array.from({ length: 30 }, (_, i) => row(`d${i}`, { ...open, stage: "a", ownerId: `u${i}`, amount: i + 1, closeDate: "2026-12-01" }));
  const { value } = await overview({ split: "ownerId" }, all, many, 20);
  assert.equal(value!.parts.length, 13);
  assert.equal(value!.parts.reduce((n, p) => n + p.cents, 0), 465);
  assert.deepEqual(value!.parts.filter((p) => p.rest).map((p) => p.cents), [171]);
});

test("The deals overview asks for no field the role hides, and never adds two currencies", async () => {
  const hidden = await overview({ split: "stage" }, () => false);
  assert.deepEqual([hidden.count, hidden.money, hidden.owners, hidden.value, hidden.chart.cells], [6, null, [], null, [{ stage: null, isClosed: null, isWon: null, bucket: -1, count: 6 }]]);
  // Stages hidden, amounts not: no part is named, so the period totals are not read as split.
  const noStage = await overview({ split: "stage" }, (f) => f !== "stage");
  assert.deepEqual([noStage.value!.parts, noStage.value!.periods.length], [[], 2]);
  const mixed = await overview({}, all, [...deals, row("eur", { ...open, amount: 5, currency: "EUR", closeDate: "2026-12-01" })]);
  assert.deepEqual([mixed.value, mixed.money], [null, [{ currency: "EUR", cents: 5 }, { currency: "USD", cents: 1550 }]]);
});

test("A closed deal with a hidden outcome reads Closed, or its stage", () => {
  assert.equal(dealStageText({ isClosed: true }, String), "Closed");
  assert.equal(dealStageText({ isClosed: true, stage: "renewal" }, String), "renewal");
});

function dealsPageAfter(search: string, patch: Partial<typeof DEAL_FILTER_DEFAULTS>) {
  const qs = serializeUrlState(search, DEAL_FILTER_DEFAULTS, patch);
  const state = parseUrlState(new URLSearchParams(qs), DEAL_FILTER_DEFAULTS);
  return { qs, state };
}

test("Deals All survives the URL, and Clear returns to Open with an empty query", () => {
  const initial = dealsPageAfter("", {});
  assert.deepEqual([initial.qs, isDefaultDealFilter(initial.state)], ["", true]);
  const searched = dealsPageAfter(dealsPageAfter("", { status: "all" }).qs, { q: "acme" });
  assert.deepEqual([searched.state, isDefaultDealFilter(searched.state)], [{ status: "all", q: "acme" }, false]);
  const cleared = dealsPageAfter(searched.qs, DEAL_FILTER_DEFAULTS);
  assert.deepEqual([cleared.qs, cleared.state, isDefaultDealFilter(cleared.state)], ["", DEAL_FILTER_DEFAULTS, true]);
  assert.equal(isDefaultDealFilter(dealsPageAfter("", { q: "acme" }).state), false);
});
