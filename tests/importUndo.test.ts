import assert from "node:assert/strict";
import test from "node:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { importWorkspace } from "./support/importWorkspace.ts";

// docs/import-undo.md. `takeBack` also checks every undo against the numbers its confirmation showed.
const BASE = {
  account: { acc_north: { name: "North", domain: "north.test", industry: "Retail" }, acc_south: { name: "South", domain: "south.test" } },
  contact: { con_lee: { fullName: "Lee", email: "lee@north.test", title: "Buyer", accountId: "acc_south" } },
};
/** One file with a company, a person and a deal on each row, and a row that rewrites records Canon had. */
const WRONG = `Company name,Company domain,Full name,Email,Title,Deal name,Amount,Stage,Close date,Contacts
North Wrong,north.test,Lee Wrong,lee@north.test,Chief,North deal,100,Proposal,2027-01-15,lee@north.test:champion
West,west.test,Wes,wes@west.test,CEO,West deal,200,Proposal,2027-01-15,wes@west.test`;
const MAPPINGS: Record<string, (string | null)[]> = {
  account: ["name", "domain", null, null, null, null, null, null, null, null],
  contact: [null, "company", "fullName", "email", "title", null, null, null, null, null],
  deal: [null, "company", null, null, null, "name", "amount", "stage", "closeDate", "contacts"],
};
const loadAll = async (w: ReturnType<typeof importWorkspace>, file = WRONG) => {
  const jobs: Record<string, string> = {};
  for (const object of ["account", "contact", "deal"]) jobs[object] = (await w.load(object, file, { mapping: MAPPINGS[object] })).jobId;
  return jobs;
};
const live = (w: ReturnType<typeof importWorkspace>) => Object.fromEntries(Object.entries(w.seen()).map(([object, rows]) => [object, Object.keys(rows).length]));

test("one file taken through accounts, people and deals comes back out whole, and the corrected file imports as new", async () => {
  const w = importWorkspace(BASE);
  const before = w.seen();
  const jobs = await loadAll(w);
  assert.deepEqual(live(w), { account: 3, contact: 2, deal: 2 });
  const out = await w.takeBack(jobs.account);
  assert.deepEqual([out.archive, out.restore, out.keep], [{ deal: 2, contact: 1, account: 1 }, { contact: 1, account: 1 }, 0]);
  assert.deepEqual(w.seen(), before);
  await assert.rejects(w.preview(jobs.account), /nothing left to undo/);

  // The same file again, then a corrected one: each has the counts it would have had the first time.
  for (const file of [WRONG, WRONG.replace("Wes,", "Wesley,").replace("200", "250")]) {
    const again = await loadAll(w, file);
    assert.deepEqual(live(w), { account: 3, contact: 2, deal: 2 });
    const runs = w.db.rows("csvImportRuns").slice(-3);
    assert.deepEqual(structuredClone(runs.map((r) => [r.created, r.changed])), [[{ account: 1 }, { account: 1 }], [{ contact: 1 }, { contact: 1 }], [{ deal: 2 }, {}]]);
    await w.takeBack(again.deal);
    assert.deepEqual(w.seen(), before);
  }
});

test("part by part: what is still referred to stays with its reason, and goes once what held it goes", async () => {
  const w = importWorkspace(BASE);
  const before = w.seen();
  const jobs = await loadAll(w);
  await w.takeBack(jobs.account, true);
  assert.deepEqual(w.kept(), { West: "It has people" });
  await w.takeBack(jobs.contact, true);
  assert.equal(w.kept().Wes, "It is on a deal");
  await w.takeBack(jobs.deal, true);
  assert.deepEqual(w.kept(), {});
  assert.deepEqual(w.seen(), before);
});

test("what someone did since stays, with its reason: a record worked on, a value changed, an activity, another import", async () => {
  const w = importWorkspace(BASE);
  const jobs = await loadAll(w);
  await w.edit("contact", "con_lee", { title: "Mine" });
  await w.edit("account", w.streamOf("West"), { industry: "Energy" });
  assert.equal((await w.takeBack(jobs.account)).partly, 1, "Lee gets back what nobody changed");
  assert.equal((await w.preview(jobs.account)).partly, 0);
  assert.deepEqual(w.kept(), { West: "A person changed it since", "Lee Wrong": "A person changed it since" });
  const { contact, account } = w.seen();
  assert.deepEqual([contact.con_lee.title, contact.con_lee.fullName, contact.con_lee.at], ["Mine", "Lee", "acc_south"], "only the edited value stays");
  assert.deepEqual(Object.values(account).map((a) => a.name).sort(), ["North", "South", "West"]);

  const busy = importWorkspace(BASE);
  const { jobId } = await busy.load("account", "Name,Domain\nWest,west.test\nEast,east.test\nNorth One,north.test");
  busy.activities.push({ id: "call_1", object: "call", field: "accountId", about: busy.idOf(busy.streamOf("West"), "account") });
  await busy.load("account", "Name,Domain,Industry\nNorth Two,north.test,Energy");
  await busy.takeBack(jobId);
  assert.deepEqual(busy.kept(), { West: "It has activity", "North One": "Another import changed it since" });
  assert.equal(busy.seen().account.acc_north.name, "North Two");
});

test("the member who imported and admins may undo; an import and an undo never run at once; a dead worker is replaced", async () => {
  const w = importWorkspace(BASE);
  const before = w.seen();
  const { account } = await loadAll(w);
  w.as("rep");
  await assert.rejects(w.preview(account), /Import not found/);
  await assert.rejects(w.begin(account), /Import not found/);
  assert.deepEqual(structuredClone((await w.undo.list.handler(w.ctx, {})).files), []);
  w.as("boss");
  await w.db.insert("accessPreviews", { userId: "boss", orgId: "org", role: "rep", expiresAt: Date.now() + 60_000 });
  await assert.rejects(w.begin(account));
  await w.db.delete(w.db.rows("accessPreviews")[0]._id);
  const undoJob = await w.begin(account);
  assert.equal(await w.begin(account), undoJob, "a second click follows the same undo");
  await assert.rejects(w.load("account", "Name,Domain\nEast,east.test"), /being undone/);

  // The first worker dies after one batch. Its watchdog starts another, and the old one can no longer write.
  const at = w.queue.findIndex((x) => x.ref.endsWith(".work"));
  const [{ args }] = w.queue.splice(at, 1);
  const old = args as { undoId: string; worker: string };
  await w.undo.reopen.handler(w.ctx, old);
  const first = await w.undo.next.handler(w.ctx, old);
  await w.undo.take.handler(w.ctx, { ...old, items: first.rows.map((r: { streamId: string }) => ({ streamId: r.streamId, recordId: null, outside: [] })) });
  await w.undo.handOver.handler(w.ctx, old);
  await assert.rejects(w.undo.take.handler(w.ctx, { ...old, items: [] }), /took this undo over/);
  await w.drain();
  assert.equal((await w.db.get(undoJob))?.status, "completed");
  assert.deepEqual(w.seen(), before);

  // A member who loses the right halfway stops, and what is left can be undone later.
  w.as("ada");
  const again = await loadAll(w);
  await w.begin(again.account);
  await w.db.patch("ada", { role: "rep" });
  await w.db.insert("rolePermissions", { orgId: "org", role: "rep", rules: [], capabilities: { "imports.run": false } });
  await w.drain();
  assert.equal(w.db.rows("csvImportUndos").at(-1)?.state, "stopped");
  w.as("boss");
  await w.takeBack(again.account);
  assert.deepEqual(w.seen(), before);
});

test("an import that died halfway can be undone, and it can't write behind its undo", async () => {
  const w = importWorkspace(BASE);
  const before = w.seen();
  const { jobId } = await w.load("account", WRONG, { mapping: MAPPINGS.account });
  await w.db.patch(jobId, { status: "processing", updatedAt: Date.now() });
  await assert.rejects(w.preview(jobId), /still running/);
  await w.db.patch(jobId, { updatedAt: Date.now() - 3_600_000 });
  await w.takeBack(jobId);
  assert.equal((await w.db.get(jobId))?.status, "failed");
  await assert.rejects(w.csv.writeBatch.handler(w.ctx, { orgId: "org", userId: "ada", object: "account", importId: "late", runId: w.db.rows("csvImportRuns")[0]._id, rows: [
    { kind: "create", row: 2, key: "late.test", values: { name: "Late", domain: "late.test" } },
  ] }), /stopped/);
  assert.deepEqual(w.seen(), before);
});

test("a row that matches a record a person archived is explained, and restoring it is a choice", async () => {
  const w = importWorkspace(BASE);
  const file = "Name,Domain\nWest,west.test";
  await w.load("account", file);
  await w.archive("account", w.streamOf("West"));
  const next = "Name,Domain\nWest Again,west.test\nEast,east.test";
  const review = structuredClone(await w.review("account", next));
  assert.deepEqual([review.counts.error, review.counts.create, review.archived], [1, 1, { count: 1, names: ["West"], mayRestore: true }]);
  const { jobId } = await w.load("account", next, { restoreArchived: true });
  assert.ok(Object.values(w.seen().account).some((a) => a.name === "West Again"));
  // Undoing it archives what the person had archived again.
  assert.deepEqual((await w.takeBack(jobId)).archive, { account: 2 });
  assert.deepEqual(Object.keys(w.seen().account), ["acc_north", "acc_south"]);

  // Undoing the import a person already archived from leaves their archive theirs: the next import still asks.
  const theirs = importWorkspace(BASE);
  const first = await theirs.load("account", file);
  await theirs.archive("account", theirs.streamOf("West"));
  assert.deepEqual((await theirs.takeBack(first.jobId)).archive, {});
  assert.equal(structuredClone(await theirs.review("account", next)).archived.count, 1);

  const deals = importWorkspace(BASE);
  const { deal } = await loadAll(deals);
  const again = async () => structuredClone((await deals.review("deal", WRONG, { mapping: MAPPINGS.deal })).problems).filter((p: { message: string }) => /archived deal/.test(p.message)).length;
  deals.as("boss");
  await deals.ctx.runMutation("internal.objects.remove", { object: "deal", streamId: deals.streamOf("West deal") });
  deals.as("ada");
  assert.equal(await again(), 1, "a deal a person archived is named before the row makes another");
  await deals.takeBack(deal, true);
  assert.equal(await again(), 1);
});

test("the same file read another way is another taking of it, and an undo of one leaves the other", async () => {
  const w = importWorkspace(BASE);
  const file = "Name,Domain,Industry\nMining,west.test,West";
  const wrong = await w.load("account", file, { mapping: ["name", "domain", "industry"] });
  await w.load("account", file, { mapping: ["industry", "domain", "name"] });
  assert.equal((await w.undo.list.handler(w.ctx, {})).files.length, 2);
  await w.takeBack(wrong.jobId);
  assert.deepEqual(w.kept(), { Mining: "Another import changed it since" });
  assert.deepEqual(Object.values(w.seen().account).map((a) => [a.name, a.industry]), [["North", "Retail"], ["South", undefined], ["West", "Mining"]]);
});

const CODES = ["account", "deal", "product"].map((apiName) => ({ apiName, customFields: [{ fieldId: "custom.code", apiName: "custom.code", label: "Code", type: "text", unique: true }] }));

test("what an undone record holds is free for the corrected file: an address checked since, and a unique value", async () => {
  const w = importWorkspace(BASE, CODES);
  const people = "Full name,Email\nWes,wes@west.test";
  const first = await w.load("contact", people);
  await w.enrich("contact", w.streamOf("Wes"), { emailStatus: "valid" });
  assert.deepEqual((await w.takeBack(first.jobId)).archive, { contact: 1 }, "a background check is nobody's work");
  await w.load("contact", "Full name,Email,Additional emails\nLee,lee@north.test,wes@west.test");
  assert.deepEqual(w.seen().contact.con_lee.additionalEmails, ["wes@west.test"]);

  const deals = "Deal name,Amount,Stage,Close date,Code\nWest deal,200,Proposal,2027-01-15,A1";
  await w.takeBack((await w.load("deal", deals)).jobId);
  await w.load("deal", deals.replace("West deal", "West renewal"));
  assert.deepEqual(w.db.rows("recordRows").filter((r) => r.object === "deal").map((r) => [r.title, (r.values as Record<string, unknown>)["custom.code"] ?? null]).sort(), [["West deal", null], ["West renewal", "A1"]]);

  const accounts = "Name,Domain,Code\nWest,west.test,A1";
  await w.takeBack((await w.load("account", accounts)).jobId);
  // Salesforce outranks a file, so Pole's row can't have the code: it fails, and West keeps it.
  const west = () => structuredClone(w.db.rows("recordRows").find((r) => r.title === "West"));
  const held = west();
  await w.load("account", "Name,Domain\nPole,pole.test");
  await w.enrich("account", w.streamOf("Pole"), { "custom.code": "B2" }, "salesforce");
  assert.match((await w.load("account", accounts.replace("West,west.test", "Pole,pole.test"))).detail, /1 failed/);
  assert.deepEqual(west(), held);
  assert.match((await w.load("account", accounts.replace("West,west.test", "East,east.test"))).detail, /1 created/);

  // Another product has the code now, so the first one's row fails. It stays archived, and free for a row that is right.
  const products = "Name,SKU,Code\nPump,P1,A1";
  await w.takeBack((await w.load("product", products)).jobId);
  await w.load("product", products.replace("Pump,P1", "Valve,V1"));
  const live = () => w.db.rows("recordRows").filter((r) => r.object === "product" && (r.lifecycle as { status: string }).status === "active").map((r) => r.title);
  const pump = () => structuredClone(w.db.rows("recordRows").find((r) => r.title === "Pump"));
  const archived = pump();
  assert.match((await w.load("product", `${products}\nHose,H1,`)).detail, /1 created/);
  assert.deepEqual(live().sort(), ["Hose", "Valve"]);
  assert.deepEqual(pump(), archived, "the row that failed left nothing behind");
  await w.load("product", products.replace("A1", "A2"));
  assert.deepEqual(live().sort(), ["Hose", "Pump", "Valve"]);
  assert.deepEqual(structuredClone(w.db.rows("csvImportRuns").at(-1)?.created), { product: 1 });
});

test("a company an import only names comes back as it was, and stays while it has people", async () => {
  const w = importWorkspace(BASE);
  await w.load("account", "Name,Domain\nWest,west.test");
  const west = w.streamOf("West");
  await w.archive("account", west);
  const { jobId } = await w.load("contact", "Full name,Email,Company\nWes,wes@west.test,west.test", { restoreArchived: true });
  assert.equal(w.seen().account[w.idOf(west, "account")]?.name, "West");
  await w.load("contact", "Full name,Email,Company\nEve,eve@west.test,west.test");
  await w.takeBack(jobId);
  assert.deepEqual(w.kept(), { West: "It has people" });
  assert.equal(w.seen().account[w.idOf(west, "account")]?.name, "West");
});

test("an undo keeps to the member's role: links, a deal's own columns and records they may no longer add", async () => {
  const w = importWorkspace(BASE);
  const { contact } = await loadAll(w);
  const more = await w.load("deal", "Company name,Company domain,Full name,Email,Title,Deal name,Amount,Stage,Close date,Contacts,Months\nWest,west.test,,,,West deal,200,Proposal,2027-01-15,lee@north.test,24", { mapping: [...MAPPINGS.deal, "contractLength"] });
  const before = w.seen();
  await w.db.insert("rolePermissions", { orgId: "org", role: "manager", rules: [{ object: "deal", edit: false }, { object: "contact", create: false }] });
  await w.takeBack(more.jobId, true);
  assert.deepEqual(w.seen(), before);
  assert.equal(w.db.rows("deals").find((d) => d.name === "West deal")?.contractLengthMonths, 24);
  await w.takeBack(contact, true);
  assert.equal(w.kept().Wes, "Your role can't add or take back these records");
});

const settings = { profile: "ci", testCases: Number(process.env.CANONCRM_HEGEL_CASES ?? 40), seed: 42 };
const cell = (...of: string[]) => gs.sampledFrom(["", ...of]);
const rowGen = gs.record({
  company: gs.sampledFrom(["north.test", "south.test", "west.test", "east.test"]), name: gs.sampledFrom(["A", "B", "C"]), industry: cell("Mining", "Energy"),
  email: gs.sampledFrom(["lee@north.test", "wes@west.test", "eve@east.test"]), person: gs.sampledFrom(["P", "Q"]), title: cell("CEO", "CTO"), deal: gs.sampledFrom(["D1", "D2"]), amount: cell("100", "250"),
});
type FileRow = { company: string; name: string; industry: string; email: string; person: string; title: string; deal: string; amount: string };
const HEAD: Record<string, [string, (r: FileRow) => string]> = {
  account: ["Name,Domain,Industry", (r) => [r.name, r.company, r.industry].join()],
  contact: ["Full name,Email,Title,Company", (r) => [r.person, r.email, r.title, r.company].join()],
  deal: ["Deal name,Amount,Stage,Close date,Company,Contacts", (r) => [r.deal, r.amount, "Proposal", "2027-01-15", r.company, r.email].join()],
};
const once = <T,>(rows: readonly T[], key: (row: T) => string) => [...new Map(rows.map((r) => [key(r), r])).values()];

test("importing any files and undoing them in any order leaves Canon as it was; a value someone set since stays", async () => {
  await hegel.testAsync(async (tc) => {
    const files = tc.draw(gs.arrays(gs.record({ object: gs.sampledFrom(["account", "contact", "deal"]), rows: gs.arrays(rowGen, { minSize: 1, maxSize: 3 }) }), { minSize: 1, maxSize: 4 }));
    const seed = tc.draw(gs.arrays(rowGen, { minSize: 0, maxSize: 2 }));
    const order = tc.draw(gs.arrays(gs.integers({ minValue: 0, maxValue: 3 }), { minSize: 4, maxSize: 4 }));
    const edited = tc.draw(gs.booleans());
    const w = importWorkspace(BASE);
    const text = (object: string, rows: readonly FileRow[]) => [HEAD[object][0], ...once(rows, (r) => object === "account" ? r.company : object === "contact" ? r.email : r.deal + r.company).map(HEAD[object][1])].join("\n");
    // Records Canon's ledger already holds, from an import nobody undoes.
    if (seed.length) for (const object of ["account", "contact", "deal"]) await w.load(object, text(object, seed));
    const before = w.seen();
    const jobs = [];
    for (const f of files) jobs.push((await w.load(f.object, text(f.object, f.rows))).jobId);
    const touched = edited ? w.db.rows("csvImportReceipts").find((r) => r.object === "account") : undefined;
    if (touched) await w.edit("account", String(touched.streamId), { industry: "Mine" });
    for (let round = 0; round < 6; round++) {
      let left = 0;
      for (const at of [...order, 0, 1, 2, 3]) {
        const jobId = jobs[at];
        if (!jobId) continue;
        const run = w.db.rows("csvImportRuns").find((r) => r.jobId === jobId)!;
        if (run.undoneAt !== undefined && !run.kept) continue;
        if (!Object.keys({ ...run.created as object, ...run.changed as object }).length) continue;
        await w.takeBack(jobId, true);
        left += Number(w.db.rows("csvImportRuns").find((r) => r.jobId === jobId)!.kept);
      }
      if (!left) break;
    }
    const after = w.seen();
    if (!touched) { assert.deepEqual([after, w.kept()], [before, {}]); return; }
    const id = w.idOf(String(touched.streamId), "account");
    assert.equal(after.account[id]?.industry, "Mine");
    for (const other of Object.keys(before.account)) if (other !== id) assert.deepEqual(after.account[other], before.account[other]);
    assert.deepEqual(Object.keys(after.account).filter((k) => k !== id).sort(), Object.keys(before.account).filter((k) => k !== id).sort());
    assert.deepEqual([after.contact, after.deal], [before.contact, before.deal]);
  }, settings);
});
