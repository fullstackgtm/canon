import assert from "node:assert/strict";
import test from "node:test";
import { accessOf, type ObjectRule } from "../convex/lib/access.ts";
import { createFakeRecordClient, createMemoryRecordStore } from "../convex/lib/recordClient.ts";
import type { ContactRow } from "../convex/lib/recordContract.ts";
import { loadConvex, memoryDb } from "./convexHandlers.ts";

const orgId = "organizations:one";
const store = createMemoryRecordStore();
const client = createFakeRecordClient({ store });
const modules = loadConvex(["dataHealth.ts", "duplicates.ts", "tamInvestigations.ts"], {
  "lib.ts": m => ({ ...m, requireCap: () => ({ orgId, role: "admin" }) }),
  "permissions.ts": m => ({ ...m, accessFor: () => ({ rules: {} }) }),
  "records.ts": m => ({ ...m, callerClient: (ctx: { client: typeof client }) => ctx.client }),
});

function fixture() {
  const at = Date.now();
  return memoryDb({
    duplicateDismissals: [{ _id: "pair", orgId, object: "account", a: "z1", b: "z2" }],
    recordMerges: [
      { _id: "merge", orgId, mergedAt: at, undoneAt: at },
      { _id: "automatic", orgId, mergedAt: at, automaticAt: at, automatic: { rule: "email" } },
      { _id: "old", orgId, mergedAt: 0, undoneAt: at },
    ],
    stagedRuns: [{ _id: "stage", orgId, jobId: "backgroundJobs:2", newRows: { accounts: 0, contacts: 0 } }],
    backgroundJobs: [
      { status: "completed", counters: { people: 1, fillAttempt: 2 } },
      { status: "completed", counters: { accounts: 3, people: 0 } },
      { status: "completed", counters: { people: 6 } },
      { status: "failed", counters: { people: 0 } },
      { status: "completed", counters: { added: 1 }, phases: [{ key: "add" }] },
      { status: "failed", orgId: "organizations:other" },
    ].map((row, i) => ({ _id: "backgroundJobs:" + i, orgId, kind: "contact_sweep", completedAt: at, phases: [], ...row })),
    employmentChecks: ["live", "archived", "merged", "erased"].map(contactId => ({
      _id: "employmentChecks:" + contactId, orgId, at, contactId, accountId: "original",
      fullName: contactId, profile: "linkedin.com/in/Casey-Test", phase: "done", result: { kind: "listed" },
    })),
  });
}

async function report(db = fixture(), rules: ObjectRule[] = [], duplicates = false) {
  await store.putContacts(orgId, [{ id: "live" }, { id: "archived", deletedAt: 1 }, { id: "merged", mergedInto: "live" }]
    .map(row => ({ fullName: row.id, accountId: "original", linkedinUrl: "https://www.linkedin.com/in/casey-test/", updatedAt: 1, status: "new", ...row } as ContactRow)));
  const offline = { ...client, listDuplicates: async () => { throw Error(); } };
  const ctx = { db, client: duplicates ? client : offline, runQuery(ref: unknown, args: unknown) {
    const [, file, fn] = String(ref).split(".");
    if (fn === "activeKeys") return ["sales"];
    if (fn === "callerContext") return { orgId, access: accessOf({ role: "rep", userId: "rep", rules }) };
    return modules[file + ".ts"][fn].handler(ctx, args);
  } };
  return modules["dataHealth.ts"].read.handler(ctx, {});
}

test("workspace totals stay private when either register is narrowed", async () => {
  for (const object of ["account", "contact"]) assert.equal(await report(fixture(), [{ object, visibility: "own", unowned: false }]), null);
});

test("a duplicate outage leaves fill outcomes and checks on active people intact", async () => {
  const db = fixture();
  await db.insert("backgroundJobs", { orgId, kind: "contact_sweep", status: "completed", completedAt: Date.now(), phases: [] });
  const result = structuredClone(await report(db));
  assert.deepEqual(result.imports, { found: 2, empty: 1, failed: 1, stopped: 0, retried: 1, unsaved: 1 });
  assert.deepEqual(result.checks, { active: 1, checked: 1 });
  assert.equal(result.duplicates, null);
});

test("a dismissal beyond the duplicate page cannot inflate the lower bound", async () => {
  const accounts = Array.from({ length: 202 }, (_, i) => [1, 2].map(n => ({
    id: (i === 201 ? "z" : "a" + i) + n, name: "Company " + i, domain: "d" + i + n + ".example",
    fit: 0, segmentIds: [], status: "new" as const, updatedAt: 1, version: 1, source: "test",
  }))).flat();
  await store.putAccounts(orgId, accounts);
  const { companies, merges } = structuredClone((await report(fixture(), [], true)).duplicates);
  assert.deepEqual(merges, { total: 2, undone: 1 });
  assert.deepEqual(companies, { count: 201, exact: false });
});

test("a stopped search counts separately unless it kept matches", async () => {
  const db = fixture();
  for (const people of [0, 1]) await db.insert("backgroundJobs", { orgId, kind: "contact_sweep", status: "completed",
    completedAt: Date.now(), phases: [], counters: { stoppedByUser: 1, people } });
  const { imports } = await report(db);
  assert.deepEqual([imports.found, imports.empty, imports.stopped], [3, 1, 1]);
});

test("a scheduled retry is not a terminal failure even after its grace period", async () => {
  const db = fixture();
  await db.patch("backgroundJobs:3", { fillPlan: { retryAt: Date.now() - 86_400_000 } });
  assert.equal((await report(db)).imports.failed, 0);
});

test("a discarded review cannot turn an unsaved result into an empty search", async () => {
  const db = fixture();
  await db.patch("backgroundJobs:1", { counters: { people: 0 } });
  const run = await db.insert("stagedRuns", { orgId, jobId: "backgroundJobs:1", state: "discarded" });
  const { imports } = await report(db);
  assert.deepEqual([imports.found, imports.empty, imports.unsaved], [1, 1, 1]);
  for (const approval of [{ accounts: 1, contacts: 0 }, { accounts: 0, contacts: 1 }]) {
    await db.patch(run, { state: "approved", approval });
    assert.equal((await report(db)).imports.found, 2);
  }
});

test("past Map stops count as stopped unless they kept companies", async () => {
  const db = fixture();
  for (const [status, kept] of [["planning", 0], ["running", 0], ["running", 2]]) {
    const jobId = await db.insert("backgroundJobs", { orgId, kind: "contact_sweep", phases: [], counters: { cap_micro: 10 } });
    const investigationId = await db.insert("tamInvestigations", { orgId, jobId, status, events: [], counts: { kept } });
    await modules["tamInvestigations.ts"].stop.handler({ db }, { investigationId });
    await db.patch(jobId, { counters: { cap_micro: 10 } });
  }
  const { imports } = await report(db);
  assert.deepEqual([imports.stopped, imports.failed, imports.empty, imports.found], [2, 1, 1, 3]);
});
