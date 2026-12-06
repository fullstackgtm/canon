/**
 * records:countOversizedHistories (docs/object-contract.md Appendix D): the read-only count of companies and people
 * whose history no one transaction converts, so an edit of one takes the deferred path. Real canon and records
 * functions over in-memory tables; the scheduler is run by hand. The in-memory index returns rows in insertion order,
 * so each test inserts entities in key order, as Convex's index would read them.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { loadConvex, memoryDb } from "./convexHandlers.ts";

const M = loadConvex(["records.ts", "canon.ts"]);
const plain = <T>(x: T): T => JSON.parse(JSON.stringify(x));

function workspace() {
  const db = memoryDb({ organizations: [{ _id: "organizations:o" }] });
  const entity = (id: string, entityType = "account", extra: Record<string, unknown> = {}) =>
    db.insert("canonEntities", { _id: `canonEntities:${id}`, orgId: "organizations:o", entityType, projectionTable: "recordAccounts", projectionId: id, ...extra });
  const facts = async (entityId: string, attributes: number, perAttribute: number) => {
    for (let a = 0; a < attributes; a++) {
      await db.insert("canonFieldState", { orgId: "organizations:o", entityId, attribute: `custom.f${String(a).padStart(3, "0")}`, value: "x", state: "resolved", updatedAt: 1 });
      for (let f = 0; f < perAttribute; f++) await db.insert("facts", { orgId: "organizations:o", entityId, attribute: `custom.f${String(a).padStart(3, "0")}`, value: `v${f}`, observedAt: f, status: "accepted" });
    }
  };
  /** The whole count, a page at a time as the scheduler would run it; `between` runs before each later page. */
  const count = async (between?: (args: Record<string, unknown>) => Promise<void>) => {
    const next: Array<Record<string, unknown>> = [];
    const ctx = {
      db,
      runQuery: (ref: unknown, args: unknown) => M[`${String(ref).split(".")[1]}.ts`]![String(ref).split(".")[2]!]!.handler(ctx, args),
      scheduler: { runAfter: async (_ms: number, _ref: unknown, args: Record<string, unknown>) => void next.push(args) },
    };
    const logged: string[] = [];
    const log = console.log;
    console.log = (line: string) => void logged.push(line);
    let pages = 1;
    try {
      let out: any = await M["records.ts"]!.countOversizedHistories!.handler(ctx, {});
      while (!out.done) {
        const args = next.shift()!;
        await between?.(args);
        out = await M["records.ts"]!.countOversizedHistories!.handler(ctx, args);
        pages++;
      }
      return { out: plain(out), pages, logged };
    } finally { console.log = log; }
  };
  return { db, entity, facts, count };
}

test("counts each company or person with facts and no stream whose history is past one conversion, with samples, across pages that stop at the read budget, reading only", async () => {
  const w = workspace();
  // In key order: a00 < a01 < … as the index orders them.
  await w.facts(await w.entity("a01converted"), 300, 0);
  await w.db.insert("ledgerEntries", { streamId: "canonEntities:a01converted", version: 1, observedAt: 1, source: { kind: "import", ref: "x" }, actor: { kind: "integration", id: "x" }, body: { kind: "lifecycle", op: "create" } });
  await w.facts(await w.entity("a02deal", "opportunity"), 300, 0);
  for (const id of ["a03deep", "a04deep", "a05deep"]) await w.facts(await w.entity(id, "contact"), 21, 200);
  await w.facts(await w.entity("a06merged", "account", { mergedInto: "canonEntities:a07small" }), 300, 0);
  await w.facts(await w.entity("a07small"), 3, 2);
  await w.facts(await w.entity("a08wide"), 257, 0);
  const writes = w.db.rows("ledgerEntries").length + w.db.rows("canonEntities").length;
  const { out, pages, logged } = await w.count();
  assert.deepEqual([out.unconverted, out.oversized, out.byObject], [5, 4, { account: 1, contact: 3 }]);
  assert.deepEqual(out.samples.map((s: { entityId: string; attributes: number; facts: number }) => [s.entityId.split(":")[1], s.attributes, s.facts]),
    [["a03deep", 21, 4_001], ["a04deep", 21, 4_001], ["a05deep", 21, 4_001], ["a08wide", 257, 0]]);
  assert.ok(pages > 1, "a page stopped at its read budget and the next began after the last entity it finished");
  assert.match(logged.at(-1)!, /^countOversizedHistories done \{"unconverted":5,"oversized":4/);
  assert.equal(w.db.rows("ledgerEntries").length + w.db.rows("canonEntities").length, writes, "it writes nothing");
});

test("a page of many small histories stops at its query budget, and a resume whose last entity lost its states since still reaches every entity after it", async () => {
  const w = workspace();
  // Twenty entities of 200 one-fact attributes: about 200 queries each, more than one page's query budget.
  for (let i = 0; i < 20; i++) await w.facts(await w.entity(`b${String(i).padStart(2, "0")}`), 200, 1);
  let removed = false;
  const { out, pages } = await w.count(async (args) => {
    if (removed) return;
    // The entity the first page ended on loses its field states before the resume.
    for (const row of w.db.rows("canonFieldState").filter((r) => r.entityId === args.lastEntity)) await w.db.delete(row._id);
    removed = true;
  });
  assert.ok(pages > 1, `pages ${pages}`);
  assert.deepEqual([out.unconverted, out.oversized], [20, 0]);
});
