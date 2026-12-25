import assert from "node:assert/strict";
import { test } from "node:test";
import { accessOf } from "../convex/lib/access.ts";
import { loadConvex, memoryDb } from "./convexHandlers.ts";

const handlers = loadConvex(["activity.ts", "lib/runs.ts"], {
  "lib.ts": (real) => ({ ...real, getCurrentUser: async (ctx: { user: unknown }) => ctx.user }),
});
const { feed, background } = handlers["activity.ts"];
const { runsRead } = handlers["lib/runs.ts"] as unknown as typeof import("../convex/lib/runs.ts");

test("run history drains every ledger beyond the old caps without crossing organizations", async () => {
  const sources = {
    artifacts: ["cliArtifacts", { kind: "signal_run", updatedAt: 1, document: {}, label: "Evidence" }],
    cli: ["cliRuns", { command: "audit", status: "error", createdAt: 1 }],
    sync: ["integrationSyncRuns", { provider: "hubspot", status: "success", startedAt: 1 }],
    audit: ["operationAuditLog", { verb: "plan", operation: "apply", status: "success", createdAt: 1 }],
    health: ["healthSnapshots", { at: 1, score: 100 }],
    jobs: ["backgroundJobs", { title: "Populate", status: "completed", startedAt: 1, updatedAt: 1, phases: [] }],
  } as const;
  const db = memoryDb(Object.fromEntries(Object.values(sources).map(([table, fields]) => [table,
    Array.from({ length: 122 }, (_, i) => ({ ...fields, _id: `${table}:${i}`, orgId: i === 121 ? "other" : "org" })),
  ])));
  const ctx = { db, user: { orgId: "org", role: "admin" } };
  for (const source of Object.keys(sources)) {
    let cursor: string | null = null;
    const ids: string[] = [];
    for (let request = 0; request < 16; request++) {
      const result = await feed.handler(ctx, { source, paginationOpts: { numItems: 50, cursor } });
      const page = Array.isArray(result) ? result : result.page;
      if (!Array.isArray(result)) assert.ok(page.length <= 50);
      ids.push(...page.map((row: { id: string }) => row.id));
      if (Array.isArray(result) || result.isDone) break;
      cursor = result.continueCursor;
    }
    assert.equal(ids.length, 121, source);
    assert.equal(new Set(ids).size, 121, source);
    assert.ok(!ids.some((id) => id.endsWith(":121")), source);
  }
  const unauthenticated = await feed.handler({ db, user: null }, { source: "jobs", paginationOpts: { numItems: 50, cursor: null } });
  assert.equal(unauthenticated.page.length, 0);
  assert.equal(unauthenticated.isDone, true);
});

test("CLI deduplication finds retained output independently of artifact pages", async () => {
  const db = memoryDb({
    cliRuns: [{ _id: "cli", orgId: "org", command: "signals discover", status: "success", counts: { signals: 1 }, startedAt: 2000, finishedAt: 3000 }],
    cliArtifacts: [{ _id: "artifact", orgId: "org", kind: "signal_run", updatedAt: 2500 }],
  });
  const args = { source: "cli", paginationOpts: { numItems: 50, cursor: null } };
  const ctx = { db, user: { orgId: "org" } };
  assert.equal((await feed.handler(ctx, args)).page.length, 0);
  await db.patch("artifact", { orgId: "other" });
  assert.equal((await feed.handler(ctx, args)).page.length, 1);
});

test("activity shows the latest failed sync for this workspace and clears it after recovery", async () => {
  const sync = { orgId: "org", provider: "hubspot", startedAt: Date.now(), status: "error", error: "provider detail" };
  const db = memoryDb({ integrationSyncRuns: [
    { ...sync, _id: "old" },
    { ...sync, _id: "partial", status: "partial" },
    { ...sync, _id: "other", orgId: "another" },
  ] });
  const ctx = { db, user: { orgId: "org", role: "admin" } };
  const rows = await background.handler(ctx, {});
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, "partial");
  assert.equal(rows[0].status, "failed");
  assert.equal(rows[0].href, "/dashboard/integrations/hubspot");
  assert.ok(!JSON.stringify(rows).includes("provider detail"));
  const retryId = await db.insert("integrationSyncRuns", { ...sync, integrationId: "hubspot1", status: "in_progress" });
  const retry = await background.handler(ctx, {});
  assert.equal(retry.length, 1);
  assert.equal(retry[0].status, "processing");
  await db.patch(retryId, { status: "success" });
  const recovered = await background.handler(ctx, {});
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].status, "completed");
});

test("a running sync is the first only for a CRM that no sync has read in full since it was connected", async () => {
  const now = Date.now();
  const running = (provider: string) => ({ _id: `${provider}-run`, orgId: "org", provider, status: "in_progress", startedAt: now });
  const db = memoryDb({
    integrations: ["hubspot", "salesforce", "granola"].map((provider) => ({ _id: provider, orgId: "org", provider, connectedAt: now - 1000 })),
    integrationSyncRuns: [
      ...["hubspot", "salesforce", "granola"].map(running),
      { _id: "before", orgId: "org", provider: "hubspot", status: "success", startedAt: now - 5000 },
      { _id: "failed", orgId: "org", provider: "hubspot", status: "error", startedAt: now - 500 },
    ],
  });
  const first = async () => (await background.handler({ db, user: { orgId: "org", role: "admin" } }, {})).flatMap((e: { firstSync?: string }) => e.firstSync ?? []).sort();
  assert.deepEqual([...await first()], ["hubspot", "salesforce"]);
  await db.insert("integrationSyncRuns", { orgId: "org", provider: "hubspot", status: "partial", startedAt: now - 400 });
  await db.patch("salesforce", { syncCursors: { fullSyncAt: now } });
  assert.deepEqual([...await first()], []);
});

test("the tray, run history and a module's run read keep an import's row values from members who can't run that import", async () => {
  const at = Date.now() - 1000;
  const job = { orgId: "org", kind: "contact_sweep", title: "Import", status: "failed", href: "/dashboard/records/contact", startedAt: at, updatedAt: at,
    phases: [{ key: "rows", label: "Rows", status: "failed" }], detail: "Row 3: lee@north.test", error: "Unknown owner ada@north.test" };
  const db = memoryDb({
    users: [
      { _id: "importer", orgId: "org", role: "manager", isActive: true },
      { _id: "noDeals", orgId: "org", role: "ops", isActive: true },
      { _id: "reader", orgId: "org", role: "viewer", isActive: true },
    ],
    orgRoles: [
      { _id: "r1", orgId: "org", key: "ops", capabilities: ["imports.run"] },
      { _id: "r2", orgId: "org", key: "viewer", capabilities: [] },
    ],
    backgroundJobs: [
      { ...job, _id: "people", csvObject: "contact" },
      { ...job, _id: "deals", csvObject: "deal" },
      { ...job, _id: "legacy" },
      { ...job, _id: "sweep", phases: [], detail: "Found 3 people", error: "Provider busy" },
    ],
  });
  const seen = async (userId: string) => {
    const member = await db.get(userId);
    const role = db.rows("orgRoles").find((r) => r.key === member!.role);
    const ctx = { db, user: { ...member, ...(role ? { capabilities: role.capabilities } : {}) } };
    const reads = {
      feed: (await feed.handler(ctx, { source: "jobs", paginationOpts: { numItems: 50, cursor: null } })).page,
      tray: await background.handler(ctx, {}),
      module: await runsRead(ctx as never, "org" as never, accessOf({ userId, role: member!.role as never }), ["detail", "error"], "runs.between", {}, 50),
    };
    return Object.values(reads).map((rows) => (rows as { id: string }[]).filter((r) => /north\.test|Found 3/.test(JSON.stringify(r))).map((r) => r.id).sort());
  };
  const everywhere = (ids: string[]) => [ids, ids, ids];
  assert.deepEqual(structuredClone(await seen("importer")), everywhere(["deals", "legacy", "people", "sweep"]));
  assert.deepEqual(structuredClone(await seen("noDeals")), everywhere(["legacy", "people", "sweep"]));
  assert.deepEqual(structuredClone(await seen("reader")), everywhere(["sweep"]));
  const system = await runsRead({ db } as never, "org" as never, accessOf({ userId: "system", role: "admin" }), ["detail", "error"], "runs.between", {}, 50);
  assert.ok(!JSON.stringify(system).includes("north.test"));
});
