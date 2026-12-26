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

test("a Salesforce connection from before leads came in reads everything once more, and one that may not read them only what changed", () => {
  const read: HistoryRead = { through: 10 * DAY, fullAt: 10 * DAY, finishedAt: 10 * DAY, missed: 0, skipped: [] };
  assert.deepEqual(planHistory(read, 10 * DAY, "salesforce"), { whole: [] });
  const barred = planHistory({ ...read, skipped: ["Lead"] }, 10 * DAY, "salesforce");
  assert.ok(barred.since! < read.through);
  assert.deepEqual(barred.whole, ["Lead"], "asked for again each time");
  const first = readAfter(undefined, { startedAt: 1, skipped: [], leads: { whole: true, came: 5000, created: 5000, left: 40, openSince: 7 } }, 2);
  assert.deepEqual(readAfter(first, { startedAt: 3, since: 1, skipped: [], leads: { whole: false, came: 9, created: 2, left: 0 } }, 4).leads, { came: 5002, left: 40, openSince: 7 });
  assert.ok(planHistory(first, 5, "salesforce").since !== undefined);
});

test("a Salesforce lead comes in once, never over what someone typed, and ends as its contact", async () => {
  const M = loadConvex(["salesforceImportCanon.ts"])["salesforceImportCanon.ts"];
  const orgId = "organizations:o";
  const db = memoryDb({ organizations: [{ _id: orgId }] });
  const ctx = { db, auth: { getUserIdentity: async () => null }, scheduler: { runAfter: async () => {} } };
  const send = async (lead: Record<string, unknown>, scope = {}) => JSON.parse(JSON.stringify(await M.upsertLeads.handler(ctx, { orgId, rows: [{ lead }], ...scope })));
  const people = () => db.rows("canonEntities").filter((e) => e.entityType === "contact");
  const lead = { sfId: "00QSm0000000001IAA", fullName: "Ada Fields", phone: "+1 415 555 0101", company: "Birch Ltd", status: "Open - Not Contacted", source: "Web", createdAt: DAY, modifiedAt: 2 * DAY };

  assert.equal((await send(lead)).created, 1);
  assert.equal((await send({ ...lead, title: "Buyer" })).updated, 1);
  assert.equal(people().length, 1);
  assert.equal((await send({ ...lead, sfId: "00QSm0000000002IAA" }, { openSince: 5 * DAY })).passed, 1, "an old one stays in Salesforce");

  // The same address is the same person, unless the name is plainly someone else's.
  const email = "ada@birch.example";
  assert.equal((await send({ ...lead, email, modifiedAt: 3 * DAY })).updated, 1);
  const twin = await send({ ...lead, sfId: "00QSm0000000003IAA", email, fullName: "A. Fields" });
  assert.deepEqual([twin.updated, people().length], [1, 1]);
  const other = await send({ ...lead, sfId: "00QSm0000000004IAA", email, fullName: "Bo Marsh" });
  assert.match(other.rejected[0].reason, /Bo Marsh/);

  const converted = { ...lead, email, converted: { contactSfId: "003Sm0000000001IAA", opportunity: true } };
  assert.equal((await send(converted)).converted, 1);
  assert.equal((await send(converted)).converted, 1);
  assert.equal(people().length, 1);
  assert.ok(db.rows("canonExternalIds").some((x) => x.externalId === "003Sm0000000001IAA" && x.entityId === people()[0]!._id), "the contact the sync brings is them");
  assert.match((await send({ ...converted, sfId: "00QSm0000000009IAA", converted: { opportunity: false } })).rejected[0].reason, /^Ada Fields was converted/);
});
