import assert from "node:assert/strict";
import test from "node:test";
import { loadConvex, memoryDb } from "./convexHandlers.ts";

const actor = { _id: "ada", orgId: "org", role: "admin", isActive: true, name: "Ada" };
const { "csvImports.ts": csv, "backgroundJobs.ts": jobs } = loadConvex(["csvImports.ts", "backgroundJobs.ts"], {
  "lib.ts": real => ({ ...real, requireUser: async ({ db }: { db: ReturnType<typeof memoryDb> }) => db.get("ada"),
    getCurrentUser: async ({ db }: { db: ReturnType<typeof memoryDb> }) => db.get("ada") }),
  "records.ts": real => ({ ...real, clientFor: () => ({}) }),
});
const scope = { orgId: "org", userId: "ada" };
const emails = ["lee.park@co.test", "kim@co.test"];

test("interrupt after the first owner, then retry twice without duplicating members or granting login", async () => {
  const db = memoryDb({ backgroundJobs: [{ _id: "job" }], users: [actor, { ...actor, _id: "foreign", orgId: "other", email: emails[1] }] });
  const resolve = (list: string[]) => csv.resolveOwners.handler({ db }, { ...scope, emails: list, jobId: "job", offset: 0, total: 2, previouslyAdded: 0 });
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
  const file = "Deal name,Close date,Stage,Owner\nA,2026-12-01,Proposal,Lee.Park@CO.test\nB,2026-12-01,Proposal,kim@co.test\nC,2026-12-01,Proposal,Kim@co.test";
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
  await csv.resolveOwners.handler(ctx, { ...scope, jobId, offset: 0, previouslyAdded: 0, total: 2, emails: emails.slice(0, 1) });
  interrupt = true;
  const retry = await csv.enqueue.handler(ctx, args);
  await csv.run.handler(ctx, scheduled.at(-1));
  assert.equal((await db.get(retry.jobId))?.status, "failed");
  assert.equal(db.rows("deals").length, 3);
  interrupt = false;
  const last = await csv.enqueue.handler(ctx, args);
  await csv.run.handler(ctx, scheduled.at(-1));
  assert.equal((await db.get(last.jobId))?.status, "completed");
  const members = db.rows("users").slice(1);
  assert.deepEqual(members.map(m => m.email), emails);
  assert.deepEqual(db.rows("deals").map(d => d.primaryRepId), [members[0]._id, members[1]._id, members[1]._id]);
});
