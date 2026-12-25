import assert from "node:assert/strict";
import test from "node:test";
import { loadConvex, memoryDb } from "./convexHandlers.ts";
import { watchRun } from "../convex/lib/research/watch.ts";

test("watchRun stops a run that only fails or never answers, and lets the rest go on", () => {
  assert.equal(watchRun({ done: 0, answered: 0, inferred: 0, errors: 5 }, "Timed out after 90s")?.rule, "failing");
  assert.equal(watchRun({ done: 1, answered: 0, inferred: 0, errors: 9 }), null, "one record got through");
  assert.equal(watchRun({ done: 20, answered: 0, inferred: 0, errors: 0 })?.rule, "no_answers");
  assert.equal(watchRun({ done: 20, answered: 0, inferred: 1, errors: 0 }), null, "an inferred answer counts");
  assert.equal(watchRun({ done: 19, answered: 0, inferred: 0, errors: 3 }), null);
});

test("a run's saves share one review batch, charge only the answers the gate took, and land nothing once it is stopped", async () => {
  const add = (n: object) => ({ done: 1, skipped: 0, answered: 0, unknown: 0, noEvidence: 0, errors: 0, pagesRead: 1, llmCalls: 1, ...n });
  const db = memoryDb({
    organizations: [{ _id: "org", creditUnit: "credits" }],
    agents: [{ _id: "agent", orgId: "org", ownerUserId: "user" }],
    researchAgents: [{ _id: "field", orgId: "org", slug: "product", entityType: "account", label: "Product", question: "What?" }],
    canonAutoAcceptRules: [{ _id: "rule", orgId: "org", sourceKind: "agent_run", attribute: "custom.product", entityType: "account", minConfidence: 0.7, enabled: true }],
    canonEntities: [1, 2, 3, 4].map((n) => ({ _id: `e${n}`, orgId: "org", entityType: "account", projectionTable: "recordAccounts", projectionId: `r${n}` })),
    researchRuns: [{ _id: "run", orgId: "org", agentId: "field", status: "running", onCredits: true, capMicro: 100_000_000, spentMicro: 0, planned: 9, ...add({ done: 0, pagesRead: 0, llmCalls: 0 }), createdBy: "user" }],
  });
  const files = loadConvex(["researchAgents.ts", "canonGate.ts"], {
    "agents.ts": (real) => ({ ...real, ensureFieldAgent: async () => "agent", actingAgent: async () => ({ ok: true, agent: { _id: "agent", orgId: "org", name: "Product", ownerUserId: "user" } }) }),
    "permissions.ts": (real) => ({ ...real, principalAccess: async () => [{ role: "admin" }], entitySight: async () => null, sightAdmits: () => true }),
    "lib/access.ts": (real) => ({ ...real, mayWriteField: () => true }),
    "canon.ts": (real) => ({ ...real, flushPartyMirror: async () => {}, normalizeProposal: async (_c: unknown, _o: unknown, _e: unknown, _a: unknown, value: unknown) => (value === "bad" ? { ok: false } : { ok: true, value }) }),
    "onboarding.ts": (real) => ({ ...real, markAccountResearch: async () => {} }),
  });
  const checks: Array<{ patchPlanId: string; factIds: string[] }> = [];
  const ctx = {
    db: { ...db, get: async (id: string) => structuredClone(await db.get(id)) },
    scheduler: { runAfter: async (_ms: number, _ref: unknown, args: (typeof checks)[number]) => { checks.push(args); } },
    runMutation: (ref: unknown, args: unknown) => files["researchAgents.ts"][String(ref).split(".")[2]].handler(ctx, args),
  };
  const land = (n: number, value: string, more: object = {}) => files["researchAgents.ts"].landRecords.handler(ctx, {
    runId: "run", pages: [{ url: `https://r${n}.test/`, text: "We sell widgets" }], add: add({ answered: 1 }), chargeRef: "page",
    records: [{
      fact: { entityType: "account", entityId: `e${n}`, attribute: "custom.product", value, evidence: "We sell widgets", confidence: 0.9 },
      trace: { recordId: `r${n}`, label: `r${n}`, status: "answered", value, steps: [], ms: 1, calls: 1, model: "m", promptVersion: "p" },
    }], ...more,
  });

  const { batch } = await land(1, "widgets");
  await files["canonGate.ts"].applyVerification.handler(ctx, { patchPlanId: batch, scores: checks[0].factIds.map((factId) => ({ factId, score: 0.9 })) });
  assert.equal(db.rows("patchPlans")[0].status, "applied");
  assert.equal((await land(2, "bad", { into: batch })).batch, batch);
  assert.equal(db.rows("patchPlans")[0].status, "applied", "a refused answer leaves a closed batch closed");
  assert.deepEqual({ ...await land(3, "gears", { into: batch, place: "10" }) }, { state: "running", batch });
  const [plan] = db.rows("patchPlans");
  assert.deepEqual([db.rows("patchPlans").length, plan.status, plan.totalOperationCount, plan.storedOperationCount], [1, "pending_approval", 3, 2]);
  assert.equal(checks[1].factIds.length, 1, "an answer already checked is not checked again");
  assert.deepEqual(db.rows("researchTraces").map((t) => t.status), ["answered", "rejected", "answered"]);
  const run = () => db.rows("researchRuns")[0];
  assert.deepEqual([run().spentMicro, run().cursor, run().done], [2_000_000, "10", 3]);
  assert.deepEqual(db.rows("creditLedger").map((r) => [r.ref, r.amountMicro]), [["page", -2_000_000]], "one charge for the page");

  await db.patch("run", { status: "cancelled" });
  const rows = () => JSON.stringify(["facts", "researchPages", "researchTraces", "creditLedger", "patchOperations"].map((table) => db.rows(table)));
  const before = rows();
  assert.deepEqual({ ...await land(4, "late", { into: batch }) }, { state: "stopped" });
  assert.equal(rows(), before);
});
