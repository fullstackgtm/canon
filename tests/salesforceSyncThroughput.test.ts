import assert from "node:assert/strict";
import test from "node:test";
import { loadConvex, memoryDb } from "./convexHandlers.ts";

test("a Salesforce continuation maps owners without another user listing, and an incremental sync checks for deletions", async () => {
  const actions = loadConvex(["salesforceActions.ts"], {
    "lib/tokenHelpers.ts": real => ({ ...real, decryptFromStorage: async () => "fixture" }),
    "../engine/src/index.ts": real => ({ ...real, createSalesforceConnector: () => ({
      readPage: async () => ({ rows: [{ id: "west", name: "West", ownerId: "rep" }], next: null }),
    }) }),
  }, { setInterval, clearInterval })["salesforceActions.ts"];
  let owner, finished: any;
  const state = {
    orgId: "org", syncRunId: "run", step: 1, mode: "incremental", since: 1, until: 2, fullSyncAt: 1, mappingsKey: "",
    connection: { connectedAt: 1, instanceUrl: "https://sf.test" }, base: { accounts: 1, contacts: 0 },
    owners: [{ crmOwnerId: "rep", userId: "users:ada" }],
    lanes: [{ object: "accounts", after: "east", done: false, read: 1 }],
    totals: { owners: 1, accounts: 1, accountsCreated: 0, contacts: 0, contactsCreated: 0, createdDeals: 0, updatedDeals: 0, skippedDeals: 0 },
  };
  await actions.syncStep.handler({
    runQuery: async (ref: unknown, args: { accounts: { ownerId: string }[] }) => {
      switch (String(ref)) {
        case "internal.salesforce.getIntegration": return { isActive: true, instanceUrl: "https://sf.test" };
        case "internal.integrations.syncRunLive": return true;
        case "internal.salesforce.unchangedAccounts":
          owner = args.accounts[0].ownerId;
          return { unchanged: ["west"], stamp: [] };
        case "internal.salesforce.dealTotalsPage": return { totals: { deals: 1 }, unseen: ["gone"], gone: 5, cursor: null };
        default: throw new Error(String(ref));
      }
    },
    runMutation: async (ref: unknown, args: unknown) => {
      if (String(ref) === "internal.salesforce.setSyncCursors") finished = args;
      return true;
    },
    scheduler: { runAfter: async () => {} },
  }, { state });
  assert.deepEqual([...finished.cleanup.crmIds], ["gone"]);
  assert.equal(finished.cleanup.limit, 20, "deals archived since the full sync use up its limit");
  assert.equal(owner, "users:ada");
});

test("full sync stamps unchanged Salesforce deals without ledger writes and drops unseen deals from totals", async () => {
  const sf = loadConvex(["salesforce.ts"])["salesforce.ts"];
  const db = memoryDb({});
  const ctx = { db, scheduler: { runAfter: async () => {} } };
  const deal = { crmId: "west", name: "West", closeDate: "2026-12-01", dealType: "new_business", revenueType: "one_time", isClosed: false, isWon: false };
  const args = { orgId: "org", instanceUrl: "https://sf.test", deals: [deal] };
  await sf.upsertDeals.handler(ctx, { ...args, deals: [deal, { ...deal, crmId: "gone" }] });
  const seenSince = Date.now();
  for (const row of db.rows("deals")) await db.patch(row._id, { lastSyncAt: seenSince - 1000 });
  const before = structuredClone(db.rows("ledgerEntries"));
  assert.equal((await sf.unchangedDeals.handler(ctx, args)).stamp.length, 0);
  const sorted = await sf.unchangedDeals.handler(ctx, { ...args, stampAll: true });
  assert.deepEqual([...sorted.unchanged], ["west"]);
  await sf.stampSynced.handler(ctx, { ids: sorted.stamp });
  const page = await sf.dealTotalsPage.handler(ctx, { orgId: "org", cursor: null, seenSince });
  assert.equal(page.totals.deals, 1);
  assert.deepEqual(structuredClone(db.rows("ledgerEntries")), before);
});

test("CRM creation dates reach the deal page and repair old streams once without moving Last modified", async () => {
  const modules = loadConvex(["salesforce.ts", "hubspot.ts", "canon.ts", "salesforceImportCanon.ts"]);
  const db = memoryDb({});
  const ctx = { db, scheduler: { runAfter: async () => {} } };
  const iso = "2021-02-03T04:05:06.000Z";
  const createdAt = Date.parse(iso);
  const deal = { name: "West", closeDate: "2026-12-01", dealType: "new_business", revenueType: "one_time", isClosed: false, isWon: false };
  for (const provider of ["salesforce", "hubspot"]) {
    const crm = modules[provider + ".ts"];
    const source = provider === "salesforce" ? { rawData: { CreatedDate: iso } } : { rawData: { createdAt: iso }, createdAt };
    const args = { orgId: "org", instanceUrl: "https://sf.test", deals: [{ ...deal, crmId: provider, ...source }] };
    await crm.prepareDeals.handler(ctx, args);
    await crm.upsertDeals.handler(ctx, args);
  }
  assert.deepEqual(db.rows("deals").map(d => d.createdAt), [createdAt, createdAt]);
  assert.deepEqual(db.rows("recordRows").map(d => d.createdAt), [createdAt, createdAt]);
  for (const row of db.rows("recordRows")) await db.patch(row._id, { createdAt: row.updatedAt });
  await modules["salesforceImportCanon.ts"].upsertDeals.handler(ctx, {
    orgId: "org", instanceUrl: "https://sf.test", deals: [{
      ...deal, sfId: "history", currency: "USD", stage: "prospecting", forecastCategory: "pipeline", probability: 0.2,
      createdAt, history: [{ at: createdAt + 1000, values: { amount: 100 } }],
    }],
  });
  assert.equal(db.rows("recordRows")[2].createdAt, createdAt);
  const updated = db.rows("recordRows").map(r => r.updatedAt);
  const count = db.rows("ledgerEntries").length;
  const repair = modules["canon.ts"].restoreDealCreationDates, start = { cursor: null };
  await db.insert("deals", { orgId: "org", crmProvider: "hubspot", crmId: "legacy", createdAt: 99, rawData: { properties: { createdate: String(createdAt) } } });
  await db.insert("deals", { orgId: "org", crmProvider: "salesforce", crmId: "missing", createdAt: 99, lastSyncAt: 99 });
  await repair.handler(ctx, start);
  assert.equal(db.rows("deals").find(d => d.crmId === "legacy")?.createdAt, createdAt);
  const progress = db.rows("dealCreationMigration")[0];
  assert.equal(progress.missingDate, 1);
  await db.patch(progress._id, { complete: false, scanned: false, cursor: null });
  await repair.handler(ctx, { cursor: "obsolete" });
  assert.equal(db.rows("dealCreationMigration")[0].complete, false);
  await repair.handler(ctx, start);
  assert.deepEqual(db.rows("recordRows").map(d => d.createdAt), [createdAt, createdAt, createdAt]);
  assert.deepEqual(db.rows("recordRows").map(d => d.updatedAt), updated);
  assert.equal(db.rows("ledgerEntries").length, count + 2);
});

test("Salesforce reimport retains creation evidence and the repair rejects an old import timestamp", async () => {
  const modules = loadConvex(["salesforceImportCanon.ts", "canon.ts"]);
  const db = memoryDb({});
  const ctx = { db, scheduler: { runAfter: async () => {} } };
  const deal = {
    sfId: "006west", name: "West", closeDate: "2026-12-01", dealType: "new_business", revenueType: "one_time",
    isClosed: false, isWon: false, currency: "USD", stage: "prospecting", forecastCategory: "pipeline", probability: 0.2,
  };
  const args = { orgId: "org", instanceUrl: "https://sf.test" };
  const sync = modules["salesforceImportCanon.ts"].upsertDeals;
  await sync.handler(ctx, { ...args, deals: [deal] });
  const row = db.rows("deals")[0];
  const createdAt = Date.parse("2021-02-03T04:05:06Z");
  await db.patch(row._id, { rawData: { other: "keep" } });
  await sync.handler(ctx, { ...args, deals: [{ ...deal, createdAt }] });
  assert.equal(db.rows("recordRows")[0].createdAt, createdAt);
  assert.equal(JSON.stringify(db.rows("deals")[0].rawData), JSON.stringify({ other: "keep", CreatedDate: createdAt }));
  await db.insert("sfImportJobs", { orgId: "org", startedAt: 100 });
  await db.patch(row._id, { rawData: undefined, createdAt: 101, lastSyncAt: 200, updatedAt: 201 });
  await modules["canon.ts"].restoreDealCreationDates.handler(ctx, { cursor: null });
  assert.equal(db.rows("dealCreationMigration")[0].missingDate, 1);
  assert.equal(db.rows("recordRows")[0].createdAt, createdAt);
});

test("a deal whose creation date can't be repaired holds up no other, and the repair completes only once it is repaired", async () => {
  const canon = loadConvex(["canon.ts"])["canon.ts"];
  const createdAt = Date.parse("2021-02-03T04:05:06Z");
  const db = memoryDb({});
  const crm = (crmId: string) => db.insert("deals", { orgId: "org", crmProvider: "hubspot", crmId, createdAt: 99, rawData: { createdAt } });
  const near = await crm("near"), cold = await crm("cold");
  for (let i = 0; i < 25; i++) await crm(`far${i}`);
  const streamId = await db.insert("canonEntities", { orgId: "org", entityType: "opportunity", projectionTable: "deals", projectionId: cold });
  // No hot row and more entries than one write may fold.
  for (let version = 1; version <= 1001; version++) {
    await db.insert("ledgerEntries", {
      orgId: "org", streamId, version, observedAt: 99, object: "deal", shard: 0, seq: version, source: { kind: "import", ref: "x" },
      actor: { kind: "integration", id: "x" }, body: version === 1 ? { kind: "lifecycle", op: "create" } : { kind: "confirm", fieldIds: [] },
    });
  }
  const jobs: { name: string; args: any }[] = [];
  const call = (ref: unknown) => canon[String(ref).split(".").at(-1)!];
  const write = { db, scheduler: { runAfter: async (_ms: number, ref: unknown, args: unknown) => { jobs.push({ name: String(ref), args }); } } };
  const ctx = {
    runQuery: async (ref: unknown, args: unknown) => call(ref).handler({ db }, args),
    runMutation: async (ref: unknown, args: unknown) => {
      const before = db.checkpoint(), queued = jobs.length;
      try { return await call(ref).handler(write, args); } catch (e) { db.rollback(before); jobs.length = queued; throw e; }
    },
  };
  let reports = 0;
  const run = async () => {
    await canon.repairDealCreationDates.handler(ctx, {});
    for (let job = jobs.shift(); job; job = jobs.shift()) {
      if (job.name === "internal.appErrors.notify") reports++;
      if (job.name === "internal.canon.repairDealCreationDates") await call(job.name).handler(ctx, job.args);
    }
  };
  const date = async (id: string) => (await db.get(id))?.createdAt;
  const state = () => db.rows("dealCreationMigration")[0];
  await run();
  assert.deepEqual(db.rows("deals").filter(d => d.createdAt !== createdAt).map(d => d.crmId), ["cold"], "every other deal is repaired, on its page and after it");
  assert.equal(await date(near), createdAt);
  assert.deepEqual([state().scanned, state().complete, reports], [true, false, 1]);
  const stall = () => db.rows("dealCreationStalls")[0] as any;
  assert.equal(stall().dealId, cold);
  const wait = () => stall().retryAt - Date.now();
  const firstWait = wait();
  await run();
  assert.equal(stall().attempts, 1, "not due yet");
  await db.patch(stall()._id, { retryAt: 0 });
  await run();
  assert.equal(stall().attempts, 2);
  assert.ok(wait() > firstWait);
  assert.equal(state().complete, false);
  // Short enough to fold again.
  await db.delete(db.rows("ledgerEntries").at(-1)!._id);
  await db.patch(stall()._id, { retryAt: 0 });
  await run();
  assert.equal(await date(cold), createdAt);
  assert.equal(db.rows("recordRows")[0].createdAt, createdAt);
  assert.deepEqual([db.rows("dealCreationStalls").length, state().complete, state().missingDate], [0, true, 0]);
});

test("deals a full Salesforce sync missed are archived only while Salesforce still says deleted, by the latest sync", async () => {
  const orgId = "org";
  const syncRunId = "run";
  const connection = { connectedAt: 1, instanceUrl: "https://example.my.salesforce.com" };
  const db = memoryDb({
    integrations: [{ _id: "sf", orgId, provider: "salesforce", ...connection, isActive: true }],
    integrationSyncRuns: [{ _id: syncRunId, orgId, provider: "salesforce", integrationId: "sf", startedAt: 10, status: "partial" }],
  });
  const queued: any[] = [];
  const ctx = { db, scheduler: { runAfter: async (_ms: number, ref: unknown, args: unknown) => {
    if (String(ref) === "internal.salesforceActions.archiveGone") queued.push(args);
  } } };
  const crmIds = ["006000000000001AAA", "006000000000002AAA", "006000000000003AAA", "006000000000004AAA", "006000000000005AAA"];
  const undeleted = crmIds[4];
  let probes = 0;
  const modules = loadConvex(["salesforce.ts", "salesforceActions.ts"], {
    "lib/tokenHelpers.ts": real => ({ ...real, decryptFromStorage: async () => "fixture" }),
    "lib/twins.ts": real => ({ ...real, twinFetch: async () => Response.json({
      // The last deal is restored in Salesforce between the first check and its write.
      records: crmIds.filter(Id => Id !== crmIds[3] && (Id !== undeleted || probes++ === 0)).map(Id => ({ Id, IsDeleted: true })),
    }) }),
  });
  const sf = modules["salesforce.ts"];
  const input = { orgId, instanceUrl: connection.instanceUrl, deals: crmIds.map(crmId => ({
    crmId, name: "West", closeDate: "2026-12-01", dealType: "new_business", revenueType: "one_time", isClosed: false, isWon: false,
  })) };
  await sf.upsertDeals.handler(ctx, input);
  const [gone, found, restored, hidden, live] = db.rows("deals");
  for (const row of db.rows("deals")) await db.patch(row._id, { lastSyncAt: 5 });
  const page = await sf.dealTotalsPage.handler(ctx, { orgId, cursor: null, seenSince: 11, connectedAt: 1 });
  assert.deepEqual(page.unseen.sort().join(), crmIds.join());
  const finish = () => sf.setSyncCursors.handler(ctx, { orgId, syncRunId, modifiedSince: 11, fullSyncAt: 11, mappingsKey: "", cleanup: { ...connection, crmIds, cursor: null, limit: 25 } });
  await finish();
  assert.equal(queued.length, 0);
  await db.patch(syncRunId, { status: "success" });
  await finish();
  assert.equal(queued.length, 1);
  const archive = async (limit = 25, extra = {}) => {
    let archived = 0;
    probes = 0;
    await modules["salesforceActions.ts"].archiveGone.handler({
      ...ctx,
      runQuery: (ref: unknown) => String(ref) === "internal.salesforce.dealTotalsPage" ? { unseen: crmIds.slice(1), cursor: null } : db.get("sf"),
      runMutation: async (ref: unknown, args: unknown) => {
        if (String(ref) !== "internal.salesforce.archiveGoneDeals") return;
        archived = await sf.archiveGoneDeals.handler(ctx, args);
        return archived;
      },
    }, { ...queued.at(-1), limit, ...extra });
    return archived;
  };
  await db.patch(found._id, { lastSyncAt: 11 });
  await db.patch(restored._id, { crmGoneAt: 8 });
  await db.patch("sf", { connectedAt: 12 });
  assert.equal(await archive(), 0);
  await db.patch("sf", { connectedAt: 1 });
  assert.equal(await archive(2, { crmIds: crmIds.slice(0, 1), cursor: "next" }), 0);
  // A probe already in flight must also lose permission at the write, even with an unchanged row stamp.
  const lateWrite = () => sf.archiveGoneDeals.handler(ctx, { orgId, crmIds, sync: queued[0].sync });
  await sf.markSyncOpen.handler(ctx, { orgId, at: 12 });
  assert.equal(await lateWrite(), null);
  // The incremental sync that took over cleans up what is left, still against the last full sync.
  await sf.setSyncCursors.handler(ctx, { orgId, syncRunId, modifiedSince: 12, mappingsKey: "", cleanup: { ...connection, crmIds, cursor: null, limit: 25 } });
  assert.equal(await lateWrite(), null);
  assert.equal(queued.length, 2);
  assert.equal(queued[1].sync.fullSyncAt, 11);
  await finish();
  assert.equal(queued.length, 2, "an older run that ends late starts nothing");
  assert.equal(await archive(), 1);
  assert.equal(live.archivedAt, undefined);
  assert.ok(gone.archivedAt && gone.crmGoneAt);
  assert.equal(found.archivedAt, undefined);
  assert.equal(restored.archivedAt, undefined);
  assert.equal(hidden.archivedAt, undefined);
  assert.equal((await sf.dealTotalsPage.handler(ctx, { orgId, cursor: null, seenSince: 11 })).gone, 1);
  assert.equal(await archive(), 0);
  await db.patch(hidden._id, { archivedAt: 15 });
  const unchanged = await sf.unchangedDeals.handler(ctx, input);
  assert.ok(!unchanged.unchanged.includes(gone.crmId));
  await sf.upsertDeals.handler(ctx, { ...input, stampAll: true });
  assert.equal(gone.archivedAt, undefined);
  assert.equal(gone.crmGoneAt, undefined);
  assert.equal(restored.crmGoneAt, undefined);
  assert.equal(hidden.archivedAt, 15);
  assert.equal((await sf.dealTotalsPage.handler(ctx, { orgId, cursor: null, seenSince: 11 })).totals.deals, 5);
});
