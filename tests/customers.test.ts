import assert from "node:assert/strict";
import test from "node:test";
import { loadConvex, memoryDb } from "./convexHandlers.ts";
import { accessOf, withoutHidden, type ObjectRule } from "../convex/lib/access.ts";
import { crmCustomerStatus, customerWord } from "../convex/lib/customers.ts";
import { autoMap, readRows } from "../convex/lib/objects/csvImport.ts";
import { autoMapMove, MOVE_COLUMNS, readMove } from "../convex/lib/objects/csvMove.ts";
import { importColumns } from "../convex/lib/objects/csvImport.ts";
import { resolveObjectDef, STANDARD_OBJECTS } from "../convex/lib/objects/registry.ts";
import { fromStored } from "../convex/lib/objects/validators.ts";
import { createFakeRecordClient, createMemoryRecordStore } from "../convex/lib/recordClient.ts";
import type { AccountRow } from "../convex/lib/recordContract.ts";
import { scopedRecordClient } from "../convex/lib/scopedRecordClient.ts";

const def = resolveObjectDef(STANDARD_OBJECTS.account, undefined);

test("only a word for a customer of today reads as one", () => {
  for (const word of ["Customer", "customers", "Customer - Direct", "Existing customer", "Active client", "evangelist"]) assert.equal(customerWord(word), "customer", word);
  for (const word of ["Former customer", "Not a customer", "Churned", "ex-client", "Customer (lost)", "No longer a customer"]) assert.equal(customerWord(word), "not_customer", word);
  for (const word of ["Prospect", "Potential customer", "Customer prospect", "Lead", "Partner", "", null]) assert.equal(customerWord(word), null, String(word));
});

test("a CRM's record says who is a customer, and takes back only its own word", async () => {
  assert.equal(crmCustomerStatus("hubspot", { properties: { lifecyclestage: "customer" } }), "customer");
  assert.equal(crmCustomerStatus("salesforce", { Type: "Partner" }), null);
  assert.equal(crmCustomerStatus("salesforce", { Name: "A" }), undefined);

  const orgId = "organizations:o";
  const db = memoryDb({ organizations: [{ _id: orgId }] });
  const ctx = { db, scheduler: { runAfter: async () => null } };
  // A clock that stands still: one mutation writes many records at one instant.
  let instant = Date.UTC(2026, 0, 1);
  const files = loadConvex(["salesforce.ts", "hubspot.ts", "canon.ts"], {}, { Date: class extends Date { static now() { return instant; } } });
  const status = async () => {
    const { streamId, values } = db.rows("recordRows")[0] as unknown as { streamId: string; values: string };
    assert.equal(db.rows("recordRows").length, 1, streamId);
    return (fromStored(values as never) as { customerStatus?: unknown }).customerStatus ?? null;
  };
  let edits = 0;
  // Two Salesforce accounts of one company: they share its domain.
  const sync = async (crmId: string, raw: object, file = "salesforce.ts") => {
    await files[file].upsertAccounts.handler(ctx, { orgId, accounts: [{ crmId, name: `Two Co ${++edits}`, domain: "two.example", rawData: raw }] });
    return status();
  };
  assert.equal(await sync("a", { Type: "Customer - Direct" }), "customer");
  assert.equal(await sync("b", { Type: "Partner" }), "customer", "another record's word stands");
  assert.equal(await sync("b", { Type: "Customer" }), "customer");
  assert.equal(await sync("b", { Type: "Partner" }), "customer", "the first record still says so");
  assert.equal(await sync("a", {}), "customer", "a field that was not read says nothing");
  assert.equal(await sync("b", { Type: "Partner" }), "customer", "and may still stand by its word");
  assert.equal(await sync("a", { Type: "Partner" }), null, "and once no record says so, it is taken back");
  // Two CRMs, two records in each, changing in any order: a CRM's word is customer while either of its records says so, and the company shows one of their words while there is one.
  const WORD = { Customer: "customer", "Former customer": "not_customer", Partner: null } as const;
  const says: Record<string, "customer" | "not_customer" | null> = { a: null, b: null, h: null, i: null };
  const wordOf = (...ids: string[]) => ids.some((id) => says[id] === "customer") ? "customer" : ids.map((id) => says[id]).find(Boolean) ?? null;
  let seed = 7;
  const draw = (n: number) => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) % 65521 % n;
  for (let step = 0; step < 100; step++) {
    const id = Object.keys(says)[draw(4)]!, hubspot = id > "b";
    const type = (Object.keys(WORD) as (keyof typeof WORD)[])[hubspot ? draw(2) * 2 : draw(3)]!;
    says[id] = WORD[type];
    const got = await (hubspot ? sync(id, { properties: { lifecyclestage: type } }, "hubspot.ts") : sync(id, { Type: type }));
    const words = [wordOf("a", "b"), wordOf("h", "i")].filter(Boolean);
    assert.ok(words.length ? words.includes(got as never) : got === null, `step ${step}: ${id} ${type}, shows ${got}, says ${JSON.stringify(says)}`);
  }
  for (const id of ["h", "i"]) await sync(id, { properties: { lifecyclestage: "lead" } }, "hubspot.ts");
  for (const id of ["a", "b"]) await sync(id, { Type: "Partner" });
  assert.equal(await status(), null);
  // A file named them a customer; the CRM agreeing for a while doesn't cost the file its word.
  const saveParty = files["canon.ts"].saveParty as unknown as (c: typeof ctx, p: object) => Promise<unknown>;
  await saveParty(ctx, { orgId, object: "account", identity: { entityId: db.rows("recordRows")[0]!.streamId }, source: { kind: "import", ref: "csv:1:1", actorId: "u" }, values: { customerStatus: "customer" } });
  assert.equal(await sync("a", { Type: "Customer" }), "customer");
  assert.equal(await sync("a", { Type: "Partner" }), "customer", "the file still says so");
  // Nor does a CRM's change of mind bring a file's word back over a person's.
  await sync("a", { Type: "Customer" });
  instant += 60_000;
  await saveParty(ctx, { orgId, object: "account", identity: { entityId: db.rows("recordRows")[0]!.streamId }, source: { kind: "user", userId: "u" }, values: { customerStatus: "not_customer" } });
  assert.equal(await sync("a", { Type: "Partner" }), "not_customer", "a person's word stands");
  // What the CRM says beside it stays current.
  const noted = () => db.rows("parentDisagreements").map((r) => r.crmValue);
  assert.deepEqual(noted(), [null]);
  assert.equal(await sync("a", { Type: "Customer" }), "not_customer");
  assert.deepEqual(noted(), ["customer"]);
  instant += 1000;
  // A file newer than the person's answer: theirs no longer shows, so the CRMs' words count again.
  await saveParty(ctx, { orgId, object: "account", identity: { entityId: db.rows("recordRows")[0]!.streamId }, source: { kind: "import", ref: "csv:2:1", actorId: "u" }, values: { customerStatus: "customer" } });
  assert.equal(await sync("a", { Type: "Partner" }), "customer", "the file still says so");
  // Set to always follow Salesforce, a person's answer gives way to it, and to whoever still has a word once it has none.
  await sync("a", { Type: "Customer" });
  instant += 60_000;
  await saveParty(ctx, { orgId, object: "account", identity: { entityId: db.rows("recordRows")[0]!.streamId }, source: { kind: "user", userId: "u" }, values: { customerStatus: "not_customer" } });
  await db.insert("crmFieldFollows", { orgId, provider: "salesforce", object: "account", attribute: "customerStatus" });
  const later = { ...ctx }; // Follows are read once per transaction.
  await files["salesforce.ts"].upsertAccounts.handler(later, { orgId, accounts: [{ crmId: "a", name: "Two Co", domain: "two.example", rawData: { Type: "Partner" } }] });
  assert.equal(await status(), "customer", "the file still says so");
});

test("a file's customers come in from its Status or its own column, and other words change nothing", () => {
  const read = (records: string[][]) => {
    const rows = readRows("account", def, autoMap("account", def, records[0]!, undefined, records), records);
    return rows.map((r) => (r.kind === "read" ? [r.values.customerStatus ?? null, r.values.status ?? null] : r.kind));
  };
  const file = (header: string, ...cells: string[]) => [["Company", "Website", header], ...cells.map((c, i) => [`C${i}`, `c${i}.example`, c])];
  assert.deepEqual(read(file("Status", "Customer", "Working", "Former customer", "Prospect")), [["customer", null], [null, "working"], ["not_customer", null], "error"]);
  assert.deepEqual(read(file("Type", "Customer - Direct", "Prospect", "")), [["customer", null], [null, null], [null, null]]);
  // A Type that names no customer is not about this: it stays free for a field of its own.
  assert.equal(autoMap("account", def, ["Company", "Type"], undefined, [["Company", "Type"], ["A", "Public"], ["B", "1"]])[1], null);
  // Only a customer has something to renew, unless the row says it is none yet.
  const renewing = [["Company", "Website", "Contract end date", "Type"], ["A", "a.example", "2027-01-10", ""], ["B", "b.example", "2027-01-10", "Prospect"], ["C", "c.example", "", "Customer"]];
  assert.deepEqual(readRows("account", def, autoMap("account", def, renewing[0]!, undefined, renewing), renewing).map((r) => (r.kind === "read" ? [r.values.renewalDate ?? null, r.values.customerStatus ?? null] : r.kind)), [["2027-01-10", "customer"], ["2027-01-10", null], [null, "customer"]]);
  // Also where no row names a customer, so the column is not imported, and in another CRM's file.
  const none = [["Company", "Website", "Contract end date", "Type"], ["B", "b.example", "2027-01-10", "Prospect"]];
  assert.deepEqual(readRows("account", def, autoMap("account", def, none[0]!, undefined, none), none).map((r) => r.kind === "read" && (r.values.customerStatus ?? null)), [null]);
  for (const file of [none, renewing, [["Company", "Website", "Contract end date", "Status"], ["B", "b.example", "2027-01-10", "Prospect"]]]) {
    const mapping = autoMapMove("account", [...importColumns("account", def), ...MOVE_COLUMNS.account], file[0]!, file);
    const moved = readMove({ object: "account", mapping, records: file, refs: { company: { of: new Map(), archived: new Set(), any: false }, person: { of: new Map(), archived: new Set(), any: false }, deal: { of: new Map(), archived: new Set(), any: false } }, pipelines: [], valueMap: [], now: 0 } as never);
    const prospect = readRows("account", def, moved.mapping, moved.records).find((r) => r.kind === "read" && r.values.domain === "b.example");
    assert.deepEqual(prospect?.kind === "read" && [prospect.values.renewalDate, prospect.values.customerStatus ?? null], ["2027-01-10", null]);
  }
  // Beside people, a lifecycle stage is the person's.
  const people = [["Company", "Contact name", "Lifecycle stage"], ["A", "Ana", "customer"]];
  assert.equal(autoMap("account", def, people[0]!, undefined, people)[2], null);
});

test("another CRM's file maps the column that names customers", () => {
  const columns = [...importColumns("account", def), ...MOVE_COLUMNS.account];
  const records = [["Name", "Type", "Label"], ["A", "Public", "Customer"]];
  assert.deepEqual(autoMapMove("account", columns, records[0]!, records), ["name", null, "customerStatus"]);
});

test("a role that can't see deals or wins isn't told who is a customer by one, only by what the account says", async () => {
  const store = createMemoryRecordStore();
  const account = (id: string, more: object = {}) => ({ id, name: id, domain: `${id}.example`, ownerId: "u", fit: 0, status: "new", segmentIds: [], source: "csv", updatedAt: 1, version: 1, ...more }) as AccountRow;
  await store.putAccounts("org", [account("won"), account("said", { customerStatus: "customer" }), account("left", { customerStatus: "not_customer" }), account("open")]);
  const won = (id: string, companyId: string, isWon: boolean) => ({ id, object: "deal", title: id, version: 1, status: "active", createdAt: 1, updatedAt: 1, deletedAt: null, values: { companyId, isWon, isClosed: isWon } });
  const base = createFakeRecordClient({ store, objects: { rows: async () => ({ rows: [won("d1", "won", true), won("d2", "left", true), won("d3", "open", false)], heads: {}, defs: [] }) } as never });
  const customers = async (rules: ObjectRule[], dealIds: string[] | null = null) => {
    const client = scopedRecordClient(base, [accessOf({ userId: "u", role: "rep", rules })], async () => (dealIds ? { field: "id", owners: dealIds, unowned: false } : null) as never);
    const listed = (await client.list("org", { filter: { customer: true } })).rows.map((r) => r.id).sort();
    for (const id of ["won", "said", "left", "open"]) assert.equal((await client.get("org", id))!.account.isCustomer, listed.includes(id), id);
    assert.deepEqual((await client.listRegister("org", "account", { filter: [{ field: "isCustomer", op: "eq", value: true }] })).rows.map((r) => r.id).sort(), listed);
    return listed;
  };
  assert.deepEqual(await customers([]), ["said", "won"]);
  assert.deepEqual(await customers([{ object: "deal", read: false }]), ["said"]);
  assert.deepEqual(await customers([{ object: "deal", fields: [{ apiName: "isWon", level: "hidden" }] }]), ["said"]);
  assert.deepEqual(await customers([{ object: "deal", visibility: "own" }], ["d3"]), ["said"]);
  // Hidden itself, the field and the mark are gone from every row, and nobody can filter by them.
  for (const apiName of ["customerStatus", "isCustomer"]) {
    const access = accessOf({ userId: "u", role: "rep", rules: [{ object: "account", fields: [{ apiName, level: "hidden" }] }] });
    assert.deepEqual(withoutHidden(access, "account", { name: "Said", customerStatus: "customer", isCustomer: true }), { name: "Said" });
  }
  const blind = scopedRecordClient(base, [accessOf({ userId: "u", role: "rep", rules: [{ object: "account", fields: [{ apiName: "customerStatus", level: "hidden" }] }] })], async () => null);
  assert.doesNotMatch(JSON.stringify([await blind.list("org", {}), await blind.get("org", "said")]), /ustomer/);
  await assert.rejects(blind.list("org", { filter: { customer: true } }));
});
