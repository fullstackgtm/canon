import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { ConvexError } from "convex/values";
import {
  accountNamesByList,
  accountNamesFor,
  atLeastVersion,
  createFakeRecordClient,
  createHttpRecordClient,
  createMemoryRecordStore,
  generatePdlSample,
  recordClient,
} from "../convex/lib/recordClient.ts";
import { AccountsListRequest, EditRequest } from "../convex/lib/recordContract.ts";
import { accessOf } from "../convex/lib/access.ts";
import { scopedRecordClient } from "../convex/lib/scopedRecordClient.ts";

const fixtureUrl = new URL("./fixtures/pdl-sample.json", import.meta.url);

test("aggregate batches negotiate both routes and retry only a missing older route", async () => {
  const result = { groups: [], subtotals: [], total: [0], rows: 0, truncated: false, projectedThrough: {} };
  const req = { measures: [{ fn: "count" as const }] };
  for (const object of ["account", "deal"]) {
    const path = object === "account" ? "register/account" : "p/deal";
    for (const version of [null, "1.61.0", "1.62.0"]) {
      const calls: string[] = [];
      let missing = version === "1.62.0" ? undefined : version;
      const client = createHttpRecordClient({ baseUrl: "https://rs.test", token: "fixture", fetchImpl: async (url, init) => {
        // The first call of an action asks the route itself, never /healthz before it.
        calls.push(String(url).split("/workspaces/ws/")[1] ?? String(url));
        if (String(url).endsWith("-batch")) {
          assert.deepEqual(JSON.parse(String(init?.body)), { queries: [req, req] });
          if (missing !== undefined) return new Response(null, { status: 404, headers: missing ? { "X-Record-Contract-Version": missing } : {} });
          return Response.json({ results: [result, result] });
        }
        return Response.json(result);
      } });
      const read = () => client.aggregateBatch("ws", object, [req, req]);
      const singles = [path + "/aggregate", path + "/aggregate"];
      assert.deepEqual(await read(), [result, result]);
      assert.deepEqual(calls.splice(0), [path + "/aggregate-batch", ...(version === "1.62.0" ? [] : singles)]);
      if (version !== "1.62.0") continue;
      missing = "1.62.0";
      await assert.rejects(read(), /HTTP 404/);
      assert.deepEqual(calls.splice(0), [path + "/aggregate-batch"]);
      missing = null;
      assert.deepEqual(await read(), [result, result]);
      assert.deepEqual(calls.splice(0), [path + "/aggregate-batch", ...singles]);
      missing = "1.61.0";
      assert.deepEqual(await read(), [result, result]);
      assert.deepEqual(calls.splice(0), [path + "/aggregate-batch", ...singles]);
      await read();
      assert.deepEqual(calls, singles);
    }
  }
});

test("aggregate ordering falls back to key order on older or unavailable service contracts", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const result = { groups: [], subtotals: [], total: [0], rows: 0, truncated: false, projectedThrough: {} };
  let version: string | null = null;
  const requests: unknown[] = [];
  const http = createHttpRecordClient({ baseUrl: "https://rs.test", token: "fixture", fetchImpl: async (input, init) => {
    if (String(input).endsWith("/healthz")) return version ? Response.json({ version }) : new Response(null, { status: 503 });
    requests.push(JSON.parse(String(init?.body)));
    return Response.json(result);
  } });
  const request = { groupBy: [{ field: "title" }], measures: [{ fn: "count" as const }] };
  const ordered = { ...request, groupOrder: "firstMeasureDesc" as const };
  await http.aggregate("ws", "contact", ordered);
  version = "1.53.0+old";
  await http.aggregate("ws", "contact", ordered);
  t.mock.timers.tick(60_001);
  version = "1.54.0+new";
  await http.aggregate("ws", "contact", ordered);
  assert.deepEqual(requests, [request, request, ordered]);
});

test("grouped filters require a compatible service for lists and aggregates", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  let version = "1.54.0";
  const requests: unknown[] = [];
  const http = createHttpRecordClient({ baseUrl: "https://rs.test", token: "fixture", fetchImpl: async (input, init) => {
    if (String(input).endsWith("/healthz")) return Response.json({ version });
    requests.push(JSON.parse(String(init?.body)));
    return Response.json({});
  } });
  const filter = [{ field: "recordTitle", op: "eq" as const, value: "Beta", anyGroup: 1 }];
  const list = { filter };
  const report = { filter, measures: [{ fn: "count" as const }] };
  await assert.rejects(http.listObjects("ws", "deal", list), /1\.55\.0/);
  await assert.rejects(http.listRegister("ws", "contact", list), /1\.55\.0/);
  await assert.rejects(http.aggregate("ws", "contact", report), /1\.55\.0/);
  assert.deepEqual(requests, []);
  t.mock.timers.tick(60_001);
  version = "1.55.0";
  await http.listObjects("ws", "deal", list);
  await http.listRegister("ws", "contact", list);
  await http.aggregate("ws", "contact", report);
  assert.deepEqual(requests, [list, list, report]);
});

test("list options follow the negotiated version across upgrades and rollbacks", async () => {
  let probes = 0;
  const bodies: unknown[] = [];
  const client = createHttpRecordClient({ baseUrl: "https://rs.test", token: "fixture", fetchImpl: async (url, init) => {
    if (String(url).endsWith("/healthz")) {
      probes++;
      return Response.json({ version: "1.60.0" });
    }
    bodies.push(JSON.parse(String(init?.body)));
    if (bodies.length === 3) return Response.json({ error: "invalid request" }, { status: 400 });
    return Response.json({}, { headers: { "X-Record-Contract-Version": "1.61.0" } });
  } });
  const req = { fields: [], skipCount: true, limit: 1 };
  await client.listObjects("ws", "call", req);
  await client.listRegister("ws", "account", req);
  await client.listObjects("ws", "call", req);
  assert.equal(probes, 1);
  assert.deepEqual(bodies, [{ limit: 1 }, req, req, { limit: 1 }]);
});

test("a fenced module report requires the service's matching readiness receipt, while legacy reports remain compatible", async () => {
  const projection = { packageId: "package", epoch: 2, generation: 3, collections: ["visits"] };
  const result = { groups: [], subtotals: [], total: [0], rows: 0, truncated: false, projectedThrough: {} };
  let echo: unknown;
  const http = createHttpRecordClient({ baseUrl: "https://rs.test", token: "fixture", fetchImpl: (async () => Response.json({ ...result, ...(echo ? { projection: echo } : {}) })) as typeof fetch });
  const request = { module: "@canon/visits", collection: "visits", fields: [{ name: "status", label: "Status", type: "text" as const }], docScope: null, measures: [{ fn: "count" as const }] };
  assert.equal((await http.moduleAggregate("ws", request)).rows, 0);
  await assert.rejects(http.moduleAggregate("ws", { ...request, projection }), /projection receipts/);
  echo = { ...projection, generation: 2 };
  await assert.rejects(http.moduleAggregate("ws", { ...request, projection }), /projection receipts/);
  echo = projection;
  assert.equal((await http.moduleAggregate("ws", { ...request, projection })).rows, 0);
});

test("pdl fixture is the generator's deterministic, clearly-synthetic output", () => {
  const fixture = JSON.parse(readFileSync(fixtureUrl, "utf8"));
  const generated = generatePdlSample();
  assert.equal(fixture.length, generated.length);
  assert.ok(fixture.length >= 2000);
  assert.deepEqual(fixture, generated);
  for (const company of fixture.slice(0, 200)) {
    assert.match(company.website, /\.example$/);
    assert.deepEqual(Object.keys(company).sort(), ["country", "founded", "id", "industry", "linkedin_url", "locality", "name", "region", "size", "website"]);
  }
  assert.equal(new Set(fixture.map((c: { website: string }) => c.website)).size, fixture.length);
});

function seeded() {
  let t = 1_000;
  const client = createFakeRecordClient({ store: createMemoryRecordStore(), now: () => ++t });
  return client;
}

test("the fake stays below the projection-receipt contract and refuses stamped work", async () => {
  const client = seeded();
  const version = await client.contractVersion();
  assert.equal(atLeastVersion(version, "1.42.0"), true);
  assert.equal(atLeastVersion(version, "1.43.0"), false);
  const legacy = await client.moduleSync("ws", { module: "visits", upserts: [], deletes: [] });
  assert.deepEqual(legacy, { at: 1001, upserted: 0, deleted: 0 });
  const projection = { packageId: "package1", epoch: 1, generation: 1, collections: ["visits"] };
  await assert.rejects(client.moduleSync("ws", {
    module: "visits", upserts: [], deletes: [], projection,
    work: { kind: "rebuild", collection: "visits", job: "job1", seq: 1, complete: true },
  }), /projection receipts/);
  await assert.rejects(client.moduleAggregate("ws", {
    module: "visits", collection: "visits", fields: [], docScope: null,
    measures: [{ fn: "count" }], projection,
  }), /keeps no module docs/);
});

test("fake client: upsert, filter, sort and cursor paging", async () => {
  const client = seeded();
  const shared = await client.searchShared({ industry: ["computer software"], country: ["united states"] }, 500);
  assert.ok(shared.total > 50);
  assert.ok(shared.rows.every((r) => r.industry === "computer software" && r.country === "united states"));
  const records = shared.rows.slice(0, 120).map((r, i) => ({ ...r, fit: (i % 10) / 10, segmentIds: [i % 2 ? "odd" : "even"] }));
  const up = await client.upsertAccounts("ws1", { records, source: "pdl", idempotencyKey: "k1" });
  assert.equal(up.upserted, 120);
  const again = await client.upsertAccounts("ws1", { records, source: "pdl", idempotencyKey: "k1" });
  assert.deepEqual(again, up);

  const seen = new Set<string>();
  let cursor: string | undefined;
  let lastFit = Infinity;
  do {
    const page = await client.list("ws1", { filter: { segmentId: "even" }, sort: { field: "fit", dir: "desc" }, limit: 25, cursor });
    assert.equal(page.total, 60);
    for (const row of page.rows) {
      assert.ok(row.fit <= lastFit);
      lastFit = row.fit;
      assert.ok(!seen.has(row.id));
      seen.add(row.id);
    }
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  assert.equal(seen.size, 60);
  assert.equal((await client.countSegment("ws1", { minFit: 0.5 })).total, 60);
  assert.equal((await client.list("ws2", {})).total, 0, "workspaces are isolated");
});

test("fake client: edits version the row, write history, and keep triage across re-import", async () => {
  const client = seeded();
  const [row] = (await client.searchShared({}, 1)).rows;
  const { ids } = await client.upsertAccounts("ws", { records: [{ ...row, fit: 0.9 }], source: "pdl", idempotencyKey: "a" });
  const id = ids[0];
  const r1 = await client.edit("ws", { object: "account", id, patch: { status: "working", employees: "42" }, actorId: "u1", idempotencyKey: "e1" });
  assert.equal(r1.version, 2);
  await assert.rejects(client.edit("ws", { object: "account", id, patch: { fit: 1 }, actorId: "u1", idempotencyKey: "e2" }), /not editable/);
  await assert.rejects(client.edit("ws", { object: "account", id, patch: { status: "bogus" }, actorId: "u1", idempotencyKey: "e3" }), /status must be/);
  const detail = await client.get("ws", id);
  assert.equal(detail?.account.status, "working");
  assert.equal(detail?.account.employees, 42);
  assert.deepEqual(detail?.history.map((h) => h.field).sort(), ["employees", "status"]);
  await client.upsertAccounts("ws", { records: [{ ...row, fit: 0.3 }], source: "pdl", idempotencyKey: "b" });
  const after = await client.get("ws", id);
  assert.equal(after?.account.status, "working", "re-import must not clobber user triage");
  assert.equal(after?.account.fit, 0.3);
});

test("fake client: contacts attach to accounts by domain", async () => {
  const client = seeded();
  const [row] = (await client.searchShared({}, 1)).rows;
  await client.upsertAccounts("ws", { records: [row], source: "pdl", idempotencyKey: "a" });
  await client.upsertContacts("ws", { records: [{ accountDomain: row.domain, fullName: "Test Person", title: "VP Sales" }], source: "pipe0", idempotencyKey: "c" });
  const contacts = await client.listContacts("ws", { filter: { q: "vp" } });
  assert.equal(contacts.total, 1);
  const detail = await client.get("ws", contacts.rows[0].accountId);
  assert.equal(detail?.contacts[0].fullName, "Test Person");
});

test("recordClient picks HTTP when RECORD_SERVICE_URL is set and sends workspace auth headers", async () => {
  assert.equal(recordClient({ env: {} }).mode, "fake");
  assert.throws(() => recordClient({ env: { RECORD_SERVICE_URL: "https://rs.test" } }), /RECORD_SERVICE_TOKEN/);
  const seen: Array<{ url: string; headers: Headers; body: unknown }> = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    seen.push({ url, headers: new Headers(init.headers), body: JSON.parse(String(init.body)) });
    if (url.endsWith("/accounts/get")) return new Response("{}", { status: 404 });
    return Response.json({ rows: [], nextCursor: null, total: 0 });
  }) as unknown as typeof fetch;
  const client = recordClient({ env: { RECORD_SERVICE_URL: "https://rs.test/", RECORD_SERVICE_TOKEN: "tok" }, fetchImpl });
  assert.equal(client.mode, "http");
  await client.list("org 1", { limit: 5 });
  assert.equal(seen[0].url, "https://rs.test/v1/workspaces/org%201/accounts/list");
  assert.equal(seen[0].headers.get("authorization"), "Bearer tok");
  assert.equal(seen[0].headers.get("x-workspace-id"), "org 1");
  assert.equal(await client.get("org 1", "missing"), null);
  const http = createHttpRecordClient({ baseUrl: "https://rs.test", token: "tok", fetchImpl: (async () => new Response("nope", { status: 500 })) as unknown as typeof fetch });
  await assert.rejects(http.provision("w"), /HTTP 500/);
});

test("http searchShared clamps to the service's 200-row cap and sends only searchable filter keys", async () => {
  let body: Record<string, unknown> = {};
  const http = createHttpRecordClient({
    baseUrl: "https://rs.test",
    token: "tok",
    fetchImpl: (async (_url: string, init: RequestInit) => {
      body = JSON.parse(String(init.body));
      return new Response(JSON.stringify({ rows: [], total: 0 }), { status: 200 });
    }) as unknown as typeof fetch,
  });
  await http.searchShared({ industry: ["x"], status: "new", minFit: 3 }, 1000);
  assert.equal(body.limit, 200);
  assert.deepEqual(Object.keys(body.filter as object), ["industry"]);
});

test("contract schemas validate request bodies", () => {
  assert.ok(AccountsListRequest.safeParse({ limit: 50, sort: { field: "fit", dir: "desc" } }).success);
  assert.ok(!AccountsListRequest.safeParse({ limit: 500 }).success);
  assert.ok(!EditRequest.safeParse({ object: "deal", id: "x", patch: {}, actorId: "u", idempotencyKey: "k" }).success);
});

test("fake client: an edit replayed under its idempotency key returns its first response and does not re-apply", async () => {
  const client = seeded();
  const [row] = (await client.searchShared({}, 1)).rows;
  const { ids } = await client.upsertAccounts("ws", { records: [row], source: "pdl", idempotencyKey: "a" });
  const edit = (industry: string, idempotencyKey: string) => client.edit("ws", { object: "account", id: ids[0], patch: { industry }, actorId: "u1", idempotencyKey });
  const first = await edit("Edit A", "kA");
  await edit("Edit B", "kB");
  const replay = await edit("Edit A", "kA");
  assert.deepEqual(replay, first);
  assert.equal(typeof first.at, "number", "the response carries the operation's time, so the ledger can order a replay");
  assert.equal((await client.get("ws", ids[0]))?.account.industry, "Edit B");
});

test("fake client: getContact reads one contact by id", async () => {
  const client = seeded();
  const [row] = (await client.searchShared({}, 1)).rows;
  await client.upsertAccounts("ws", { records: [row], source: "pdl", idempotencyKey: "a" });
  const { ids } = await client.upsertContacts("ws", { records: [{ accountDomain: row.domain, fullName: "Ada Lovelace", email: "ada@x.example" }], source: "pipe0", idempotencyKey: "c" });
  const contact = await client.getContact("ws", ids[0]);
  assert.deepEqual([contact?.id, contact?.fullName, contact?.email], [ids[0], "Ada Lovelace", "ada@x.example"]);
  assert.equal(await client.getContact("ws", "con_missing"), null);
  assert.equal(await client.getContact("other", ids[0]), null, "workspaces are isolated");
});

test("fake client: listRegister lists accounts and contacts with the generic list request, fit on the service's 0-100 scale", async () => {
  const client = seeded();
  await client.upsertAccounts("ws1", {
    records: [
      { domain: "a.example", name: "Alpha", industry: "Retail", employees: 10, fit: 0.9 },
      { domain: "b.example", name: "Beta", industry: "", employees: 20, fit: 0.4 },
      { domain: "c.example", name: "Gamma", industry: "Retail", employees: 30, fit: 0.7 },
    ],
    source: "pdl", idempotencyKey: "k1",
  });
  await client.upsertContacts("ws1", { records: [{ accountDomain: "a.example", fullName: "Ada Lee", email: "ada@a.example" }], source: "pdl", idempotencyKey: "k2" });
  const req = { filter: [{ field: "industry", op: "notEmpty" as const }], sort: { field: "fit", dir: "desc" as const }, limit: 1 };
  const page = await client.listRegister("ws1", "account", req);
  assert.equal(page.total, 2);
  assert.deepEqual(page.rows.map((r) => [r.title, r.stream, r.values.fit]), [["Alpha", null, 90]]);
  const rest = await client.listRegister("ws1", "account", { ...req, cursor: page.nextCursor! });
  assert.deepEqual(rest.rows.map((r) => r.title), ["Gamma"]);
  const contacts = await client.listRegister("ws1", "contact", { filter: [{ field: "email", op: "contains", value: "ada" }] });
  assert.deepEqual(contacts.rows.map((r) => r.title), ["Ada Lee"]);
});

test("http getContact posts to contacts/get and returns the contact, or null on 404", async () => {
  const seen: Array<{ url: string; body: unknown }> = [];
  const http = createHttpRecordClient({
    baseUrl: "https://rs.test",
    token: "tok",
    fetchImpl: (async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { id: string };
      seen.push({ url, body });
      if (body.id === "con_missing") return new Response(JSON.stringify({ error: "contact not found" }), { status: 404 });
      return Response.json({ contact: { id: body.id, accountId: "acc_x", fullName: "Ada", status: "new", updatedAt: 1 } });
    }) as unknown as typeof fetch,
  });
  assert.equal((await http.getContact("ws", "con_1"))?.fullName, "Ada");
  assert.equal(await http.getContact("ws", "con_missing"), null);
  assert.deepEqual(seen[0], { url: "https://rs.test/v1/workspaces/ws/contacts/get", body: { id: "con_1" } });
});

test("a CSV Company lookup rejects an incompatible service, a missing workspace and invalid evidence", async () => {
  const body = { csvCompanyImport: "contact-46ff0de0a699bdc2", fileRows: 2 };
  const reply = { ...body, workspaceId: "ws", ids: ["con_lee"] };
  let health: unknown = null;
  let response = Response.json({});
  const paths: string[] = [];
  const http = createHttpRecordClient({ baseUrl: "https://rs.test", token: "fixture", fetchImpl: async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path === "/healthz") return health ? Response.json(health) : new Response(null, { status: 503 });
    paths.push(path);
    assert.equal(new Headers(init?.headers).get("X-Workspace-Id"), "ws");
    assert.deepEqual(JSON.parse(String(init?.body)), body);
    return response;
  } });
  const read = () => http.csvCompanyContacts("ws", body.csvCompanyImport, body.fileRows);
  for (health of [null, { ok: true, version: "1.59.0+old" }, { ok: false, version: "1.60.0" }, { ok: true, version: "1.60.0broken" }]) {
    await assert.rejects(read(), /1\.60\.0/);
  }
  assert.deepEqual(paths, []);
  health = { ok: true, version: "1.60.0+new" };
  response = new Response("workspace not provisioned", { status: 404 });
  await assert.rejects(read(), /404/);
  assert.deepEqual(paths, ["/v1/workspaces/ws/contacts/get"]);
  response = new Response("old contact handler", { status: 400 });
  await assert.rejects(read(), /400/);
  for (const invalid of [
    { contact: {} }, { ...reply, csvCompanyImport: "contact-0000000000000000" }, { ...reply, workspaceId: "other" },
    { ...reply, fileRows: 1 }, { ...reply, ids: ["acc_wrong"] }, { ...reply, ids: ["con_a", "con_a"] },
    { ...reply, ids: ["con_a", "con_b", "con_c"] }, { ...reply, result: { rejected: [] } },
  ]) {
    response = Response.json(invalid);
    await assert.rejects(read(), /CSV Company/);
  }
  response = Response.json(reply);
  assert.deepEqual(await read(), ["con_lee"]);
});

test("only the system client reads historical CSV Company IDs and a fake read creates no workspace", async () => {
  const store = createMemoryRecordStore();
  const client = createFakeRecordClient({ store });
  const file = "contact-46ff0de0a699bdc2";
  const key = `csv:${file}:links:40`;
  const records = [{ accountDomain: "north.test", fullName: "Lee", email: "lee@north.test" }];
  const { ids } = await client.upsertContacts("ws", { records, source: "csv", idempotencyKey: key });
  assert.deepEqual(await client.csvCompanyContacts("ws", file, 41), [ids[0]]);
  assert.deepEqual(await client.csvCompanyContacts("ws", file, 40), []);
  assert.deepEqual(await client.csvCompanyContacts("other", file, 41), []);
  assert.deepEqual(await client.provision("other"), { created: true });
  for (const count of [NaN, Infinity, 0, 1.5, 25_001]) await assert.rejects(client.csvCompanyContacts("ws", file, count));
  await assert.rejects(client.csvCompanyContacts("ws", "account-46ff0de0a699bdc2", 41));
  const admin = accessOf({ userId: "admin", role: "admin" });
  const rep = accessOf({ userId: "rep", role: "rep", rules: [{ object: "contact", visibility: "own" }] });
  for (const principals of [[admin], [rep], [admin, rep]]) {
    const scoped = scopedRecordClient(client, principals, async () => null);
    await assert.rejects(scoped.csvCompanyContacts("ws", file, 41), /CSV/);
  }
  await store.rememberKey("ws", key, { upserted: 1, ids: ["acc_north"] });
  await assert.rejects(client.csvCompanyContacts("ws", file, 41), /CSV Company/);
});

test("fake client: `at` follows the order edits were applied, strictly increasing, whatever the callers stamped", async () => {
  const client = createFakeRecordClient({ store: createMemoryRecordStore(), now: () => 5_000 });
  const { ids } = await client.upsertAccounts("ws", { records: [{ domain: "order.example", name: "Order" }], source: "pdl", idempotencyKey: "a" });
  const edit = (industry: string, idempotencyKey: string, sourceTimestamp?: number) =>
    client.edit("ws", { object: "account", id: ids[0], patch: { industry }, actorId: "u1", idempotencyKey, ...(sourceTimestamp ? { sourceTimestamp } : {}) });
  const b = await edit("Edit B", "kB", 101);
  const a = await edit("Edit A", "kA", 100);
  const c = await edit("Edit C", "kC");
  assert.deepEqual([b.at, a.at, c.at], [5_000, 5_001, 5_002], "one clock reading, three edits: each later than the last");
  assert.equal((await edit("Edit A", "kA", 999)).at, 5_001, "a replay answers with the first at");
});

test("fake client: reusing an idempotency key with a different patch is rejected and applies nothing", async () => {
  const client = seeded();
  const { ids } = await client.upsertAccounts("ws", { records: [{ domain: "reuse.example", name: "Reuse" }], source: "pdl", idempotencyKey: "a" });
  const edit = (industry: string) => client.edit("ws", { object: "account", id: ids[0], patch: { industry }, actorId: "u1", idempotencyKey: "k" });
  const first = await edit("Edit A");
  await assert.rejects(edit("Edit B"), /idempotency key k was already used for a different request/);
  assert.equal((await client.get("ws", ids[0]))?.account.industry, "Edit A");
  assert.deepEqual(await edit("Edit A"), first);
});

test("http edit surfaces the service's 409 for a reused idempotency key as an error", async () => {
  const http = createHttpRecordClient({
    baseUrl: "https://rs.test",
    token: "tok",
    fetchImpl: (async () => new Response(JSON.stringify({ error: "idempotency key k was already used for a different request" }), { status: 409 })) as unknown as typeof fetch,
  });
  await assert.rejects(http.edit("ws", { object: "account", id: "acc_x", patch: { industry: "B" }, actorId: "u1", idempotencyKey: "k" }), /HTTP 409 .*already used for a different request/);
});

test("http client provisions a workspace the service doesn't have yet, then retries once", async () => {
  const calls: string[] = [];
  let provisioned = false;
  const fetchImpl = (async (url: string) => {
    const path = new URL(url).pathname;
    calls.push(path);
    if (path.endsWith("/provision")) {
      provisioned = true;
      return Response.json({ created: true });
    }
    if (!provisioned) return Response.json({ error: "workspace not provisioned" }, { status: 404 });
    if (path.endsWith("/accounts/get")) return Response.json({ error: "account not found" }, { status: 404 });
    return Response.json({ groups: [], total: 0 });
  }) as unknown as typeof fetch;
  const client = createHttpRecordClient({ baseUrl: "http://rs", token: "t", fetchImpl });
  const facets = await client.facets("org_1", { groupBy: "industry" });
  assert.deepEqual(facets, { groups: [], total: 0 });
  assert.deepEqual(calls, ["/v1/workspaces/org_1/accounts/facets", "/v1/workspaces/org_1/provision", "/v1/workspaces/org_1/accounts/facets"]);

  // An ordinary 404 keeps its meaning: no such record, and no provisioning.
  calls.length = 0;
  assert.equal(await client.get("org_1", "acc_missing"), null);
  assert.deepEqual(calls, ["/v1/workspaces/org_1/accounts/get"]);
});

test("http client does not loop when provisioning itself fails", async () => {
  let n = 0;
  const fetchImpl = (async () => {
    n++;
    return Response.json({ error: "workspace not provisioned" }, { status: 404 });
  }) as unknown as typeof fetch;
  const client = createHttpRecordClient({ baseUrl: "http://rs", token: "t", fetchImpl });
  await assert.rejects(client.facets("org_1", { groupBy: "industry" }), /HTTP 404/);
  assert.ok(n <= 3, `bounded retries, got ${n}`);
});

test("accountNamesByList skips contacts that have no account and asks once for the rest", async () => {
  const asked: unknown[] = [];
  const listRegister = async (_ws: string, _object: string, req: { filter?: readonly { value?: unknown }[] }) => {
    asked.push(req.filter?.[0]?.value);
    return { rows: [{ id: "a1", title: "Acme" }], nextCursor: null, total: 1 } as never;
  };
  assert.deepEqual(await accountNamesByList({ listRegister } as never, "ws", ["a1", "", "a1", "gone"]), { a1: "Acme" });
  assert.deepEqual(asked, [["a1", "gone"]]);
});

test("accountNamesFor reads the companies the register leaves out, and every one when the register read is refused", async () => {
  const detail = (name: string) => ({ account: { name } }) as never;
  const got: string[] = [];
  const get = async (_ws: string, id: string) => (got.push(id), id === "archived" ? detail("Old Co") : id === "a1" ? detail("Acme") : null);
  const listRegister = async () => ({ rows: [{ id: "a1", title: "Acme" }], nextCursor: null, total: 1 }) as never;
  assert.deepEqual(await accountNamesFor({ get, listRegister } as never, "ws", ["a1", "archived", "", "gone"]), { a1: "Acme", archived: "Old Co" });
  assert.deepEqual(got, ["archived", "gone"]);
  got.length = 0;
  const refused = async () => { throw new Error("id is hidden for your role"); };
  assert.deepEqual(await accountNamesFor({ get, listRegister: refused } as never, "ws", ["a1", "archived"]), { a1: "Acme", archived: "Old Co" });
  assert.deepEqual(got, ["a1", "archived"]);
});

test("large batches chunk in order, keep full validation errors and distinguish missing workspaces from downgrades", async () => {
  const calls: string[] = [];
  let failure = "";
  const page = { rows: [], nextCursor: null, projectedThrough: {}, total: 1 };
  const client = createHttpRecordClient({ baseUrl: "https://rs.test", token: "fixture", fetchImpl: async (url, init) => {
    if (String(url).endsWith("/healthz")) return Response.json({ version: "1.63.0" });
    const path = String(url).split("/workspaces/ws/")[1];
    const { queries } = JSON.parse(String(init?.body));
    calls.push(path + (queries ? ":" + queries.length : ""));
    if (!queries) return Response.json(page);
    if (failure === "invalid") return Response.json({ error: "bad query", issues: ["x".repeat(400)] }, { status: 400 });
    if (failure) return Response.json({ error: "workspace not provisioned" }, { status: 404, headers: { "X-Record-Contract-Version": failure } });
    return Response.json({ results: queries.map((q: { body?: { limit: number } }) => ({ ...page, total: q.body?.limit ?? 1 })) });
  } });
  const queries = Array.from({ length: 21 }, (_, i) => ({ kind: "register" as const, object: "account" as const, body: { limit: i + 1 } }));
  assert.deepEqual((await client.listBatch("ws", queries)).map((r) => r.total), queries.map((q) => q.body.limit));
  await client.aggregateBatch("ws", "deal", queries.map(() => ({ measures: [{ fn: "count" }] })));
  assert.deepEqual(calls.splice(0), ["list-batch:20", "list-batch:1", "p/deal/aggregate-batch:20", "p/deal/aggregate-batch:1"]);
  const read = () => client.listBatch("ws", queries.slice(0, 2));
  failure = "invalid";
  await assert.rejects(read(), { message: "bad query" });
  calls.splice(0);
  failure = "1.63.0";
  await assert.rejects(read(), /HTTP 404/);
  assert.deepEqual(calls.splice(0), ["list-batch:2", "provision", "list-batch:2"]);
  failure = "1.62.0";
  await read();
  await read();
  assert.deepEqual(calls, ["list-batch:2", ...Array(4).fill("register/account/list")]);
});

test("create-only imports require a fresh healthy contract and surface service rejections", async () => {
  let version = "1.63.0";
  let failure = 0;
  const writes: unknown[] = [];
  const client = createHttpRecordClient({ baseUrl: "https://create-only.test", token: "fixture", fetchImpl: async (url, init) => {
    if (String(url).endsWith("/healthz")) return Response.json({ ok: true, version });
    writes.push(JSON.parse(String(init?.body)));
    return failure ? Response.json({ error: "Rejected company" }, { status: failure }) : Response.json({ upserted: 1, ids: ["one"] });
  } });
  const body = { createOnly: true, source: "api", idempotencyKey: "key", records: [{ name: "One", domain: "one.example" }] };
  const add = () => client.upsertAccounts("ws", body);
  await assert.rejects(add, ConvexError);
  assert.equal(writes.length, 0);
  version = "1.64.0";
  assert.equal((await add()).upserted, 1);
  assert.deepEqual(writes, [body]);
  for (failure of [400, 409]) await assert.rejects(add, e => e instanceof ConvexError && e.message === "Rejected company");
  version = "1.63.0";
  await assert.rejects(add, /1\.64\.0/);
  assert.equal(writes.length, 3);
});
