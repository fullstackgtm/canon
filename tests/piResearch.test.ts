import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { piContextStamp, piSpecJson } from "../convex/lib/research/piProtocol.ts";
import { loadConvex, memoryDb } from "./convexHandlers.ts";

test("Pi retries share a provider response, recover a failed owner and respect successor leases", async (t) => {
  const spec = { kind: "qa", label: "Product", question: "What does Acme sell?", answerType: "text" } as const;
  const account = { name: "Acme", domain: "acme.example" };
  const loaded = { spec, run: { orgId: "org", runtime: "pi", status: "running" }, agent: { updatedAt: 1 }, principals: [{}], standing: { status: "active" } };
  const createdAt = Date.now();
  const db = memoryDb({ piResearchSteps: [{ _id: "step", index: 0, runId: "run", createdAt,
    record: { recordId: "account", subjectJson: JSON.stringify(account), specJson: piSpecJson(spec) } }] });
  const page = { url: "https://acme.example/", text: "Forecasting", links: [] };
  let visible = true;
  let dispatches = 0;
  let started = Promise.withResolvers<void>();
  let waiting = Promise.withResolvers<void>();
  let reply = Promise.withResolvers<typeof page>();
  // loadConvex transpiles to CommonJS, while pi-ai only publishes its import condition.
  const hooks = registerHooks({
    resolve(id, context, next) {
      return id.startsWith("@earendil-works/pi-ai/") ? next(id, { ...context, conditions: ["node", "import"] }) : next(id);
    },
  });
  t.after(() => hooks.deregister());
  const modules = loadConvex(["piResearch.ts", "piResearchActions.ts"], {
    "researchAgents.ts": (real) => ({ ...real, loadResearchRun: async () => loaded }),
    "lib/research/piEnablement.ts": (real) => ({ ...real, piResearchEnabled: () => true }),
    "records.ts": (real) => ({ ...real, principalClient: () => ({ get: async () => visible ? { account } : null }) }),
    "researchAgentActions.ts": (real) => ({ ...real, fetchPage: async (_url: string, signal: AbortSignal) => {
      assert.ok(signal instanceof AbortSignal);
      dispatches++;
      started.resolve();
      return reply.promise;
    } }),
  });
  const functions = modules["piResearch.ts"];
  const invoke = async (ref: unknown, args: object) => {
    const result = await functions[String(ref).split(".").pop()!].handler({ db }, args);
    if (result?.state === "in_flight") waiting.resolve();
    return result;
  };
  const ctx = { runQuery: invoke, runMutation: invoke };
  const args = { runId: "run", stepId: "step", operation: "read", request: JSON.stringify({ url: page.url }) };
  for (const fail of [false, true]) {
    started = Promise.withResolvers<void>();
    waiting = Promise.withResolvers<void>();
    reply = Promise.withResolvers<typeof page>();
    const call = () => modules["piResearchActions.ts"].effect.handler(ctx, { ...args, key: fail ? "read:2" : "read:1" });
    const first = call();
    await started.promise;
    const retry = call();
    await waiting.promise;
    if (fail) {
      reply.reject(new Error("provider unavailable"));
      await assert.rejects(first, /provider unavailable/);
      reply = Promise.withResolvers<typeof page>();
    }
    reply.resolve(page);
    if (!fail) assert.deepEqual(JSON.parse(await first), page);
    assert.deepEqual(JSON.parse(await retry), page);
    assert.equal(dispatches, fail ? 3 : 1);
  }
  await t.test("a waiter loses access when the account disappears after the owner saves", async () => {
    started = Promise.withResolvers<void>();
    waiting = Promise.withResolvers<void>();
    reply = Promise.withResolvers<typeof page>();
    const call = () => modules["piResearchActions.ts"].effect.handler(ctx, { ...args, key: "read:5" });
    const owner = call();
    await started.promise;
    const waiter = call();
    await waiting.promise;
    reply.resolve(page);
    assert.deepEqual(JSON.parse(await owner), page);
    visible = false;
    await assert.rejects(waiter, /Pi record access or subject changed/);
  });
  const legacy = { ...args, key: "read:3", stamp: piContextStamp(loaded) };
  const row = await invoke("effect", legacy);
  assert.equal((await invoke("claimEffect", { ...legacy, owner: "old" })).state, "claimed");
  await invoke("releaseEffect", { ...legacy, owner: "old" });
  await invoke("claimEffect", { ...legacy, owner: "new" });
  await invoke("releaseEffect", { ...legacy, owner: "old" });
  assert.equal((await db.get(row._id))?.owner, "new");
  assert.equal((await db.get(row._id))?.leaseUntil, createdAt + 90_000);
  await invoke("effect", { ...legacy, response: "first" });
  assert.equal((await invoke("effect", { ...legacy, response: "late" })).response, "first");
  assert.equal((await db.get(row._id))?.owner, undefined);
  const expired = { ...legacy, key: "read:4" };
  await invoke("effect", expired);
  await db.patch("step", { createdAt: Date.now() - 91_000 });
  await assert.rejects(invoke("claimEffect", { ...expired, owner: "late" }), /deadline/);
});
