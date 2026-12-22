import assert from "node:assert/strict";
import test from "node:test";
import { loadConvex, memoryDb } from "./convexHandlers.ts";
import { readWorkspace, workspaceAudit, workspacePlan } from "../convex/lib/workspaceAudit.ts";
import { defaultPolicy } from "../engine/src/audit.ts";
import { duplicateAccountDomainRule } from "../engine/src/rules.ts";

const modules = loadConvex(["clerkOrgDeletion.ts", "integrations.ts", "workspaceAuditActions.ts", "hygiene.ts", "opportunities.ts", "healthSnapshots.ts"], {
  "lib/recipes.ts": real => ({ ...real, modelSettings: async () => ({ policy: {}, disabledRules: [] }) }),
}, { Buffer });
const orgId = "org";
const rule = "missing-deal-account";
const deal = { orgId, name: "Sale", updatedAt: Date.now(), amount: 100, primaryRepId: "owner" };
function fixture(tables: Parameters<typeof memoryDb>[0]) {
  const db = memoryDb({ organizations: [{ _id: orgId }], users: [{ _id: "owner", orgId, role: "rep", isActive: true }], ...tables });
  const run = (ref: unknown, args: unknown): Promise<any> => {
    const [, file, fn] = String(ref).split(".");
    return modules[file + ".ts"][fn].handler(ctx, args);
  };
  let next = 0;
  const jobs = new Map<string, { delay: number; ref: string; args: unknown }>();
  const scheduler = {
    runAfter(delay: number, ref: unknown, args: unknown) {
      const id = String(++next);
      jobs.set(id, { delay, ref: String(ref), args });
      return id;
    },
    cancel: (id: string) => jobs.delete(id),
  };
  const fire = async (name: string) => {
    const job = [...jobs].find(([, job]) => job.ref.endsWith(name));
    assert.ok(job);
    jobs.delete(job[0]);
    return run(job[1].ref, job[1].args);
  };
  const system = { get: (id: string) => jobs.has(id) ? { state: { kind: "pending" } } : null };
  const ctx = { db: { ...db, system }, scheduler, runQuery: run, runMutation: run, runAction: run };
  const manual = () => run("internal.healthSnapshots.beginManual", { orgId });
  return { db, run, manual, jobs, fire, preview: (selected = rule) => run("internal.workspaceAuditActions.preview", { orgId, rule: selected }) };
}

test("the storage cap never resolves still-failing opportunities outside the sample", async () => {
  const { db, run } = fixture({
    deals: Array.from({ length: 502 }, (_, i) => ({ ...deal, name: String(i), _id: String(i) })),
    crmOpportunities: ["planned", "open", "open"].map((status, i) => ({
      _id: "row" + i, orgId, rule, status, objectId: String(i + 500), snapshotAt: 1,
    })),
  });
  const { checkId } = await run("internal.healthSnapshots.beginManual", { orgId });
  await run("internal.workspaceAuditActions.capture", { orgId, checkId, source: "manual" });
  assert.deepEqual(db.rows("crmOpportunities").slice(0, 3).map(r => r.status), ["planned", "open", "resolved"]);
  assert.equal(db.rows("crmOpportunities").filter(r => r.rule === rule).length, 503);
});

test("overlapping checks coalesce, even with a future CLI score, and expire stale writers", async () => {
  const { db, run, jobs, manual, fire } = fixture({
    healthSnapshots: [{ _id: "cli", source: "cli", orgId, at: Date.now() + 1000000, score: 1 }],
    deals: [{ ...deal, _id: "d" }],
  });
  const first = await manual();
  assert.equal((await manual()).message, "A check is already running");
  assert.equal((await manual()).lastReading, null);
  await run("internal.workspaceAuditActions.capture", { orgId, source: "manual", checkId: first.checkId });
  assert.equal(db.rows("healthSnapshots").length, 2);
  assert.equal(db.rows("crmOpportunities").length, 1);
  assert.equal(jobs.size, 1);
  await fire("captureForOrg");
  const stale = { orgId, rule, checkId: first.checkId };
  await assert.rejects(run("internal.opportunities.upsertIncomingRule", { ...stale, opportunities: [] }), /check has ended/);
  await assert.rejects(run("internal.opportunities.cleanupResolvedRulePage", stale), /check has ended/);
  await assert.rejects(run("internal.opportunities.resolveVanishedRulePage", { ...stale, ids: [] }), /check has ended/);
  await assert.rejects(run("internal.healthSnapshots.finish", stale), /check has ended/);
  await db.delete("d");
  await fire("workspaceAuditActions.capture");
  assert.equal(db.rows("crmOpportunities")[0].status, "resolved");
  assert.equal(db.rows("healthSnapshots").length, 3);
  assert.equal(jobs.size, 0);
  assert.equal(db.rows("healthChecks").length, 0);
});

test("a thrown check immediately releases its place, keeps the retry and surfaces the error", async () => {
  const { manual, jobs, run } = fixture({ deals: [{ ...deal, _id: "invalid", updatedAt: Number.MAX_VALUE }] });
  const { checkId } = await manual();
  await assert.rejects(run("internal.workspaceAuditActions.capture", { orgId, source: "manual", checkId }), /Invalid time value/);
  assert.equal(jobs.size, 1);
  assert.equal([...jobs.values()].find(j => j.ref.endsWith("captureForOrg"))?.delay, 5 * 60000);
  assert.ok((await manual()).checkId);
});

test("backfill counts future readings separately from duplicate timestamps and leaves them out", async () => {
  const { db, run } = fixture({});
  const entry = { score: 100, findings: 0, weightedFindings: 0, records: { accounts: 0, contacts: 0, deals: 0, total: 0 },
    severityCounts: { info: 0, warning: 0, critical: 0 }, byObjectType: {}, byRule: {} };
  const result = await run("internal.healthSnapshots.insertBackfillEntries", {
    orgId, entries: [1, 1, Date.now() + 60000].map(at => ({ ...entry, at })),
  });
  assert.deepEqual({ ...result }, { inserted: 1, deduped: 1, skippedFuture: 1 });
  assert.deepEqual(db.rows("healthSnapshots").map(r => r.at), [1]);
});

test("a dead check and dead retries expire and back off, while a manual completion cancels a wait", async () => {
  const { db, run, manual, fire, jobs } = fixture({});
  await manual();
  for (const delay of [5, 15, 45]) {
    await fire("expire");
    assert.equal([...jobs.values()].find(j => j.ref.endsWith("captureForOrg"))?.delay, delay * 60000);
    await fire("captureForOrg");
  }
  await fire("expire");
  assert.equal(db.rows("healthChecks").length, 0);
  await manual();
  await fire("expire");
  const waiting = db.rows("healthChecks")[0]._id;
  const { checkId } = await manual();
  await run("internal.workspaceAuditActions.capture", { orgId, source: "manual", checkId });
  await run("internal.healthSnapshots.captureForOrg", { orgId, waiting });
  assert.equal(db.rows("healthChecks").length, 0);
  assert.ok(![...jobs.values()].some(j => j.ref.endsWith("captureForOrg")));
});

test("workspace deletion cancels a waiting retry and a late wake cannot recreate it", async () => {
  const { db, manual, fire, jobs, run } = fixture({ organizations: [{ _id: orgId, clerkOrgId: "clerk" }] });
  await manual();
  await fire("expire");
  const waiting = db.rows("healthChecks")[0]._id;
  await run("internal.clerkOrgDeletion.deleteFromClerk", { clerkOrgId: "clerk" });
  assert.ok(![...jobs.values()].some(job => job.ref.endsWith("captureForOrg")));
  await run("internal.healthSnapshots.captureForOrg", { orgId, waiting });
  assert.equal(db.rows("healthChecks").length, 0);
});

const crm = { _id: "crm", orgId, provider: "hubspot", isActive: true, connectedAt: 1 };
const sync = { orgId, integrationId: "crm", provider: "hubspot", startedAt: 5, finishedAt: 10 };
for (const status of ["in_progress", "error"]) {
  test(`a first import with status ${status} prevents comparisons`, async () => {
    const { preview } = fixture({
      integrations: [crm],
      integrationSyncRuns: [{ ...sync, _id: "sync", status, startedAt: Date.now() }],
      deals: [{ ...deal, _id: "d" }],
    });
    const result = await preview();
    assert.equal(result.coverage.reason, status === "in_progress" ? "syncing" : "failed");
    assert.equal(result.coverage.attempts ?? 1, status === "in_progress" ? 2 : 1);
    assert.ok(result.coverage.skippedRules.includes(rule));
    assert.equal(result.totalOperations, 0);
  });
}

test("previous imports keep a score and plans with a dated warning after failure or skipped deals", async () => {
  for (const status of ["error", "partial"]) {
    const { db, manual, run } = fixture({
      integrations: [crm],
      integrationSyncRuns: [
        ...(status === "error" ? [{ ...sync, _id: "import", status: "success" }] : []),
        { ...sync, _id: "latest", startedAt: 20, finishedAt: 30, status },
      ],
      deals: [{ ...deal, _id: "d" }],
    });
    const { checkId } = await manual();
    const result = await run("internal.workspaceAuditActions.capture", { orgId, checkId, source: "manual" });
    assert.equal(typeof result.score, "number");
    assert.match(result.coverage.notes[0], /HubSpot.*1970-01-01/);
    assert.equal(db.rows("crmOpportunities").length, 1);
    assert.equal((await run("internal.workspaceAuditActions.createPlan", { orgId, rule, userId: "owner" })).status, "created");
  }
});

test("a heartbeat keeps the current connection live, stale and disconnected runs do not", async () => {
  const { db, preview } = fixture({
    integrations: [crm],
    integrationSyncRuns: [{ ...sync, _id: "old", status: "success" }, { ...sync, _id: "busy", status: "in_progress", progress: { heartbeatAt: Date.now() } }],
  });
  assert.equal((await preview()).coverage.reason, "syncing");
  await db.patch("busy", { progress: undefined });
  assert.equal((await preview()).coverage.complete, true);
  await db.patch("busy", { progress: { heartbeatAt: Date.now() } });
  await db.patch("crm", { isActive: false });
  assert.equal((await preview()).coverage.complete, true);
});

test("a person's company choice wins and shares links and identities across CRM mirrors and merged IDs", async () => {
  const { preview } = fixture({
    canonEntities: ["shared", "old", "another"].map(_id => ({ _id, orgId, entityType: "account", mergedInto: _id === "old" ? "shared" : undefined })),
    canonExternalIds: [
      ["record:account", "acc_choice", "old"], ["hubspot:account", "1", "shared"],
      ["salesforce:account", "2", "shared"], ["hubspot:account", "3", "another"],
    ].map(([provider, externalId, entityId], i) => ({ _id: "id" + i, orgId, provider, externalId, entityId })),
    crmAccounts: ["1", "2", "3"].map(crmId => ({
      _id: crmId, orgId, crmId, provider: crmId === "2" ? "salesforce" : "hubspot", lastSyncAt: 1, name: crmId,
    })),
    deals: [{ ...deal, _id: "a", companyId: "acc_choice", accountId: "3" }, { ...deal, _id: "b", accountId: "2" }],
  });
  const result = await preview("orphan-account");
  assert.equal(result.byRule[rule], 0);
  assert.equal(result.byRule["duplicate-open-deal"], 1);
  assert.equal(result.byRule["account-single-source"], 1);
  assert.deepEqual(Array.from(result.plan.findings, (f: { objectId: string }) => f.objectId), ["3"]);
});

test("deep merges reach the surviving company and broken or cyclic chains keep the last valid link", async () => {
  const { run } = fixture({
    canonEntities: [
      ...Array.from({ length: 12 }, (_, i) => ({ _id: "e" + i, orgId, entityType: "account", mergedInto: i < 11 ? "e" + (i + 1) : undefined })),
      { _id: "cycle", orgId, entityType: "account", mergedInto: "end" },
      { _id: "end", orgId, entityType: "account", mergedInto: "cycle" },
      { _id: "broken", orgId, entityType: "account", mergedInto: "missing" },
    ],
    canonExternalIds: ["e0", "cycle", "broken"].map(entityId => ({
      _id: "claim" + entityId, orgId, provider: "record:account", externalId: "acc_" + entityId, entityId,
    })),
    deals: ["e0", "cycle", "broken"].map(id => ({ ...deal, _id: "deal" + id, companyId: "acc_" + id })),
  });
  const page = await run("internal.hygiene.auditPage", { orgId, cursor: null, limit: 10, table: "deals" });
  assert.deepEqual(JSON.parse(page.json).map((row: { accountId: string }) => row.accountId), ["e11", "end", "broken"]);
});

test("a merge longer than one query still links the deal to the surviving mirror after a page split", async () => {
  const { preview } = fixture({
    canonEntities: Array.from({ length: 1100 }, (_, i) => ({
      _id: "e" + i, orgId, entityType: "account", mergedInto: i < 1099 ? "e" + (i + 1) : undefined,
    })),
    canonExternalIds: [
      { _id: "old", orgId, provider: "record:account", externalId: "acc_old", entityId: "e0" },
      { _id: "new", orgId, provider: "hubspot:account", externalId: "new", entityId: "e1099" },
    ],
    deals: [{ ...deal, _id: "a", companyId: "acc_old" }, { ...deal, _id: "b" }],
    crmAccounts: [{ _id: "mirror", orgId, provider: "hubspot", crmId: "new", name: "New", lastSyncAt: 1 }],
  });
  const result = await preview("orphan-account");
  assert.equal(result.coverage.complete, true);
  assert.equal(result.byRule["orphan-account"], 0);
  assert.equal(result.byRule[rule], 1);
});

test("a register-only link counts but a malformed company ID does not", async () => {
  const { preview } = fixture({ deals: [{ ...deal, _id: "d", companyId: "acc_register" }, { ...deal, _id: "bad", companyId: "invalid" }] });
  const result = await preview();
  assert.equal(result.totalOperations, 1);
  assert.equal(result.plan.operations[0].objectId, "bad");
});

test("a large merge cannot hide a later pair and survivor ranking uses fields omitted from audit pages", async () => {
  const accounts = Array.from({ length: 3000 }, (_, i) => ({ _id: String(i), orgId, name: "Large".repeat(30), domain: "large.test", lastSyncAt: 1 }));
  const pair = ["first", "rich"].map(_id => ({ _id, name: _id, orgId, domain: "pair.test", lastSyncAt: 1, industry: _id === "rich" ? "Retail" : undefined }));
  const { db, run } = fixture({ crmAccounts: [...accounts, ...pair] });
  const plan = await run("internal.workspaceAuditActions.createPlan", { orgId, rule: "duplicate-account-domain", userId: "owner" });
  assert.equal(plan.storedOperationCount, 1);
  assert.equal(plan.operationCount, 2);
  const operation = db.rows("patchOperations")[0];
  assert.equal(operation.objectId, "first");
  assert.equal((operation.suggestion as { suggestedValue: string }).suggestedValue, "rich");
});

test("deal ownership follows active membership outside a user's home workspace", async () => {
  const { preview } = fixture({
    users: [{ _id: "owner", orgId: "other", isActive: true }],
    orgMemberships: [{ _id: "secondary", orgId, userId: "owner", isActive: true, role: "rep" }],
    deals: [{ ...deal, _id: "d" }, { ...deal, _id: "d2", primaryRepId: "absent" }],
  });
  const result = await preview("missing-deal-owner");
  assert.deepEqual(Array.from(result.plan.operations, (op: { objectId: string }) => op.objectId), ["d2"]);
});

test("plan storage skips family notices and groups too large for a Convex array", async () => {
  const accounts = [
    { id: "a", name: "Parent", domain: "family.test" }, { id: "b", parentAccountId: "a", name: "Child", domain: "family.test" },
    ...Array.from({ length: 9000 }, (_, i) => ({ id: String(i), name: "Large", domain: "large.test" })),
    { id: "c", name: "First", domain: "pair.test" }, { id: "d", name: "Second", domain: "pair.test" },
  ];
  const read = await readWorkspace(async (table, cursor, limit) => {
    const page = table === "accounts" ? accounts.slice(Number(cursor), Number(cursor) + limit) : [];
    return { json: JSON.stringify(page), scanned: page.length, split: false, isDone: page.length < limit, continueCursor: String(Number(cursor) + page.length) };
  });
  const audit = workspaceAudit(read, defaultPolicy(), [duplicateAccountDomainRule]);
  const options = { limit: 1, operationsOnly: true };
  const { plan, totalOperations } = workspacePlan(audit, options);
  assert.equal(totalOperations, 2);
  assert.deepEqual(plan.operations.map(op => op.objectId), ["c"]);
  assert.deepEqual(plan.findings.map(f => f.id), plan.operations[0].findingIds);
});

test("unwritten records protect their links without becoming audit subjects", async () => {
  const { preview } = fixture({
    crmAccounts: [{ _id: "account", orgId, name: "Account", lastSyncAt: 1 }, { _id: "stub", orgId, name: "Stub", lastSyncAt: 0 }],
    crmContacts: [{ _id: "person", orgId, accountId: "account", lastSyncAt: 0 }],
    deals: [{ ...deal, _id: "d", accountId: "stub" }],
  });
  const result = await preview();
  assert.equal(result.coverage.complete, true);
  for (const check of [rule, "orphan-account", "active-deal-account-without-contacts"]) assert.equal(result.byRule[check], 0);
});

test("an oversized UTF-8 projection is retried without sending its rows", async () => {
  const { run } = fixture({ deals: Array.from({ length: 2000 }, (_, i) => ({ ...deal, _id: String(i), name: "商".repeat(190) })) });
  const result = await run("internal.hygiene.auditPage", { orgId, cursor: null, limit: 2000, table: "deals" });
  assert.ok(result.split && result.scanned === 0 && result.json === "[]");
});

test("a full final page at the budget can be followed by an empty page", async () => {
  const read = await readWorkspace(async (table, cursor) => {
    const more = table === "deals" && !cursor;
    return { json: more ? '[{"id":"d"}]' : "[]", scanned: more ? 1 : 0, split: false, isDone: !more, continueCursor: "end" };
  }, 1);
  assert.equal(read.coverage.complete, true);
});

test("post-sync archivers request another check only when they archived a deal", async () => {
  const actions = loadConvex(["hubspotImportActions.ts", "dealCopiesActions.ts"], {
    "hubspotActions.ts": real => ({ ...real, accessTokenForOrg: async () => ({}) }),
    "lib/hubspotFixture.ts": real => ({ ...real, fixtureFetch: () => undefined }),
    "../engine/src/sync/hubspotImport/client.ts": real => ({
      ...real, createHubspotImportClient: () => ({
        missing: () => ["gone"], propertyOf: () => new Map([["copy", "original"]]),
      }),
    }),
    "lib/heldWakes.ts": real => ({ ...real, bulkWaker: () => ({ write: (fn: () => unknown) => fn(), finish: () => {} }) }),
  });
  for (const archived of [0, 1]) {
    const scheduled: string[] = [];
    const ctx = {
      runQuery: async () => ({ deals: ["copy"], connectedAt: 1, cursor: null }),
      runMutation: async () => archived,
      scheduler: { runAfter: async (_: number, ref: unknown) => scheduled.push(String(ref)) },
    };
    await actions["hubspotImportActions.ts"].archiveGone.handler(ctx, { orgId, crmIds: ["gone"], sync: { connectedAt: 1 } });
    await actions["dealCopiesActions.ts"].archiveCopies.handler(ctx, { orgId });
    assert.deepEqual(scheduled, Array(archived * 2).fill("internal.healthSnapshots.captureForOrg"));
  }
});
