import assert from "node:assert/strict";
import test from "node:test";
import { createHttpRecordClient } from "../convex/lib/recordClient.ts";
import { loadConvex, memoryDb } from "./convexHandlers.ts";

const actor = { _id: "ada", orgId: "org", role: "admin", isActive: true, name: "Ada" };
const handlers = loadConvex(["csvImports.ts", "backgroundJobs.ts", "ledgerFeed.ts", "hubspotImport.ts"], {
  "lib.ts": real => ({ ...real, requireUser: async ({ db }: { db: ReturnType<typeof memoryDb> }) => db.get("ada"),
    getCurrentUser: async ({ db }: { db: ReturnType<typeof memoryDb> }) => db.get("ada") }),
  "records.ts": real => ({ ...real, clientFor: ({ client }: { client?: unknown }) => client ?? {} }),
});
const { "csvImports.ts": csv, "backgroundJobs.ts": jobs } = handlers;
const scope = { orgId: "org", userId: "ada" };
const emails = ["lee.park@co.test", "kim@co.test"];

const requests = (list: string[]) => list.map((email, row) => ({
  email, input: { kind: "create", row: row + 2, companyId: null, values: { name: "Deal", stage: "proposal", closeDate: "2026-12-01" } },
}));

test("interrupt after the first owner, then retry twice without duplicating members or granting login", async () => {
  const db = memoryDb({ backgroundJobs: [{ _id: "job" }], users: [actor, { ...actor, _id: "foreign", orgId: "other", email: emails[1] }] });
  const resolve = (list: string[]) => csv.resolveOwners.handler({ db }, { ...scope, requests: requests(list), jobId: "job", offset: 0, total: 2, previouslyAdded: 0 });
  const [first] = await resolve([" Lee.Park@CO.test "]);
  assert.match(String((await db.get("job"))?.detail), /1 of 2/);
  const retry = await resolve(emails);
  assert.equal(retry[0].id, first.id);
  assert.deepEqual([...retry].map(o => o.added), [false, true]);
  assert.deepEqual([...(await resolve(emails))].map(o => o.id), [...retry].map(o => o.id));
  assert.deepEqual(db.rows("users").slice(2).map(u => [u.name, u.role, u.clerkUserId]), [
    ["Lee Park", "rep", "member:org:lee.park@co.test"], ["Kim", "rep", "member:org:kim@co.test"],
  ]);
  await db.patch(first.id, { isActive: false });
  await assert.rejects(resolve(emails), /inactive/);
  assert.equal(db.rows("users").length, 4);
});

test("deal preview is read-only, double submit schedules once and losing member permission stops the job before writes", async () => {
  const db = memoryDb({ users: [actor], csvUploads: [{ _id: "claim", orgId: "org", storageId: "file" }] });
  const file = [
    "Deal name,Close date,Stage,Owner",
    "A,2026-12-01,Proposal,Lee.Park@CO.test",
    "B,2026-12-01,Proposal,kim@co.test",
    "C,2026-12-01,Proposal,Kim@co.test",
    "D,2026-12-01,Proposal,",
  ].join("\n");
  const scheduled: unknown[] = [];
  let interrupt = false;
  const invoke = async (ref: unknown, args: unknown) => {
    const [, module, name] = String(ref).split(".");
    const out = await (module === "backgroundJobs" ? jobs : csv)[name].handler(ctx, args);
    if (interrupt && name === "writeDeals") throw new Error("Lost batch response");
    return out;
  };
  let state = "pending";
  const ctx = {
    db: { ...db, system: { get: async () => ({ state: { kind: state } }) } },
    storage: { get: async () => new Blob([file]), delete: async () => {} },
    scheduler: { runAfter: async (_delay: number, _ref: unknown, args: unknown) => { scheduled.push(args); return "scheduled"; } },
    runQuery: invoke, runMutation: invoke,
  };
  const input = { object: "deal", storageId: "file" };
  const preview = await csv.preview.handler(ctx, input);
  assert.deepEqual([...preview.newOwners], emails);
  assert.equal(db.rows("users").length, 1);
  const args = { ...input, mapping: preview.mapping, addOwners: emails };
  const { jobId } = await csv.enqueue.handler(ctx, args);
  assert.equal((await csv.enqueue.handler(ctx, args)).jobId, jobId);
  assert.equal(scheduled.length, 1);
  state = "canceled";
  assert.equal((await csv.job.handler(ctx, { jobId, storageId: "file" })).status, "failed");
  const replacement = await csv.enqueue.handler(ctx, args);
  assert.equal((await db.get(jobId))?.status, "failed");
  state = "pending";
  await db.patch("ada", { role: "manager" });
  assert.equal((await csv.permissions.handler(ctx, {})).canAddMembers, false);
  await assert.rejects(csv.enqueue.handler(ctx, args), /members/);
  await csv.run.handler(ctx, scheduled.at(-1));
  assert.deepEqual(structuredClone((await db.get(replacement.jobId))?.phases), [{ key: "rows", label: "Rows", status: "failed" }]);
  assert.match(String((await db.get(replacement.jobId))?.error), /members/);
  assert.equal((await csv.job.handler(ctx, replacement)).status, "failed");
  assert.equal(db.rows("users").length, 1);
  assert.equal(db.rows("deals").length, 0);

  await db.patch("ada", { role: "admin" });
  await db.insert("users", { email: emails[1], orgId: "org", isActive: false, name: "Kim" });
  assert.deepEqual([...(await csv.preview.handler(ctx, input)).newOwners], [emails[0]]);
  await db.delete(db.rows("users")[1]._id);
  await csv.resolveOwners.handler(ctx, { ...scope, jobId, offset: 0, previouslyAdded: 0, total: 2, requests: requests(emails.slice(0, 1)) });
  interrupt = true;
  const retry = await csv.enqueue.handler(ctx, args);
  await csv.run.handler(ctx, scheduled.at(-1));
  assert.equal((await db.get(retry.jobId))?.status, "failed");
  assert.equal(db.rows("deals").length, 4);
  const entries = db.rows("ledgerEntries").length;
  interrupt = false;
  const last = await csv.enqueue.handler(ctx, args);
  await csv.run.handler(ctx, scheduled.at(-1));
  assert.equal((await db.get(last.jobId))?.status, "completed");
  assert.equal(db.rows("ledgerEntries").length, entries);
  const members = db.rows("users").slice(1);
  assert.deepEqual(members.map(m => m.email), emails);
  const owners = [members[0]._id, members[1]._id, members[1]._id, actor._id];
  assert.deepEqual(db.rows("deals").map(d => d.primaryRepId), owners);
  assert.deepEqual(db.rows("recordRows").map(r => (r.values as Record<string, unknown>).ownerId), owners);
});

test("a deal import waits for its writes and stays completed if the list is still behind", async () => {
  for (const caughtUp of [true, false]) {
    const db = memoryDb({ users: [actor], csvUploads: [{ _id: "claim", orgId: "org", storageId: "file" }] });
    const file = "Deal name,Amount,Close date,Stage\nA,100,2026-12-01,Proposal";
    let scheduled: unknown;
    let during: unknown;
    const invoke = async (ref: unknown, args: unknown) => {
      const [, module, name] = String(ref).split(".");
      return handlers[`${module}.ts`][name].handler(ctx, args);
    };
    const client = createHttpRecordClient({ baseUrl: "https://rs.test", token: "fixture", fetchImpl: async (_url, init) => {
      const { heads, wait } = JSON.parse(String(init?.body));
      const job = await csv.job.handler({ db }, id);
      if (wait) during = { status: job.status, done: job.done, heads };
      return Response.json({ projectedThrough: caughtUp ? heads : {} });
    } });
    const ctx = {
      db: { ...db, system: { get: async () => null } }, client, runQuery: invoke, runMutation: invoke,
      storage: { get: async () => new Blob([file]), delete: async () => {} },
      scheduler: { runAfter: async (_ms: number, _ref: unknown, args: unknown) => { scheduled = args; return "scheduled"; } },
    };
    const id = await csv.enqueue.handler(ctx, { object: "deal", storageId: "file", mapping: ["name", "amount", "closeDate", "stage"] });
    await csv.run.handler(ctx, scheduled);
    const heads = Object.fromEntries(db.rows("ledgerShardHeads").map(r => [r.shard, r.seq]));
    assert.ok(Object.keys(heads).length);
    assert.deepEqual(during, { status: "processing", done: 1, heads });
    const job = await csv.job.handler(ctx, id);
    assert.deepEqual([job.status, job.sync, job.done, job.total], ["completed", caughtUp ? "completed" : "failed", 1, 1]);
    assert.equal(db.rows("deals").length, 1);
    assert.equal(db.rows("csvUploads").length, 0);
  }
});

for (const source of ["CSV", "HubSpot"]) test(`${source} activities and their targets reach the ledger feed even when they share a shard`, async () => {
  const db = memoryDb({ organizations: [{ _id: "org" }], users: [actor] });
  // All four stream IDs hash to shard 0.
  const ids = ["task17", "link9", "task48", "link18"];
  let next = 0;
  const insert = (table: string, doc: Record<string, unknown>) =>
    db.insert(table, table === "canonEntities" ? { ...doc, _id: ids[next++] } : doc);
  const ctx = { db: { ...db, insert } };
  const rows = [2, 3].map(row => ({
    object: "task", ...(source === "CSV" ? { row } : { hubspotId: String(row) }),
    values: { subject: `Task ${row}`, accountId: "acc_acme" }, createdAt: null, targets: ["acc_acme"],
  }));
  const write = () => source === "CSV" ? csv.writeRecords.handler(ctx, { ...scope, importId: "tasks", admitted: { acc_acme: null }, rows })
    : handlers["hubspotImport.ts"].writeActivities.handler(ctx, { ...scope, rows });
  assert.equal((await write()).created, 2);
  const page = await handlers["ledgerFeed.ts"].tail.handler(ctx, { org: "org", shard: 0, after: 0, limit: 10 });
  assert.deepEqual(new Set([...page.entries].map(e => e.streamId)), new Set(ids));
  assert.equal(page.head, 4);
  assert.equal((await write()).unchanged, 2);
  assert.equal(db.rows("ledgerEntries").length, 4);
  assert.equal(db.rows("associations").filter(edge => edge.active).length, 2);
});
