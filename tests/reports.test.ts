// Reports (CP9). The SQL's equivalence with these in-memory semantics is
// services/record-service/test/aggregate.test.ts.
import assert from "node:assert/strict";
import test from "node:test";
import { plainObjectDef, resolveObjectDef, STANDARD_OBJECTS } from "../convex/lib/objects/registry.ts";
import { isRegisterObject, registerListDef, type ListRow } from "../convex/lib/objects/listSpec.ts";
import { activityReportDef, compileAggregateRequest } from "../convex/lib/objects/reportSpec.ts";
import { ACTIVITY_OBJECT } from "../modules/kernel/reportLanguage.ts";
import { stageHistoryReport, stageVisits } from "../convex/lib/objects/stageHistory.ts";
import type { LedgerEntry } from "../convex/lib/objects/fold.ts";
import { createFakeRecordClient, createMemoryRecordStore } from "../convex/lib/recordClient.ts";
import { foldTop } from "../src/lib/fold-top.ts";
import { joinScopes, oneCurrency } from "../convex/lib/reports/oneCurrency.ts";
import { moneyScopeText } from "../modules/kernel/text.ts";
import { openPipelineOf } from "../src/lib/revenue.ts";
import { needsLoad, present } from "../src/components/reports/present.ts";

const deals = [
  { id: "d1", name: "Atlas", stage: "proposal", amount: 14_500_000, isClosed: false },
  { id: "d2", name: "Northstar", stage: "discovery", amount: 9_200_000, isClosed: false },
  { id: "d3", name: "Cove", stage: "discovery", amount: null, isClosed: false },
  { id: "d4", name: "Brightline", stage: "closed_won", amount: 21_000_000, isClosed: true },
  { id: "d5", name: "Dune", stage: null, amount: 1_000_000, isClosed: false },
];

const row = (d: (typeof deals)[number]): ListRow => ({
  id: d.id, object: "deal", version: 1, status: "active", title: d.name, createdAt: 1, updatedAt: 1, deletedAt: null,
  values: { name: d.name, stage: d.stage, amount: d.amount, isClosed: d.isClosed, isWon: false, currency: "USD" },
});

test("a pipeline-by-stage report adds up to the Revenue page's open pipeline", async () => {
  const deal = resolveObjectDef(STANDARD_OBJECTS.deal);
  const client = createFakeRecordClient({
    store: createMemoryRecordStore(),
    objects: { rows: async () => ({ rows: deals.map(row), defs: [plainObjectDef(deal)], heads: {} }) },
  });
  const report = await client.aggregate("org", "deal", {
    filter: [{ field: "isClosed", op: "eq", value: false }],
    groupBy: [{ field: "stage" }],
    measures: [{ fn: "sum", field: "amount" }, { fn: "count" }],
  });
  assert.deepEqual(report.groups, [
    { keys: ["discovery"], values: [9_200_000, 2] },
    { keys: ["proposal"], values: [14_500_000, 1] },
    { keys: [null], values: [1_000_000, 1] },
  ]);
  const revenue = openPipelineOf(deals);
  assert.deepEqual(report.total, [revenue.amount, revenue.count]);
  assert.deepEqual(report.total, [24_700_000, 4]);
});

test("deal money is added in one currency, every deal still counts, and what is left out is named", async () => {
  const mixed = [["a", "discovery", 100, "EUR"], ["b", "discovery", 900, "USD"], ["c", "proposal", 700, "GBP"], ["d", "proposal", 50, "eur"], ["e", "won", 5, "USD"]] as const;
  const rowsOf = (list: readonly (readonly [string, string, number, string])[]) => list.map(([id, stage, amount, currency]) => ({ ...row({ id, name: id, stage, amount, isClosed: false }), values: { name: id, stage, amount, isClosed: false, isWon: false, currency } }));
  const client = (list: typeof mixed | readonly (typeof mixed)[number][], hidden = false) => oneCurrency(createFakeRecordClient({
    store: createMemoryRecordStore(),
    objects: { rows: async () => ({ rows: rowsOf(list), defs: [plainObjectDef(resolveObjectDef(STANDARD_OBJECTS.deal))], heads: {} }) },
  }), { currency: "EUR", isMoney: (f) => f === "amount", hidden });
  const ask = { groupBy: [{ field: "stage" }], measures: [{ fn: "sum" as const, field: "amount" }, { fn: "count" as const }] };
  const r = await client(mixed).aggregate("org", "deal", ask);
  assert.deepEqual(new Map(r.groups.map((g) => [g.keys[0], g.values])), new Map([["discovery", [100, 2]], ["proposal", [50, 2]], ["won", [null, 1]]]));
  assert.deepEqual([r.total, r.rows], [[150, 5], 5]);
  assert.equal(moneyScopeText(r.money!), "Amounts are in EUR. 3 deals in USD and GBP are not added.");
  // One currency: the answer is the plain one, and there is nothing to say.
  const same = await client([mixed[0], mixed[3]]).aggregate("org", "deal", ask);
  assert.deepEqual([same.total, moneyScopeText(same.money!)], [[150, 2], null]);
  // Grouped by currency, each group stands and nothing adds them; a role that can't see currencies gets counts only.
  const by = await client(mixed).aggregate("org", "deal", { ...ask, groupBy: [{ field: "currency" }] });
  assert.deepEqual([by.total, by.groups.find((g) => g.keys[0] === "USD")?.values], [[null, 5], [905, 2]]);
  assert.deepEqual((await client(mixed, true).aggregate("org", "deal", ask)).total, [null, 5]);
  // Every deal in one currency, split by it: there is nothing to keep apart, so the total stands.
  const dollars = await client([mixed[1], mixed[4]]).aggregate("org", "deal", { ...ask, groupBy: [{ field: "currency" }] });
  assert.deepEqual([dollars.total, dollars.money], [[905, 2], { currency: "USD", left: [] }]);
  // A filter that keeps one currency chooses it; one that only offers it does not.
  const usd = { field: "currency", op: "eq" as const, value: "USD" };
  const chosen = await client(mixed).aggregate("org", "deal", { ...ask, filter: [usd] });
  assert.deepEqual([chosen.total, chosen.money], [[905, 2], { currency: "USD", left: [] }]);
  const either = await client(mixed).aggregate("org", "deal", { ...ask, filter: [{ ...usd, orGroup: 1 }, { field: "currency", op: "eq", value: "EUR", orGroup: 2 }] });
  assert.deepEqual([either.total, either.money!.left], [[100, 3], [{ currency: "USD", deals: 2 }]]);
});

test("a money report cut at the most groups it lists, or ranked by money, keeps each amount beside its own count", async () => {
  type Req = { filter?: { field: string; op: string }[]; groupBy?: { field: string }[] };
  const answers = (all: object, own: object) => (req: Req) => ({ groups: [], subtotals: [], rows: 9, truncated: false, projectedThrough: {},
    ...(req.groupBy?.[0]?.field === "currency" ? { groups: [{ keys: ["USD"], values: [3] }, { keys: ["eur"], values: [6] }], total: [9] } : req.filter?.some((f) => f.field === "currency") ? own : all) });
  const asked: Req[] = [];
  const run = (all: object, own: object, req: object) => {
    const answer = answers(all, own);
    const client = { aggregate: async (_w: string, _o: string, q: Req) => (asked.push(q), answer(q)), aggregateBatch: async (_w: string, _o: string, qs: Req[]) => qs.map((q) => (asked.push(q), answer(q))) };
    return oneCurrency(client as never, { currency: "EUR", isMoney: (f) => f === "amount" || f === "fee" }).aggregate("org", "deal", { groupBy: [{ field: "ownerId" }], measures: [{ fn: "sum", field: "amount" }, { fn: "count" }], ...req });
  };
  const all = { groups: [{ keys: ["a"], values: [900, 5] }, { keys: ["b"], values: [80, 2] }], total: [980, 9] };
  const own = { groups: [{ keys: ["b"], values: [80, 2] }, { keys: ["a"], values: [10, 1] }, { keys: ["c"], values: [5, 1] }], total: [95, 4] };
  // "c" is past the cut of every deal's groups: no amount beside a count nobody read.
  assert.deepEqual((await run({ ...all, truncated: true }, own, {})).groups, [{ keys: ["a"], values: [10, 5] }, { keys: ["b"], values: [80, 2] }]);
  assert.deepEqual((await run({ ...all, groups: [{ keys: ["d"], values: [990, 1] }, ...all.groups, { keys: ["c"], values: [5, 1] }] }, own, { groupOrder: "firstMeasureDesc" })).groups.map((g) => g.keys[0]), ["b", "a", "c", "d"]);
  const cut = await run({ ...all, truncated: true }, own, { groupOrder: "firstMeasureDesc" });
  // Ranked by money, "c" stays with the amount that ranked it, and its count of deals in every currency is unknown.
  assert.deepEqual([cut.groups.map((g) => [g.keys[0], ...g.values]), cut.total, cut.truncated], [[["b", 80, 2], ["a", 10, 5], ["c", 5, null]], [95, 9], true]);
  // Every money field is counted, and the spelling a deal holds is the one asked for.
  asked.length = 0;
  await run(all, own, { measures: [{ fn: "sum", field: "amount" }, { fn: "sum", field: "fee" }] });
  // What is left out is counted again in the read that answers.
  assert.deepEqual(asked.map((q) => q.filter?.map((f) => f.field)), [undefined, ["amount"], ["fee"], undefined, ["currency"], ["amount"], ["fee"]]);
  assert.deepEqual(asked[4].filter, [{ field: "currency", op: "in", value: ["EUR", "eur"] }]);
});

test("a report split by currency is never drawn or summed as one", () => {
  const field = { amount: { name: "amount", label: "Amount", type: "currency" }, currency: { name: "currency", label: "Currency", type: "text" } } as never as Record<string, never>;
  const p = present({ groupBy: [{ field: "currency" }], measures: [{ fn: "sum", field: "amount" }, { fn: "count" }] },
    { groups: ["EUR", "USD", "GBP"].map((k) => ({ keys: [k], values: [100, 1] })), subtotals: [], total: [null, 3], rows: 3, truncated: false, money: { currency: null, left: [], key: 0 } }, [field.currency], [field.amount, undefined]);
  assert.deepEqual([p.additive, p.mixed, p.format(0, 100)], [false, { key: 0, measures: [true, false] }, "1"]);
  assert.deepEqual(foldTop(p, ["sum", "count"], 1).groups.at(-1)?.values, [null, 2]);
  // Parts of one report in different currencies carry no sign.
  assert.deepEqual(joinScopes([{ currency: "USD", left: [] }, { currency: "EUR", left: [] }]), { currency: null, left: [], key: -1 });
});

test("a report reads as its fields mean: stages in pipeline order, dates as buckets, money in dollars", () => {
  const p = present(
    { groupBy: [{ field: "stage" }, { field: "closeDate", bucket: "quarter" }], measures: [{ fn: "sum", field: "amount" }] },
    {
      groups: [{ keys: ["discovery", "2026-10-01"], values: [9_200_000] }, { keys: ["proposal", "2026-07-01"], values: [14_500_000] }, { keys: [null, "2026-10-01"], values: [100] }],
      subtotals: [{ keys: ["discovery"], values: [9_200_000] }, { keys: ["proposal"], values: [14_500_000] }, { keys: [null], values: [100] }],
      total: [23_700_100], rows: 3, truncated: false,
    },
    [{ label: "Stage", type: "picklist", options: [{ value: "proposal", label: "Proposal" }, { value: "discovery", label: "Discovery" }] }, { label: "Close date", type: "date" }],
    [{ label: "Amount", type: "currency" }],
  );
  assert.deepEqual(p.groups.map((g) => g.labels), [["Proposal", "Q3 2026"], ["Discovery", "Q4 2026"], ["No stage", "Q4 2026"]]);
  assert.deepEqual(p.subtotals.map((g) => g.labels[0]), ["Proposal", "Discovery", "No stage"]);
  assert.deepEqual([p.measureLabels[0], p.format(0, p.total[0])], ["Sum of Amount", "$237,001"]);
});

test("a later currency measure uses workspace money in tables and compact chart labels", () => {
  const p = present(
    { groupBy: [], measures: [{ fn: "count" }, { fn: "avg", field: "amount" }] },
    { groups: [], subtotals: [], total: [2, 120050], rows: 2, truncated: false },
    [], [undefined, { label: "Amount", type: "currency" }], [], [], "EUR",
  );
  assert.equal(p.format(0, 2), "2");
  assert.equal(p.format(1, 120050), "€1,200.50");
  assert.equal(p.formatCompact(1, 120050), "€1.2K");
});

test("a second key never reorders the first: months stay in order across stages", () => {
  const p = present(
    { groupBy: [{ field: "closeDate", bucket: "month" }, { field: "stage" }], measures: [{ fn: "count" }] },
    {
      groups: [{ keys: ["2026-01-01", "discovery"], values: [1] }, { keys: ["2026-01-01", "proposal"], values: [1] }, { keys: ["2026-02-01", "discovery"], values: [1] }],
      subtotals: [{ keys: ["2026-01-01"], values: [2] }, { keys: ["2026-02-01"], values: [1] }],
      total: [3], rows: 3, truncated: false,
    },
    [{ label: "Close date", type: "date" }, { label: "Stage", type: "picklist", options: [{ value: "proposal", label: "Proposal" }, { value: "discovery", label: "Discovery" }] }],
    [undefined],
  );
  assert.deepEqual(p.groups.map((g) => g.labels), [["Jan 2026", "Proposal"], ["Jan 2026", "Discovery"], ["Feb 2026", "Discovery"]]);
});

test("editing, renaming or sharing a saved report keeps the draft; opening another loads it", () => {
  const saved = { spec: { object: "deal" } };
  const loaded = needsLoad(null, "r1", saved, false)!;
  assert.deepEqual(loaded, { reportId: "r1", spec: '{"object":"deal"}' });
  assert.equal(needsLoad(loaded, "r1", saved, true), null, "the first edit does not reload");
  assert.equal(needsLoad(loaded, "r1", { spec: { object: "deal" } }, false), null, "a rename or share (same spec) does not reload");
  assert.equal(needsLoad(loaded, "r1", { spec: { object: "account" } }, true), null, "a spec saved elsewhere waits while there are edits");
  assert.deepEqual(needsLoad(loaded, "r1", { spec: { object: "account" } }, false), { reportId: "r1", spec: '{"object":"account"}' });
  assert.deepEqual(needsLoad(loaded, "r2", saved, true), { reportId: "r2", spec: '{"object":"deal"}' });
});

test("stage history: each change of a deal's folded stage is a visit, and time in stage counts finished stays", () => {
  const deal = resolveObjectDef(STANDARD_OBJECTS.deal);
  const day = (n: number) => Date.UTC(2026, 0, 1) + n * 86_400_000;
  const user = { source: { kind: "user" as const, ref: "user:u1" }, actor: { kind: "user" as const, id: "u1" } };
  const set = (streamId: string, version: number, at: number, values: Record<string, unknown>): LedgerEntry => ({
    streamId, version, observedAt: at, ...user,
    body: { kind: "assert", status: "accepted", assertions: Object.entries(values).map(([fieldId, value]) => ({ fieldId, value })) } as never,
  });
  const a = [set("a", 1, day(0), { name: "A", stage: "discovery" }), set("a", 2, day(3), { stage: "proposal" }), set("a", 3, day(4), { amount: 5 }), set("a", 4, day(10), { stage: "negotiation" })];
  const b = [set("b", 1, day(0), { name: "B" }), set("b", 2, day(1), { stage: "discovery" })];
  const gone = [set("c", 1, day(0), { name: "C", stage: "discovery" }), { ...set("c", 2, day(2), {}), body: { kind: "lifecycle", op: "delete" } } as LedgerEntry];
  assert.deepEqual(stageVisits(deal, a), [
    { stage: "discovery", enteredAt: day(0), leftAt: day(3) }, { stage: "proposal", enteredAt: day(3), leftAt: day(10) }, { stage: "negotiation", enteredAt: day(10), leftAt: null },
  ]);
  const report = stageHistoryReport([a, b, gone].map((e) => stageVisits(deal, e)), day(12));
  assert.deepEqual(report.stages, [
    { stage: "discovery", entered: 2, left: 1, avgDays: 3, medianDays: 3, current: 1, currentAvgDays: 11 },
    { stage: "proposal", entered: 1, left: 1, avgDays: 7, medianDays: 7, current: 0, currentAvgDays: null },
    { stage: "negotiation", entered: 1, left: 0, avgDays: null, medianDays: null, current: 1, currentAvgDays: 2 },
  ]);
  assert.deepEqual([report.deals, report.byMonth.map((m) => [m.month, m.stage, m.entered])], [2, [["2026-01-01", "discovery", 2], ["2026-01-01", "proposal", 1], ["2026-01-01", "negotiation", 1]]]);
});


test("snapshot token lookup gates latest and historical versions, and revocation blocks both immediately", async () => {
  const { loadConvex, memoryDb } = await import("./convexHandlers.ts");
  const { sha256 } = await import("../convex/lib/modules/shares.ts");
  const handlers = loadConvex(["reportViews.ts"], {
    "lib.ts": real => ({ ...real, getCurrentUser: async (ctx: { user: unknown }) => ctx.user, requireUser: async (ctx: { user: unknown }) => ctx.user }),
  })["reportViews.ts"];
  const token = "ab".repeat(32);
  const db = memoryDb({
    organizations: [{ _id: "a" }],
    reports: [{ _id: "report", orgId: "a" }],
    reportViews: [{ _id: "view", reportId: "report", orgId: "a", createdBy: "owner", tokenHash: await sha256(token), visibility: "workspace", version: 2 }],
    reportViewVersions: [1, 2].map(version => ({ _id: "v" + version, viewId: "view", version, title: "Snapshot", headers: [], rows: [], total: [] })),
  });
  const ctx = { db, user: { _id: "owner", orgId: "a", role: "rep" } };
  for (const version of [undefined, 1]) {
    assert.equal((await handlers.read.handler(ctx, { token, version })).version, version ?? 2);
    assert.equal(await handlers.read.handler({ ...ctx, user: { ...ctx.user, orgId: "b" } }, { token, version }), null);
    assert.equal(await handlers.read.handler({ ...ctx, user: null }, { token, version }), null);
  }
  await db.patch("view", { visibility: "public" });
  assert.equal((await handlers.read.handler({ ...ctx, user: null }, { token })).version, 2);
  await db.patch("a", { clerkDeletedAt: 123 });
  assert.equal(await handlers.read.handler({ ...ctx, user: null }, { token }), null);
  await db.patch("a", { clerkDeletedAt: undefined });
  // Deleting the report ends its links.
  const report = (await db.get("report"))!;
  await db.delete("report");
  assert.equal(await handlers.read.handler({ ...ctx, user: null }, { token }), null);
  await db.insert("reports", report);
  await assert.rejects(handlers.revoke.handler({ ...ctx, user: { ...ctx.user, orgId: "b", role: "admin" } }, { reportId: "report", viewId: "view" }));
  await handlers.revoke.handler(ctx, { reportId: "report", viewId: "view" });
  for (const version of [undefined, 1]) assert.equal(await handlers.read.handler({ ...ctx, user: null }, { token, version }), null);
});

test("public snapshots default to admins, another workspace's policy cannot authorize publication, and View As blocks writes", async () => {
  const { loadConvex, memoryDb } = await import("./convexHandlers.ts");
  const h = loadConvex(["reportViews.ts"], {
    "lib.ts": real => ({ ...real, requireUser: async (ctx: { user: unknown }) => ctx.user }),
  })["reportViews.ts"];
  const db = memoryDb({
    users: [{ _id: "admin", orgId: "a", role: "admin", name: "Admin", isActive: true }, { _id: "owner", orgId: "a", role: "rep", name: "Owner", isActive: true }],
    reports: [{ _id: "report", orgId: "a", createdBy: "owner", shared: false, name: "Report", module: { moduleId: "@canon/reports" } }],
  });
  const ctx = { db, user: { _id: "owner", orgId: "a", role: "rep" } };
  const args = { reportId: "report", visibility: "public", tokenHash: "hash", expectedVersion: 0, expectedReport: JSON.stringify(await db.get("report")), snapshot: { title: "Report", headers: [], rows: [], total: [], truncated: false } };
  await assert.rejects(h.publish.handler(ctx, args));
  await h.setPolicy.handler({ ...ctx, user: { ...ctx.user, orgId: "b", role: "admin" } }, { publicSharing: "members" });
  await assert.rejects(h.publish.handler(ctx, args));
  await assert.rejects(h.setPolicy.handler(ctx, { publicSharing: "members" }));
  await h.setPolicy.handler({ ...ctx, user: { _id: "admin", orgId: "a", role: "admin" } }, { publicSharing: "members" });
  const id = await h.publish.handler(ctx, args);
  assert.equal((await db.get(id))?.orgId, "a");
  // Previewing as another member blocks publishing, revoking, and changing sharing policy.
  await db.insert("accessPreviews", { orgId: "a", userId: "admin", asUserId: "owner", expiresAt: Date.now() + 60_000 });
  const previewing = { db, user: { _id: "admin", orgId: "a", role: "admin" } };
  await assert.rejects(h.setPolicy.handler(previewing, { publicSharing: "admins" }), /viewing as/i);
  await assert.rejects(h.revoke.handler(previewing, { reportId: "report", viewId: id }), /viewing as/i);
  await assert.rejects(h.publish.handler(previewing, { ...args, expectedVersion: 1, viewId: id }), /viewing as/i);
});
