import assert from "node:assert/strict";
import test from "node:test";
import { loadConvex, memoryDb } from "./convexHandlers.ts";
import { emptySpec } from "../convex/lib/icps.ts";
import { createFakeRecordClient, createMemoryRecordStore } from "../convex/lib/recordClient.ts";
import { accountDims, cellFromKey, cellKey, contactDims, departmentOf, facetOf, keywordsPass, NONE, seniorityOf, totalsOf, type Cell } from "../convex/lib/staging.ts";

test("titles map to a level and a department", () => {
  assert.deepEqual(["VP Sales", "Vice President of Sales", "Director of RevOps", "Founder & CEO", "Account Executive",
    "President & Chief Operating Officer", "Chief Technical Officer", "Chief Information Officer", "Chief Human Resource Officer", "Chief of Staff", "Chief Information Officer & General Counsel",
    "VP of Information Technology", "VP, Information Systems & Technology", "VP Technology", "Software Engineer, Information Technology"].map((t) => [seniorityOf(t), departmentOf(t)]), [
    ["vp", "Sales"], ["vp", "Sales"], ["director", "Revenue operations"], ["founder", NONE], [NONE, "Sales"],
    ["cxo", "Operations"], ["cxo", "Engineering"], ["cxo", "IT"], ["cxo", "HR"], ["cxo", NONE], ["cxo", "Legal"],
    ["vp", "IT"], ["vp", "IT"], ["vp", "Engineering"], [NONE, "Engineering"],
  ]);
});

test("a selection's totals and breakdowns come from the run's cells", () => {
  const us = accountDims({ industry: "Software", employees: 300, country: "United States" }, false);
  const de = accountDims({ industry: "Fintech", employees: 40, country: "Germany" }, true);
  const cell = (kind: Cell["kind"], dims: Cell["dims"], count: number) => cellFromKey(cellKey(kind, dims), count);
  const cells = [
    cell("account", us, 3), cell("account", de, 2),
    cell("contact", contactDims(us, { title: "VP Sales" }, false), 5),
    cell("contact", contactDims(de, { title: "VP Sales" }, true), 4),
    cell("contact", contactDims(de, { title: "Head of Marketing" }, false), 1),
  ];
  assert.deepEqual(totalsOf(cells), { accounts: 5, contacts: 10, existingAccounts: 2, existingContacts: 4 });
  // A contact is kept when it and its company pass; a company filter keeps accounts by their own dimensions.
  assert.deepEqual(totalsOf(cells, { region: ["europe"], seniority: ["vp"] }), { accounts: 2, contacts: 4, existingAccounts: 2, existingContacts: 4 });
  assert.deepEqual(totalsOf(cells, { existing: "new" }), { accounts: 3, contacts: 6, existingAccounts: 0, existingContacts: 0 });
  // A breakdown ignores its own filter, so unticked keys still show what they would add.
  assert.deepEqual(facetOf(cells, "seniority", { seniority: ["head"] }), [{ key: "vp", count: 9 }, { key: "head", count: 1 }]);
});

test("keyword filters match whole words, and a contact passes company keywords through its company", () => {
  const k = { title: { include: ["VP", "vice president"], exclude: ["assistant"] }, company: { exclude: ["staffing"] } };
  const acme = { name: "Acme Inc", domain: "acme.com" };
  assert.equal(keywordsPass("contact", { title: "VP of Sales" }, acme, k), true);
  assert.equal(keywordsPass("contact", { title: "MVP Program Lead" }, acme, k), false, "not inside a word");
  assert.equal(keywordsPass("contact", { title: "Assistant to the Vice President" }, acme, k), false);
  assert.equal(keywordsPass("contact", { title: "VP Sales" }, { name: "Prime Staffing", domain: "prime.io" }, k), false);
  assert.equal(keywordsPass("account", {}, acme, { company: { include: ["acme"] } }), true, "a domain's words count");
  assert.equal(keywordsPass("account", {}, { domain: "acme.io" }, { company: { include: [".io"] } }), true, "a suffix term");
  assert.equal(keywordsPass("contact", { title: "VP Sales" }, undefined, { company: { include: ["acme"] } }), false, "unknown company fails an include");
});

const ORG = "organizations:org";
const JOB = "backgroundJobs:search";
/** A review of three companies and five people, with the record store its approval writes to. */
function review() {
  const store = createMemoryRecordStore();
  const user = { _id: "users:ada", orgId: ORG, role: "admin", isActive: true, name: "Ada" };
  const M = loadConvex(["staging.ts", "permissions.ts"], {
    "lib.ts": (real) => ({ ...real, getCurrentUser: async () => user, requireUser: async () => user }),
    "lib/icpsInterface.ts": (real) => ({ ...real, readIcps: async () => [{ key: "icps:one", name: "Clinics", active: true, spec: emptySpec() }] }),
    "records.ts": (real) => ({ ...real, clientFor: () => createFakeRecordClient({ store }) }),
  });
  const db = memoryDb({
    organizations: [{ _id: ORG }], users: [user], backgroundJobs: [{ _id: JOB, orgId: ORG, status: "completed", phases: [] }],
    stagedRuns: [{ _id: "stagedRuns:one", jobId: JOB, orgId: ORG, title: "Matches for Clinics", state: "collecting", createdAt: 1, expiresAt: Date.now() + 86_400_000, asked: { icpKey: "icps:one", ...emptySpec() } }],
  });
  const queue: Array<{ ref: string; args: unknown }> = [];
  const later = async (_at: number, ref: unknown, args: unknown) => { queue.push({ ref: String(ref), args }); };
  const call = (ref: unknown, args: unknown): Promise<any> => {
    const [, file, name] = String(ref).split(".");
    return M[`${file}.ts`]![name]!.handler(ctx, args);
  };
  const ctx = { db, scheduler: { runAfter: later, runAt: later }, runQuery: call, runMutation: call };
  const stagePage = (accounts: unknown[], contacts: unknown[]) => (M["staging.ts"] as unknown as { stagePage: (...args: unknown[]) => Promise<unknown> }).stagePage(ctx, ORG, JOB, "quickenrich", accounts, contacts, undefined, { byName: true });
  return { db, store, stagePage, queue, ready: () => (M["staging.ts"] as unknown as { readyRun: (...args: unknown[]) => Promise<unknown> }).readyRun(ctx, JOB), call: (name: string, args: Record<string, unknown> = {}) => call(`internal.staging.${name}`, { jobId: JOB, ...args }), drain: async () => { while (queue.length) { const next = queue.shift()!; await call(next.ref, next.args); } } };
}

test("a review adds exactly who was kept one by one, lists just them, and passes on the rest", async () => {
  const w = review();
  const people = { "one.test": ["Ann", "Bo"], "two.test": ["Cy", "Di"], "three.test": ["Ed"] };
  await w.call("addBatch", {
    source: "quickenrich", accounts: Object.keys(people).map((domain) => ({ domain, name: domain, existing: false, employees: 20 })),
    contacts: Object.entries(people).flatMap(([accountDomain, names]) => names.map((fullName) => ({ accountDomain, fullName, title: "Owner", existing: false, linkedinUrl: `https://linkedin.com/in/${fullName}` }))),
  });
  await w.db.patch("stagedRuns:one", { state: "ready" });
  const selection = {};
  const list = async (kind: string, more: Record<string, unknown> = {}) => {
    const rows = [];
    for (let cursor: string | null | undefined; cursor !== null;) {
      const page: { rows: Array<{ id: string; kept: boolean; fullName: string | null; domain: string }>; next: string | null } = await w.call("rows", { kind, selection, limit: 2, ...more, ...(cursor ? { cursor } : {}) });
      rows.push(...page.rows);
      cursor = page.next;
    }
    return rows;
  };
  const idOf = async (kind: string, name: string) => (await list(kind)).find((r) => (kind === "account" ? r.domain : r.fullName) === name)!.id;
  const keptPeople = async () => (await list("contact")).filter((r) => r.kept).map((r) => r.fullName).sort();
  assert.equal((await list("contact")).length, 5);
  // Leaving out a company takes its people; keeping one of them brings back the company and only that person.
  await w.call("choose", { ids: [await idOf("account", "two.test"), await idOf("account", "three.test"), await idOf("contact", "Bo")], keep: false, selection });
  assert.deepEqual(await keptPeople(), ["Ann"]);
  await w.call("choose", { ids: [await idOf("contact", "Cy")], keep: true, selection });
  assert.deepEqual(await keptPeople(), ["Ann", "Cy"]);
  assert.deepEqual((await list("contact", { show: "out" })).map((r) => r.fullName).sort(), ["Bo", "Di", "Ed"]);
  const seen = await w.call("run");
  assert.deepEqual([totalsOf(seen.cells).accounts, totalsOf(seen.cells).contacts], [2, 2]);
  // A choice made since the numbers were read refuses, so nobody adds what they weren't shown.
  await assert.rejects(w.call("approve", { selection, choices: seen.choices - 1 }), /changed which records/);
  await w.call("approve", { selection, choices: seen.choices });
  await w.drain();
  const done = (await w.call("run")).approval;
  assert.deepEqual([done.status, done.added, done.refused], ["completed", 4, 0]);
  const client = createFakeRecordClient({ store: w.store });
  const ids = await w.call("landedIds", { kind: "contact" });
  const landed = await client.listContacts(ORG, { filter: { ids }, limit: 10 });
  assert.deepEqual(landed.rows.map((r) => r.fullName).sort(), ["Ann", "Cy"]);
  assert.equal((await client.listContacts(ORG, { filter: {}, limit: 10 })).total, 2);
  assert.deepEqual([...new Set(w.db.rows("reviewedPeople").map((r) => r.icpKey))], ["icps:one"]);
  assert.ok(w.db.rows("reviewedPeople").some((r) => String(r.key).endsWith("/ed")));
});

test("a web search does not offer again the company or person left out of an earlier one, by name when the address is gone", async () => {
  const w = review();
  await w.db.patch("stagedRuns:one", { web: true }); // For an ICP; the next search is for none.
  await w.call("addBatch", {
    source: "web", accounts: ["one.test", "two.test"].map((domain) => ({ domain, name: domain, existing: false })),
    contacts: [{ accountDomain: "one.test", fullName: "Ann Lee", title: "CEO", email: "ann@one.test", existing: false }, { accountDomain: "one.test", fullName: "Bo Roe", title: "CFO", existing: false }],
  });
  await w.db.patch("stagedRuns:one", { state: "ready" });
  const id = (field: string, value: string) => w.db.rows("stagedRecords").find((r) => r[field] === value)!._id;
  await w.call("choose", { ids: [id("domain", "two.test"), id("fullName", "Ann Lee")], keep: false, selection: {} });
  await w.call("approve", { selection: {}, choices: (await w.call("run")).choices });
  await w.drain();
  const next = "backgroundJobs:next";
  await w.db.insert("backgroundJobs", { _id: next, orgId: ORG, status: "processing", phases: [] });
  await w.db.insert("stagedRuns", { jobId: next, orgId: ORG, title: "Again", state: "collecting", web: true, createdAt: 2, expiresAt: Date.now() + 86_400_000 });
  const screen = async (domain: string) => JSON.parse(JSON.stringify(await w.call("webScreen", { jobId: next, domain, people: [{ fullName: "Ann Lee" }, { fullName: "Cy New" }] })));
  assert.deepEqual(await screen("one.test"), { company: null, people: [true, false] });
  assert.equal((await screen("two.test")).company, "left_out");
});

test("a search at picked accounts lists who is already in the CRM, even without a shared link, and never adds them", async () => {
  const w = review();
  const client = createFakeRecordClient({ store: w.store });
  await client.upsertAccounts(ORG, { source: "csv", records: [{ domain: "one.test", name: "One" }, { domain: "two.test", name: "Two" }], idempotencyKey: "a" } as never);
  await client.upsertContacts(ORG, { source: "csv", records: [{ accountDomain: "one.test", fullName: "Ann Lee" }], idempotencyKey: "c" } as never);
  await w.db.patch("stagedRuns:one", { companies: [{ id: "acc_1", domain: "one.test", name: "One" }, { id: "acc_2", domain: "two.test", name: "Two" }] });
  const person = (fullName: string, accountDomain: string) => ({ accountDomain, fullName, title: "Owner", linkedinUrl: `https://linkedin.com/in/${fullName.replace(/\W/g, "")}` });
  await w.stagePage([{ domain: "one.test", name: "One" }], [person("ann  lee", "one.test"), person("Bo Roe", "one.test")]);
  await w.db.patch("stagedRuns:one", { state: "ready" });
  const listed = async () => JSON.parse(JSON.stringify(await w.call("byCompany", { selection: {} }))).companies.map((c: { name: string; people: Array<{ fullName: string; existing: boolean; kept: boolean }> }) => [c.name, c.people.map((p) => [p.fullName, p.existing, p.kept]).sort()]);
  assert.deepEqual(await listed(), [["One", [["Bo Roe", false, true], ["ann  lee", true, false]]], ["Two", []]]);
  // Neither ticking them nor asking for everyone brings them back in.
  const ann = (await w.call("byCompany", { selection: {} })).companies[0].people.find((p: { existing: boolean }) => p.existing).id;
  await w.call("choose", { ids: [ann], keep: true, selection: { existing: "existing" } }).catch(() => null);
  const seen = await w.call("run");
  await w.call("approve", { selection: { existing: "existing" }, choices: seen.choices });
  await w.drain();
  assert.deepEqual((await client.listContacts(ORG, { filter: {}, limit: 10 })).rows.map((r) => r.fullName).sort(), ["Ann Lee", "Bo Roe"]);
});

test("a company that only comes along with a person isn't counted, and an approval whose action died is handed back to finish", async () => {
  const w = review();
  await w.call("addBatch", {
    source: "quickenrich", accounts: [{ domain: "old.test", name: "Old", existing: true, employees: 20 }],
    contacts: [{ accountDomain: "old.test", fullName: "Ann", title: "Owner", existing: false, linkedinUrl: "https://linkedin.com/in/ann" }],
  });
  await w.db.patch("stagedRuns:one", { state: "ready" });
  const selection = { existing: "new", accountsWithContacts: true };
  const approve = async () => { const { approvalJobId } = await w.call("approve", { selection, counted: { accounts: 0, contacts: 1 } }); return approvalJobId; };
  const lost = await approve();
  const [late] = w.queue.splice(0);
  await w.db.patch(lost, { updatedAt: Date.now() - 3_600_000 });
  // The sweep finds it even when its own check is gone, and past the deadline there is still time to add again.
  await w.db.patch("stagedRuns:one", { expiresAt: Date.now() - 1 });
  await w.call("expire");
  await w.drain();
  assert.equal((await w.call("run")).state, "ready");
  const current = await approve();
  // A page and a failure left over from the first approval leave the second alone.
  const [page, ...rest] = w.queue.splice(0);
  await w.call("promote", late!.args as Record<string, unknown>);
  await w.call("settleApproval", { approvalJobId: lost, added: 0, error: "late" });
  // Nor does one from an older version, which can't say whose it is.
  const { approvalJobId: _, ...old } = page!.args as Record<string, unknown>;
  await w.call("promote", old);
  await w.call("settleApproval", { added: 0, error: "late" });
  assert.deepEqual([w.queue.length, (await w.call("run")).state, (await w.db.get(current))?.status], [0, "approving", "processing"]);
  // Had that version begun this approval, it counted rows without noting where they landed: its next page starts the approval over, once.
  await w.db.patch("stagedRuns:one", { approval: { ...(w.db.rows("stagedRuns")[0]!.approval as object), named: undefined } });
  await w.db.patch(current, { counters: { added: 1 } });
  await w.call("approvalProgress", { added: 1 });
  await w.call("promote", { ...old, kind: "contact", added: 1 });
  await w.call("settleApproval", { added: 1 });
  assert.equal(w.queue.filter((q) => q.ref.endsWith(".promote")).length, 1);
  w.queue.push(...rest);
  await w.drain();
  const { state, approval } = await w.call("run");
  assert.deepEqual([state, approval.added, approval.refused], ["approved", 1, 0]);
  assert.deepEqual([(await w.call("landedIds", { kind: "account" })).length, (await w.call("landedIds", { kind: "contact" })).length], [0, 1]);
});

test("numbers read while the search still ran don't approve what it found after them", async () => {
  const w = review();
  const { choices } = await w.call("run");
  await w.call("addBatch", { source: "quickenrich", accounts: [{ domain: "one.test", name: "One", existing: false }], contacts: [] });
  await w.ready();
  await assert.rejects(w.call("approve", { selection: {}, choices }), /changed which records/);
  await w.call("approve", { selection: {}, choices: (await w.call("run")).choices });
});

test("adding only the ones picked counts and adds those, whatever the groups list", () => {
  const dims = accountDims({ employees: 20 }, false);
  const cells = [cellFromKey(cellKey("account", dims), 9, { in: 2, out: 3 }), cellFromKey(cellKey("contact", contactDims(dims, { title: "Owner" }, false)), 20, { in: 4 })];
  assert.deepEqual([totalsOf(cells).accounts, totalsOf(cells).contacts], [6, 20]);
  assert.deepEqual([totalsOf(cells, { only: "picked", region: ["europe"] }).accounts, totalsOf(cells, { only: "picked", region: ["europe"] }).contacts], [2, 4]);
});
