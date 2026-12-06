import { createMemoryRecordStore, createFakeRecordClient } from "../convex/lib/recordClient.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { loadConvex, memoryDb } from "./convexHandlers.ts";
import { parseModuleManifest, type ModuleManifest } from "../modules/kernel/manifest.ts";
import { calls } from "../modules/examples/account-thesis/server.ts";
import type { CallContext, ReadValue } from "../modules/kernel/calls.ts";

const manifest = JSON.parse(readFileSync("modules/examples/account-thesis/module.json", "utf8")) as ModuleManifest;

async function desk(adRefuses = false) {
  const store = createMemoryRecordStore();
  await store.putAccounts("org", [{ id: "acc_1", name: "Acme", domain: "acme.test", status: "new", fit: 35, source: "test", segmentIds: [], updatedAt: 1, version: 1 }]);
  const client = createFakeRecordClient({ store });
  const user = { _id: "member", orgId: "org", role: "rep", name: "Rep", isActive: true };
  const db = memoryDb({
    organizations: [{ _id: "org", defaultCurrency: "USD" }], users: [user, { ...user, _id: "other" }],
    modulePackages: [{ _id: "pkg", orgId: "org", moduleId: manifest.id, slug: "account-thesis", version: manifest.version, manifest: JSON.stringify(manifest), manifestHash: manifest.version, status: "installed", epoch: 1, bundleHash: "fixture", bundleStorageId: "bundle" }],
    recipeEnablements: [{ _id: "on", orgId: "org", point: "module", recipeId: manifest.id, contributionKey: "nav", enabled: true }],
  });
  let agent: string | null = null;
  const queued: Array<{ ref: unknown; args: Record<string, unknown> }> = [];
  const f = loadConvex(["modules.ts", "moduleWebActions.ts", "moduleAi.ts", "moduleSocialActions.ts", "records.ts", "permissions.ts"], {
    "lib/ads/library.ts": (real) => adRefuses ? { ...real, readAdLibrary: async () => { throw new Error("fixture provider refusal"); } } : real,
    "records.ts": (real) => ({ ...real, clientFor: () => client, callerClient: () => client }),
    "lib.ts": (real) => ({ ...real, getCurrentUser: async () => user, agentClientOf: async () => agent }),
    "lib/recipeRuntime.ts": (real) => ({ ...real, runModuleCall: async (_ctx: unknown, _bundle: unknown, input: { call: string; ctx: CallContext; reads: Record<string, ReadValue> }) => ({ ok: true, value: await calls[input.call](input.ctx, input.reads) }) }),
  }, { fetch: async () => { throw new Error("Network forbidden"); } });
  const dispatch = async (ref: unknown, args: Record<string, unknown>): Promise<any> => {
    const [, file, name] = String(ref).split(".");
    return f[`${file}.ts`][name].handler(ctx, args);
  };
  const ctx = { db, scheduler: { runAfter: async (_delay: number, ref: unknown, args: Record<string, unknown>) => { queued.push({ ref, args }); return "queued"; } }, auth: { getUserIdentity: async () => null }, runQuery: dispatch, runMutation: dispatch, runAction: dispatch };
  const call = (name: string, args: Record<string, unknown>) => f["modules.ts"].call.handler(ctx, { module: manifest.id, call: name, args });
  const view = (name: string, args: Record<string, unknown> = {}) => f["modules.ts"].view.handler(ctx, { module: manifest.id, view: name, args });
  const drain = async () => { for (let n = 0; queued.length; n++) { assert.ok(n < 20); const next = queued.shift()!; await dispatch(next.ref, next.args); } };
  return { db, store, user, call, view, drain, ctx, f, asAgent: (value: string | null) => { agent = value; } };
}

test("queued account research applies its evidence gate before publishing and keeps grading human-only", async (t) => {
  const previous = process.env.MODULE_AI_MODEL;
  process.env.MODULE_AI_MODEL = "fake";
  t.after(() => { if (previous === undefined) delete process.env.MODULE_AI_MODEL; else process.env.MODULE_AI_MODEL = previous; });
  const h = await desk();
  await h.call("writeThesis", { companyId: "acc_1", offer: "Lumen: creative analytics" });
  await assert.rejects(h.call("writeThesis", { companyId: "acc_1", offer: "Lumen: creative analytics" }));
  await h.drain();
  const run = await h.view("runs.one", { key: "acc_1" });
  assert.equal(run.data.state, "ready", run.data.error);
  const thesis = await h.view("theses.one", { key: "acc_1" });
  assert.equal(thesis.data.status, "untested");
  assert.ok(thesis.data.evidence.some((e: { verified: boolean }) => e.verified));
  assert.equal(thesis.data.adResearch.pages[0].totalActive, 112);
  assert.ok(thesis.data.evidence.some((e: { sourceKind: string; verified: boolean }) => e.sourceKind === "ad_library" && e.verified));
  h.asAgent("claude");
  await assert.rejects(h.call("grade", { companyId: "acc_1", status: "confirmed", note: "An agent cannot grade." }));
  h.asAgent(null);
  await h.call("grade", { companyId: "acc_1", status: "confirmed", note: "Buyer confirmed purchasing is the blocker." });
  await h.call("writeThesis", { companyId: "acc_1", offer: "Lumen: creative analytics" });
  await h.drain();
  assert.equal((await h.view("theses.one", { key: "acc_1" })).data.version, 2);
  const archived = h.db.rows("moduleDocs").find((d) => d.collection === "history");
  assert.ok(archived);
  await h.store.putAccounts("org", [{ id: "acc_1", name: "Acme", domain: "unreadable.test", status: "new", fit: 35, source: "test", segmentIds: [], updatedAt: 2, version: 2 }]);
  await h.call("writeThesis", { companyId: "acc_1", offer: "Lumen: creative analytics" });
  await h.drain();
  assert.equal((await h.view("runs.one", { key: "acc_1" })).data.state, "failed");
  assert.equal((await h.view("theses.one", { key: "acc_1" })).data.version, 2);
  assert.ok(h.db.rows("researchFailures").length);
  h.user._id = "other";
  assert.equal(await h.view("theses.one", { key: "acc_1" }), null);
  await assert.rejects(h.call("grade", { companyId: "acc_1", status: "disproved", note: "Other member" }));
});


test("a refused ad source leaves a reason and web evidence still publishes a thesis", async (t) => {
  const previous = process.env.MODULE_AI_MODEL;
  process.env.MODULE_AI_MODEL = "fake";
  t.after(() => { if (previous === undefined) delete process.env.MODULE_AI_MODEL; else process.env.MODULE_AI_MODEL = previous; });
  const h = await desk(true);
  await h.call("writeThesis", { companyId: "acc_1", offer: "Lumen: creative analytics" });
  await h.drain();
  assert.equal((await h.view("runs.one", { key: "acc_1" })).data.state, "ready");
  const thesis = await h.view("theses.one", { key: "acc_1" });
  assert.equal(thesis.data.adResearch.skipped, "provider failed");
  assert.equal(thesis.data.adResearch.pages.length, 0);
  assert.ok(thesis.data.evidence.some((e: { verified: boolean }) => e.verified));
});

test("workspace method proposals require a strategy editor and human approval before research", async (t) => {
  const previous = process.env.MODULE_AI_MODEL;
  process.env.MODULE_AI_MODEL = "fake";
  t.after(() => { if (previous === undefined) delete process.env.MODULE_AI_MODEL; else process.env.MODULE_AI_MODEL = previous; });
  const h = await desk();
  await assert.rejects(h.call("beginProposal", {}));
  Object.assign(h.user, { role: "admin" });
  await h.db.patch("member", { role: "admin" });
  await h.call("beginProposal", {});
  await h.drain();
  const methods = await h.view("methods.all") as any[];
  const proposals = methods.filter(m => m.data.status === "proposed");
  assert.equal(proposals.length, 2, JSON.stringify(h.db.rows("moduleDocs").filter(d => d.collection === "proposals")));
  await h.call("editMethod", { key: "own-job-posts", params: "reliability" });
  await h.call("writeThesis", { companyId: "acc_1", offer: "Lumen: incident alerting" });
  await h.drain();
  const jobRun = await h.view("runs.one", { key: "acc_1" });
  assert.equal(jobRun.data.jobQuery, "acme.test");
  assert.equal(jobRun.data.jobs.length, 0);
  const first = await h.view("theses.one", { key: "acc_1" });
  assert.ok(first.data.researchPlan.every((m: {key: string}) => !proposals.some(p => p.key === m.key)));
  h.asAgent("claude");
  await assert.rejects(h.call("approveMethod", { key: proposals[0].key }));
  h.asAgent(null);
  await h.call("approveMethod", { key: proposals[0].key });
  for (const builtin of methods.filter(m => m.data.origin === "builtin")) await h.call("retireMethod", { key: builtin.key });
  await h.call("writeThesis", { companyId: "acc_1", offer: "Lumen: incident alerting" });
  await h.drain();
  const thesis = await h.view("theses.one", { key: "acc_1" });
  assert.equal(thesis.data.version, 2);
  assert.deepEqual(thesis.data.methods, [proposals[0].key]);
  assert.ok(thesis.data.researchPlan[0].params[0].includes("Acme incident review"));
  assert.equal(thesis.data.adResearch.pages.length, 0);
});
