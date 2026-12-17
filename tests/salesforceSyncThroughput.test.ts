import assert from "node:assert/strict";
import test from "node:test";
import { loadConvex, memoryDb } from "./convexHandlers.ts";

test("a Salesforce continuation maps owners without another user listing", async () => {
  const actions = loadConvex(["salesforceActions.ts"], {
    "lib/tokenHelpers.ts": real => ({ ...real, decryptFromStorage: async () => "fixture" }),
    "../engine/src/index.ts": real => ({ ...real, createSalesforceConnector: () => ({
      readPage: async () => ({ rows: [{ id: "west", name: "West", ownerId: "rep" }], next: null }),
    }) }),
  }, { setInterval, clearInterval })["salesforceActions.ts"];
  let owner;
  const state = {
    orgId: "org", syncRunId: "run", step: 1, mode: "full", until: 1, mappingsKey: "",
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
        case "internal.salesforce.dealTotalsPage": return { totals: {}, cursor: null };
        default: throw new Error(String(ref));
      }
    },
    runMutation: async () => true,
    scheduler: { runAfter: async () => {} },
  }, { state });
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
