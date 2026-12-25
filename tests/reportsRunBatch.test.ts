// reports.runBatch: a dashboard's tiles in one call, each as reports.run answers it, each failing alone.
import assert from "node:assert/strict";
import test from "node:test";
import { loadConvex, memoryDb } from "./convexHandlers.ts";
import { resolveObjectDef, STANDARD_OBJECTS } from "../convex/lib/objects/registry.ts";
import { listViewDef } from "../convex/lib/objects/listSpec.ts";

const plain = (x: unknown) => JSON.parse(JSON.stringify(x));

type Call = { kind: "aggregate" | "aggregateBatch"; object: string; n: number; access: unknown };
const calls: Call[] = [];
let refuse: (object: string, req: { groupBy?: { field: string }[] }) => boolean = () => false;

const answer = (object: string, req: { groupBy?: { field: string }[] }, access: unknown) => {
  if (refuse(object, req)) throw new (requestError())(`cannot group ${object} by ${req.groupBy?.[0]?.field}`);
  return { groups: [{ keys: [JSON.stringify(access)], values: [1] }], subtotals: [], total: [1], rows: 1, truncated: false, projectedThrough: { [object]: 1 } };
};

const modules = loadConvex(["reports.ts", "lib/objects/listSpec.ts"], {
  "lib.ts": (real) => ({ ...real, getCurrentUser: async (ctx: { user: unknown }) => ctx.user }),
  "permissions.ts": (real) => ({ ...real, accessFor: async (_ctx: unknown, user: { _id: string; role: string }) => ({ role: user.role, userId: user._id, teamOwners: [], rules: {} }) }),
  "savedViews.ts": (real) => ({
    ...real,
    listedDef: async (_ctx: unknown, _org: string, object: keyof typeof STANDARD_OBJECTS) => listViewDef(object, resolveObjectDef(STANDARD_OBJECTS[object])),
  }),
  "records.ts": (real) => ({
    ...real,
    callerClient: (_ctx: unknown, caller: { access: unknown }) => ({
      async aggregate(_ws: string, object: string, req: { groupBy?: { field: string }[] }) {
        calls.push({ kind: "aggregate", object, n: 1, access: caller.access });
        return answer(object, req, caller.access);
      },
      async aggregateBatch(_ws: string, object: string, reqs: { groupBy?: { field: string }[] }[]) {
        calls.push({ kind: "aggregateBatch", object, n: reqs.length, access: caller.access });
        return reqs.map((req) => answer(object, req, caller.access));
      },
    }),
  }),
});
const loaded = modules["reports.ts"];
// The sandbox's own class: reports.ts tells a refused request from a failure by `instanceof`.
function requestError() {
  return modules["lib/objects/listSpec.ts"].ListRequestError as unknown as new (message: string) => Error;
}

const spec = (object: string, field: string) => ({ object, filter: [], groupBy: [{ field }], measures: [{ fn: "count" }], chart: "bar" });
const admin = { _id: "admin", orgId: "org", role: "admin" };
const rep = { _id: "rep", orgId: "org", role: "rep" };

function world() {
  const db = memoryDb({
    reports: [
      { _id: "mine", orgId: "org", name: "Mine", createdBy: "rep", shared: false, spec: spec("deal", "stage"), updatedAt: 1 },
      { _id: "shared", orgId: "org", name: "Shared", createdBy: "admin", shared: true, spec: spec("account", "industry"), updatedAt: 1 },
      { _id: "private", orgId: "org", name: "Private", createdBy: "admin", shared: false, spec: spec("deal", "stage"), updatedAt: 1 },
      { _id: "foreign", orgId: "other", name: "Foreign", createdBy: "x", shared: true, spec: spec("deal", "stage"), updatedAt: 1 },
    ],
  });
  return (user: typeof admin) => {
    const qctx = { db, user };
    const ctx = { ...qctx, runQuery: (ref: unknown, args: unknown) => loaded[String(ref).split(".").pop()!].handler(qctx, args) };
    return {
      run: (args: object) => loaded.run.handler(ctx, args),
      batch: (items: object[]) => loaded.runBatch.handler(ctx, { items }),
    };
  };
}

test("runBatch reads each object's reports in one record-service batch, aligned with the items", async () => {
  calls.length = 0;
  const as = world();
  const items = [{ spec: spec("deal", "stage") }, { reportId: "shared" }, { spec: spec("deal", "ownerId") }, { reportId: "mine" }, { spec: spec("activity", "type") }];
  const out = await as(rep).batch(items);
  assert.equal(out.length, items.length);
  assert.ok(out.every((r: { ok: boolean }) => r.ok));
  assert.deepEqual(plain(out.map((r: { result: { spec: { object: string; groupBy: { field: string }[] } } }) => [r.result.spec.object, r.result.spec.groupBy[0].field])),
    [["deal", "stage"], ["account", "industry"], ["deal", "ownerId"], ["deal", "stage"], ["activity", "type"]]);
  assert.deepEqual(calls.map((c) => [c.kind, c.object, c.n]).sort(), [["aggregate", "account", 1], ["aggregate", "activity", 1], ["aggregateBatch", "deal", 3]]);
  assert.deepEqual(plain(await as(rep).batch([])), []);
  await assert.rejects(as(rep).batch(Array.from({ length: 25 }, () => ({ spec: spec("deal", "stage") }))), /At most 24/);
});

test("a missing, hidden or invalid tile fails alone; a refused batch falls back to single reads", async () => {
  calls.length = 0;
  const as = world();
  refuse = (object, req) => object === "deal" && req.groupBy?.[0]?.field === "ownerId";
  try {
    const out = await as(rep).batch([
      { reportId: "private" }, { reportId: "foreign" }, { spec: spec("deal", "noSuchField") }, {}, { spec: spec("deal", "stage") }, { spec: spec("deal", "ownerId") }, { reportId: "mine" },
    ]);
    assert.deepEqual(plain(out.map((r: { ok: boolean }) => r.ok)), [false, false, false, false, true, false, true]);
    assert.equal(out[1].error, "Report not found");
    assert.equal(out[3].error, "Give a spec or a reportId");
    assert.equal(out[0].error, "Report not found");
    assert.equal(out[2].ok, false);
    assert.equal(out[5].error, "cannot group deal by ownerId");
    // The batch of three deal tiles was refused once, then each ran on its own.
    assert.deepEqual(calls.map((c) => [c.kind, c.n]), [["aggregateBatch", 3], ["aggregate", 1], ["aggregate", 1], ["aggregate", 1]]);
  } finally {
    refuse = () => false;
  }
});

test("runBatch reads as the caller's role, exactly as run does", async () => {
  const as = world();
  for (const user of [rep, admin]) {
    calls.length = 0;
    const single = await as(user).run({ reportId: "shared" });
    const [batched] = await as(user).batch([{ reportId: "shared" }]);
    assert.deepEqual(plain(batched), plain({ ok: true, result: single }));
    assert.deepEqual(plain(calls.map((c) => (c.access as { role: string }).role)), [user.role, user.role]);
  }
  // Someone else's private report is as invisible to a batch as to run.
  await assert.rejects(as(rep).run({ reportId: "private" }), /Report not found/);
  assert.deepEqual(plain(await as(rep).batch([{ reportId: "private" }])), [{ ok: false, error: "Report not found" }]);
  assert.equal((await as(admin).batch([{ reportId: "private" }]))[0].ok, true);
  await assert.rejects(world()(null as unknown as typeof admin).batch([{ reportId: "shared" }]), /Not authenticated/);
});

test("money the groups hold in different currencies stays unadded when an owner's groups become their team's", () => {
  const { regroup } = loadConvex(["modules.ts"], {})["modules.ts"] as unknown as typeof import("../convex/modules.ts");
  const groups = [["ann", "EUR"], ["bo", "EUR"], ["bo", "USD"]].map((keys) => ({ keys, values: [100, 1] }));
  const res = { groups, subtotals: [{ keys: ["ann"], values: [null, 1] }], total: [null, 3], rows: 3, truncated: false, projectedThrough: {}, money: { currency: null, left: [], key: 1 } };
  const out = plain(regroup(res, [{ fn: "sum", field: "amount" }, { fn: "count" }], [0], () => "sales"));
  assert.deepEqual([out.groups, out.subtotals, out.money], [[{ keys: ["sales", "EUR"], values: [200, 2] }, { keys: ["sales", "USD"], values: [100, 1] }], [{ keys: ["sales"], values: [null, 3] }], res.money]);
});
