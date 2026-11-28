import assert from "node:assert/strict";
import { test } from "node:test";
import { startApp } from "./helpers.ts";
import { FakeLedger } from "./ledgerFake.ts";

// Exercise both SQL sources: projected records and the People register.
test("AND/OR groups agree across list pages, totals, aggregates and visibility", async () => {
  const ledger = new FakeLedger();
  const ctx = await startApp({ projector: { sourceUrl: await ledger.listen(), pollMs: 0 } });
  try {
    const ws = ctx.client.ws("filter-logic");
    await ws.post("provision");
    for (const [id, name] of [["a", "Alpha"], ["b", "Beta"], ["c", "Gamma"]]) {
      ledger.set("filter-logic", "task", `task-${id}`, { subject: name }, 1000);
      ledger.set("filter-logic", "contact", `person-${id}`, { fullName: name, email: `${id}@example.com` }, 1000);
    }
    assert.equal((await ws.post("projector/nudge", { wait: true })).status, 200);
    for (const path of ["p/task", "register/contact"]) {
      const all = await ws.post(`${path}/list`, { sort: { field: "recordTitle", dir: "asc" } });
      assert.equal(all.status, 200);
      const [alpha, beta] = all.json.rows;
      const filter = [
        { field: "recordTitle", op: "startsWith", value: "Al", orGroup: 1 },
        { field: "recordTitle", op: "contains", value: "pha", orGroup: 1 },
        { field: "id", op: "eq", value: beta.id, orGroup: 2 },
        { field: "recordTitle", op: "neq", value: "Gamma" },
      ];
      const req = { filter, sort: { field: "recordTitle", dir: "asc" }, limit: 1 };
      const first = await ws.post(`${path}/list`, req);
      assert.equal(first.status, 200, JSON.stringify(first.json));
      assert.deepEqual(first.json.rows.map((r: { id: string }) => r.id), [alpha.id]);
      assert.equal(first.json.total, 2);
      const second = await ws.post(`${path}/list`, { ...req, cursor: first.json.nextCursor });
      assert.deepEqual(second.json.rows.map((r: { id: string }) => r.id), [beta.id]);
      assert.equal(second.json.nextCursor, null);
      assert.equal((await ws.post(`${path}/list`, { ...req, cursor: first.json.nextCursor, filter: filter.map(({ orGroup: _, ...f }) => f) })).status, 400);
      const scoped = await ws.post(`${path}/list`, { ...req, scope: { field: "id", owners: [alpha.id], unowned: false } });
      assert.equal(scoped.json.total, 1);
      const report = await ws.post(`${path}/aggregate`, { filter, groupBy: [], measures: [{ fn: "count" }] });
      assert.equal(report.status, 200, JSON.stringify(report.json));
      assert.deepEqual(report.json.total, [2]);
      const required = await ws.post(`${path}/list`, { ...req, filter: [...filter, { field: "id", op: "eq", value: alpha.id }] });
      assert.equal(required.json.total, 1);
      const anyFilter = [
        ...filter,
        { field: "recordTitle", op: "eq", value: "Alpha", anyGroup: 1, orGroup: 1 },
        { field: "id", op: "eq", value: beta.id, anyGroup: 1, orGroup: 1 },
        { field: "id", op: "eq", value: beta.id, anyGroup: 1 },
      ];
      const anyList = await ws.post(`${path}/list`, { ...req, filter: anyFilter });
      assert.equal(anyList.status, 200, JSON.stringify(anyList.json));
      assert.equal(anyList.json.total, 1);
      assert.deepEqual(anyList.json.rows.map((r: { id: string }) => r.id), [beta.id]);
      const anyReport = await ws.post(`${path}/aggregate`, { filter: anyFilter, groupBy: [{ field: "recordTitle" }], measures: [{ fn: "count" }] });
      assert.equal(anyReport.status, 200, JSON.stringify(anyReport.json));
      assert.deepEqual(anyReport.json.total, [1]);
      assert.equal(anyReport.json.groups.length, 1);
      const requiredGroup = await ws.post(`${path}/list`, { ...req, filter: filter.map((f) => f.orGroup === 1 ? { ...f, orGroup: -1 } : f) });
      assert.equal(requiredGroup.status, 200, JSON.stringify(requiredGroup.json));
      assert.equal(requiredGroup.json.total, 0);
    }
  } finally {
    await ctx.app.shutdown();
    await ledger.close();
  }
});
