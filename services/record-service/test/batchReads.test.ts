import assert from "node:assert/strict";
import { test } from "node:test";
import { CONTRACT_VERSION } from "../src/contract.ts";
import { territoryTreeCounts } from "../src/icpTree.ts";
import { ReadCache } from "../src/readCache.ts";
import { countTerritoryTree, type TerritoryTreeBody } from "../src/territoryTree.ts";
import { fixtureAccounts, startApp, TOKEN } from "./helpers.ts";

test("mixed lists share one snapshot, retain missing-workspace semantics and negotiate gzip", async (t) => {
  const { app, client, base } = await startApp();
  t.after(() => app.shutdown());
  const ws = client.ws("lists");
  const projection = { kind: "projection", object: "deal", body: {} };
  const register = { kind: "register", object: "account", body: {} };
  const queries = [projection, register];
  assert.equal((await ws.post("list-batch", { queries: [{ ...projection, kind: "register" }] })).status, 400);
  assert.equal((await ws.post("list-batch", { queries })).status, 404);
  assert.deepEqual((await ws.post("list-batch", { queries: [projection] })).json.results, [(await ws.post("p/deal/list")).json]);
  await ws.post("provision");
  await ws.post("accounts/upsert", { records: fixtureAccounts(12), source: "test", idempotencyKey: "accounts" });
  const singles = [(await ws.post("p/deal/list")).json, (await ws.post("register/account/list")).json];
  await app.registry.with("lists", async (w) => {
    const snapshots = t.mock.method(w, "snapshot");
    const res = await fetch(base + "/v1/workspaces/lists/list-batch", {
      method: "POST", headers: { authorization: "Bearer " + TOKEN, "X-Workspace-Id": "lists", "Accept-Encoding": "gzip" },
      body: JSON.stringify({ queries }),
    });
    assert.equal(res.headers.get("Content-Encoding"), "gzip");
    assert.equal(res.headers.get("Vary"), "Accept-Encoding");
    assert.equal(res.headers.get("X-Record-Contract-Version"), CONTRACT_VERSION);
    assert.deepEqual(await res.json(), { results: singles });
    assert.equal(snapshots.mock.callCount(), 1);
  });
  for (const invalid of [[], Array(21).fill(projection), [register, { ...projection, kind: "register" }]]) {
    assert.equal((await ws.post("list-batch", { queries: invalid })).status, 400);
  }
});

test("cached facets count multi-segment totals once and invalidate on register-only commits", async (t) => {
  const { app, client } = await startApp();
  t.after(() => app.shutdown());
  const ws = client.ws("facets");
  await ws.post("provision");
  const facets = async () => (await ws.post("accounts/facets", { groupBy: "segment" })).json;
  await app.registry.with("facets", async (w) => {
    const snapshots = t.mock.method(w, "snapshot");
    assert.equal((await facets()).total, 0);
    assert.equal((await facets()).total, 0);
    assert.equal(snapshots.mock.callCount(), 1);
    await ws.post("accounts/upsert", { records: [{ ...fixtureAccounts(1)[0], segmentIds: ["a", "b"] }], source: "test", idempotencyKey: "k" });
    const result = await facets();
    assert.equal(result.total, 1);
    assert.equal(result.employees, 10);
    assert.equal(result.groups.length, 2);
  });
});

test("streamed territories preserve pins, overlaps, cells, ownership, assignments and global move limits", async (t) => {
  const { app, client } = await startApp();
  t.after(() => app.shutdown());
  const ws = client.ws("tree");
  await ws.post("provision");
  const rows = Array.from({ length: 5000 }, (_, i) => ({
    id: String(i), name: "Company " + (5000 - i), domain: i + ".test", country: i % 2 ? "US" : "DE",
    ownerId: i % 3 ? "rep" : null, updatedAt: i,
  }));
  await app.registry.with("tree", (w) => w.write((c) => c.run(`INSERT INTO accounts(id,name,domain,country,ownerId,updatedAt,source)
    SELECT i, 'Company ' || (5000-i), i || '.test', if(i%2=1,'US','DE'), if(i%3<>0,'rep',NULL), i, 'test' FROM range(5000) t(i)`)));
  const request: TerritoryTreeBody = {
    nodes: [{ id: "us", account: { countries: ["US"] }, named: ["4200"] }, { id: "other" }, { id: "child", parent: "us" }],
    owners: true, cells: { node: "us", by: ["country"] }, assign: ["1", "4200", "missing"], assignDomains: ["0.TEST", "4999.test"],
    moves: { owners: { us: "new", other: "rep" }, scope: "all", limit: 5 },
  };
  assert.deepEqual((await ws.post("territory-tree/counts", request)).json, countTerritoryTree(rows, request));
  await app.registry.with("tree", async (w) => {
    await assert.rejects(() => territoryTreeCounts(w, request, 100), /at most 100 accounts/);
    // A rejected scan must not leave a read transaction open on a pooled connection.
    await w.checkpoint(0);
  });
});

test("read cache invalidates across calendar day rollover without a write", async (t) => {
  const { app, client } = await startApp();
  t.after(() => app.shutdown());
  const ws = client.ws("day-rollover");
  await ws.post("provision");
  let current = new Date("2026-12-17T23:59:59Z");
  const cache = new ReadCache(() => current);
  let loads = 0;
  await app.registry.with("day-rollover", async (w) => {
    const read = () => cache.read(w, "projection.aggregate", "deal", { groupBy: "stage" }, async () => ({ loads: ++loads }));
    assert.deepEqual(await read(), { loads: 1 });
    assert.deepEqual(await read(), { loads: 1 });
    current = new Date("2026-12-18T00:00:01Z");
    assert.deepEqual(await read(), { loads: 2 });
    assert.deepEqual(await read(), { loads: 2 });
  });
});
