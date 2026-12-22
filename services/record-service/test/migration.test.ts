import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { DuckDBInstance } from "@duckdb/node-api";
import { FakeLedger } from "./ledgerFake.ts";
import { contactIdFor } from "../src/upsert.ts";
import { all, MIGRATIONS } from "../src/db.ts";
import { startApp, tempDir } from "./helpers.ts";

// A workspace file written by contract 1.2/1.3 (schema_version 2) must open
// under 1.4.0, gain the TAM explorer columns, and keep its rows.
describe("migration 3 on an existing workspace file", () => {
  it("upgrades a schema_version 2 file in place", async () => {
    const dataDir = tempDir("rs-mig-");
    mkdirSync(join(dataDir, "ws"), { recursive: true });
    const db = await DuckDBInstance.create(join(dataDir, "ws", "legacy.duckdb"));
    const c = await db.connect();
    await c.run(`CREATE TABLE schema_version (version INTEGER NOT NULL, appliedAt BIGINT NOT NULL)`);
    for (const [i, stmts] of MIGRATIONS.slice(0, 2).entries()) {
      for (const stmt of stmts) await c.run(typeof stmt === "function" ? stmt() : stmt);
      await c.run(`INSERT INTO schema_version VALUES (${i + 1}, 0)`);
    }
    await c.run(`INSERT INTO accounts (id, domain, name, industry, employees, country, source, updatedAt, version, fieldUpdatedAt)
      VALUES ('acc_old', 'old.example.com', 'Old Co', 'Software', 120, 'Germany', 'legacy', 1, 3, '{}')`);
    await c.run("CHECKPOINT");
    c.closeSync();
    db.closeSync();

    const { app, client } = await startApp({ dataDir });
    try {
      const ws = client.ws("legacy");
      const got = await ws.post("accounts/get", { id: "acc_old" });
      assert.equal(got.status, 200);
      assert.equal(got.json.account.name, "Old Co");
      assert.equal(got.json.account.version, 3);
      assert.deepEqual(got.json.account.traits, {});
      assert.equal(got.json.account.revenue, undefined);

      const region = await ws.post("accounts/facets", { groupBy: "region" });
      assert.deepEqual(region.json.groups, [{ key: "europe", count: 1, revenue: 0, revenueKnown: 0, employees: 120 }]);
      const ann = await ws.post("accounts/annotate", { records: [{ domain: "old.example.com", revenue: 2_000_000, revenueSource: "estimate", traits: { reps: "yes" } }] });
      assert.deepEqual(ann.json, { updated: 1, missing: [] });
      const after = await ws.post("accounts/get", { id: "acc_old" });
      assert.equal(after.json.account.revenue, 2_000_000);
      assert.deepEqual(after.json.account.traits, { reps: "yes" });
    } finally {
      await app.shutdown();
    }

    // Reopening is a no-op: the file now reports the latest schema version.
    const check = await DuckDBInstance.create(join(dataDir, "ws", "legacy.duckdb"), { access_mode: "READ_ONLY" });
    const cc = await check.connect();
    const v = (await cc.runAndReadAll(`SELECT max(version) AS v FROM schema_version`)).getRowObjectsJS()[0].v;
    assert.equal(Number(v), MIGRATIONS.length);
    cc.closeSync();
    check.closeSync();
  });
});

for (const scenario of ["v18 divergence", "interrupted flush"]) {
  it(`repairs ${scenario} after restart with no new ledger entries`, async () => {
    const ledger = new FakeLedger();
    const projector = { sourceUrl: await ledger.listen(), pollMs: 0 };
    const w = "recovery";
    const person = { fullName: "Ann", email: "ann@a.example" };
    const id = contactIdFor("", person);
    let ctx = await startApp({ projector });
    const run = (q: string) => ctx.app.registry.with(w, (db) => db.write((c) => c.run(q), "exclusive"));
    const read = (q: string) => ctx.app.registry.with(w, (db) => db.read((c) => all(c, q)));
    try {
      ledger.set(w, "contact", "person", person, 900);
      await ctx.app.projector.catchUp(w);
      ledger.set(w, "association", "edge", { association: "contact_account", fromId: id, toId: "B", primary: true }, 1000);
      if (scenario === "v18 divergence") {
        await ctx.app.projector.catchUp(w);
        await run("UPDATE contacts SET accountId = 'A'");
        await run("DROP TABLE pending_association_contacts");
        await run("DROP TABLE pending_merge_links");
        // Recreate the pre-20 shape. DuckDB needs the table's indexes removed to drop a column.
        const indexes = await read("SELECT index_name, sql FROM duckdb_indexes() WHERE table_name = 'contacts'");
        for (const index of indexes) await run(`DROP INDEX ${index.index_name}`);
        await run("ALTER TABLE contacts DROP COLUMN viaTargetId");
        await run("ALTER TABLE contacts DROP COLUMN viaAccountId");
        for (const index of indexes) await run(String(index.sql));
        await run("DELETE FROM schema_version WHERE version >= 19");
      } else {
        // Fail the outbox insert after the page commits. The move and history must roll back together.
        await run("ALTER TABLE changes RENAME TO unavailable");
        await assert.rejects(ctx.app.projector.catchUp(w), /changes/);
        await run("ALTER TABLE unavailable RENAME TO changes");
        assert.deepEqual(await read("SELECT contact_id FROM pending_association_contacts"), [{ contact_id: id }]);
        assert.deepEqual(await read("SELECT accountId, accountLedger FROM contacts"), [{ accountId: "", accountLedger: true }]);
        assert.deepEqual(await read("SELECT * FROM field_history WHERE field = 'accountId'"), []);
      }
      await ctx.app.shutdown();
      ctx = await startApp({ dataDir: ctx.cfg.dataDir, projector });
      let tails = 0;
      ledger.onTail = () => { tails++; };
      await ctx.app.projector.catchUp(w);
      assert.equal(tails, 0);
      assert.deepEqual(await read("SELECT accountId, accountLedger FROM contacts"), [{ accountId: "B", accountLedger: true }]);
      assert.deepEqual(await read("SELECT * FROM pending_association_contacts"), []);
    } finally {
      await ctx.app.shutdown();
      await ledger.close();
    }
  });
}
