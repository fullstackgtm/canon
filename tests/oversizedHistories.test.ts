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

test("a page of entities that take only a look (deals, records already converted) stays inside Convex's 4,096 reads per query", async () => {
  const w = workspace();
  // Convex counts every db.get and db.query toward the limit; the in-memory tables do not enforce it, so count here.
  for (let i = 0; i < 2_500; i++) await w.facts(await w.entity(`c${String(i).padStart(4, "0")}`, "opportunity"), 1, 0);
  for (let i = 0; i < 2_500; i++) {
    const id = await w.entity(`d${String(i).padStart(4, "0")}`);
    await w.facts(id, 1, 0);
    await w.db.insert("ledgerEntries", { streamId: id, version: 1, observedAt: 1, source: { kind: "import", ref: "x" }, actor: { kind: "integration", id: "x" }, body: { kind: "lifecycle", op: "create" } });
  }
  const db = w.db as unknown as { query: (table: string) => unknown; get: (id: string) => Promise<unknown> };
  const [query, get] = [db.query.bind(db), db.get.bind(db)];
  let calls = 0;
  let most = 0;
  db.query = (table) => (calls++, query(table));
  db.get = (id) => (calls++, get(id));
  const { out, pages } = await w.count(async () => { most = Math.max(most, calls); calls = 0; });
  most = Math.max(most, calls);
  assert.deepEqual([out.unconverted, out.oversized], [0, 0]);
  assert.ok(pages > 1, `pages ${pages}`);
  assert.ok(most <= 4_096, `one page made ${most} reads`);
});

test("a page stops well inside Convex's 16 MiB read, and a record whose facts alone pass one entity's byte cap counts as oversized", async () => {
  const w = workspace();
  // Six people of 1,500 facts (under the count bounds) whose evidence makes each about 9 MB to read.
  const evidence = "e".repeat(6_000);
  for (let i = 0; i < 6; i++) {
    const id = await w.entity(`e${i}`, "contact");
    for (let a = 0; a < 10; a++) {
      const attribute = `custom.f${a}`;
      await w.db.insert("canonFieldState", { orgId: "organizations:o", entityId: id, attribute, value: "x", state: "resolved", updatedAt: 1 });
      for (let f = 0; f < 150; f++) await w.db.insert("facts", { orgId: "organizations:o", entityId: id, attribute, value: `v${f}`, observedAt: f, status: "accepted", evidence });
    }
  }
  // The in-memory tables do not enforce Convex's data-read limit, so count what each page reads here.
  const size = (doc: unknown) => (doc ? JSON.stringify(doc).length : 0);
  const db = w.db as unknown as { query: (table: string) => any; get: (id: string) => Promise<unknown> };
  const [query, get] = [db.query.bind(db), db.get.bind(db)];
  let bytes = 0;
  let most = 0;
  const wrap = (q: any): any => new Proxy(q, {
    get(target, key) {
      const value = target[key];
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        const out = value.apply(target, args);
        if (key === "take" || key === "collect") return Promise.resolve(out).then((rows: unknown[]) => (rows.forEach((r) => (bytes += size(r))), rows));
        if (key === "first" || key === "unique") return Promise.resolve(out).then((row) => ((bytes += size(row)), row));
        return out && typeof out === "object" && !("then" in out) ? wrap(out) : out;
      };
    },
  });
  db.query = (table) => wrap(query(table));
  db.get = (id) => get(id).then((doc) => ((bytes += size(doc)), doc));
  const { out, pages } = await w.count(async () => { most = Math.max(most, bytes); bytes = 0; });
  most = Math.max(most, bytes);
  assert.deepEqual([out.unconverted, out.oversized], [6, 6]);
  assert.ok(out.samples.every((s: { facts: number; bytes?: number }) => s.facts < 4_000 && s.bytes! > 8 * 1024 * 1024), JSON.stringify(out.samples.map((s: { facts: number; bytes?: number }) => [s.facts, s.bytes])));
  assert.ok(pages > 1, `pages ${pages}`);
  assert.ok(most < 14 * 1024 * 1024, `one page read ${most} bytes`);
});
