// A CRM sync killed mid-run (Convex's action limit) must not hold the connection "in progress" for good.
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadConvex, memoryDb } from "./convexHandlers.ts";

const scheduler = { runAfter: async () => null };
const MIN = 60_000;
const admin = { _id: "users:1", orgId: "org1", role: "admin", name: "Ana", email: "ana@x.co" };
let agent: string | null = null;
const { "integrations.ts": integrations, "crmHistory.ts": history, "salesforceImport.ts": imports } = loadConvex(["integrations.ts", "crmHistory.ts", "salesforceImport.ts"], {
  "lib.ts": (real) => ({ ...real, agentClientOf: async () => agent, requireUser: async () => admin }),
  "lib/overnight.ts": (real) => ({ ...real, mayReview: async () => true }),
});

function world(runs: Array<{ provider: string; startedAt: number }>) {
  return memoryDb({
    integrations: [
      { _id: "integrations:sf", orgId: "org1", provider: "salesforce", lastSyncStatus: "in_progress", isActive: true },
      { _id: "integrations:gr", orgId: "org1", provider: "granola", lastSyncStatus: "in_progress", isActive: true },
    ],
    integrationSyncRuns: runs.map((r, i) => ({ _id: `integrationSyncRuns:${i}`, orgId: "org1", trigger: "scheduled", status: "in_progress", ...r })),
  });
}

test("the sweep ends CRM runs older than any action, and frees the connection", async () => {
  const db = world([
    { provider: "salesforce", startedAt: Date.now() - 10 * 24 * 60 * MIN },
    { provider: "salesforce", startedAt: Date.now() - MIN },
    { provider: "granola", startedAt: Date.now() - 60 * MIN },
  ]);
  assert.equal((await integrations.endStaleSyncs.handler({ db, scheduler }, {})).ended, 1);
  assert.deepEqual(db.rows("integrationSyncRuns").map((r) => r.status), ["error", "in_progress", "in_progress"]);
  // The live run still holds the connection; the sweep frees it once nothing runs.
  assert.equal((await db.get("integrations:sf"))!.lastSyncStatus, "in_progress");
  assert.equal((await db.get("integrations:gr"))!.lastSyncStatus, "in_progress");
  await db.patch("integrationSyncRuns:1", { startedAt: Date.now() - 20 * MIN });
  await integrations.endStaleSyncs.handler({ db, scheduler }, {});
  assert.equal((await db.get("integrations:sf"))!.lastSyncStatus, "error");
});

test("a new sync ends a stale run, but not a live one", async () => {
  const db = world([{ provider: "salesforce", startedAt: Date.now() - 20 * MIN }]);
  await assert.rejects(integrations.startSyncRun.handler({ db, scheduler }, { orgId: "org1", provider: "hubspot", trigger: "manual" }), /Connect/);
  await integrations.startSyncRun.handler({ db, scheduler }, { orgId: "org1", provider: "salesforce", trigger: "manual" });
  assert.deepEqual(db.rows("integrationSyncRuns").map((r) => r.status), ["error", "in_progress"]);
  await assert.rejects(integrations.startSyncRun.handler({ db, scheduler }, { orgId: "org1", provider: "salesforce", trigger: "manual" }), /already running/);
});

test("a run in steps that keeps beating its heartbeat lives past any one action; a silent one does not", async () => {
  const db = memoryDb({
    integrations: [{ _id: "integrations:hs", orgId: "org1", provider: "hubspot", lastSyncStatus: "in_progress", isActive: true }],
    integrationSyncRuns: [
      { _id: "integrationSyncRuns:0", orgId: "org1", provider: "hubspot", trigger: "manual", status: "in_progress", startedAt: Date.now() - 40 * MIN, progress: { heartbeatAt: Date.now() - MIN } },
      { _id: "integrationSyncRuns:1", orgId: "org2", provider: "hubspot", trigger: "manual", status: "in_progress", startedAt: Date.now() - 40 * MIN, progress: { heartbeatAt: Date.now() - 20 * MIN } },
    ],
  });
  assert.equal((await integrations.endStaleSyncs.handler({ db, scheduler }, {})).ended, 1);
  assert.deepEqual(db.rows("integrationSyncRuns").map((r) => r.status), ["in_progress", "error"]);
  // Live chains older than a dead run do not hide it from the sweep.
  const crowded = memoryDb({
    integrations: [],
    integrationSyncRuns: [
      ...Array.from({ length: 150 }, (_, i) => ({ _id: `integrationSyncRuns:${i}`, orgId: `live${i}`, provider: "hubspot", trigger: "manual", status: "in_progress", startedAt: Date.now() - 60 * MIN - i, progress: { heartbeatAt: Date.now() } })),
      { _id: "integrationSyncRuns:dead", orgId: "org9", provider: "hubspot", trigger: "manual", status: "in_progress", startedAt: Date.now() - 30 * MIN, progress: { heartbeatAt: Date.now() - 20 * MIN } },
    ],
  });
  assert.equal((await integrations.endStaleSyncs.handler({ db: crowded, scheduler }, {})).ended, 1);
  assert.equal((await crowded.get("integrationSyncRuns:dead"))!.status, "error");
  await assert.rejects(integrations.startSyncRun.handler({ db, scheduler }, { orgId: "org1", provider: "hubspot", trigger: "manual" }), /already running/);
});

test("after a restart, everything from before it begins again once, and no earlier step carries on beside it", async () => {
  const before = Date.now() - MIN;
  const recent = before - MIN;
  const db = memoryDb({
    integrations: [
      ...["cut", "swept", "off"].map((org) => ({ _id: `integrations:${org}`, orgId: org, provider: "hubspot", isActive: org !== "off" })),
      { _id: "integrations:sf", orgId: "sf", provider: "salesforce", isActive: true },
    ],
    // One step still reports after the start: it may have been queued before the stop.
    integrationSyncRuns: ["cut", "swept", "off"].map((org) => ({
      _id: `sync:${org}`, orgId: org, provider: "hubspot", trigger: "oauth", status: "in_progress", startedAt: org === "swept" ? before - 60 * MIN : recent, ...(org === "cut" ? { progress: { heartbeatAt: Date.now() } } : {}),
    })),
    // What follows a sync, the calls and notes.
    crmImports: ["cut", "off"].map((org) => ({ _id: `read:${org}`, orgId: org, startedBy: "users:1", status: "running", startedAt: recent, heartbeatAt: Date.now(), lease: 1, objects: [], results: [] })),
    sfImportJobs: [{ _id: "job:old", orgId: "sf", startedBy: "users:1", status: "running", startedAt: recent, heartbeatAt: Date.now(), objects: [{ apiName: "Task", state: "running", upserted: 40, locator: "page 3" }], rejectedSample: [] }],
  });
  // After a long stop the sweep's cron may run before the restart check does.
  await integrations.endStaleSyncs.handler({ db, scheduler }, {});
  assert.equal((await db.get("sync:swept"))!.status, "error");

  const begun: Array<Record<string, unknown>> = [];
  const recording = { runAfter: async (_ms: number, _fn: unknown, args: Record<string, unknown>) => { if (args.trigger || args.runId || args.jobId) begun.push(args); } };
  await integrations.restartCutOffSyncs.handler({ db, scheduler: recording }, { before });
  for (const provider of ["hubspot", "salesforce"]) await history.resumeCutOffReads.handler({ db, scheduler: recording }, { provider, before });
  // The same trigger, so the first sync is still shown as the first one.
  const read = { runId: "read:cut", lease: 2 };
  const byText = (rows: unknown[]) => rows.map((row) => JSON.stringify(row)).sort();
  assert.deepEqual(byText(begun), byText([{ orgId: "swept", trigger: "oauth" }, { orgId: "cut", trigger: "oauth" }, read, { jobId: "job:old", lease: 1 }]));
  assert.deepEqual(db.rows("integrationSyncRuns").map((r) => r.status), ["error", "error", "error"]);
  // A page from the step before the stop no longer counts; one from the step begun now does.
  const task = (locator: string) => [{ apiName: "Task", state: "running", sfTotal: 90, upserted: 40, merged: 0, rejected: 0, locator }];
  const checkpoint = (lease: number | undefined, locator: string) => imports.checkpoint.handler({ db, scheduler }, { jobId: "job:old", ...(lease ? { lease } : {}), objects: task(locator), rejected: [] });
  const page = async () => ((await db.get("job:old"))!.objects as Array<{ locator: string }>)[0].locator;
  await checkpoint(undefined, "page 2");
  assert.equal(await page(), "page 3");
  await checkpoint(1, "page 4");
  assert.equal(await page(), "page 4");
});

test("a restart leaves alone what began after it", async () => {
  const before = Date.now() - MIN;
  const db = memoryDb({
    integrations: [{ _id: "integrations:new", orgId: "new", provider: "hubspot", isActive: true }],
    integrationSyncRuns: [{ _id: "sync:new", orgId: "new", provider: "hubspot", trigger: "manual", status: "in_progress", startedAt: before + 1 }],
    crmImports: [{ _id: "read:new", orgId: "new", startedBy: "users:1", status: "running", startedAt: before + 1, heartbeatAt: before + 1, lease: 1, objects: [], results: [] }],
  });
  assert.equal((await integrations.restartCutOffSyncs.handler({ db, scheduler }, { before })).restarted, 0);
  await history.resumeCutOffReads.handler({ db, scheduler }, { provider: "hubspot", before });
  assert.equal((await db.get("read:new"))!.lease, 1);
  assert.equal((await db.get("sync:new"))!.status, "in_progress");
});

test("stop ends the run, and the sync's own finish cannot undo it", async () => {
  const db = world([{ provider: "salesforce", startedAt: Date.now() - MIN }]);
  assert.equal((await integrations.stopSync.handler({ db, scheduler }, { provider: "salesforce" })).stopped, 1);
  assert.equal((await db.get("integrations:sf"))!.lastSyncError, "Sync stopped by Ana.");
  assert.equal(await integrations.syncRunLive.handler({ db, scheduler }, { syncRunId: "integrationSyncRuns:0" }), false);
  await integrations.finishSyncRun.handler({ db, scheduler }, { syncRunId: "integrationSyncRuns:0", status: "success" });
  assert.equal((await db.get("integrationSyncRuns:0"))!.status, "error");
});

test("a sync's per-object progress never moves back to an older snapshot", async () => {
  const db = memoryDb({
    integrations: [],
    integrationSyncRuns: [{ _id: "integrationSyncRuns:0", orgId: "org1", provider: "hubspot", trigger: "manual", status: "in_progress", startedAt: Date.now() }],
  });
  const snapshot = (done: number, finished: boolean, updatedAt: number) => ({ syncRunId: "integrationSyncRuns:0", objects: [{ object: "accounts", done, finished, updatedAt }] });
  await integrations.updateRunObjects.handler({ db, scheduler }, snapshot(200, true, 2000));
  await integrations.updateRunObjects.handler({ db, scheduler }, snapshot(100, false, 1000));
  assert.deepEqual((await db.get("integrationSyncRuns:0"))!.objects, snapshot(200, true, 2000).objects);
});


test("agent cancellation requires the observed provider run set and never touches another tenant", async () => {
  const db = world([{ provider: "salesforce", startedAt: Date.now() - MIN }]);
  await db.insert("integrationSyncRuns", { orgId: "other", provider: "salesforce", status: "in_progress", startedAt: Date.now() });
  await db.insert("integrationSyncRuns", { orgId: "org1", provider: "hubspot", status: "in_progress", startedAt: Date.now() });
  agent = "agent-client";
  try {
    for (const expectedRunIds of [undefined, [], ["foreign"]]) {
      await assert.rejects(integrations.stopSync.handler({ db, scheduler }, { provider: "salesforce", expectedRunIds }));
      assert.equal((await db.get("integrationSyncRuns:0"))!.status, "in_progress");
      assert.equal(db.rows("operationAuditLog").length, 0);
    }
    assert.equal((await integrations.stopSync.handler({ db, scheduler }, { provider: "salesforce", expectedRunIds: ["integrationSyncRuns:0"] })).stopped, 1);
    assert.equal(db.rows("integrationSyncRuns").filter((r) => r.status === "in_progress").length, 2);
  } finally { agent = null; }
});

test("a market run holds the map until both its start and last heartbeat are stale", async () => {
  const { "market.ts": market } = loadConvex(["market.ts"], {
    "lib.ts": real => ({ ...real, requireCap: async () => admin, getCurrentUser: async () => admin }),
  });
  const args = { orgId: "org1", mapId: "map", kind: "capture", runLabel: "next" };
  const now = Date.now();
  const db = memoryDb({
    marketMaps: [{ _id: "map", orgId: "org1" }],
    marketRuns: [{ ...args, _id: "old", status: "in_progress", startedAt: now - 30 * MIN, progress: { heartbeatAt: now - MIN } }],
  });
  const start = () => market.createRun.handler({ db }, args);
  const detail = () => market.get.handler({ db }, { mapId: "map" });
  assert.ok((await detail()).runs[0].activeUntil > now);
  await assert.rejects(start(), /already in progress/);
  await db.patch("old", { progress: { heartbeatAt: now - 20 * MIN } });
  assert.ok((await detail()).runs[0].activeUntil < now);
  await start();
  await market.finishRun.handler({ db }, { runId: "old", status: "success" });
  assert.deepEqual(db.rows("marketRuns").map(r => r.status), ["error", "in_progress"]);
  await assert.rejects(start(), /already in progress/);
});
