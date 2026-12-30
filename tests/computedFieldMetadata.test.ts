import assert from "node:assert/strict";
import test from "node:test";
import { accessOf, type ObjectRule } from "../convex/lib/access.ts";
import { loadConvex, memoryDb } from "./convexHandlers.ts";

const user = { _id: "u", orgId: "ws", role: "rep" };
const customFields = [
  { fieldId: "custom.fee", apiName: "custom.fee", label: "Fee", type: "formula", formula: "annualRevenue * 0.2", returns: "number" },
  { fieldId: "custom.total", apiName: "custom.total", label: "Total", type: "formula", formula: "", returns: "number", rollup: { object: "deal", via: "companyId", fn: "sum", field: "amount" } },
];
const spec = { filter: [{ field: "annualRevenue", op: "gt", value: 1 }, { field: "custom.fee", op: "gt", value: 1 }], sort: { field: "custom.total", dir: "desc" }, columns: ["name"], layout: "table" };
function fixture(rules: ObjectRule[]) {
  const access = accessOf({ userId: "u", role: "rep", rules });
  const modules = loadConvex(["objects.ts", "savedViews.ts", "audiences.ts", "researchAgents.ts", "reports.ts", "lib/modules/recordSources.ts"], {
    "lib.ts": (real) => ({ ...real, getCurrentUser: async () => user, requireUser: async () => user }),
    "permissions.ts": (real) => ({ ...real, accessFor: async () => access }),
  });
  const db = memoryDb({ objectDefs: [{ _id: "def", orgId: "ws", apiName: "account", registryVersion: 1, customFields }], savedViews: [{ _id: "v", orgId: "ws", object: "account", name: "Shared", shared: true, createdBy: "other", spec, updatedAt: 1 }] });
  return { modules, access, ctx: { db } };
}
const rules: ObjectRule[] = [{ object: "account", fields: [{ apiName: "annualRevenue", level: "hidden" }] }, { object: "deal", visibility: "own" }];

test("object metadata omits computed fields withheld by dependencies just like directly hidden fields", async () => {
  const { modules, ctx } = fixture(rules);
  const desc = await modules["objects.ts"].describe.handler(ctx, { object: "account" });
  assert.equal(desc.fields.some((f: { apiName: string }) => ["annualRevenue", "custom.fee", "custom.total"].includes(f.apiName)), false);
});

test("shared saved views omit directly and dependency-hidden clauses and report omissions", async () => {
  const { modules, ctx } = fixture(rules);
  const [view] = await modules["savedViews.ts"].list.handler(ctx, { object: "account" });
  assert.equal(view.spec.filter.length, 0);
  assert.equal(view.spec.sort, undefined);
  assert.equal(view.omittedClauses, 3);
});

test("unrestricted metadata and saved views keep computed fields and all clauses", async () => {
  const { modules, ctx } = fixture([]);
  const desc = await modules["objects.ts"].describe.handler(ctx, { object: "account" });
  assert.equal(desc.fields.filter((f: { apiName: string }) => f.apiName.startsWith("custom.")).length, 2);
  const [view] = await modules["savedViews.ts"].list.handler(ctx, { object: "account" });
  assert.equal(JSON.stringify(view.spec), JSON.stringify(spec));
  assert.equal(view.omittedClauses ?? 0, 0);
});

test("a role that can't read an object gets none of its saved lists, and can't save, change or run one", async () => {
  const mine = { _id: "mine", orgId: "ws", object: "contact", name: "Mine", shared: false, createdBy: "u", spec: { filter: [], columns: ["fullName"], layout: "table" }, updatedAt: 1 };
  for (const read of [false, true]) {
    const { modules, ctx } = fixture([{ object: "contact", read }]);
    const { list, create, update, remove } = modules["savedViews.ts"];
    await ctx.db.insert("savedViews", mine);
    const names = async (object: string) => (await list.handler(ctx, { object })).map((view: { name: string }) => view.name);
    assert.deepEqual([...await names("contact")], read ? ["Mine"] : []);
    assert.deepEqual([...await names("account")], ["Shared"], "another object's lists stay");
    const { resolveContactScope } = modules["researchAgents.ts"] as unknown as { resolveContactScope: (...args: unknown[]) => Promise<unknown> };
    const uses = [
      () => create.handler(ctx, { object: "contact", name: "New", shared: false, spec: mine.spec }),
      () => update.handler(ctx, { viewId: "mine", name: "Renamed" }),
      () => resolveContactScope(ctx, user, { kind: "view", viewId: "mine" }),
      () => remove.handler(ctx, { viewId: "mine" }),
    ];
    for (const use of uses) await (read ? use() : assert.rejects(use));
    assert.deepEqual(ctx.db.rows("savedViews").map((view) => view.name).sort(), read ? ["New", "Shared"] : ["Mine", "Shared"]);
  }
});

test("a role that can't read an object gets none of its reports or audiences, and can't save, change or run one", async () => {
  const report = (_id: string, object: string, patch = {}) => ({ _id, orgId: "ws", name: _id, shared: true, createdBy: "u", spec: { object, filter: [], groupBy: [], measures: [{ fn: "count" }], chart: "table" }, updatedAt: 1, ...patch });
  const adopted = { module: { moduleId: "@canon/reports", report: "deals" } };
  for (const read of [false, true]) {
    const { modules, ctx } = fixture([{ object: "contact", read }]);
    const [reports, audiences] = [modules["reports.ts"], modules["audiences.ts"]];
    for (const row of [report("people", "contact"), report("adopted", "canon.people", adopted), report("accounts", "account"), report("activities", "activity")]) await ctx.db.insert("reports", row);
    await ctx.db.insert("audiences", { _id: "aud", orgId: "ws", name: "Shared", filter: [], createdBy: "u", shared: true, createdAt: 1 });
    await ctx.db.insert("savedViews", { _id: "private", orgId: "ws", object: "contact", name: "Private", shared: false, createdBy: "other", spec: { filter: [], columns: [], layout: "table" }, updatedAt: 1 });
    const names = async (rows: Promise<Array<{ name: string }>>) => [...await rows].map((row) => row.name);
    assert.deepEqual(await names(reports.list.handler(ctx, {})), read ? ["accounts", "activities", "adopted", "people"] : ["accounts", "activities"]);
    assert.deepEqual(await names(audiences.list.handler(ctx, {})), read ? ["Shared"] : []);
    assert.equal((await reports.get.handler(ctx, { reportId: "people" })) !== null, read);
    assert.equal((await audiences.byId.handler(ctx, { audienceId: "aud" })) !== null, read);
    const actx = { ...ctx, scheduler: { runAfter: async () => {} } };
    const uses = [
      () => reports.create.handler(ctx, { name: "New", shared: false, spec: report("", "contact").spec }),
      () => reports.update.handler(ctx, { reportId: "accounts", spec: report("", "contact").spec }),
      () => reports.update.handler(ctx, { reportId: "people", name: "Renamed" }),
      () => reports.runContext.handler(ctx, { reportId: "people" }),
      () => audiences.create.handler(actx, { name: "New", filter: [] }),
      () => audiences.update.handler(actx, { audienceId: "aud", name: "Renamed" }),
    ];
    for (const use of uses) await (read ? use() : assert.rejects(use));
    await assert.rejects(() => audiences.create.handler(actx, { name: "Theirs", filter: [], viewId: "private" }), "someone else's private list");
  }
  // A report of all activities runs only for a role that reads all four kinds, and names the one it filters by.
  for (const denied of ["call", "activity"]) {
    const { modules, access, ctx } = fixture([{ object: denied, read: false }]);
    for (const object of ["activity", "note"]) await ctx.db.insert("reports", report(object, object));
    assert.deepEqual([...await modules["reports.ts"].list.handler(ctx, {})].map((row: { name: string }) => row.name), ["note"]);
    const { recordSourcePlan } = modules["lib/modules/recordSources.ts"] as unknown as typeof import("../convex/lib/modules/recordSources.ts");
    assert.ok("none" in await recordSourcePlan(ctx as unknown as import("../convex/_generated/server.ts").QueryCtx, "ws" as import("../convex/_generated/dataModel.ts").Id<"organizations">, access, "activity"));
  }
});

test("module record sources omit dependency-withheld measures", async () => {
  const { modules, access, ctx } = fixture(rules);
  const { recordSourcePlan } = modules["lib/modules/recordSources.ts"] as unknown as typeof import("../convex/lib/modules/recordSources.ts");
  const plan = await recordSourcePlan(ctx as unknown as import("../convex/_generated/server.ts").QueryCtx, "ws" as import("../convex/_generated/dataModel.ts").Id<"organizations">, access, "account");
  assert.ok("fields" in plan);
  assert.equal(plan.fields.some((f) => ["custom.fee", "custom.total"].includes(f.name)), false);
});

test("audience edits refuse dependency-withheld fields before saving", async () => {
  const { modules, ctx } = fixture(rules);
  for (const field of ["annualRevenue", "custom.fee", "custom.total"]) {
    await assert.rejects(() => modules["audiences.ts"].create.handler(ctx, { name: "People", filter: [], related: [{ path: "company", filter: [{ field, op: "gt", value: 1 }] }] }), /hidden/);
  }
  assert.equal(ctx.db.rows("audiences").length, 0);
});
