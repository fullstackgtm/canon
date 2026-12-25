// A HubSpot sync sorts out its unchanged rows with queries (convex/hubspot.ts unchangedAccounts), so only the rows
// that change wait for its one write slot.
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadConvex, memoryDb } from "./convexHandlers.ts";
import { shardOf } from "../convex/lib/objects/write.ts";

const { "hubspot.ts": hubspot, "accounts.ts": accountsApi, "hygiene.ts": hygieneApi, "hubspotImport.ts": hubspotImport, "deals.ts": dealsApi } =
  loadConvex(["hubspot.ts", "accounts.ts", "hygiene.ts", "hubspotImport.ts", "deals.ts"]);

const DAY = 24 * 60 * 60 * 1000;
const fresh = Date.now() - 60_000;
const stale = Date.now() - 2 * DAY;
const synced = { orgId: "org1", provider: "hubspot", createdAt: 1 };

function world() {
  return memoryDb({
    users: [{ _id: "users:rep", orgId: "org1" }, { _id: "users:other", orgId: "org2" }],
    crmAccounts: [
      { _id: "crmAccounts:acme", ...synced, crmId: "c1", name: "Acme", domain: "acme.com", rawData: { a: 1 }, lastSyncAt: fresh },
      { _id: "crmAccounts:old", ...synced, crmId: "c2", name: "Old Co", rawData: {}, lastSyncAt: stale },
      // An owner a person assigned stays, so the sync's owner does not make the row read as changed.
      { _id: "crmAccounts:kept", ...synced, crmId: "c3", name: "Kept", ownerId: "users:rep", rawData: { accountAssignmentSource: "manual" }, lastSyncAt: fresh },
    ],
    crmContacts: [
      { _id: "crmContacts:ada", ...synced, crmId: "p1", firstName: "Ada", email: "ada@acme.com", accountId: "crmAccounts:acme", rawData: {}, lastSyncAt: fresh },
      { _id: "crmContacts:bob", ...synced, crmId: "p2", firstName: "Bob", title: "CTO", rawData: {}, lastSyncAt: stale },
    ],
    deals: [{ _id: "deals:d1", orgId: "org1", crmId: "d1", name: "Big", syncHash: "not-this-one", lastSyncAt: fresh }],
  });
}

test("companies and people that would change nothing are named; changed, new and custom-valued ones are left to write", async () => {
  const db = world();
  const accounts = await hubspot.unchangedAccounts.handler({ db }, {
    orgId: "org1",
    accounts: [
      { crmId: "c1", name: "Acme", domain: "acme.com", rawData: { a: 1 } },
      { crmId: "c2", name: "Old Co", rawData: {} },
      { crmId: "c3", name: "Kept", ownerId: "users:other", rawData: {} },
      { crmId: "c1x", name: "New Co" },
      { crmId: "c1", name: "Acme", domain: "acme.io", rawData: { a: 1 } },
    ],
  });
  assert.deepEqual([...accounts.unchanged].sort(), ["c1", "c2", "c3"]);
  // Only the row last synced over a day ago has its sync time due.
  assert.deepEqual([...accounts.stamp], ["crmAccounts:old"]);

  const contacts = await hubspot.unchangedContacts.handler({ db }, {
    orgId: "org1",
    contacts: [
      // Email case and the company named by its HubSpot id read as the stored row.
      { crmId: "p1", firstName: "Ada", email: "ADA@acme.com", accountCrmId: "c1", rawData: {} },
      { crmId: "p2", firstName: "Bob", title: "CEO", rawData: {} },
      { crmId: "p1", firstName: "Ada", email: "ada@acme.com", accountCrmId: "c2", rawData: {} },
      { crmId: "p1", firstName: "Ada", email: "ada@acme.com", accountCrmId: "c1", rawData: {}, extra: { lifecyclestage: "lead" } },
    ],
  });
  assert.deepEqual(JSON.parse(JSON.stringify(contacts)), { unchanged: ["p1"], stamp: [] });
});

test("a deal reads as unchanged only by the fingerprint the sync last wrote, and a rep from another org is the upsert's to skip", async () => {
  const db = world();
  const deal = { crmId: "d1", name: "Big", closeDate: "2026-12-01", dealType: "new_business", revenueType: "one_time", isClosed: false, isWon: false, rawData: {} };
  const sorted = await hubspot.unchangedDeals.handler({ db }, { orgId: "org1", deals: [deal, { ...deal, primaryRepId: "users:other" }] });
  assert.deepEqual(JSON.parse(JSON.stringify(sorted)), { unchanged: [], stamp: [] });
});

test("stamping an unchanged row writes its sync time and nothing else", async () => {
  const db = world();
  await hubspot.stampSynced.handler({ db }, { ids: ["crmContacts:bob", "crmAccounts:old"] });
  const bob = (await db.get("crmContacts:bob"))!;
  assert.ok((bob.lastSyncAt as number) > fresh);
  assert.equal(bob.title, "CTO");
  assert.ok(((await db.get("crmAccounts:old"))!.lastSyncAt as number) > fresh);
});

test("a new person's row and record are made before their write, which reads the row as new until the person is on the ledger", async () => {
  const db = world();
  const budget = { used: 0, remaining: 1e9 };
  const metrics = Object.fromEntries(["bytesRead", "bytesWritten", "databaseQueries", "documentsRead", "documentsWritten", "functionsScheduled", "scheduledFunctionArgsBytes"].map((k) => [k, budget]));
  const ctx = { db, scheduler: { runAfter: async () => {} }, meta: { getTransactionMetrics: async () => metrics } };
  const cara = { crmId: "p3", firstName: "Cara", lastName: "Quill", email: "cara@acme.com", accountCrmId: "c1", rawData: { properties: { hs_lastmodifieddate: "2026-10-01T00:00:00Z" } } };
  const [prepared] = await hubspot.prepareContacts.handler(ctx, { orgId: "org1", contacts: [cara] });
  assert.equal(prepared.crmId, "p3");
  assert.equal(db.rows("ledgerEntries").length, 0);
  // Until the write, a sync reads the row as changed, so a person whose write never ran is written by the next.
  assert.deepEqual(JSON.parse(JSON.stringify(await hubspot.unchangedContacts.handler(ctx, { orgId: "org1", contacts: [cara] }))), { unchanged: [], stamp: [] });

  const out = await hubspot.upsertContacts.handler(ctx, { orgId: "org1", contacts: [cara] });
  assert.deepEqual(JSON.parse(JSON.stringify(out)), { synced: 1, created: 1, unprocessed: [] });
  // The write lands on the record prepared, on the shard the sync was told.
  const entries = db.rows("ledgerEntries");
  assert.ok(entries.length > 0);
  for (const e of entries) assert.equal(e.shard, prepared.shard);
  assert.equal(shardOf(entries[0].streamId as string), prepared.shard);
  assert.equal(db.rows("crmContacts").filter((r) => r.crmId === "p3").length, 1);
  assert.deepEqual([...(await hubspot.unchangedContacts.handler(ctx, { orgId: "org1", contacts: [cara] })).unchanged], ["p3"]);
});

test("prepared companies and deals survive interruption and publish once on their assigned shard", async () => {
  for (const object of ["Accounts", "Deals"]) {
    const db = world();
    const ctx = { db, scheduler: { runAfter: async () => {} } };
    const args = object === "Accounts"
      ? { orgId: "org1", accounts: [{ crmId: "new", name: "West", domain: "west.test" }] }
      : { orgId: "org1", deals: [{ crmId: "new", name: "West", closeDate: "2026-12-01", dealType: "new_business", revenueType: "one_time", isClosed: false, isWon: false }] };
    const [prepared] = await hubspot["prepare" + object].handler(ctx, args);
    const [replayed] = await hubspot["prepare" + object].handler(ctx, args);
    assert.equal(replayed.shard, prepared.shard);
    assert.equal(db.rows("ledgerEntries").length, 0);
    const mirror = () => db.rows(object === "Deals" ? "deals" : "crmAccounts").filter(r => r.crmId === "new");
    assert.equal(mirror().length, 1);
    if (object === "Accounts") {
      const auth = { getUserIdentity: async () => ({ subject: "sub_rep" }) };
      await db.patch("users:rep", { clerkUserId: "sub_rep", role: "admin", isActive: true });
      const beforeCtx = await accountsApi.context.handler({ db, auth }, {});
      assert.equal(beforeCtx.accounts.some((a: { crmId: string }) => a.crmId === "new"), false);
      const beforeAudit = await hygieneApi.snapshotAccountsPage.handler({ db }, { orgId: "org1" });
      assert.equal(beforeAudit.some((a: { crmId: string }) => a.crmId === "new"), false);
    }
    if (object === "Deals") {
      assert.ok(mirror()[0].archivedAt);
      const before = await hubspot.dealTotalsPage.handler(ctx, { orgId: "org1", cursor: null });
      assert.equal(before.totals.deals, 0);
    }
    const unchanged = async () => [...(await hubspot["unchanged" + object].handler(ctx, args)).unchanged];
    assert.deepEqual(await unchanged(), []);
    assert.equal((await hubspot["upsert" + object].handler(ctx, args)).created, 1);
    assert.equal(mirror()[0].archivedAt, undefined);
    if (object === "Accounts") {
      const auth = { getUserIdentity: async () => ({ subject: "sub_rep" }) };
      const afterCtx = await accountsApi.context.handler({ db, auth }, {});
      assert.equal(afterCtx.accounts.some((a: { crmId: string }) => a.crmId === "new"), true);
      const afterAudit = await hygieneApi.snapshotAccountsPage.handler({ db }, { orgId: "org1" });
      assert.equal(afterAudit.some((a: { crmId: string }) => a.crmId === "new"), true);
    }
    if (object === "Deals") {
      const after = await hubspot.dealTotalsPage.handler(ctx, { orgId: "org1", cursor: null });
      assert.equal(after.totals.deals, 1);
    }
    assert.deepEqual(await unchanged(), ["new"]);
    const entries = db.rows("ledgerEntries");
    assert.ok(entries.length);
    for (const entry of entries) assert.equal(entry.shard, prepared.shard);
  }
});

test("readers outside the sync skip companies and people it prepared but has not written", async () => {
  const { writtenRows } = await import("../convex/lib/syncUnchanged.ts");
  const rows = [{ crmId: "live", lastSyncAt: fresh }, { crmId: "prepared", lastSyncAt: 0 }, { crmId: "legacy" }];
  assert.deepEqual(writtenRows(rows).map((r) => r.crmId), ["live", "legacy"]);
  const { "tam.ts": tam } = loadConvex(["tam.ts"]);
  const db = memoryDb({ crmAccounts: [
    { _id: "crmAccounts:a", orgId: "org1", domain: "a.test", annualRevenue: 5, lastSyncAt: fresh },
    { _id: "crmAccounts:b", orgId: "org1", domain: "b.test", annualRevenue: 7, lastSyncAt: 0 },
  ] });
  assert.equal(JSON.stringify(await tam.crmRevenue.handler({ db }, { orgId: "org1" })), JSON.stringify([{ domain: "a.test", annualRevenueCents: 5 }]));
});

const dealRow = { orgId: "org1", crmProvider: "hubspot", name: "Big", currency: "USD", closeDate: "2026-12-01", dealType: "new_business", revenueType: "one_time", isClosed: false, isWon: false, createdAt: 5 * DAY, updatedAt: 6 * DAY };

test("a deal HubSpot lost is archived once: its stage no longer counts as in use, and one a person restores stays", async () => {
  const sync = { connectedAt: DAY, fullSyncAt: 40 * DAY };
  const db = memoryDb({ integrations: [{ _id: "i1", orgId: "org1", provider: "hubspot", isActive: true, connectedAt: 2 * DAY }], objectDefs: [
    { _id: "defs:deal", orgId: "org1", apiName: "deal", picklistOptions: { stage: [{ value: "1495328624", label: "Unnamed stage ·8624", active: true }, { value: "proposal", label: "Proposal", active: true }] } },
  ], deals: [
    { _id: "deals:gone", ...dealRow, crmId: "g", stage: "1495328624", lastSyncAt: 20 * DAY },
    { _id: "deals:live", ...dealRow, crmId: "l", stage: "proposal", lastSyncAt: 40 * DAY },
  ] });
  const ctx = { db, scheduler: { runAfter: async () => {} } };
  const page = await hubspot.dealTotalsPage.handler(ctx, { orgId: "org1", cursor: null, sync });
  assert.deepEqual([...page.gone], ["g"]);
  const active = async () => {
    await hubspotImport.retireStages.handler(ctx, { orgId: "org1", connectedAt: DAY });
    return JSON.stringify(db.rows("objectDefs")[0]).match(/"active":(true|false)/g)?.map((a) => a.endsWith("true"));
  };
  const archive = () => hubspotImport.archiveGoneDeals.handler(ctx, { orgId: "org1", crmIds: ["g", "l"], sync });
  // Another portal connected since the sync: its answer says nothing about these deals.
  assert.equal(await archive(), 0);
  await db.patch("i1", { connectedAt: DAY });
  // A stage a live deal is in stays on, whatever the sync saw.
  assert.deepEqual(await active(), [true, true]);
  assert.equal(await archive(), 1);
  const [gone, live] = db.rows("deals");
  assert.ok(gone.archivedAt && gone.crmGoneAt);
  assert.equal(live.archivedAt, undefined);
  assert.deepEqual(await active(), [false, true]);
  await db.patch("deals:gone", { archivedAt: undefined });
  assert.equal(await archive(), 0);
});

test("a HubSpot stage id is never another pipeline's stage of the same name, in a sync or its history", async () => {
  const db = memoryDb({ organizations: [{ _id: "org1", name: "Org" }] });
  const ctx = { db, scheduler: { runAfter: async () => {} } };
  const at = Date.UTC(2026, 10, 1);
  const sync = (crmId: string, stage: string) => hubspot.upsertDeals.handler(ctx, { orgId: "org1", deals: [{ crmId, name: crmId, currency: "USD", closeDate: "2026-12-01", dealType: "new_business", revenueType: "one_time", isClosed: false, isWon: false, stage, rawData: { updatedAt: new Date(at).toISOString() } }] });
  const stageOf = (crmId: string) => db.rows("deals").find((d) => d.crmId === crmId)!.stage;
  // Renewals' stages are named while the sync is still running, before any deal in Sales' stages of those names is written.
  await sync("renewal", "1234505");
  await sync("renewal2", "1234506");
  const names = [["1234505", "Contract Sent"], ["contractsent", "Contract Sent"], ["1234506", "Qualified To Buy"], ["qualifiedtobuy", "Qualified To Buy"]].map(([id, label]) => ({ id, stage: { label } }));
  await hubspotImport.writeStageNames.handler(ctx, { orgId: "org1", names });
  await sync("sale", "contractsent");
  await sync("won", "closedwon");
  assert.deepEqual(["renewal", "sale", "won"].map(stageOf), ["1234505", "contractsent", "closed_won"]);
  await hubspotImport.writeHistory.handler(ctx, { orgId: "org1", rows: [{ object: "deal", crmId: "renewal2", field: "stage", value: "qualifiedtobuy", at: at - DAY, ref: "hubspot-history:deals:renewal2:dealstage:1" }] });
  const past = db.rows("ledgerEntries").flatMap((e: any) => e.body.assertions ?? []).filter((a: any) => a.fieldId === "stage" && a.validFrom === at - DAY);
  assert.deepEqual([...past.map((a: any) => a.value)], ["qualifiedtobuy"]);
});

test("owners held only on the deal row go on its stream once per workspace, dated before anything a CRM says", async () => {
  const db = memoryDb({
    organizations: [{ _id: "org1", name: "Org" }], users: [{ _id: "users:rep", orgId: "org1" }],
    deals: [{ _id: "deals:d1", ...dealRow, crmId: "d1", primaryRepId: "users:rep", lastSyncAt: 6 * DAY }, { _id: "deals:d2", ...dealRow, crmId: "d2", lastSyncAt: 6 * DAY }],
  });
  const ctx = { db, scheduler: { runAfter: async () => {} } };
  await dealsApi.seedOwners.handler(ctx, { orgId: "org1" });
  const owners = () => db.rows("recordRows").map((r) => (r.values as Record<string, unknown>).ownerId ?? null);
  assert.deepEqual(owners(), ["users:rep"]);
  assert.ok(db.rows("organizations")[0].dealOwnersSeededAt);
  // A CRM that clears the owner by its own clock, before Canon stored the deal, still clears it.
  await hubspot.upsertDeals.handler(ctx, { orgId: "org1", deals: [{ crmId: "d1", name: "Big", currency: "USD", closeDate: "2026-12-01", dealType: "new_business", revenueType: "one_time", isClosed: false, isWon: false, stage: "proposal", rawData: { updatedAt: new Date(3 * DAY).toISOString() } }] });
  assert.deepEqual(owners(), [null]);
  const entries = db.rows("ledgerEntries").length;
  await dealsApi.seedOwners.handler(ctx, { orgId: "org1" });
  assert.equal(db.rows("ledgerEntries").length, entries);
});
