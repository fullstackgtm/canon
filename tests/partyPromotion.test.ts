/**
 * A first edit of a company or person nobody has worked, and every other caller, in one Convex transaction
 * (docs/object-contract.md W5): the real objects, records, canon and moduleRecords functions over in-memory tables.
 * Only the record service is a stub; it records every call it answers.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { loadConvex, memoryDb } from "./convexHandlers.ts";
import { editParty as dashboardEdit } from "../src/components/records/party-edit.ts";
import { editParty as apiEdit } from "../src/app/mcp/_partyEdit.ts";

process.env.RECORD_SERVICE_URL = "http://record-service.test";
process.env.RECORD_SERVICE_TOKEN = "test";

const ORG = "organizations:o";
const ADMIN = "users:admin";
/** Convex's clock moves a second each time it is read. */
let clock = Date.UTC(2026, 11, 6);
class TickingDate extends Date {
  constructor(...a: unknown[]) {
    super(...((a.length ? a : [clock]) as [number]));
  }
  static now() { return (clock += 1000); }
}

type Account = { id: string; domain: string; name: string; status: string; fit: number; segmentIds: string[]; source: string; version: number; updatedAt: number; industry?: string; country?: string; ownerId?: string; stream?: string };
type Contact = { id: string; accountId: string; fullName: string; status: string; updatedAt: number; title?: string; email?: string; emailStatus?: string; ownerId?: string; stream?: string };
const service = {
  version: "1.58.0" as string | null,
  accounts: new Map<string, Account>(),
  contacts: new Map<string, Contact>(),
  /** Every call it answered: `get:<id>`, `contact:<id>`, `edit:<id>`, `nudge`. */
  calls: [] as string[],
  edits: [] as Array<{ id: string; patch: Record<string, unknown>; key: string }>,
  /** A waited projector nudge fails (a timeout or a 5xx). */
  failWait: false,
  /** A company the service fails to read. */
  down: null as string | null,
};
const stubClient = {
  mode: "http" as "http" | "fake",
  contractVersion: async () => service.version,
  get: async (_ws: string, id: string) => {
    service.calls.push(`get:${id}`);
    if (id === service.down) throw new Error("accounts/get: 503");
    const account = service.accounts.get(id.trim()); // as the service trims an id
    return account ? { account: { ...account }, contacts: [] } : null;
  },
  getContact: async (_ws: string, id: string) => {
    service.calls.push(`contact:${id}`);
    const c = service.contacts.get(id);
    return c ? { ...c } : null;
  },
  edit: async (_ws: string, req: { object: string; id: string; patch: Record<string, unknown>; idempotencyKey: string }) => {
    service.calls.push(`edit:${req.id}`);
    service.edits.push({ id: req.id, patch: req.patch, key: req.idempotencyKey });
    const row = (req.object === "account" ? service.accounts : service.contacts).get(req.id) as Record<string, unknown> | undefined;
    if (!row) throw new Error(`records/edit: ${req.object} ${req.id} not found`);
    Object.assign(row, req.patch);
    return { id: req.id, version: 1, at: clock };
  },
  nudgeProjector: async () => {
    service.calls.push("nudge");
    if (service.failWait) throw new Error("projector/nudge: 503");
  },
};

/** A module's plain function (not a registered Convex function), as the loader exposes it. */
type Fn = (...args: unknown[]) => Promise<any>;

const M = loadConvex(["objects.ts", "records.ts", "canon.ts", "ledgerFeed.ts", "moduleRecords.ts", "accountHandovers.ts"], {
  "lib.ts": (real) => ({ ...real, getCurrentUser: async () => signedIn, requireUser: async () => signedIn }),
  "lib/recordClient.ts": (real) => ({ ...real, recordClient: () => stubClient }),
}, { Date: TickingDate });

let signedIn: unknown = null;
type Member = { id: string; role: string; rules?: Array<Record<string, unknown>>; capabilities?: string[] };

async function world(opts: { members?: Member[] } = {}) {
  service.version = "1.58.0";
  service.accounts.clear();
  service.contacts.clear();
  service.calls.length = 0;
  service.edits.length = 0;
  service.failWait = false;
  service.down = null;
  stubClient.mode = "http";
  const members = opts.members ?? [];
  const db = memoryDb({
    organizations: [{ _id: ORG }],
    users: [{ _id: ADMIN, orgId: ORG, role: "admin", name: "Admin", isActive: true }, ...members.map((m) => ({ _id: m.id, orgId: ORG, role: m.role, name: m.id, isActive: true, ...(m.capabilities ? { capabilities: m.capabilities } : {}) }))],
    orgRoles: [...new Set(members.map((m) => m.role))].map((role) => ({ _id: `orgRoles:${role}`, orgId: ORG, key: role, name: role, base: "rep", capabilities: members.find((m) => m.role === role)!.capabilities ?? [] })),
    rolePermissions: members.filter((m) => m.rules).map((m) => ({ _id: `rolePermissions:${m.role}`, orgId: ORG, role: m.role, rules: m.rules })),
  });
  /** Each Convex function the actions ran, by reference (`internal.objects.writeAdmitted`), mutations and queries apart. */
  const ran = { mutations: [] as string[], queries: [] as string[], plans: [] as Array<{ fn: string; args: any }> };
  const call = (ref: unknown, args: unknown): Promise<any> => {
    const parts = String(ref).split(".");
    // A patch plan's bookkeeping is recorded, not run.
    if (parts[1] === "patchPlans") { ran.plans.push({ fn: parts.at(-1)!, args }); return Promise.resolve(null); }
    return M[`${parts.slice(1, -1).join("/")}.ts`]![parts.at(-1)!]!.handler(ctx, args);
  };
  const ctx = {
    db, auth: { getUserIdentity: async () => null }, scheduler: { runAfter: async () => null },
    runQuery: (ref: unknown, args: unknown) => { ran.queries.push(String(ref)); return call(ref, args); },
    runMutation: (ref: unknown, args: unknown) => { ran.mutations.push(String(ref)); return call(ref, args); },
    runAction: call,
  };
  signedIn = await db.get(ADMIN);
  const as = async (id: string) => { signedIn = await db.get(id); };
  const company = (id: string, row: Partial<Account> = {}) => {
    const account: Account = { id, domain: `${id.slice(4)}.example`, name: id.slice(4), status: "new", fit: 0.5, segmentIds: [], source: "tam", version: 1, updatedAt: clock - 60_000, ...row };
    service.accounts.set(id, account);
    return account;
  };
  const person = (id: string, row: Partial<Contact> = {}) => {
    const contact: Contact = { id, accountId: "acc_x", fullName: id.slice(4), status: "new", updatedAt: clock - 60_000, ...row };
    service.contacts.set(id, contact);
    return contact;
  };
  const streamOf = async (object: "account" | "contact", id: string) => (await db.query("canonExternalIds")
    .withIndex("by_orgId_provider_externalId", (q: any) => q.eq("orgId", ORG).eq("provider", `record:${object}`).eq("externalId", id)).first())?.entityId as string | undefined;
  const entriesOf = async (object: "account" | "contact", id: string) => {
    const stream = await streamOf(object, id);
    return db.rows("ledgerEntries").filter((e: any) => e.streamId === stream) as any[];
  };
  const hot = async (object: "account" | "contact", id: string) => (await M["objects.ts"]!.hotRows!.handler(ctx, { streamIds: [(await streamOf(object, id))!] }))[0];
  /** The stream's fold as the projector reads it: values, and which fields some source resolved. */
  const resolved = async (object: "account" | "contact", id: string) => {
    const stream = await streamOf(object, id);
    const row = await db.query("recordRows").withIndex("by_orgId_streamId", (q: any) => q.eq("orgId", ORG).eq("streamId", stream)).unique() as unknown as { fields: Record<string, { candidates: unknown[] }> };
    return Object.keys(row.fields).filter((field) => row.fields[field]!.candidates.length).sort();
  };
  const writeScoped = (args: Record<string, unknown>) => M["objects.ts"]!.writeScoped!.handler(ctx, { object: "account", ...args });
  const writeAdmitted = (args: Record<string, unknown>) => M["objects.ts"]!.writeAdmitted!.handler(ctx, { object: "account", admitted: [], ...args });
  const bulk = (args: Record<string, unknown>) => M["records.ts"]!.bulkRegister!.handler(ctx, { object: "account", ...args });
  const reset = () => { service.calls.length = 0; service.edits.length = 0; ran.mutations.length = 0; ran.queries.length = 0; ran.plans.length = 0; };
  return { db, ctx, ran, as, company, person, streamOf, entriesOf, hot, resolved, writeScoped, writeAdmitted, bulk, reset, entries: () => db.rows("ledgerEntries").length };
}

const code = (cause: unknown) => (cause as { data?: { code?: string } }).data?.code;
const kinds = (entries: any[]) => entries.map((e) => `${e.source.kind}:${e.body.kind}`);
/** Values the loaded modules made, as this file's own: their arrays and objects come from another realm. */
const plain = <T>(x: T): T => JSON.parse(JSON.stringify(x));
/** The entries a promotion's seed writes: the stream's creation, then the row's values. */
const SEED = ["import:lifecycle", "import:assert"];

test("a first edit of a company nobody worked reads its row once, then seeds its stream from it and applies the edit in one mutation", async () => {
  const w = await world();
  w.company("acc_mkt", { industry: "Retail" });
  const out = await w.writeScoped({ id: "acc_mkt", values: { industry: "Fintech" }, idempotencyKey: "k1" });
  assert.equal(out.status, "applied");
  assert.equal(out.id, "acc_mkt");
  // One record-service read, one mutation, no records/edit and no projector wait.
  assert.deepEqual(service.calls, ["get:acc_mkt"]);
  assert.deepEqual(w.ran.mutations, ["internal.objects.writeAdmitted"]);
  const entries = await w.entriesOf("account", "acc_mkt");
  assert.deepEqual(kinds(entries), [...SEED, "user:assert"]);
  assert.equal(out.version, entries.at(-1).version);
  const row = await w.hot("account", "acc_mkt");
  assert.deepEqual([row.values.name, row.values.industry], ["mkt", "Fintech"]);
  // Only what the row held is seeded (R7): its empty country and owner stay unresolved, the register's to keep.
  assert.deepEqual(await w.resolved("account", "acc_mkt"), ["domain", "industry", "name", "status"]);
});

test("a first edit lands once, sent twice through the action or the mutation in either order, and a replay of it seeds nothing again (R4)", async () => {
  for (const order of [["scoped", "scoped"], ["scoped", "mutation"], ["mutation", "scoped"]] as const) {
    const w = await world();
    const row = w.company("acc_mkt");
    const read = { snapshot: { id: row.id, domain: row.domain, name: row.name, updatedAt: row.updatedAt, status: "new" } };
    const by = {
      scoped: () => w.writeScoped({ id: "acc_mkt", values: { industry: "Fintech" }, idempotencyKey: "first" }),
      mutation: () => w.writeAdmitted({ id: "acc_mkt", values: { industry: "Fintech" }, idempotencyKey: "first", row: read }),
    };
    const first = await by[order[0]]();
    const after = w.entries();
    const second = await by[order[1]]();
    assert.equal(w.entries(), after, order.join(" then "));
    assert.equal(second.version, first.version, order.join(" then "));
    assert.deepEqual(kinds(await w.entriesOf("account", "acc_mkt")), [...SEED, "user:assert"], order.join(" then "));
  }
  // A second first edit made from a row read before the first landed, under its own key: the stream is not seeded again.
  const w = await world();
  const stale = { snapshot: { id: "acc_mkt", domain: "mkt.example", name: "mkt", updatedAt: 1 } };
  w.company("acc_mkt");
  await w.writeAdmitted({ id: "acc_mkt", values: { industry: "Fintech" }, idempotencyKey: "a", row: stale });
  await w.writeAdmitted({ id: "acc_mkt", values: { country: "US" }, idempotencyKey: "b", row: stale });
  assert.deepEqual(kinds(await w.entriesOf("account", "acc_mkt")), [...SEED, "user:assert", "user:assert"]);
});

test("through objects.writeScoped a member's first edit is judged by the owner as it stands when it writes", async () => {
  const w = await world({
    members: [
      { id: "users:ana", role: "ownRep", rules: [{ object: "account", visibility: "own" }] },
      { id: "users:sol", role: "strictRep", rules: [{ object: "account", visibility: "own", unowned: false }] },
    ],
  });
  w.company("acc_ana", { ownerId: "users:ana" });
  w.company("acc_zed", { ownerId: ADMIN });
  w.company("acc_free");
  w.company("acc_moved", { ownerId: "users:ana" });
  await w.as("users:ana");
  assert.equal((await w.writeScoped({ id: "acc_ana", values: { industry: "Fintech" }, idempotencyKey: "a1" })).status, "applied");
  assert.equal((await w.writeScoped({ id: "acc_free", values: { industry: "Fintech" }, idempotencyKey: "a2" })).status, "applied");
  const before = w.entries();
  await assert.rejects(w.writeScoped({ id: "acc_zed", values: { industry: "Fintech" }, idempotencyKey: "a3" }), /Account not found/);
  await w.as("users:sol");
  await assert.rejects(w.writeScoped({ id: "acc_free", values: { country: "US" }, idempotencyKey: "s1" }), /Account not found/);
  assert.equal(w.entries(), before);
  // Reassigned on the ledger after the row a member read said it was theirs, before the projector wrote that back:
  // the stream's owner judges them, so the stale row grants nothing.
  await w.as(ADMIN);
  await w.writeScoped({ id: "acc_moved", values: { ownerId: ADMIN }, idempotencyKey: "move" });
  await w.as("users:ana");
  const read = { ownerId: "users:ana", snapshot: { id: "acc_moved", domain: "moved.example", name: "moved", updatedAt: 1, ownerId: "users:ana" } };
  const moved = w.entries();
  await assert.rejects(w.writeAdmitted({ id: "acc_moved", values: { industry: "Fintech" }, idempotencyKey: "a4", row: read }), /Account not found/);
  await assert.rejects(w.writeScoped({ id: "acc_moved", values: { industry: "Fintech" }, idempotencyKey: "a5" }), /Account not found/);
  assert.equal(w.entries(), moved);
});

test("against a record service at 1.57.0 a person's first title edit takes the one transaction and their emailStatus is refused unread; with no record service every edit takes the one transaction", async () => {
  const w = await world();
  service.version = "1.57.0";
  w.person("con_ada", { title: "Engineer", emailStatus: "valid" });
  const out = await w.writeScoped({ object: "contact", id: "con_ada", values: { title: "CTO" }, idempotencyKey: "t1" });
  assert.equal(out.status, "applied");
  assert.deepEqual(service.calls, ["contact:con_ada"]);
  assert.deepEqual([(await w.hot("contact", "con_ada")).values.title, (await w.hot("contact", "con_ada")).values.emailStatus], ["CTO", "valid"]);
  w.person("con_bob");
  w.reset();
  const entries = w.entries();
  await assert.rejects(w.writeScoped({ object: "contact", id: "con_bob", values: { emailStatus: "invalid" }, idempotencyKey: "s1" }), /cannot be saved until the record service is updated to contract 1\.58\.0/);
  assert.deepEqual([service.calls, w.ran.mutations, w.entries()], [[], [], entries], "refused before any row is read, and nothing written anywhere");

  // No record service (the fake client, W6): a first edit, a bulk edit and an emailStatus edit each take the one transaction.
  const v = await world();
  delete process.env.RECORD_SERVICE_URL;
  stubClient.mode = "fake";
  try {
    v.company("acc_mkt");
    v.company("acc_two");
    v.person("con_cy", { emailStatus: "not_found" });
    const first = await v.writeScoped({ id: "acc_mkt", values: { industry: "Fintech" }, idempotencyKey: "k" });
    assert.deepEqual([first.status, kinds(await v.entriesOf("account", "acc_mkt"))], ["applied", [...SEED, "user:assert"]]);
    v.reset();
    const bulk = await v.bulk({ op: "update", ids: ["acc_mkt", "acc_two"], values: { country: "US" }, batchKey: "b" });
    assert.deepEqual(plain(bulk.results.map((r: any) => r.result.status)), ["applied", "applied"]);
    assert.deepEqual(v.ran.mutations, ["internal.objects.writeFor", "internal.objects.writeFor"]);
    assert.equal((await v.hot("account", "acc_two")).values.country, "US");
    assert.equal((await v.writeScoped({ object: "contact", id: "con_cy", values: { emailStatus: "valid" }, idempotencyKey: "e" })).status, "applied");
    assert.equal((await v.hot("contact", "con_cy")).values.emailStatus, "valid");
    assert.deepEqual(service.edits, [], "the fake's row is never sent a person's edit; its reads lay the stream over it");
  } finally {
    process.env.RECORD_SERVICE_URL = "http://record-service.test";
    stubClient.mode = "http";
  }
});

test("a promoting edit wins over the row it starts from, however far ahead the record service's clock dated the row", async () => {
  const w = await world();
  const row = w.company("acc_mkt", { industry: "Retail", updatedAt: clock + 500_000 });
  await w.writeScoped({ id: "acc_mkt", values: { industry: "Fintech" }, idempotencyKey: "k1" });
  assert.equal((await w.hot("account", "acc_mkt")).values.industry, "Fintech");
  const seed = (await w.entriesOf("account", "acc_mkt")).find((e) => e.source.kind === "import" && e.body.kind === "assert");
  const seedAt = seed.body.assertions.find((a: any) => a.fieldId === "industry").validFrom;
  assert.ok(seedAt < row.updatedAt && seedAt < clock, `seed dated ${seedAt}`);
});

test("a fill the register takes between the row's read and the promoting write is neither lost nor blanked", async () => {
  const w = await world();
  const row = w.company("acc_mkt");
  // The action read the row while it had no industry and no owner…
  const read = { snapshot: { id: row.id, domain: row.domain, name: row.name, updatedAt: row.updatedAt, status: "new" } };
  // …then an upsert filled both (fill: "missing" only fills what is empty) before the mutation ran.
  Object.assign(row, { industry: "Retail", ownerId: ADMIN });
  const out = await w.writeAdmitted({ id: "acc_mkt", values: { country: "US" }, idempotencyKey: "k1", row: read });
  assert.equal(out.status, "applied");
  // The stream never resolved either, so the projector leaves the row's values and the overlay lays none over them.
  const resolved = await w.resolved("account", "acc_mkt");
  assert.ok(!resolved.includes("industry") && !resolved.includes("ownerId"), resolved.join());
  const hot = await w.hot("account", "acc_mkt");
  assert.ok(!("industry" in hot.values) && !("ownerId" in hot.values), JSON.stringify(hot.values));
  assert.equal(hot.values.country, "US");
});

test("a company whose history is too large to convert takes the deferred path: facts only, then its register row directly; objects.write refuses it", async () => {
  for (const mode of ["http", "fake"] as const) {
    const w = await world();
    stubClient.mode = mode;
    try {
      w.company("acc_big");
      const entity = await w.db.insert("canonEntities", { orgId: ORG, entityType: "account", projectionTable: "recordAccounts", projectionId: "acc_big" });
      for (let i = 0; i < 257; i++) await w.db.insert("canonFieldState", { orgId: ORG, entityId: entity, attribute: `custom.f${i}`, value: "x", state: "resolved", updatedAt: 1 });
      // objects.write reads no register row, so it cannot start the stream or reach the deferred path: it writes nothing.
      const facts = w.db.rows("facts").length;
      await assert.rejects(M["objects.ts"]!.write!.handler(w.ctx, { object: "account", id: "acc_big", values: { industry: "Fintech" }, idempotencyKey: "k0" }), /reads its register row first/);
      assert.deepEqual([w.entries(), w.db.rows("facts").length, service.edits.length], [0, facts, 0], mode);
      const out = plain(await w.writeScoped({ id: "acc_big", values: { industry: "Fintech" }, idempotencyKey: "k1" }));
      assert.deepEqual(out, { status: "applied", id: "acc_big", streamId: entity, version: 0, shard: 0, seq: 0 }, mode);
      // The row takes the edit itself (POST records/edit), under the operation's key; no ledger entry, facts only.
      assert.deepEqual(plain(service.edits.at(-1)), { id: "acc_big", patch: { industry: "Fintech" }, key: "k1:deferred" }, mode);
      assert.equal(service.accounts.get("acc_big")!.industry, "Fintech", mode);
      assert.equal(w.entries(), 0, mode);
      assert.ok(w.db.rows("facts").length > facts, mode);
    } finally { stubClient.mode = "http"; }
  }
});

test("a bulk edit writes each row in its own mutation, reads only the rows nobody worked, reports a missing one alone, and waits for the projector once", async () => {
  const w = await world();
  w.company("acc_mkt");
  w.company("acc_wrk");
  await w.writeScoped({ id: "acc_wrk", values: { industry: "Retail" }, idempotencyKey: "work" });
  w.reset();
  const out = await w.bulk({ op: "update", ids: ["acc_mkt", "acc_wrk", "acc_gone"], values: { industry: "Fintech" }, batchKey: "b1" });
  assert.deepEqual(plain(out.results.map((r: any) => [r.streamId, r.result.status])), [["acc_mkt", "applied"], ["acc_wrk", "applied"], ["acc_gone", "invalid"]]);
  assert.match(out.results[2].result.errors[0].message, /Account not found/);
  assert.deepEqual(service.calls, ["get:acc_mkt", "get:acc_gone", "nudge"]);
  assert.deepEqual(w.ran.mutations, ["internal.objects.writeFor", "internal.objects.writeFor"]);
  assert.deepEqual([(await w.hot("account", "acc_mkt")).values.industry, (await w.hot("account", "acc_wrk")).values.industry], ["Fintech", "Fintech"]);
  // The same batch again replays: nothing is appended.
  const entries = w.entries();
  await w.bulk({ op: "update", ids: ["acc_mkt", "acc_wrk"], values: { industry: "Fintech" }, batchKey: "b1" });
  assert.equal(w.entries(), entries);
});

test("archive and restore promote a row nobody worked from its row, and judge a worked one by its stream without reading it", async () => {
  const w = await world();
  w.company("acc_mkt");
  w.company("acc_wrk");
  await w.writeScoped({ id: "acc_wrk", values: { industry: "Retail" }, idempotencyKey: "work" });
  w.reset();
  const archived = await w.bulk({ op: "delete", ids: ["acc_mkt", "acc_wrk"], batchKey: "d1" });
  assert.deepEqual(plain(archived.results.map((r: any) => r.result.status)), ["applied", "applied"]);
  assert.deepEqual(service.calls, ["get:acc_mkt", "nudge"]);
  assert.deepEqual(w.ran.mutations, ["internal.objects.lifecycleFor", "internal.objects.lifecycleFor"]);
  assert.deepEqual(kinds(await w.entriesOf("account", "acc_mkt")), [...SEED, "user:lifecycle"]);
  w.reset();
  const restored = await w.bulk({ op: "restore", ids: ["acc_mkt", "acc_wrk"], batchKey: "r1" });
  assert.deepEqual(plain(restored.results.map((r: any) => r.result.status)), ["applied", "applied"]);
  assert.deepEqual(service.calls, ["nudge"]);
  assert.equal((await w.hot("account", "acc_mkt")).lifecycle.status, "active");
});

test("an approved owner change lands only while the company holds the owner the proposal read, in one mutation, with one projector wait", async () => {
  const w = await world();
  w.company("acc_mkt", { ownerId: "users:ana", updatedAt: 7 });
  w.company("acc_old", { ownerId: "users:bo", updatedAt: 8 });
  const caller = { orgId: ORG, userId: ADMIN, access: (await M["records.ts"]!.callerContext!.handler(w.ctx, {})).access };
  const op = (id: string, before: string, version: number) => ({ _id: `patchOperations:${id}`, objectType: "account", objectId: id, fieldOrAction: "ownerId", beforeValue: { value: before, version }, afterValue: ADMIN });
  w.reset();
  const out = await (M["moduleRecords.ts"]!.applyRecordRows as unknown as Fn)(w.ctx, caller, { patchPlanId: "patchPlans:p", operations: [op("acc_mkt", "users:ana", 7), op("acc_old", "users:ana", 8)] });
  assert.deepEqual([out.applied, out.skipped, out.failed], [1, 1, 0]);
  assert.deepEqual(service.calls, ["get:acc_mkt", "get:acc_mkt", "get:acc_old", "nudge"]);
  assert.deepEqual(w.ran.mutations.filter((m) => m.startsWith("internal.objects")), ["internal.objects.writeFor"]);
  assert.equal((await w.hot("account", "acc_mkt")).values.ownerId, ADMIN);
  // Changed on the ledger since the proposal read it: refused in the transaction, nothing written.
  const entries = w.entries();
  await assert.rejects((M["records.ts"]!.editRecord as unknown as Fn)(w.ctx, caller, { object: "account", id: "acc_mkt", patch: { industry: "Fintech" }, idempotencyKey: "x", expect: { ownerId: "users:ana" } }, "edit"), /Changed since it was read/);
  assert.equal(w.entries(), entries);
});

/** What a call answered: its status, or the refusal's message or code. */
async function answerOf(run: () => Promise<any>): Promise<string> {
  try { return `answered ${(await run()).status}`; }
  catch (cause) {
    const data = (cause as { data?: unknown }).data;
    if (typeof data === "string") return data;
    if (data && typeof data === "object") return String((data as { code?: string; message?: string }).code ?? (data as { message?: string }).message);
    return (cause as Error).message;
  }
}

test("a member who may not see a company gets one answer for an id that does not exist, one nobody worked and one worked, whatever the patch", async () => {
  const w = await world({
    members: [
      { id: "users:ana", role: "ownRep", capabilities: ["deals.write"], rules: [{ object: "account", visibility: "own", unowned: false, fields: [{ apiName: "country", level: "readOnly" }] }] },
      { id: "users:vic", role: "viewer", rules: [{ object: "account", visibility: "own", edit: false }] },
    ],
  });
  w.company("acc_mkt", { ownerId: ADMIN });
  w.company("acc_wrk", { ownerId: ADMIN });
  await w.writeScoped({ id: "acc_wrk", values: { industry: "Retail" }, idempotencyKey: "work" });
  const patches: Record<string, Record<string, unknown>> = {
    empty: { values: {} },
    field: { values: { industry: "Fintech" } },
    locked: { values: { country: "US" } },
    agent: { values: { industry: "Fintech" }, sourceKind: "agent_run" },
    // A field nobody edits: refused, named, before any record is read (W6), so every id answers it alike.
    unknownField: { values: { bogus: "x" } },
  };
  const entries = w.entries();
  for (const member of ["users:ana", "users:vic"]) {
    await w.as(member);
    for (const [name, patch] of Object.entries(patches)) {
      const answers = [];
      for (const id of ["acc_none", "acc_mkt", "acc_wrk"]) answers.push(await answerOf(() => w.writeScoped({ id, ...patch, idempotencyKey: `${member}:${name}:${id}` })));
      assert.equal(new Set(answers).size, 1, `${member} ${name}: ${answers.join(" | ")}`);
      // A refusal or an invalid answer (a field nobody edits, named the same for every record): never a write.
      assert.ok(!/^answered (applied|unchanged)/.test(answers[0]!), `${member} ${name}: ${answers[0]}`);
    }
  }
  assert.equal(w.entries(), entries);
  // Archive and restore answer alike too.
  await w.as("users:ana");
  const archived = plain((await w.bulk({ op: "delete", ids: ["acc_none", "acc_mkt", "acc_wrk"], batchKey: "d" })).results.map((r: any) => r.result.errors?.[0]?.message ?? r.result.status));
  assert.equal(new Set(archived).size, 1, archived.join(" | "));
  // A bulk edit answers alike too, a locked field named or not: nothing is read before what needs no record is refused.
  for (const [name, values] of [["field", { industry: "Fintech" }], ["locked", { country: "US" }]] as const) {
    const edited = plain((await w.bulk({ op: "update", ids: ["acc_none", "acc_mkt", "acc_wrk"], values, batchKey: `u:${name}` })).results.map((r: any) => r.result.errors?.[0]?.message ?? r.result.status));
    assert.equal(new Set(edited).size, 1, `${name}: ${edited.join(" | ")}`);
    assert.notEqual(edited[0], "applied");
  }
  // Named by stream id, a worked company that is not theirs answers as a stream id of another workspace does.
  const hidden = (await w.streamOf("account", "acc_wrk"))!;
  const foreign = await w.db.insert("canonEntities", { orgId: "organizations:other", entityType: "account", projectionTable: "recordAccounts", projectionId: "acc_other" });
  for (const op of ["delete", "update"] as const) {
    const byStream = plain((await w.bulk({ op, ids: [foreign, hidden], ...(op === "update" ? { values: { industry: "Fintech" } } : {}), batchKey: `s:${op}` })).results.map((r: any) => r.result.errors?.[0]?.message ?? r.result.status));
    assert.equal(new Set(byStream).size, 1, `${op}: ${byStream.join(" | ")}`);
    assert.notEqual(byStream[0], "applied");
  }
  assert.equal(await answerOf(() => w.writeScoped({ id: foreign, values: { industry: "Fintech" }, idempotencyKey: "sf" })), await answerOf(() => w.writeScoped({ id: hidden, values: { industry: "Fintech" }, idempotencyKey: "sh" })));
  assert.equal(w.entries(), entries);
});

test("R5 for people with no fallback left (W6): missing, nobody worked, worked and hidden and merged answer alike, by register or stream id, whatever the patch, at 1.58.0, 1.57.0 and with no record service, through objects.writeScoped and both editParty wrappers", async () => {
  for (const setting of ["1.58.0", "1.57.0", "fake"] as const) {
    const w = await world({ members: [{ id: "users:ana", role: "ownRep", rules: [{ object: "contact", visibility: "own", unowned: false }] }] });
    if (setting === "fake") stubClient.mode = "fake";
    else service.version = setting;
    try {
      for (const id of ["con_mkt", "con_wrk", "con_mrg", "con_srv"]) w.person(id, { ownerId: ADMIN });
      for (const id of ["con_wrk", "con_mrg", "con_srv"]) await w.writeScoped({ object: "contact", id, values: { title: "CTO" }, idempotencyKey: `work:${id}` });
      const [wrk, mrg, srv] = await Promise.all(["con_wrk", "con_mrg", "con_srv"].map((id) => w.streamOf("contact", id)));
      await w.db.patch(mrg!, { mergedInto: srv });
      const entries = w.entries();
      w.reset();
      await w.as("users:ana");
      const scoped = (args: Record<string, unknown>) => w.writeScoped({ object: "contact", ...args });
      const viaDashboard = (id: string, values: Record<string, unknown>, key: string) => answerOf(async () => {
        const out = await dashboardEdit({ write: (a) => scoped(a) }, { object: "contact", id, values: values as never, idempotencyKey: key });
        return out.status === "invalid" ? { status: `invalid ${JSON.stringify(out.errors)}` } : out;
      });
      const viaApi = (id: string, values: Record<string, unknown>, key: string) => answerOf(async () => {
        const out = await apiEdit({ action: (_ref: unknown, a: Record<string, unknown>) => scoped(a) } as never, { object: "contact", id, values: values as never, idempotencyKey: key });
        return out.status === "invalid" ? { status: `invalid ${JSON.stringify(out.errors)}` } : out;
      });
      const patches: Record<string, Record<string, unknown>> = {
        title: { title: "VP" }, status: { status: "working" }, emailStatus: { emailStatus: "invalid" }, both: { title: "VP", emailStatus: "invalid" },
      };
      for (const [name, values] of Object.entries(patches)) {
        const answers: string[] = [];
        for (const id of ["con_none", "con_mkt", "con_wrk", "con_mrg", wrk!, mrg!]) {
          answers.push((await answerOf(async () => {
            const out = await scoped({ id, values, idempotencyKey: `${setting}:${name}:${id}` });
            return out.status === "invalid" ? { status: `invalid ${JSON.stringify(out.errors)}` } : out;
          })).split(id).join("<id>"));
        }
        for (const id of ["con_none", "con_mkt", "con_wrk", "con_mrg"]) {
          // The dashboard shows a thrown refusal's message; an invalid answer comes back as it is.
          answers.push((await viaDashboard(id, values, `${setting}:${name}:d:${id}`)).split(id).join("<id>"));
          answers.push((await viaApi(id, values, `${setting}:${name}:a:${id}`)).split(id).join("<id>"));
        }
        assert.equal(new Set(answers).size, 1, `${setting} ${name}: ${answers.join(" | ")}`);
        assert.ok(!/^answered (applied|unchanged)/.test(answers[0]!), `${setting} ${name}: ${answers[0]}`);
        assert.doesNotMatch(answers[0]!, /merged|promotion/, `${setting} ${name}`);
      }
      assert.equal(w.entries(), entries, setting);
      assert.deepEqual(service.edits, [], setting);
      // What needs no record is refused before any row is read: the triage status and, below 1.58.0, emailStatus.
      w.reset();
      await answerOf(() => scoped({ id: "con_mkt", values: { status: "working" }, idempotencyKey: `${setting}:unread` }));
      if (setting === "1.57.0") await answerOf(() => scoped({ id: "con_mkt", values: { emailStatus: "invalid" }, idempotencyKey: `${setting}:unread2` }));
      assert.deepEqual(service.calls, [], setting);
    } finally { stubClient.mode = "http"; }
  }
});

test("an approved plan whose projector wait fails still records every committed row as applied, and the run", async () => {
  const w = await world({ members: [{ id: "users:ana", role: "admin" }] });
  w.company("acc_a", { ownerId: ADMIN, updatedAt: 7 });
  w.company("acc_b", { ownerId: ADMIN, updatedAt: 8 });
  const caller = { orgId: ORG, userId: ADMIN, access: (await M["records.ts"]!.callerContext!.handler(w.ctx, {})).access };
  const op = (id: string, version: number) => ({ _id: `patchOperations:${id}`, objectType: "account", objectId: id, fieldOrAction: "ownerId", beforeValue: { value: ADMIN, version }, afterValue: "users:ana" });
  service.failWait = true;
  w.reset();
  const out = await (M["moduleRecords.ts"]!.applyRecordRows as unknown as Fn)(w.ctx, caller, { patchPlanId: "patchPlans:p", operations: [op("acc_a", 7), op("acc_b", 8)] });
  assert.deepEqual([out.applied, out.failed], [2, 0]);
  assert.deepEqual(plain(w.ran.plans.map((p) => p.fn)), ["recordOperationResults", "recordPatchPlanRun"]);
  assert.deepEqual(plain(w.ran.plans[0]!.args.results.map((r: any) => r.status)), ["applied", "applied"]);
  assert.equal(service.calls.at(-1), "nudge");
});

test("a bulk edit whose projector wait fails still answers each committed row, and a refused reference keeps its field", async () => {
  const w = await world();
  w.company("acc_a");
  w.company("acc_b");
  service.failWait = true;
  const out = await w.bulk({ op: "update", ids: ["acc_a", "acc_b"], values: { industry: "Fintech" }, batchKey: "b" });
  assert.deepEqual(plain(out.results.map((r: any) => r.result.status)), ["applied", "applied"]);
  const archived = await w.bulk({ op: "delete", ids: ["acc_a"], batchKey: "d" });
  assert.deepEqual(plain(archived.results.map((r: any) => r.result.status)), ["applied"]);
  service.failWait = false;
  const refused = await w.bulk({ op: "update", ids: ["acc_b"], values: { ownerId: "users:ghost" }, batchKey: "o" });
  assert.equal(refused.results[0].result.status, "invalid");
  assert.equal(refused.results[0].result.errors[0].field, "ownerId");
});

test("archiving a company nobody worked seeds only what its row holds, dated no later than the archive", async () => {
  const w = await world();
  const row = w.company("acc_mkt", { industry: "Retail", updatedAt: clock + 500_000 });
  await w.bulk({ op: "delete", ids: ["acc_mkt"], batchKey: "d" });
  const resolved = await w.resolved("account", "acc_mkt");
  assert.ok(resolved.includes("industry") && !resolved.includes("country") && !resolved.includes("ownerId"), resolved.join());
  const seed = (await w.entriesOf("account", "acc_mkt")).find((e) => e.source.kind === "import" && e.body.kind === "assert");
  assert.ok(seed.body.assertions.every((a: any) => a.validFrom < row.updatedAt && a.validFrom < clock), JSON.stringify(seed.body.assertions));
});

test("through records.bulkRegister a team member edits their team's companies, and a field their role locks is refused", async () => {
  const w = await world({
    members: [
      { id: "users:ana", role: "rep", rules: [{ object: "account", visibility: "own" }] },
      { id: "users:ben", role: "teamRep", rules: [{ object: "account", visibility: "team", fields: [{ apiName: "country", level: "readOnly" }] }] },
    ],
  });
  w.db.insert("teamGroups", { orgId: ORG, name: "team", memberIds: ["users:ana", "users:ben"] });
  w.company("acc_ana", { ownerId: "users:ana" });
  w.company("acc_zed", { ownerId: ADMIN });
  await w.as("users:ben");
  const out = await w.bulk({ op: "update", ids: ["acc_ana", "acc_zed"], values: { industry: "Fintech" }, batchKey: "b" });
  assert.deepEqual(plain(out.results.map((r: any) => r.result.errors?.[0]?.message ?? r.result.status)), ["applied", "Account not found"]);
  const locked = await w.bulk({ op: "update", ids: ["acc_ana"], values: { country: "US" }, batchKey: "c" });
  assert.match(locked.results[0].result.errors[0].message, /country is read-only/);
});

test("a rows edit of companies checks each row's owner, fields and version, and saves the others", async () => {
  const w = await world({ members: [{ id: "users:sam", role: "rep_sam" }, { id: "users:ana", role: "rep", rules: [{ object: "account", visibility: "own", fields: [{ apiName: "country", level: "readOnly" }] }] }] });
  for (const id of ["acc_a", "acc_b", "acc_locked"]) w.company(id, { ownerId: "users:ana" });
  w.company("acc_zed", { ownerId: ADMIN });
  await w.as("users:ana");
  const rows = async (...edits: unknown[]) => plain((await M["objects.ts"]!.updateRowsScoped!.handler(w.ctx, { object: "account", rows: edits })).results) as Array<{ id: string; result: any }>;
  // acc_a and acc_b have no stream yet: version 0.
  const out = await rows(
    { id: "acc_a", values: { industry: "Fintech" }, expectedVersion: 0 },
    { id: " acc_a ", values: { industry: "Padded" } },
    { id: "acc_zed", values: { industry: "Taken" } },
    { id: "acc_none", values: { industry: "None" } },
    { id: "acc_locked", values: { country: "US" } },
    { id: "acc_b", values: { industry: "Retail" }, expectedVersion: 0 },
  );
  assert.deepEqual(out.map((r) => r.result.errors?.[0]?.message ?? r.result.status), ["applied", "Account not found", "Account not found", "Account not found", "country is read-only for your role", "applied"]);
  assert.equal(await w.streamOf("account", "acc_zed"), undefined);
  const version = out[0]!.result.version;
  assert.equal(version, (await w.hot("account", "acc_a")).version);
  // The version an edit answers is the one the next edit names; the old one is refused with where the record is now.
  const next = await rows({ id: "acc_a", values: { industry: "Banking" }, expectedVersion: version }, { id: "acc_b", values: { industry: "Lost" }, expectedVersion: 0 });
  assert.deepEqual([next[0]!.result.status, next[0]!.result.version > version], ["applied", true]);
  assert.deepEqual(next[1]!.result, { status: "conflict", version: out[5]!.result.version, expectedVersion: 0 });
  assert.equal((await w.hot("account", "acc_b")).values.industry, "Retail");
  // An outage on one row is not a refused value: it says to read the row and send it again, and the rest still save.
  service.down = "acc_locked";
  const outage = await rows({ id: "acc_locked", values: { industry: "Down" } }, { id: "acc_b", values: { industry: "Energy" }, expectedVersion: out[5]!.result.version });
  assert.deepEqual([outage[0]!.result.errors[0].retryable, outage[1]!.result.status], [true, "applied"]);
  assert.match(outage[0]!.result.errors[0].message, /could not tell whether this row was saved/);
  // Accounts handed over row by row are one notice to their new owner, as a list's selection is.
  await w.as(ADMIN);
  await rows({ id: "acc_a", values: { ownerId: "users:sam" } }, { id: "acc_b", values: { ownerId: "users:sam" } });
  assert.deepEqual(plain(w.db.rows("notifications").map((n: any) => [n.userId, n.handover.accountIds])), [["users:sam", ["acc_a", "acc_b"]]]);
});

test("a hand-over tells its new owner once however many saves it takes, follows accounts that move on, and is kept from a role that can't see them", async () => {
  const w = await world({ members: [{ id: "users:sam", role: "rep" }, { id: "users:kim", role: "blind", rules: [{ object: "account", fields: [{ apiName: "ownerId", level: "hidden" }] }] }] });
  for (const id of ["acc_a", "acc_b", "acc_c"]) w.company(id);
  const give = (ids: string[], ownerId: string | null, batchKey: string, rest: Record<string, unknown> = {}) => w.bulk({ op: "update", ids, values: { ownerId }, batchKey, ...rest });
  const told = () => plain(w.db.rows("notifications").map((n: any) => [n.userId, n.handover.accountIds]));
  await give(["acc_a", "acc_b"], "users:sam", "1");
  await give(["acc_c"], "users:sam", "2");
  await give(["acc_c"], "users:sam", "3");
  assert.deepEqual(told(), [["users:sam", ["acc_a", "acc_b", "acc_c"]]]);
  // One account named by its stream, as its own page saves it, leaves the notice too.
  await w.writeScoped({ id: await w.streamOf("account", "acc_b"), values: { ownerId: "users:kim" }, idempotencyKey: "4" });
  assert.deepEqual(told(), [["users:sam", ["acc_a", "acc_c"]]]);
  // An Undo keeps the account someone else moved since, and withdraws what it takes back.
  const undone = await give(["acc_a", "acc_b", "acc_c"], null, "5", { expect: { ownerId: "users:sam" }, undo: true });
  assert.deepEqual(plain(undone.results.map((r: any) => r.result.status)), ["applied", "invalid", "applied"]);
  assert.equal((await w.hot("account", "acc_b")).values.ownerId, "users:kim");
  assert.deepEqual(told(), []);
  // `expect` answers whether a record holds a value: never for a field hidden from the caller, or one the update doesn't set.
  await w.as("users:kim");
  await assert.rejects(give(["acc_b"], "users:kim", "6", { expect: { ownerId: "users:kim" } }), /hidden/);
  await assert.rejects(w.bulk({ op: "update", ids: ["acc_b"], values: { industry: "Fintech" }, batchKey: "7", expect: { ownerId: "users:kim" } }), /only fields the update sets/);
});

test("a row the register links to a stream its id does not name yet is written on that stream, with no second one", async () => {
  const w = await world();
  w.company("acc_src");
  await w.writeScoped({ id: "acc_src", values: { industry: "Retail" }, idempotencyKey: "src" });
  const stream = (await w.streamOf("account", "acc_src"))!;
  // A register row the projector linked to that stream (as a CRM sync's row is), whose own id the stream does not carry.
  w.company("acc_linked", { stream });
  const entities = w.db.rows("canonEntities").length;
  const out = await w.writeScoped({ id: "acc_linked", values: { country: "US" }, idempotencyKey: "linked" });
  assert.deepEqual([out.status, out.streamId], ["applied", stream]);
  assert.equal(w.db.rows("canonEntities").length, entities);
  assert.equal(await w.streamOf("account", "acc_linked"), stream);
});

test("an edit right after archiving a company nobody worked is refused until it is restored, and writes nothing", async () => {
  const w = await world();
  w.company("acc_new");
  await w.bulk({ op: "delete", ids: ["acc_new"], batchKey: "d" });
  const entries = w.entries();
  const out = await w.writeScoped({ id: "acc_new", values: { industry: "Fintech" }, idempotencyKey: "n" });
  assert.equal(out.status, "invalid");
  assert.match(out.errors[0].message, /deleted; restore it first/);
  assert.equal(w.entries(), entries);
  await w.bulk({ op: "restore", ids: ["acc_new"], batchKey: "r" });
  assert.equal((await w.writeScoped({ id: "acc_new", values: { industry: "Fintech" }, idempotencyKey: "n2" })).status, "applied");
});
