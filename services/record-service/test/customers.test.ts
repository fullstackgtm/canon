// Who is a customer (contract 1.75.0): what someone said of the company, else a won deal the caller may see.
import assert from "node:assert/strict";
import { after, before, it } from "node:test";
import { FakeLedger } from "./ledgerFake.ts";
import { startApp } from "./helpers.ts";

const ledger = new FakeLedger();
let ctx: Awaited<ReturnType<typeof startApp>>;
let ids: Record<"atlas" | "boreal" | "cove" | "delta", string>;
const w = "customers";
const deal = (companyId: string, isWon: boolean) => ({ name: "Deal", currency: "USD", dealType: "new_business", isWon, isClosed: isWon, stage: isWon ? "won" : "proposal", closeDate: "2026-11-01", companyId });

before(async () => {
  ctx = await startApp({ projector: { sourceUrl: await ledger.listen(), pollMs: 0, pageSize: 50, rebuildChunk: 50 } });
  const ws = ctx.client.ws(w);
  await ws.post("provision");
  const up = await ws.post("accounts/upsert", { records: ["atlas", "boreal", "cove", "delta"].map((n) => ({ domain: `${n}.example`, name: n })), source: "pdl", idempotencyKey: "v1" });
  const [atlas, boreal, cove, delta] = up.json.ids as string[];
  ids = { atlas, boreal, cove, delta };
});
after(async () => { await ctx.app.shutdown(); await ledger.close(); });

const post = async (path: string, body: unknown) => {
  const r = await ctx.client.ws(w).post(path, body);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json;
};
const nudge = () => post("projector/nudge", { wait: true });
/** The customers every reader names, which must agree. */
async function customers(wonDeals?: unknown) {
  const more = wonDeals === undefined ? {} : { wonDeals };
  const filter = [{ field: "isCustomer", op: "eq", value: true }];
  const register = (await post("register/account/list", { filter, ...more })).rows.map((r: { title: string }) => r.title).sort();
  assert.deepEqual((await post("accounts/list", { filter: { customer: true, ...more } })).rows.map((r: { name: string }) => r.name).sort(), register);
  assert.equal((await post("accounts/list", { filter: { customer: false, ...more } })).total, 4 - register.length);
  assert.deepEqual((await post("register/account/aggregate", { filter, measures: [{ fn: "count" }], ...more })).total, [register.length]);
  return register;
}

it("before any deal nobody is a customer", async () => assert.deepEqual(await customers(), []));

it("a won deal makes its company one until it is undone, and what someone said stands over it", async () => {
  ledger.set(w, "deal", "d1", deal(ids.atlas, true), 1000);
  ledger.set(w, "deal", "d2", deal(ids.boreal, true), 1001);
  ledger.set(w, "deal", "d3", deal(ids.cove, false), 1002);
  await post("records/edit", { object: "account", id: ids.boreal, patch: { customerStatus: "not_customer" }, actorId: "u", idempotencyKey: "e1" });
  await post("records/edit", { object: "account", id: ids.delta, patch: { customerStatus: "customer" }, actorId: "u", idempotencyKey: "e2" });
  await nudge();
  assert.deepEqual(await customers(), ["atlas", "delta"]);
  ledger.set(w, "deal", "d1", deal(ids.atlas, false), 1003);
  await nudge();
  assert.deepEqual(await customers(), ["delta"]);
  ledger.set(w, "deal", "d1", deal(ids.atlas, true), 1004);
  await nudge();
});

it("counts only the won deals the caller may see, so the mark never tells of a hidden one", async () => {
  assert.deepEqual(await customers(false), ["delta"]);
  assert.deepEqual(await customers({ field: "id", owners: ["d2", "d3"], unowned: false }), ["delta"]);
  assert.deepEqual(await customers({ field: "id", owners: ["d1"], unowned: false }), ["atlas", "delta"]);
  assert.equal((await post("accounts/get", { id: ids.atlas, wonDeals: false })).account.isCustomer, false);
});

it("lists the customers whose renewal date falls in a window, the first to renew first", async () => {
  for (const [id, renewalDate] of [[ids.atlas, "2027-02-10"], [ids.delta, "2027-01-20"], [ids.cove, "2027-06-01"]] as const)
    await post("records/edit", { object: "account", id, patch: { renewalDate }, actorId: "u", idempotencyKey: `r-${id}` });
  const due = async () => (await post("register/account/list", { filter: [{ field: "renewalDate", op: "gte", value: "2027-01-01" }, { field: "renewalDate", op: "lte", value: "2027-03-01" }], sort: { field: "renewalDate", dir: "asc" } })).rows.map((r: { title: string; values: Record<string, unknown> }) => [r.title, r.values.renewalDate]);
  assert.deepEqual(await due(), [["delta", "2027-01-20"], ["atlas", "2027-02-10"]]);
  await post("records/edit", { object: "account", id: ids.delta, patch: { renewalDate: null }, actorId: "u", idempotencyKey: "r-clear" });
  assert.deepEqual(await due(), [["atlas", "2027-02-10"]]);
});

it("lists the people at companies still to win", async () => {
  await post("contacts/upsert", { records: [{ accountId: ids.atlas, fullName: "Ana" }, { accountId: ids.cove, fullName: "Cy" }], source: "csv", idempotencyKey: "c1" });
  const { rows } = await post("register/contact/list", { company: { filter: [{ field: "isCustomer", op: "eq", value: false }], fields: ["fit", "icpIds"] } });
  assert.deepEqual(rows.map((r: { title: string }) => r.title), ["Cy"]);
});
