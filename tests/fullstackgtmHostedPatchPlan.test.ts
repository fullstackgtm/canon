import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { POST } from "../src/app/api/cli/patch-plan/route.ts";
import { startConvexStub } from "./fixtures/convexStub.ts";
import { loadConvex, memoryDb } from "./convexHandlers.ts";
import { apply, plansCommand } from "../engine/src/cli/plans.ts";
import { storeCredential } from "../engine/src/credentials.ts";
import { applyStoredPlan, reconcileHostedPatchPlan, claimHostedPlanApply, hostedPlanDigest, readHostedPatchPlan, releaseHostedPlanApply, reportHostedPlanLifecycle, uploadHostedPatchPlan } from "../engine/src/hostedPatchPlan.ts";
import { createFilePlanStore, type StoredPlan } from "../engine/src/planStore.ts";

const stored: StoredPlan = {
  plan: {
    id: "patch_plan_acq_test", title: "Acquire leads", createdAt: "2026-07-10T00:00:00.000Z",
    status: "needs_approval", dryRun: true, summary: "one lead", findings: [{ id: "private", title: "omit", summary: "PII", recommendation: "omit", severity: "info", objectType: "contact", objectId: "c1", ruleId: "r", freshness: { state: "unknown", checkedAt: "2026-07-10" } }],
    evidence: [{ id: "secret-evidence", sourceSystem: "web", sourceObjectType: "contact", sourceObjectId: "x", observedAt: "2026-07-10", text: "omit me", freshness: { state: "unknown", checkedAt: "2026-07-10" } }],
    operations: [{ id: "op_1", objectType: "contact", objectId: "create:x", operation: "create_record", beforeValue: null, afterValue: { properties: { firstname: "Ada" }, matchKey: "email", matchValue: "ada@example.test", source: "linkedin" }, reason: "new", riskLevel: "medium", approvalRequired: true }],
  },
  status: "needs_approval", approvedOperationIds: [], valueOverrides: {}, revision: 1, runs: [],
  createdAt: "2026-07-10T00:00:00.000Z", updatedAt: "2026-07-10T00:00:00.000Z",
  approvalDigests: { op_1: "must-never-upload" },
  applyAttempts: [{ id: "attempt", claimedAt: "now", provider: "hubspot", source: "cli", status: "uncertain", note: "must-never-upload" }],
};

function isolated(run: (requests: Request[]) => Promise<void>) {
  return async () => {
    const previous = process.env.FSGTM_HOME;
    const home = mkdtempSync(join(tmpdir(), "fsgtm-plan-sync-"));
    process.env.FSGTM_HOME = home;
    const requests: Request[] = [];
    try { await run(requests); } finally {
      if (previous === undefined) delete process.env.FSGTM_HOME; else process.env.FSGTM_HOME = previous;
      rmSync(home, { recursive: true, force: true });
    }
  };
}

test("hosted plan sync is inert unless paired", isolated(async () => {
  assert.deepEqual(await uploadHostedPatchPlan(stored), { status: "unpaired" });
  assert.deepEqual(await readHostedPatchPlan(stored.plan.id), { status: "unpaired" });
}));

test("plan upload is bounded to review data, omits local security state, and returns an exact deep link", isolated(async (requests) => {
  storeCredential("broker", { kind: "broker", accessToken: "pair-secret", baseUrl: "https://app.example.test", createdAt: "now", updatedAt: "now" });
  const result = await uploadHostedPatchPlan(stored, { fetchImpl: async (input, init) => {
    requests.push(new Request(input, init));
    return Response.json({ patchPlanId: "hosted_123", status: "pending_approval", created: true });
  } });
  assert.equal(result.status, "saved");
  if (result.status === "saved") assert.equal(result.state.url, "https://app.example.test/dashboard/patch-plans?plan=hosted_123");
  const body = await requests[0]!.json() as Record<string, any>;
  assert.equal(requests[0]!.headers.get("authorization"), "Bearer pair-secret");
  assert.equal(body.documentSha256, hostedPlanDigest(stored.plan));
  assert.equal(body.document.findings, undefined);
  assert.equal(body.document.evidence, undefined);
  assert.equal(body.approvalDigests, undefined);
  assert.equal(body.applyAttempts, undefined);
  assert.equal(body.operations[0].afterValue.properties.firstname, "Ada");
}));

test("hosted decision reads and lifecycle reports retain immutable identity", isolated(async (requests) => {
  storeCredential("broker", { kind: "broker", accessToken: "pair-secret", baseUrl: "https://app.example.test", createdAt: "now", updatedAt: "now" });
  const fetchImpl: typeof fetch = async (input, init) => {
    const request = new Request(input, init); requests.push(request);
    if (request.method === "GET") return Response.json({ patchPlanId: "hosted_123", externalPlanId: stored.plan.id, documentSha256: hostedPlanDigest(stored.plan), status: "approved", approvedOperationIds: ["op_1"], valueOverrides: {}, updatedAt: 1 });
    return Response.json({ patchPlanId: "hosted_123", status: "approved" });
  };
  const read = await readHostedPatchPlan(stored.plan.id, { fetchImpl });
  assert.equal(read.status, "found");
  const approved = { ...stored, status: "approved" as const, approvedOperationIds: ["op_1"] };
  assert.equal((await reportHostedPlanLifecycle(approved, { fetchImpl })).status, "saved");
  assert.deepEqual(await requests[1]!.json(), { action: "lifecycle", externalPlanId: stored.plan.id, documentSha256: hostedPlanDigest(stored.plan), status: "approved", approvedOperationIds: ["op_1"], observedRevocationVersion: 0, valueOverrides: {} });
}));

test("applied lifecycle sends receipts for the exact approved subset, not locally audited exclusions", isolated(async (requests) => {
  storeCredential("broker", { kind: "broker", accessToken: "pair-secret", baseUrl: "https://app.example.test", createdAt: "now", updatedAt: "now" });
  const excluded = { ...stored.plan.operations[0]!, id: "op_excluded", objectId: "create:y" };
  const plan = { ...stored.plan, operations: [...stored.plan.operations, excluded] };
  const applied: StoredPlan = {
    ...stored, plan, status: "applied", approvedOperationIds: ["op_1"],
    runs: [{
      planId: plan.id, provider: "hubspot", startedAt: "2026-07-10T00:00:00.000Z",
      finishedAt: "2026-07-10T00:00:01.000Z", status: "applied",
      results: [
        { operationId: "op_1", status: "applied" },
        { operationId: "op_excluded", status: "skipped", detail: "Operation was not approved." },
      ],
    }],
  };
  const result = await reportHostedPlanLifecycle(applied, {
    claimId: "cli:claim-1",
    fetchImpl: async (input, init) => {
      requests.push(new Request(input, init));
      return Response.json({ patchPlanId: "hosted_123", status: "applied" });
    },
  });
  assert.equal(result.status, "saved");
  const body = await requests[0]!.json() as Record<string, any>;
  assert.deepEqual(body.approvedOperationIds, ["op_1"]);
  assert.deepEqual(body.operationReceipts.map((receipt: any) => receipt.packageOpId), ["op_1"]);
  assert.equal(body.runRecord.results.length, 2, "the complete local audit trail remains available in the run record");
}));

test("immutable content conflicts and insecure broker URLs fail closed", isolated(async () => {
  storeCredential("broker", { kind: "broker", accessToken: "pair-secret", baseUrl: "http://app.example.test", createdAt: "now", updatedAt: "now" });
  assert.deepEqual(await uploadHostedPatchPlan(stored), { status: "unpaired" });
  storeCredential("broker", { kind: "broker", accessToken: "pair-secret", baseUrl: "https://app.example.test", createdAt: "now", updatedAt: "now" });
  assert.deepEqual(await uploadHostedPatchPlan(stored, { fetchImpl: async () => Response.json({}, { status: 409 }) }), { status: "conflict", reason: "hosted plan conflict" });
}));

test("shared apply claims and preflight releases retain immutable identity", isolated(async (requests) => {
  storeCredential("broker", { kind: "broker", accessToken: "pair-secret", baseUrl: "https://app.example.test", createdAt: "now", updatedAt: "now" });
  const claim = { status: "claimed", claimId: "cli:claim-1", expiresAt: Date.now() + 60000, documentSha256: hostedPlanDigest(stored.plan), approvedOperationIds: ["op_1"], valueOverrides: {} };
  const fetchImpl: typeof fetch = async (input, init) => {
    const request = new Request(input, init); requests.push(request);
    const body = await request.clone().json() as Record<string, unknown>;
    return body.action === "claim"
      ? Response.json({ ...claim, alreadyApplied: false })
      : Response.json({ released: true });
  };
  assert.deepEqual(await claimHostedPlanApply(stored, { fetchImpl }), claim);
  assert.deepEqual(
    await releaseHostedPlanApply(stored, "cli:claim-1", "Preflight integrity check failed before provider I/O.", { fetchImpl }),
    { status: "released" },
  );
  const claimBody = await requests[0]!.json() as Record<string, unknown>;
  const releaseBody = await requests[1]!.json() as Record<string, unknown>;
  assert.equal(claimBody.documentSha256, hostedPlanDigest(stored.plan));
  assert.equal(releaseBody.documentSha256, hostedPlanDigest(stored.plan));
  assert.equal(releaseBody.claimId, "cli:claim-1");
  assert.equal(requests[1]!.headers.get("authorization"), "Bearer pair-secret");
}));

test("paired execution refuses ambiguous or edited claims and settles provider failures without releasing", isolated(async () => {
  storeCredential("broker", { kind: "broker", accessToken: "pair", baseUrl: "https://app.example.test", createdAt: "now", updatedAt: "now" });
  const store = createFilePlanStore();
  const { plan } = stored;
  await store.save(plan);
  await store.approveOperations(plan.id, ["op_1"]);
  const state = { patchPlanId: "p", externalPlanId: plan.id, documentSha256: hostedPlanDigest(plan), status: "approved", approvedOperationIds: ["op_1"], valueOverrides: {} };
  const claim = { ...state, status: "claimed", alreadyApplied: false, claimId: "c", expiresAt: Date.now() + 60000 };
  let writes = 0;
  const actions: string[] = [];
  const execute = async (response: Response) => applyStoredPlan(store, (await store.get(plan.id))!, { provider: "mock", source: "mcp" }, {
    provider: "mock", fetchSnapshot: async () => { throw Error(); },
    applyOperation: async op => { writes++; return { operationId: op.id, status: "failed" }; },
  }, undefined, { fetchImpl: async (_, init) => {
    if (!init?.body) return Response.json(state);
    const body = JSON.parse(String(init.body));
    actions.push(body.action);
    if (body.action === "claim") return response;
    if (body.action === "release_claim") return Response.json({ released: true });
    actions.push(body.status, body.claimId, body.operationReceipts[0].status);
    return Response.json({ patchPlanId: "p", status: body.status });
  } });
  for (const response of [new Response(null, { status: 409 }), new Response(null, { status: 503 }), Response.json({ status: "claimed", claimId: "c" }),
    Response.json({ ...claim, approvedOperationIds: [] }), Response.json({ ...claim, valueOverrides: { op_1: "edited" } })]) {
    await assert.rejects(execute(response));
  }
  assert.equal(writes, 0);
  assert.deepEqual(actions.splice(0), ["claim", "claim", "claim", "release_claim", "claim", "release_claim", "claim", "release_claim"]);
  await execute(Response.json(claim));
  assert.equal(writes, 1);
  assert.deepEqual(actions, ["claim", "lifecycle", "failed", "c", "failed"]);
  await assert.rejects(store.claimApply(plan.id));
}));

test("revocation ordering survives preflight aborts and client clock skew", isolated(async () => {
  storeCredential("broker", { kind: "broker", accessToken: "pair", baseUrl: "https://app.example.test", createdAt: "now", updatedAt: "now" });
  const store = createFilePlanStore();
  for (const skew of [-60000, 0, 60000]) {
    const plan = { ...stored.plan, id: `clock_${skew}` };
    await store.save(plan);
    const approved = await store.approveOperations(plan.id, ["op_1"], { op_1: "Ada" });
    const revokedAt = Date.parse(approved.updatedAt) - skew;
    const sent: unknown[] = [];
    const sync = async (revocationVersion: number) => reconcileHostedPatchPlan(store, (await store.get(plan.id))!, { fetchImpl: async (_, init) => {
      if (init?.body) {
        const body = JSON.parse(String(init.body));
        sent.push([body.observedRevocationVersion, body.valueOverrides.op_1]);
      }
      return Response.json({ patchPlanId: "p", externalPlanId: plan.id, documentSha256: hostedPlanDigest(plan), status: "pending_approval", revokedAt, revocationVersion });
    } });
    await sync(0);
    const { claimId } = await store.claimApply(plan.id);
    assert.equal((await sync(1)).status, "conflict");
    await store.abortApplyPreflight(plan.id, claimId, "No writes.");
    await sync(1);
    assert.equal((await store.get(plan.id))?.status, "needs_approval");
    await store.approveOperations(plan.id, ["op_1"], { op_1: "Grace" });
    await sync(1);
    assert.equal((await store.get(plan.id))?.status, "approved");
    assert.deepEqual(sent, [[0, "Ada"], [1, "Grace"]]);
  }
}));

test("apply stops when a conflicting incremental approval would restore the older hosted value", isolated(async () => {
  storeCredential("broker", { kind: "broker", accessToken: "pair", baseUrl: "https://app.example.test", createdAt: "now", updatedAt: "now" });
  const store = createFilePlanStore();
  const { plan } = stored;
  await store.save(plan);
  await store.approveOperations(plan.id, ["op_1"], { op_1: "old" });
  const original = globalThis.fetch;
  const actions: string[] = [];
  globalThis.fetch = async (_, init) => {
    actions.push(init?.body ? JSON.parse(String(init.body)).action : "read");
    return init?.body ? Response.json({ code: "CLI_PLAN_DECISION_CONFLICT" }, { status: 409 }) :
      Response.json({ patchPlanId: "p", externalPlanId: plan.id, documentSha256: hostedPlanDigest(plan),
        status: "approved", approvedOperationIds: ["op_1"] });
  };
  try {
    await assert.rejects(plansCommand(["approve", plan.id, "--operations", "op_1", "--value", "op_1=new"]), /conflicts with hosted/);
    assert.equal((await store.get(plan.id))?.valueOverrides.op_1, "new");
    const before = await store.get(plan.id);
    for (let attempt = 0; attempt < 2; attempt++) {
      await assert.rejects(apply(["--plan-id", plan.id, "--provider", "hubspot"]), /Hosted approval differs.*plans sync/);
      assert.deepEqual(await store.get(plan.id), before);
    }
    assert.deepEqual(actions, ["lifecycle", "read", "read"]);
    await plansCommand(["sync"]);
    assert.deepEqual((await store.get(plan.id))?.valueOverrides, {});
  } finally { globalThis.fetch = original; }
}));

test("mixed applied and conflict receipts settle as failed even when the connector reports applied", isolated(async () => {
  storeCredential("broker", { kind: "broker", accessToken: "pair", baseUrl: "https://app.example.test", createdAt: "now", updatedAt: "now" });
  const store = createFilePlanStore();
  const plan = { ...stored.plan, operations: [...stored.plan.operations, { ...stored.plan.operations[0], id: "op_2" }] };
  await store.save(plan);
  await store.approveOperations(plan.id, ["op_1", "op_2"], { op_1: "a", op_2: "b" });
  assert.equal((await store.reconcileReplica(plan.id, {
    status: "approved", approvedOperationIds: ["op_2", "op_1"], valueOverrides: { op_2: "b", op_1: "a" },
  })).changed, false);
  const { claimId } = await store.claimApply(plan.id);
  await store.recordHostedClaim(plan.id, claimId, "hosted");
  const recorded = await store.recordRun(plan.id, {
    planId: plan.id, provider: "mock", status: "applied", startedAt: plan.createdAt, finishedAt: plan.createdAt,
    results: [{ operationId: "op_1", status: "applied" }, { operationId: "op_2", status: "conflict" }],
  }, claimId);
  assert.equal(recorded.status, "rejected");
  for (const status of [500, 409, 401, 403]) {
    const sent: string[] = [];
    const report = await reportHostedPlanLifecycle(recorded, { claimId: "hosted", fetchImpl: async (_, init) => {
      sent.push(String(init?.body));
      return sent.length === 1 ? new Response(null, { status }) : Response.json({ patchPlanId: "p", status: "failed" });
    } });
    const [full, compact] = sent.map(body => JSON.parse(body));
    assert.deepEqual([full.claimId, full.status, ...full.operationReceipts.map((r: { status: string }) => r.status)],
      ["hosted", "failed", "applied", "conflict"]);
    if (status === 500) {
      assert.equal(report.status, "saved");
      assert.equal(sent.length, 2);
      const { operationReceipts, runRecord, ...base } = full;
      const { results, ...summary } = runRecord;
      assert.equal(results.length, operationReceipts.length);
      assert.deepEqual(compact, { ...base, receiptStatuses: ["applied", "conflict"], runRecord: { ...summary, truncated: true } });
    } else {
      assert.equal(sent.length, 1);
      assert.equal(report.status, status === 409 ? "conflict" : "unavailable");
    }
  }
}));

test("all stored-plan execution surfaces use the shared claim and settlement boundary", () => {
  for (const file of ["cli/plans.ts", "cli/fix.ts", "mcp.ts"]) {
    const source = readFileSync(new URL(`../engine/src/${file}`, import.meta.url), "utf8");
    assert.match(source, /await applyStoredPlan\(/, file);
    assert.doesNotMatch(source, /\.(claimApply|recordRun)\(/, file);
  }
});

test("terminal replicas with omitted overrides clear local values", isolated(async () => {
  const store = createFilePlanStore();
  for (const status of ["applied", "failed"] as const) {
    const plan = { ...stored.plan, id: status };
    await store.save(plan);
    await store.approveOperations(plan.id, ["op_1"], { op_1: "local" });
    const result = await store.reconcileReplica(plan.id, {
      status, approvedOperationIds: ["op_1"],
      run: { planId: plan.id, provider: "mock", startedAt: plan.createdAt, finishedAt: plan.createdAt, status, results: [{ operationId: "op_1", status }] },
    });
    assert.deepEqual(result.stored.valueOverrides, {});
  }
}));

test("large, deep and Convex-incompatible receipts survive route validation and settle the claim without shrinking local history", isolated(async () => {
  const previous = process.env.NEXT_PUBLIC_CONVEX_URL;
  const stub = await startConvexStub(() => ({ value: { patchPlanId: "p", status: "failed" } }));
  process.env.NEXT_PUBLIC_CONVEX_URL = stub.url;
  try {
    storeCredential("broker", { kind: "broker", accessToken: "fsgtm_test", baseUrl: "https://app.example.test", createdAt: "now", updatedAt: "now" });
    const store = createFilePlanStore();
    const mutation = loadConvex(["cliPatchPlans.ts"])["cliPatchPlans.ts"].reportLifecycle;
    for (const count of [4, 150]) {
      const operations = Array.from({ length: count }, (_, i) => ({ ...stored.plan.operations[0], id: `op_${i}` }));
      const plan = { ...stored.plan, id: `plan_${count}`, operations };
      const ids = operations.map(op => op.id);
      await store.save(plan);
      await store.approveOperations(plan.id, ids);
      const { claimId } = await store.claimApply(plan.id);
      await store.recordHostedClaim(plan.id, claimId, "hosted");
      const conflicts = [{ $foo: "raw" }, { nested: [{ "café": "raw" }] }];
      const results = ids.map((operationId, i) => ({
        operationId, status: conflicts[i] ? "conflict" as const : "failed" as const, detail: "invalid\u0000error",
        providerData: conflicts[i] ?? (i === 2 ? { raw: "x".repeat(800000) } : i === 3 ? [[[[[[["deep"]]]]]]] : { raw: "界".repeat(1100) }),
      }));
      const recorded = await store.recordRun(plan.id, {
        planId: plan.id, provider: "mock", startedAt: plan.createdAt, finishedAt: plan.createdAt, status: "failed", results,
      }, claimId);
      if (count === 4) {
        for (const providerData of conflicts) {
          const response = await POST(new Request("https://app.example.test/api/cli/patch-plan", {
            method: "POST", headers: { Authorization: "Bearer fsgtm_test", "Content-Type": "application/json" },
            body: JSON.stringify({ action: "lifecycle", externalPlanId: plan.id, documentSha256: hostedPlanDigest(plan),
              status: "failed", claimId: "hosted", approvedOperationIds: [ids[0]],
              operationReceipts: [{ packageOpId: ids[0], status: "conflict", providerData }] }),
          }));
          assert.equal(response.status, 400);
        }
      }
      const report = await reportHostedPlanLifecycle(recorded, { claimId: "hosted", fetchImpl: async (input, init) => {
        const request = new Request(input, init);
        request.headers.set("content-length", String(Buffer.byteLength(String(init?.body))));
        return POST(request);
      } });
      assert.equal(report.status, "saved");
      const { args, path } = stub.calls.at(-1)!;
      assert.equal(path, "cliPatchPlanActions:reportLifecycle");
      const identity = { orgId: "org", userId: "user", cliTokenId: "token" };
      const db = memoryDb({
        patchPlans: [{ _id: "p", ...identity, externalPlanId: plan.id, documentSha256: hostedPlanDigest(plan), status: "approved",
          approvedOperationIds: ids, applyClaim: { id: "hosted", replica: "cli", cliTokenId: "token" } }],
        patchOperations: ids.map(packageOpId => ({ _id: packageOpId, patchPlanId: "p", packageOpId, status: "pending" })),
      });
      await mutation.handler({ db }, { ...args, ...identity });
      assert.equal((await db.get("p"))?.applyClaim, undefined);
      assert.equal((await db.get("p"))?.status, "failed");
      assert.equal((await db.get(ids.at(-1)!))?.status, "failed");
      if (count === 4) {
        for (const id of ids) assert.deepEqual((await db.get(id))?.providerData, { truncated: true });
      }
      assert.deepEqual((await store.get(plan.id))?.runs[0].results, results);
    }
  } finally {
    await stub.close();
    if (previous === undefined) delete process.env.NEXT_PUBLIC_CONVEX_URL;
    else process.env.NEXT_PUBLIC_CONVEX_URL = previous;
  }
}));
