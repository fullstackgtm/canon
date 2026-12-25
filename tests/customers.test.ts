import assert from "node:assert/strict";
import test from "node:test";
import { accessOf, withoutHidden, type ObjectRule } from "../convex/lib/access.ts";
import { customerWord } from "../convex/lib/customers.ts";
import { autoMap, readRows } from "../convex/lib/objects/csvImport.ts";
import { autoMapMove, MOVE_COLUMNS } from "../convex/lib/objects/csvMove.ts";
import { importColumns } from "../convex/lib/objects/csvImport.ts";
import { resolveObjectDef, STANDARD_OBJECTS } from "../convex/lib/objects/registry.ts";
import { createFakeRecordClient, createMemoryRecordStore } from "../convex/lib/recordClient.ts";
import type { AccountRow } from "../convex/lib/recordContract.ts";
import { scopedRecordClient } from "../convex/lib/scopedRecordClient.ts";

const def = resolveObjectDef(STANDARD_OBJECTS.account, undefined);

test("only a word for a customer of today reads as one", () => {
  for (const word of ["Customer", "customers", "Customer - Direct", "Existing customer", "Active client", "evangelist"]) assert.equal(customerWord(word), "customer", word);
  for (const word of ["Former customer", "Not a customer", "Churned", "ex-client", "Customer (lost)", "No longer a customer"]) assert.equal(customerWord(word), "not_customer", word);
  for (const word of ["Prospect", "Potential customer", "Customer prospect", "Lead", "Partner", "", null]) assert.equal(customerWord(word), null, String(word));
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
