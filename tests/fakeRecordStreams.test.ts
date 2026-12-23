/**
 * With no record service (RECORD_SERVICE_URL unset: tests, some self-hosts), the fake record client lays a worked
 * record's stream over its row (convex/objects.ts fakeRowWithStream), as the projector writes a worked row back
 * (docs/object-contract.md W6). So a person's edit, which since W6 writes only the ledger, shows on the next read of
 * the register: a page, a list, the accounts list. The real objects, records and canon functions over in-memory tables,
 * the fake client over its own Convex tables; nothing is stubbed but the signed-in user.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { loadConvex, memoryDb } from "./convexHandlers.ts";
import { editFixture } from "./partyEditFixture.ts";

delete process.env.RECORD_SERVICE_URL;
delete process.env.RECORD_SERVICE_TOKEN;

const ORG = "organizations:o";
const ADMIN = "users:admin";
let signedIn: unknown = null;
const M = loadConvex(["objects.ts", "records.ts", "canon.ts", "ledgerFeed.ts", "recordMerges.ts", "duplicates.ts", "nightlyMerges.ts", "lib/objects/write.ts"], {
  "lib.ts": (real) => ({ ...real, getCurrentUser: async () => signedIn, requireUser: async () => signedIn }),
});
const plain = <T>(x: T): T => JSON.parse(JSON.stringify(x));

const account = (id: string, row: Record<string, unknown> = {}) => ({ id, domain: `${id.slice(4)}.example`, name: id.slice(4), status: "new", fit: 0.5, segmentIds: [], source: "tam", version: 1, updatedAt: 1, ...row });

async function world(extra: Array<Record<string, unknown>> = [], people: Array<Record<string, unknown>> = []) {
  const db = memoryDb({
    organizations: [{ _id: ORG }],
    users: [{ _id: ADMIN, orgId: ORG, role: "admin", name: "Admin", isActive: true, capabilities: ["deals.write"] }],
    fakeRecordAccounts: [account("acc_wrk", { industry: "Retail" }), account("acc_mkt", { country: "US" }), ...extra].map((row, i) => ({ _id: `fakeRecordAccounts:${i}`, ws: ORG, recordId: row.id, row })),
    fakeRecordContacts: [{ id: "con_ada", accountId: "acc_wrk", fullName: "Ada", status: "new", updatedAt: 1, title: "Engineer", emailStatus: "not_found" }, ...people]
      .map((row, i) => ({ _id: `fakeRecordContacts:${i}`, ws: ORG, recordId: row.id, accountId: row.accountId, row })),
  });
  // Index queries and documents read per fake read, each its own Convex transaction: the most any one of them spent.
  const queries = { count: 0, most: 0, reads: 0, mostReads: 0 };
  const query = db.query;
  const counted = (chain: any): any => new Proxy(chain, {
    get(target, key) {
      const fn = target[key];
      if (key === "withIndex" || key === "order") return (...a: unknown[]) => counted(fn.apply(target, a));
      if (key === "take" || key === "collect") return async (...a: unknown[]) => { const r = await fn.apply(target, a); queries.reads += r.length; return r; };
      if (key === "first" || key === "unique") return async () => { const r = await fn.apply(target); if (r) queries.reads++; return r; };
      if (key === "paginate") return async (o: unknown) => { const r = await fn.apply(target, [o]); queries.reads += r.page.length; return r; };
      return typeof fn === "function" ? fn.bind(target) : fn;
    },
  });
  db.query = (table: string) => (queries.count++, counted(query(table)));
  const get = db.get;
  db.get = async (id: string) => { const r = await get(id); if (r) queries.reads++; return r; };
  const run = async (ref: unknown, args: unknown): Promise<any> => {
    const parts = String(ref).split(".");
    const handler = M[`${parts.slice(1, -1).join("/")}.ts`]![parts.at(-1)!]!.handler;
    if (!/^fake/.test(parts.at(-1)!)) return handler(ctx, args);
    const [before, readsBefore] = [queries.count, queries.reads];
    try { return await handler(ctx, args); } finally {
      queries.most = Math.max(queries.most, queries.count - before);
      queries.mostReads = Math.max(queries.mostReads, queries.reads - readsBefore);
    }
  };
  const ctx = { db, auth: { getUserIdentity: async () => null }, scheduler: { runAfter: async () => null }, runQuery: run, runMutation: run, runAction: run };
  signedIn = await db.get(ADMIN);
  const write = (args: Record<string, unknown>) => M["objects.ts"]!.writeScoped!.handler(ctx, args);
  const getRecord = async (id: string) => plain(await M["records.ts"]!.get!.handler(ctx, { id }));
  const listed = async (object: "account" | "contact", id: string) => plain(await M["objects.ts"]!.list!.handler(ctx, { object, filter: [{ field: "id", op: "eq", value: id }], limit: 1 })).rows[0];
  return { db, ctx, write, get: getRecord, listed, queries };
}

test("with no record service, a worked company's edit is in the next read of its row, its list row and the accounts list, at its stream's version", async () => {
  const w = await world();
  await w.write({ object: "account", id: "acc_wrk", values: { industry: "Fintech" }, idempotencyKey: "w1" });
  const out = await w.write({ object: "account", id: "acc_wrk", values: { industry: "Media", country: "DE" }, idempotencyKey: "w2" });
  assert.equal(out.status, "applied");
  const detail = await w.get("acc_wrk");
  assert.deepEqual([detail.account.industry, detail.account.country, detail.account.stream, detail.account.ledgerVersion], ["Media", "DE", out.streamId, out.version]);
  const row = await w.listed("account", "acc_wrk");
  assert.deepEqual([row.values.industry, row.values.country, row.stream, row.version], ["Media", "DE", out.streamId, out.version]);
  const accounts = plain(await M["records.ts"]!.list!.handler(w.ctx, { limit: 10 })).rows;
  assert.equal(accounts.find((a: { id: string }) => a.id === "acc_wrk").industry, "Media");
  // A row nobody worked reads as stored.
  assert.deepEqual([(await w.get("acc_mkt")).account.country, (await w.get("acc_mkt")).account.stream ?? null], ["US", null]);
  // The fake's own table is not written by the edit: the read lays the stream over it.
  assert.equal((w.db.rows("fakeRecordAccounts").find((r) => r.recordId === "acc_wrk")!.row as { industry: string }).industry, "Retail");
});

test("with no record service, a first edit of a row nobody worked promotes it from the fake's row, and a cleared field reads cleared", async () => {
  const w = await world();
  const out = await w.write({ object: "account", id: "acc_mkt", values: { industry: "Biotech" }, idempotencyKey: "m1" });
  assert.equal(out.status, "applied");
  const detail = await w.get("acc_mkt");
  assert.deepEqual([detail.account.industry, detail.account.country, detail.account.name], ["Biotech", "US", "mkt"]);
  await w.write({ object: "account", id: "acc_mkt", values: { country: null }, idempotencyKey: "m2" });
  assert.equal((await w.get("acc_mkt")).account.country, undefined);
});

test("with no record service, a worked person's title and emailStatus edits read back from the stream, and an archive drops them from the list", async () => {
  const w = await world();
  await w.write({ object: "contact", id: "con_ada", values: { title: "CTO" }, idempotencyKey: "c1" });
  await w.write({ object: "contact", id: "con_ada", values: { emailStatus: "valid" }, idempotencyKey: "c2" });
  const ada = plain(await M["records.ts"]!.listContacts!.handler(w.ctx, { filter: { accountId: "acc_wrk" } })).rows[0];
  assert.deepEqual([ada.title, ada.emailStatus], ["CTO", "valid"]);
  const bulk = plain(await M["records.ts"]!.bulkRegister!.handler(w.ctx, { object: "contact", op: "delete", ids: ["con_ada"], batchKey: "d" }));
  assert.equal(bulk.results[0].result.status, "applied");
  assert.equal((await w.listed("contact", "con_ada"))?.status ?? "gone", "gone");
});

test("with no record service, an edit moves the row's last-modified time and its place in every recency sort (B1)", async () => {
  const w = await world([account("acc_old", { updatedAt: 5 })]);
  await w.write({ object: "account", id: "acc_wrk", values: { industry: "Fintech" }, idempotencyKey: "w1" });
  const edited = (await w.get("acc_wrk")).account.updatedAt;
  assert.ok(edited > 5, String(edited));
  const byRecency = plain(await M["records.ts"]!.list!.handler(w.ctx, { sort: { field: "updatedAt", dir: "desc" }, limit: 3 })).rows.map((r: { id: string }) => r.id);
  assert.equal(byRecency[0], "acc_wrk");
  assert.equal((await w.listed("account", "acc_wrk")).updatedAt, edited);
  // People: listContacts sorts by updatedAt, newest first.
  w.db.insert("fakeRecordContacts", { ws: ORG, recordId: "con_new", accountId: "acc_wrk", row: { id: "con_new", accountId: "acc_wrk", fullName: "Newer", status: "new", updatedAt: 10 } });
  await w.write({ object: "contact", id: "con_ada", values: { title: "CTO" }, idempotencyKey: "c1" });
  const people = plain(await M["records.ts"]!.listContacts!.handler(w.ctx, { filter: { accountId: "acc_wrk" } })).rows.map((r: { id: string; updatedAt: number }) => [r.id, r.updatedAt > 10]);
  assert.deepEqual(people, [["con_ada", true], ["con_new", false]]);
});

test("with no record service, an archived, a merged and an erased company leave every list, count, search and duplicate group, and an erased one keeps nothing (S1)", async () => {
  const w = await world([account("acc_dup", { name: "wrk", domain: "wrk-inc.example" }), account("acc_gone", { industry: "Media", phone: "+1 555 0100" }), account("acc_arch")]);
  for (const id of ["acc_wrk", "acc_dup", "acc_gone", "acc_arch"]) await w.write({ object: "account", id, values: { country: "DE" }, idempotencyKey: `work:${id}` });
  await M["records.ts"]!.bulkRegister!.handler(w.ctx, { object: "account", op: "delete", ids: ["acc_arch"], batchKey: "a" });
  await M["recordMerges.ts"]!.merge!.handler(w.ctx, { object: "account", survivorId: "acc_wrk", loserIds: ["acc_dup"], picks: {} });
  // An erasure: the stream's `erase` entry, as a privacy request writes it.
  const gone = (await w.get("acc_gone")).account.stream as string;
  const store = (M["objects.ts"] as any).convexObjectStore(w.ctx);
  const def = await (M["objects.ts"] as any).loadDef(w.ctx, ORG, "account");
  const head = (await store.getHotRow(gone)).version;
  await (M["lib/objects/write.ts"] as any).appendHistory(store, { orgId: ORG, def, now: Date.now() }, gone, [
    { streamId: gone, version: head + 1, observedAt: Date.now(), source: { kind: "user", ref: "user:admin" }, actor: { kind: "user", id: ADMIN }, body: { kind: "lifecycle", op: "erase" } },
  ]);
  const ids = (rows: Array<{ id: string }>) => rows.map((r) => r.id).sort();
  assert.deepEqual(ids(plain(await M["records.ts"]!.list!.handler(w.ctx, { limit: 50 })).rows), ["acc_mkt", "acc_wrk"]);
  assert.equal(plain(await M["records.ts"]!.count!.handler(w.ctx, {})).total, 2);
  assert.deepEqual(ids(plain(await M["objects.ts"]!.list!.handler(w.ctx, { object: "account", limit: 50 })).rows), ["acc_mkt", "acc_wrk"]);
  const found = plain(await M["objects.ts"]!.search!.handler(w.ctx, { q: "e", objects: ["account"] }));
  assert.ok(!JSON.stringify(found).includes("acc_dup") && !JSON.stringify(found).includes("acc_gone") && !JSON.stringify(found).includes("acc_arch"), JSON.stringify(found));
  // S9: the recycle bin lists what the service's does, deleted and not merged (an erased row stays there, emptied), and a
  // rescore scores only live companies.
  assert.deepEqual(ids(plain(await M["objects.ts"]!.list!.handler(w.ctx, { object: "account", deleted: true, limit: 50 })).rows), ["acc_arch", "acc_gone"]);
  assert.equal(plain(await rescore(w)).rescored, 2);
  // An erased record's row keeps none of the columns its stream owned.
  const erased = (await w.get("acc_gone")).account;
  assert.deepEqual([erased.industry, erased.phone, erased.country, erased.name, typeof erased.deletedAt], [undefined, undefined, undefined, "", "number"]);
});

/** Convex's limits for one function: index queries and documents read. */
const LIMITS = { queries: 4_096, reads: 16_384 };
const rescore = (w: { ctx: unknown }) => (M["records.ts"] as any).convexFakeStore(w.ctx).rescore(ORG, { base: 10, industries: { fintech: 40 }, countries: {}, employeeBands: [] }, 1, []);

test("with no record service, 1,500 worked companies and 2,000 people (1,999 worked, the fake's rescore bound) list, search, group, show duplicates and rescore, every fake transaction inside Convex's query and read limits (N1)", async (t) => {
  const companies = Array.from({ length: 1_500 }, (_, i) => account(`acc_${String(i).padStart(4, "0")}`, { industry: "Retail" }));
  const people = Array.from({ length: 1_999 }, (_, i) => ({ id: `con_${String(i).padStart(4, "0")}`, accountId: companies[i % 1_500]!.id, fullName: `Person ${i % 1_000}`, status: "new", updatedAt: 1, title: "Engineer" }));
  const w = await world(companies, people);
  // One real worked company and person, written by the ledger; every other record gets a copy of its stream's documents
  // (its entity, its record link, its hot row and first entry), so the reads below run against real worked streams
  // without writing 3,500 records through the in-memory ledger one by one.
  const fixture = editFixture(M["canon.ts"]!);
  await fixture(w.ctx, { orgId: ORG, userId: ADMIN, object: "account", recordId: companies[0]!.id, patch: { industry: "Fintech" }, idempotencyKey: "w:a", snapshot: { id: companies[0]!.id, domain: companies[0]!.domain, name: companies[0]!.name, updatedAt: 1 } });
  await fixture(w.ctx, { orgId: ORG, userId: ADMIN, object: "contact", recordId: people[0]!.id, patch: { title: "CTO" }, idempotencyKey: "w:p", snapshot: { id: people[0]!.id, fullName: people[0]!.fullName, updatedAt: 1 } });
  const clone = async (provider: string, template: string, ids: string[]) => {
    const link = w.db.rows("canonExternalIds").find((x) => x.provider === provider && x.externalId === template)!;
    const entity = w.db.rows("canonEntities").find((e) => e._id === link.entityId)!;
    const hot = w.db.rows("recordRows").find((r) => r.streamId === entity._id)!;
    const first = w.db.rows("ledgerEntries").find((e) => e.streamId === entity._id)!;
    for (const id of ids.slice(1)) {
      const { _id: _e, _creationTime: _c, ...e } = entity;
      const stream = await w.db.insert("canonEntities", { ...e, projectionId: id });
      await w.db.insert("canonExternalIds", { orgId: ORG, entityId: stream, provider, externalId: id });
      const { _id: _h, _creationTime: _hc, ...h } = hot;
      await w.db.insert("recordRows", { ...h, streamId: stream });
      const { _id: _l, _creationTime: _lc, ...l } = first;
      await w.db.insert("ledgerEntries", { ...l, streamId: stream });
    }
  };
  await clone("record:account", companies[0]!.id, companies.map((c) => c.id));
  await clone("record:contact", people[0]!.id, people.map((p) => p.id));
  Object.assign(w.queries, { most: 0, mostReads: 0 });
  const listed = plain(await M["records.ts"]!.listContacts!.handler(w.ctx, { limit: 200 }));
  assert.equal(listed.rows.filter((r: { title: string }) => r.title === "CTO").length, 200);
  const ids = new Set<string>();
  for (let cursor: string | undefined, page = 0; page < 30; page++) {
    const out: any = plain(await M["objects.ts"]!.list!.handler(w.ctx, { object: "contact", limit: 200, ...(cursor ? { cursor } : {}) }));
    for (const r of out.rows) ids.add(r.id);
    if (!out.nextCursor) break;
    cursor = out.nextCursor;
  }
  assert.equal(ids.size, 2_000);
  await M["objects.ts"]!.search!.handler(w.ctx, { q: "Person 1" });
  const grouped = plain(await M["objects.ts"]!.groups!.handler(w.ctx, { object: "contact", group: { field: "title" } }));
  assert.ok(JSON.stringify(grouped).includes("CTO"));
  const dups = plain(await M["duplicates.ts"]!.list!.handler(w.ctx, { object: "contact" }));
  assert.equal(typeof dups.count, "number");
  const scored = plain(await rescore(w));
  assert.equal(scored.rescored, 1_502);
  t.diagnostic(`most in one fake transaction: ${w.queries.most} queries, ${w.queries.mostReads} documents`);
  assert.ok(w.queries.most < LIMITS.queries && w.queries.mostReads < LIMITS.reads, `most in one fake transaction: ${w.queries.most} queries, ${w.queries.mostReads} documents`);
});

test("with no record service and 6,000 worked companies and people, one company's page, a two-company upsert and annotate each read their own rows, not every link between their ids (N1)", async (t) => {
  const w = await world();
  // Six thousand worked records' links, ids spread over the hashed id space as the register's are.
  const { accountIdFor } = await import("../convex/lib/recordClient.ts");
  for (let i = 0; i < 3_000; i++) {
    await w.db.insert("canonExternalIds", { orgId: ORG, entityId: "canonEntities:other", provider: "record:account", externalId: accountIdFor(`spread${i}.example`) });
    await w.db.insert("canonExternalIds", { orgId: ORG, entityId: "canonEntities:other", provider: "record:contact", externalId: `con_${accountIdFor(`p${i}.example`).slice(4)}` });
  }
  for (const id of ["con_0000000000000000000a", "con_ffffffffffffffffffff"]) w.db.insert("fakeRecordContacts", { ws: ORG, recordId: id, accountId: "acc_wrk", row: { id, accountId: "acc_wrk", fullName: id, status: "new", updatedAt: 1 } });
  Object.assign(w.queries, { most: 0, mostReads: 0 });
  const page = await w.get("acc_wrk");
  assert.equal(page.contacts.length, 3);
  const client = (M["records.ts"] as any).clientFor(w.ctx);
  const up = await client.upsertAccounts(ORG, { records: [{ domain: "aaaa.example", name: "A" }, { domain: "zzzz.example", name: "Z" }], source: "test", idempotencyKey: "u", fill: "missing" });
  assert.equal(up.upserted, 2);
  assert.deepEqual(plain((await client.annotate(ORG, up.ids.map((id: string) => ({ id, revenue: 5, revenueSource: "estimate" })))).missing), []);
  t.diagnostic(`most in one fake transaction: ${w.queries.most} queries, ${w.queries.mostReads} documents`);
  assert.ok(w.queries.most < 100 && w.queries.mostReads < 100, `most in one fake transaction: ${w.queries.most} queries, ${w.queries.mostReads} documents`);
});

test("a merge offers and keeps a custom value found only on the discarded record, never an archived or unique one", async () => {
  for (const object of ["account", "contact"] as const) {
    const w = await world([], [{ id: "con_dup", accountId: "acc_wrk", fullName: "Ada", status: "new", updatedAt: 1 }]);
    const [survivorId, duplicate] = object === "account" ? ["acc_wrk", "acc_mkt"] : ["con_ada", "con_dup"];
    const apiName = "custom.region";
    const defId = await w.db.insert("objectDefs", { orgId: ORG, apiName: object, registryVersion: 1, updatedAt: 1,
      customFields: [
        { fieldId: apiName, apiName, label: "Region", type: "text" },
        { fieldId: "custom.old", apiName: "custom.old", label: "Old", type: "text" },
        { fieldId: "custom.code", apiName: "custom.code", label: "Code", type: "text" },
      ] });
    await w.write({ object, id: duplicate, values: { [apiName]: "West", "custom.old": "Legacy", "custom.code": "D-2" }, idempotencyKey: "region" });
    // Filled first, then archived and made unique.
    const { customFields } = await w.db.get(defId) as unknown as { customFields: Array<{ apiName: string }> };
    await w.db.patch(defId, { customFields: customFields.map((f) => ({ ...f, ...(f.apiName === "custom.old" ? { archivedAt: 1 } : f.apiName === "custom.code" ? { uniqueClaiming: 1 } : {}) })) });
    const merges = M["recordMerges.ts"]!;
    const preview = await merges.preview!.handler(w.ctx, { object, ids: [survivorId, duplicate] });
    const field = (name: string) => plain(preview.fields).find((f: { apiName: string }) => f.apiName === name);
    assert.equal(field("custom.old"), undefined);
    assert.equal(field("custom.code")?.fixed, true);
    assert.equal(plain(preview.records).find((r: { id: string }) => r.id === duplicate).cells["custom.code"].value, "D-2");
    assert.deepEqual([preview.picks["custom.old"], preview.picks["custom.code"]], [undefined, undefined]);
    assert.deepEqual(field(apiName), { apiName, label: "Region", fixed: false });
    assert.equal(preview.picks[apiName], duplicate);
    const picks = Object.fromEntries(Object.entries(preview.picks as Record<string, string>).filter(([, id]) => id !== survivorId));
    const merge = (picked: Record<string, string>) => merges.merge!.handler(w.ctx, { object, survivorId, loserIds: [duplicate], picks: picked });
    for (const name of ["custom.old", "custom.code"]) {
      await assert.rejects(merge({ ...picks, [name]: duplicate }), new RegExp(name));
      assert.ok(await w.listed(object, duplicate), "a refused pick merges nothing");
    }
    await merge(picks);
    const kept = (await w.listed(object, survivorId)).values;
    assert.deepEqual([kept[apiName], kept["custom.code"] ?? null], ["West", null]);
  }
});
