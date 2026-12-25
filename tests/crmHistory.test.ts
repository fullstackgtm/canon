import assert from "node:assert/strict";
import test from "node:test";
import { planHistory, readAfter, type HistoryRead } from "../convex/lib/crmHistory.ts";
import { loadConvex, memoryDb } from "./convexHandlers.ts";

const DAY = 86_400_000;

test("reads of what changed leave no gap, come back for what Canon lacked, and keep saying what was not allowed", () => {
  let read: HistoryRead | undefined;
  let whole = 0;
  for (let hour = 0; hour < 24 * 30; hour++) {
    const startedAt = hour * DAY / 24;
    const plan = planHistory(read, startedAt);
    if (plan.since === undefined) whole++;
    else assert.ok(plan.since < read!.through, "a read starts before the last one ended");
    read = readAfter(read, { startedAt, ...plan, whole: plan.whole.filter((p) => p !== "files"), missed: 1, skipped: hour === 0 ? ["emails", "files"] : hour < 5 ? ["emails"] : [] }, startedAt + 1);
  }
  assert.equal(whole, 5, "everything again about once a week, not on every sync");
  const after = (skipped: string[], took: string[]) => readAfter({ through: 1, fullAt: 1, finishedAt: 1, missed: 0, skipped: ["emails", "files"] }, { startedAt: 2, since: 1, whole: took, skipped }, 3).skipped;
  assert.deepEqual(after(["emails"], ["emails"]).sort(), ["emails", "files"]);
  assert.deepEqual(after([], ["emails"]), ["files"]);
});

test("a Salesforce call someone planned is one record from task to call, however often it is read", async () => {
  const M = loadConvex(["salesforceImportCanon.ts"])["salesforceImportCanon.ts"];
  const orgId = "organizations:o";
  const db = memoryDb({ organizations: [{ _id: orgId }] });
  const ctx = { db, auth: { getUserIdentity: async () => null }, scheduler: { runAfter: async () => {} } };
  const known = { "003Sm0000000001IAA": "con_s_ada" };
  const read = (object: "task" | "call", values: Record<string, unknown>) =>
    M.upsertActivities.handler(ctx, { orgId, known, rows: [{ sfId: "00TSm0000000001MAA", object, values, targetSfIds: ["003Sm0000000001IAA", "003Sm0000000009IAA"] }] });
  const live = () => db.rows("canonEntities").filter((e) => ["task", "call"].includes(String(e.entityType)))
    .filter((e) => db.rows("ledgerEntries").filter((l) => l.streamId === e._id).map((l) => JSON.stringify(l).match(/"op":"(delete|restore)"/)?.[1]).filter(Boolean).at(-1) !== "delete")
    .map((e) => e.entityType);
  const planned = { subject: "Call Ada", status: "not_started" };
  const made = { subject: "Call Ada", callAt: 1_772_445_600_000 };

  assert.equal((await read("task", planned)).missing, 1, "the person Canon does not have is counted, to be read again");
  assert.deepEqual(live(), ["task"]);
  for (const again of [1, 2]) {
    await read("call", made);
    assert.deepEqual(live(), ["call"], `read ${again}`);
  }
  await read("task", planned);
  assert.deepEqual(live(), ["task"], "reopened in Salesforce");
  await read("call", made);
  assert.deepEqual(live(), ["call"]);
  assert.equal((await read("task", { ...planned, status: "no such status" })).rejected.length, 1);
  assert.deepEqual(live(), ["call"], "what it was stays when what it becomes is refused");
  assert.ok(db.rows("associations").some((a) => a.association === "activity_target" && a.toId === "con_s_ada"));
  assert.equal(db.rows("canonEntities").filter((e) => ["task", "call"].includes(String(e.entityType))).length, 2);

  // About a lead Canon does not have: the task is all there is of it, done once the call is made.
  const onLead = (object: "task" | "call", values: Record<string, unknown>) => M.upsertActivities.handler(ctx, { orgId, known, rows: [{ sfId: "00TSm0000000002MAA", object, values, targetSfIds: ["00QSm0000000001IAA"] }] });
  await onLead("task", planned);
  assert.equal((await onLead("call", made)).rejected.length, 1);
  assert.deepEqual(live(), ["call", "task"]);
  assert.match(JSON.stringify(db.rows("ledgerEntries").at(-1)), /completed/);
});

test("an email HubSpot logged is on the timeline once, and waits for an answer even when an earlier import had logged it", async () => {
  const M = loadConvex(["hubspotImport.ts"])["hubspotImport.ts"];
  const orgId = "organizations:o";
  const db = memoryDb({ organizations: [{ _id: orgId }], users: [{ _id: "users:ada", orgId, email: "ada@acme.example" }] });
  const ctx = { db, auth: { getUserIdentity: async () => null }, scheduler: { runAfter: async () => {} } };
  const email = { id: "9", contactIds: ["con_s_ben"], occurredAt: Date.now() - 4 * DAY, direction: "outbound", from: "Ada@acme.example", to: "ben@buyer.example", subject: "Pricing", body: "Hello", userId: "users:ada" };
  const write = () => M.writeEmails.handler(ctx, { orgId, rows: [email] });
  await write();
  await db.delete(db.rows("unansweredEmails")[0]._id);
  await write();
  await write();
  assert.deepEqual([db.rows("observations").length, db.rows("unansweredEmails").length], [1, 1]);
});
