import assert from "node:assert/strict";
import test from "node:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { loadConvex, memoryDb } from "./convexHandlers.ts";
import { emptySpec } from "../convex/lib/icps.ts";
import { createFakeRecordClient, createMemoryRecordStore } from "../convex/lib/recordClient.ts";
import { accountDims, cellFromKey, cellKey, contactDims, departmentOf, facetOf, keywordsPass, NONE, readSelection, selectionOf, seniorityOf, totalsOf, type Cell } from "../convex/lib/staging.ts";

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
  return { db, store, user, stagePage, queue, ready: () => (M["staging.ts"] as unknown as { readyRun: (...args: unknown[]) => Promise<unknown> }).readyRun(ctx, JOB), call: (name: string, args: Record<string, unknown> = {}) => call(`internal.staging.${name}`, { jobId: JOB, ...args }), drain: async () => { while (queue.length) { const next = queue.shift()!; await call(next.ref, next.args); } } };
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
  // A company of the search added another way keeps what the search knew, unless the search is one the caller may not see.
  assert.deepEqual({ ...(await w.call("knownCompanies", { domains: ["one.test", "other.test"] }))["one.test"] }, { employees: 20 });
  await w.db.patch("stagedRuns:one", { companies: [] });
  w.user.role = "rep";
  await w.db.insert("rolePermissions", { orgId: ORG, role: "rep", rules: [{ object: "account", visibility: "own" }] });
  assert.equal((await w.call("knownCompanies", { domains: ["one.test"] }))["one.test"], undefined);
  w.user.role = "admin";
  await w.db.patch("stagedRuns:one", { companies: undefined });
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

test("picking a few at a time adds each once with their company, keeps the rest to pick from, and turns down only who was left out", async () => {
  await hegel.testAsync(async (tc) => {
    const w = review();
    const client = createFakeRecordClient({ store: w.store });
    const sizes = tc.draw(gs.arrays(gs.integers({ minValue: 0, maxValue: 3 }), { minSize: 1, maxSize: 4 }));
    const some = () => tc.draw(gs.arrays(gs.integers({ minValue: 0, maxValue: 30 }), { minSize: 0, maxSize: 3 }));
    const companies = sizes.map((_, i) => ({ domain: `c${i}.test`, name: `C${i}`, existing: i % 3 === 2, employees: 20 }));
    const contacts = sizes.flatMap((n, i) => Array.from({ length: n }, (_, k) => ({ accountDomain: `c${i}.test`, fullName: `P${i}${k}`, title: "Owner", existing: false, linkedinUrl: `https://linkedin.com/in/p${i}${k}` })));
    await w.call("addBatch", { source: "quickenrich", accounts: companies, contacts });
    await w.db.patch("stagedRuns:one", { state: "ready" });
    const rows = () => w.db.rows("stagedRecords") as Array<Record<string, any>>;
    const idsAt = (list: Array<Record<string, any>>, at: number[]) => [...new Set(list.length ? at.map((i) => String(list[i % list.length]!._id)) : [])];
    const out = idsAt(rows(), some());
    if (out.length) await w.call("choose", { ids: out, keep: false, selection: {} });
    const leftOut = new Set(rows().filter((r) => r.choice === "out").map((r) => r._id));
    const selection = { only: "picked" };
    const added = new Set<string>();
    let first = true;
    for (const at of tc.draw(gs.arrays(gs.arrays(gs.integers({ minValue: 0, maxValue: 30 }), { minSize: 1, maxSize: 3 }), { minSize: 1, maxSize: 3 }))) {
      const ids = idsAt(rows().filter((r) => !r.existing), at);
      if (!ids.length) break;
      await w.call("choose", { ids, keep: true, selection });
      const picks = rows().filter((r) => r.choice === "in");
      await w.call("approve", { selection, choices: (await w.call("run")).choices });
      while (w.queue.length) {
        const next = w.queue.shift()!;
        // An answer that got lost runs its step again.
        for (let again = tc.draw(gs.booleans()) ? 2 : 1; again > 0; again--) await w.call(next.ref.split(".")[2]!, next.args as Record<string, unknown>);
        const people = (await client.listContacts(ORG, { filter: {}, limit: 50 })).rows;
        const crm = (await client.listRegister(ORG, "account", { fields: ["domain"], limit: 50 })).rows;
        const here = crm.map((a) => a.values.domain);
        const reached = new Set(crm.filter((a) => people.some((p) => p.accountId === a.id)).map((a) => a.values.domain));
        for (const p of picks) if (p.kind === "contact") assert.ok(!here.includes(p.accountDomain) || reached.has(p.accountDomain), "a company never waits for its people");
      }
      for (const p of picks) if (p.kind === "contact") added.add(p.fullName);
      const run = await w.call("run");
      assert.deepEqual([run.state, run.open, run.approval.added], ["approved", true, picks.length]);
      assert.deepEqual((await client.listContacts(ORG, { filter: {}, limit: 50 })).rows.map((r) => r.fullName).sort(), [...added].sort());
      // The numbers on the page are the rows', and nothing is ticked any more.
      const count = (kind: string, test: (r: Record<string, any>) => boolean) => rows().filter((r) => r.kind === kind && test(r)).length;
      assert.deepEqual({ ...totalsOf(run.cells) }, {
        accounts: count("account", (r) => r.choice !== "out"), contacts: count("contact", (r) => r.choice !== "out"),
        existingAccounts: count("account", (r) => r.existing && r.choice !== "out"), existingContacts: count("contact", (r) => r.existing && r.choice !== "out"),
      });
      assert.equal(totalsOf(run.cells, { only: "picked" }).contacts + totalsOf(run.cells, { only: "picked" }).accounts, 0);
      const turnedDown = new Set(w.db.rows("reviewedPeople").map((r) => String(r.key).split("/").at(-1)));
      for (const r of rows()) if (r.kind === "contact") {
        if (!leftOut.has(r._id)) assert.ok(!turnedDown.has(r.key.split("/").at(-1)), "never looked at is not turned down");
        else if (first && r.choice === "out") assert.ok(turnedDown.has(r.key.split("/").at(-1)), "left out on purpose is");
      }
      first = false;
    }
  }, { profile: "ci", testCases: Number(process.env.CANONCRM_HEGEL_CASES ?? 60), seed: 5 });
});

test("a second add that stopped leaves the review open, writes nothing twice when finished, and turns down only who was left out", async () => {
  const w = review();
  const client = createFakeRecordClient({ store: w.store });
  const selection = { only: "picked" };
  await w.call("addBatch", {
    source: "quickenrich", accounts: ["one.test", "two.test"].map((domain) => ({ domain, name: domain, existing: false, employees: 20 })),
    contacts: [["Ann", "one.test"], ["Bo", "two.test"], ["Cy", "two.test"], ["Di", "one.test"]].map(([fullName, accountDomain]) => ({ accountDomain, fullName, title: "Owner", existing: false, linkedinUrl: `https://linkedin.com/in/${fullName}` })),
  });
  await w.db.patch("stagedRuns:one", { state: "ready", newRows: true });
  const id = (fullName: string) => w.db.rows("stagedRecords").find((r) => r.fullName === fullName)!._id;
  const approve = async () => (await w.call("approve", { selection, choices: (await w.call("run")).choices })).approvalJobId;
  await w.call("choose", { ids: [id("Ann")], keep: true, selection });
  const first = await approve();
  await w.drain();
  await w.call("choose", { ids: [id("Bo")], keep: true, selection });
  const second = await approve();
  // The list shows the latest add, so the tray's earlier one no longer points at it.
  assert.deepEqual([(await w.db.get(first))!.href, (await w.db.get(second))!.href], [`/dashboard/imports/${JOB}`, `/dashboard/contacts?import=${JOB}`]);
  await w.call("promote", w.queue.splice(0)[0]!.args as Record<string, unknown>);
  w.queue.splice(0);
  await w.call("settleApproval", { approvalJobId: second, added: 2, error: "stopped" });
  // Picked from before, so neither the next import waits for it nor can it be discarded.
  const stopped = await w.call("run");
  assert.deepEqual([stopped.state, stopped.open, stopped.approval.status, (await w.call("landed")).stopped], ["approved", true, "failed", true]);
  await assert.rejects(w.call("discard"), /already approved/);
  // Refused by the CRM once, and left out by a person after that.
  await w.db.patch(id("Cy"), { refused: true });
  await w.call("choose", { ids: [id("Cy")], keep: false, selection: {} });
  // The service replays a batch it knows by its key. Written under a new one, a company whose website was corrected since would come in twice.
  let written = 0;
  const remember = w.store.rememberKey;
  w.store.rememberKey = async (...args) => { written++; return remember(...args); };
  await approve();
  assert.equal((await w.db.get(second))!.href, `/dashboard/imports/${JOB}`);
  await w.drain();
  assert.equal(written, 0);
  const done = await w.call("run");
  assert.deepEqual([done.open, done.approval.status, (await client.listContacts(ORG, { filter: {}, limit: 50 })).total], [true, "completed", 2]);
  assert.deepEqual([...new Set(w.db.rows("reviewedPeople").map((r) => String(r.key).split("/").at(-1)))], ["cy"]);
});

test("someone who loses access while their add runs gets no more of it written", async () => {
  const w = review();
  await w.call("addBatch", {
    source: "quickenrich", accounts: [{ domain: "one.test", name: "One", existing: false }],
    contacts: [{ accountDomain: "one.test", fullName: "Ann", title: "Owner", existing: false, linkedinUrl: "https://linkedin.com/in/ann" }],
  });
  await w.db.patch("stagedRuns:one", { state: "ready" });
  await w.call("choose", { ids: [w.db.rows("stagedRecords").find((r) => r.fullName)!._id], keep: true, selection: { only: "picked" } });
  await w.call("approve", { selection: { only: "picked" }, choices: (await w.call("run")).choices });
  const remember = w.store.rememberKey;
  w.store.rememberKey = async (...args) => { await w.db.patch("users:ada", { role: "member", isActive: false }); return remember(...args); };
  await w.drain();
  assert.equal(w.db.rows("stagedRuns")[0]!.state, "ready");
  assert.equal((await createFakeRecordClient({ store: w.store }).listContacts(ORG, { filter: {}, limit: 5 })).total, 0);
});

test("adding one ticked person reads one page of each kind, however many the search found", async () => {
  const w = review();
  const dims = accountDims({ employees: 20 }, false);
  const contact = contactDims(dims, { title: "Owner" }, false);
  await w.db.insert("stagedRecords", { jobId: JOB, kind: "account", key: "one.test", source: "quickenrich", ...dims, domain: "one.test", name: "One", cell: cellKey("account", dims) });
  for (let i = 0; i < 1200; i++) await w.db.insert("stagedRecords", { jobId: JOB, kind: "contact", key: `n:${i}`, source: "quickenrich", ...contact, accountDomain: "one.test", fullName: `P${i}`, cell: cellKey("contact", contact) });
  await w.db.insert("stagedCells", { jobId: JOB, cell: cellKey("account", dims), count: 1 });
  await w.db.insert("stagedCells", { jobId: JOB, cell: cellKey("contact", contact), count: 1200 });
  await w.db.patch("stagedRuns:one", { state: "ready" });
  await w.call("choose", { ids: [w.db.rows("stagedRecords").at(-1)!._id], keep: true, selection: { only: "picked" } });
  await w.call("approve", { selection: { only: "picked" }, choices: (await w.call("run")).choices });
  let pages = 0;
  while (w.queue.length) {
    const next = w.queue.shift()!;
    if (next.ref.endsWith(".promote")) pages++;
    await w.call(next.ref.split(".")[2]!, next.args as Record<string, unknown>);
  }
  assert.deepEqual([pages, (await w.call("run")).approval.added], [2, 2]);
});

test("an approval card counts only a selection the run would take", () => {
  for (const bad of [null, [], "all", { region: "EMEA" }, { only: "all" }, { constructor: [] }, { keywords: { title: { include: "cfo" } } }]) assert.equal(readSelection(bad), null, JSON.stringify(bad));
  const asked = { region: ["EMEA"], keywords: { title: { include: ["cfo"] } }, only: "picked" };
  assert.deepEqual(readSelection(asked), asked);
  // A search at picked companies adds nobody who is in Canon already, whatever the agent asked for.
  assert.equal(selectionOf({ companies: [] }, { existing: "existing" }).existing, "new");
});
