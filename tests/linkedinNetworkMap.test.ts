import assert from "node:assert/strict";
import test from "node:test";
import { loadConvex, memoryDb } from "./convexHandlers.ts";
import { COMPANY_STALE_MS, needsNetworkHistory, networkEstimate, NETWORK_STALE_MS } from "../convex/lib/linkedin/networkMap.ts";

function harness(paid = false) {
  const loaded = loadConvex(["linkedinNetworkMap.ts"], {
    "lib.ts": real => ({ ...real, requireUser: async () => ({ _id: "member", orgId: "org", role: "manager" }), userBelongsToOrg: async () => true }),
    "credits.ts": real => ({ ...real, holdCredits: async () => ({ ok: true }), chargeHeldCredits: async () => null, settleHold: async () => null }),
    "lib/treg.ts": real => ({ ...real, paidCallsAllowed: () => paid }),
  })["linkedinNetworkMap.ts"];
  const db = memoryDb({ users: [{ _id: "member", orgId: "org" }], linkedinAccounts: [{ _id: "account", orgId: "org", userId: "member", status: "ok", publicIdentifier: "me", connectionCount: 2 }], linkedinNetworkMaps: [{ _id: "map", orgId: "org", userId: "member", accountId: "account", phase: "relations", run: "r", startedAt: 1, lease: "l", cap: 2, reserved: 0, spent: 0, done: 0, failed: 0, total: 0, after: "" }] });
  const ctx = { db, scheduler: { runAfter: async () => "schedule" } };
  return { loaded, ctx, db };
}

test("relations replay is idempotent, cleanup removes absent connections, local enrichment spends zero", async () => {
  const { loaded, ctx, db } = harness();
  await db.insert("linkedinNetworkEdges", { orgId: "org", userId: "member", publicIdentifier: "removed" });
  const args = { id: "map", lease: "l", items: [{ publicIdentifier: "colleague", headline: "Engineer" }] };
  await loaded.page.handler(ctx, args);
  await loaded.page.handler(ctx, args);
  assert.equal((await db.query("linkedinNetworkEdges").collect()).length, 2);
  assert.equal((await db.get("map"))?.total, 1);
  await loaded.claim.handler(ctx, { id: "map" });
  assert.equal((await db.query("linkedinNetworkEdges").collect()).length, 1);
  await loaded.claim.handler(ctx, { id: "map" });
  const j = await db.get("map");
  assert.equal(j?.phase, "done");
  assert.equal(j?.spent, 0);
  assert.equal(j?.reserved, 0);
  assert.equal(db.rows("linkedinNetworkColleagueIndexes").length, 1);
});

test("cancel waits for the lease and stops monthly refresh for completed mappings", async () => {
  const { loaded, ctx, db } = harness();
  await db.patch("map", { leaseUntil: Date.now() + 60000 });
  await loaded.cancel.handler(ctx, {});
  assert.equal(await loaded.claim.handler(ctx, { id: "map" }), null);
  await db.patch("map", { leaseUntil: 0 });
  await loaded.claim.handler(ctx, { id: "map" });
  assert.equal((await db.get("map"))?.phase, "cancelled");
  await db.patch("map", { phase: "done", cancel: false });
  await loaded.cancel.handler(ctx, {});
  assert.equal((await db.get("map"))?.phase, "cancelled");
});

test("refresh needs both stale history and a changed known headline; estimates include unknown connections", () => {
  const p = { jobs: [{}], fetchedAt: 0, headline: "Engineer" };
  assert.equal(needsNetworkHistory(p, "CEO", true, NETWORK_STALE_MS + 1), true);
  assert.equal(needsNetworkHistory(p, "Engineer", true, NETWORK_STALE_MS + 1), false);
  assert.equal(needsNetworkHistory(p, undefined, true, NETWORK_STALE_MS + 1), false);
  assert.equal(needsNetworkHistory(p, "CEO", true, 1), false);
  assert.equal(networkEstimate(100, 20, 120), 40);
  assert.equal(needsNetworkHistory({ jobs: [], fetchedAt: 10 }, undefined, false, 20), false);
  assert.equal(needsNetworkHistory({ jobs: [], fetchedAt: 0 }, undefined, false, NETWORK_STALE_MS + 1), true);
});

test("a member cannot see another member's network counts or mapping job", async () => {
  const { loaded, ctx, db } = harness();
  await db.insert("linkedinNetworkEdges", { orgId: "org", userId: "other", publicIdentifier: "private" });
  await db.insert("linkedinNetworkMaps", { orgId: "org", userId: "other", phase: "enrich", spent: 500 });
  await loaded.recount.handler(ctx, {});
  const startedAt = ((await db.query("linkedinNetworkCounts").collect())[0] as any).scan.startedAt;
  await loaded.recountPage.handler(ctx, { orgId: "org", userId: "member", startedAt });
  await loaded.recountPage.handler(ctx, { orgId: "org", userId: "member", startedAt });
  const s = await loaded.status.handler(ctx, {});
  assert.equal(s.stored, 0);
  assert.equal(s.job.spent, 0);
});


test("paid work reserves a slot before the call, excludes concurrent claims and stops at the cap", async (t) => {
  // The worker also refuses paid work under CI and on local stacks; clear both so the mocked switch decides.
  const saved = { CI: process.env.CI, CANONCRM_LOCAL_STACK: process.env.CANONCRM_LOCAL_STACK };
  delete process.env.CI; delete process.env.CANONCRM_LOCAL_STACK;
  t.after(() => { for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v; });
  const { loaded, ctx, db } = harness(true);
  await db.patch("map", { phase: "enrich", lease: undefined, leaseUntil: 0, cap: 1 });
  for (const publicIdentifier of ["a", "b"]) await db.insert("linkedinNetworkEdges", { orgId: "org", userId: "member", publicIdentifier, seenRun: "r" });
  const work = await loaded.claim.handler(ctx, { id: "map" });
  assert.equal(work.kind, "enrich");
  assert.equal(work.identifier, "me");
  assert.equal((await db.get("map"))?.after, "");
  assert.equal((await db.get("map"))?.ownDone, true);
  assert.equal((await db.get("map"))?.reserved, 1);
  assert.equal(await loaded.claim.handler(ctx, { id: "map" }), null);
  await loaded.finish.handler(ctx, { id: "map", lease: work.lease, ref: work.ref, costMicro: 2500, failed: false });
  assert.equal((await db.get("map"))?.spent, 1);
  assert.equal(await loaded.claim.handler(ctx, { id: "map" }), null);
  assert.equal((await db.get("map"))?.phase, "done");
  assert.equal((await db.get("map"))?.reserved, 1);
});


test("the confirmed estimate includes the member's missing history", async () => {
  const { loaded, ctx, db } = harness();
  assert.equal((await loaded.status.handler(ctx, {})).estimate, 3);
  await db.insert("linkedinNetworkProfiles", { orgId: "org", publicIdentifier: "me", jobs: [{}], fetchedAt: Date.now() });
  assert.equal((await loaded.status.handler(ctx, {})).estimate, 2);
});

test("counts come from a bounded background recount, never a full scan in status", async () => {
  const { loaded, ctx, db } = harness();
  for (let i = 0; i < 1200; i++) await db.insert("linkedinNetworkEdges", { orgId: "org", userId: "member", publicIdentifier: `p${String(i).padStart(4, "0")}` });
  const now = Date.now();
  const profile = (publicIdentifier: string, ids: string[]) => db.insert("linkedinNetworkProfiles", { orgId: "org", publicIdentifier, jobs: ids.map(cid => ({ cid })), fetchedAt: now });
  await profile("p0000", ["101", "102"]);
  await profile("p1199", ["101", "103"]);
  await profile("me", ["102", "104"]);
  await db.insert("linkedinNetworkCompanies", { orgId: "org", companyId: "102", headcount: null, fetchedAt: now });
  await db.insert("linkedinNetworkCompanies", { orgId: "org", companyId: "103", headcount: 100, fetchedAt: now - COMPANY_STALE_MS });
  await db.insert("linkedinNetworkCompanies", { orgId: "other", companyId: "104", headcount: 100, fetchedAt: now });
  await db.patch("map", { phase: "done" });
  assert.equal((await loaded.status.handler(ctx, {})).counting, true);
  await assert.rejects(loaded.start.handler(ctx, { confirmedCap: 3 }), /still counting/);
  await loaded.recount.handler(ctx, {});
  const startedAt = ((await db.query("linkedinNetworkCounts").collect())[0] as any).scan.startedAt;
  let pages = 0;
  while (((await db.query("linkedinNetworkCounts").collect())[0] as any).scan) {
    assert.ok(pages++ < 200);
    await loaded.recountPage.handler(ctx, { orgId: "org", userId: "member", startedAt, memberIdentifier: "me" });
  }
  assert.ok(pages > 1);
  const s = await loaded.status.handler(ctx, {});
  assert.deepEqual([s.counting, s.stored, s.missing, s.missingCompanies], [false, 1200, 1198, 3]);
  assert.equal(s.estimate, 1198 + 3);
  // A run that changed data after an in-flight scan started restarts that scan instead of publishing it.
  await db.patch((await db.query("linkedinNetworkCounts").collect() as any)[0]._id, { scan: { after: "", stored: 0, missing: 0, stale: 0, startedAt: Date.now() - 1000 } });
  await db.patch("map", { updatedAt: Date.now() });
  await loaded.recount.handler(ctx, {});
  const restarted = ((await db.query("linkedinNetworkCounts").collect())[0] as any).scan.startedAt;
  assert.ok(restarted > startedAt);
});

test("company lookups share the history cap, skip fresh rows and advance past failures", async (t) => {
  const saved = { CI: process.env.CI, CANONCRM_LOCAL_STACK: process.env.CANONCRM_LOCAL_STACK };
  delete process.env.CI; delete process.env.CANONCRM_LOCAL_STACK;
  t.after(() => { for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v; });
  const { loaded, ctx, db } = harness(true);
  await db.patch("map", { phase: "enrich", lease: undefined, cap: 4 });
  await db.insert("linkedinNetworkEdges", { orgId: "org", userId: "member", publicIdentifier: "a" });
  const now = Date.now();
  const first = await loaded.claim.handler(ctx, { id: "map" });
  assert.equal(first.kind, "enrich");
  for (const [publicIdentifier, ids] of [["me", ["101", "102", "103", "104", "105"]], ["a", ["101", "103"]]] as const) {
    await db.insert("linkedinNetworkProfiles", { orgId: "org", publicIdentifier, jobs: ids.map(cid => ({ cid })), fetchedAt: now });
  }
  await db.insert("linkedinNetworkCompanies", { orgId: "org", companyId: "101", headcount: null, source: "empty", fetchedAt: now });
  await loaded.finish.handler(ctx, { id: "map", lease: first.lease, ref: first.ref, costMicro: 1000, failed: false });
  for (let i = 0; i < 3; i++) assert.equal(await loaded.claim.handler(ctx, { id: "map" }), null);
  const empty = await loaded.claim.handler(ctx, { id: "map" });
  assert.deepEqual([empty.kind, empty.companyId], ["company", "102"]);
  assert.equal(await loaded.claim.handler(ctx, { id: "map" }), null);
  await loaded.finish.handler(ctx, { id: "map", lease: empty.lease, ref: empty.ref, costMicro: 1500, failed: false, company: { headcount: null, source: "empty" } });
  const failed = await loaded.claim.handler(ctx, { id: "map" });
  assert.equal(failed.companyId, "103");
  // Simulate a dead action. The watchdog advances without replaying the reserved request.
  await db.patch("map", { leaseUntil: 0 });
  const next = await loaded.claim.handler(ctx, { id: "map" });
  assert.equal(next.companyId, "104");
  await loaded.finish.handler(ctx, { id: "map", lease: next.lease, ref: next.ref, costMicro: 1000, failed: false, company: { headcount: 500, source: "blitz" } });
  assert.equal(await loaded.claim.handler(ctx, { id: "map" }), null);
  const job = await db.get("map");
  assert.deepEqual([job?.phase, job?.reserved, job?.spent], ["done", 4, 3]);
  const companies = db.rows("linkedinNetworkCompanies");
  assert.deepEqual(companies.map(row => [row.companyId, row.headcount]), [["101", null], ["102", null], ["104", 500]]);
});
