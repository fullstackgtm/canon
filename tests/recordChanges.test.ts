/**
 * The change feed (convex/recordChanges.ts): a role reads only what it sees, and following the cursor passes over
 * nothing. The first test runs the real functions on the shape of tests/visibilityGaps.test.ts.
 */
import assert from "node:assert/strict";
import test from "node:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import type { Access, ObjectRule } from "../convex/lib/access.ts";
import { ID } from "../convex/lib/canon/identity.ts";
import type { EntryBody } from "../convex/lib/objects/fold.ts";
import { STANDARD_OBJECTS, resolveObjectDef, type FieldId } from "../convex/lib/objects/registry.ts";
import { createFakeRecordClient, createMemoryRecordStore } from "../convex/lib/recordClient.ts";
import type { AccountRow } from "../convex/lib/recordContract.ts";
import { scopedRecordClient } from "../convex/lib/scopedRecordClient.ts";
import { loadConvex, memoryDb, type Handler } from "./convexHandlers.ts";

const ORG = "organizations:org";
const AVERY = "users:avery";
const ADMIN = "users:riley";
const store = createMemoryRecordStore();
const records = createFakeRecordClient({ store });
let client = "canon-cli:a1";
let caller: { orgId: string; userId: string; access: Access };
let user: Record<string, unknown> | null;
const M = loadConvex(["recordChanges.ts", "permissions.ts"], {
  "lib.ts": (real) => ({ ...real, getCurrentUser: async () => user, agentClientOf: async () => client }),
  "records.ts": (real) => ({ ...real, requireCaller: async () => caller, clientFor: () => records, callerClient: () => scopedRecordClient(records, [caller.access], async () => null) }),
});
const feed = M["recordChanges.ts"] as unknown as { page: Handler; list: Handler };
type Page = { changes: Array<{ object: string; id: string; event: string; eventId: string; changedFields: string[]; values: Record<string, unknown>; mine: boolean }>; cursor: string; hasMore: boolean };

const fieldId = (object: "account" | "task", apiName: string) => resolveObjectDef(STANDARD_OBJECTS[object]).fields.find((f) => f.apiName === apiName)!.fieldId;
const set = (object: "account" | "task", values: Record<string, unknown>): EntryBody =>
  ({ kind: "assert", status: "accepted", assertions: Object.entries(values).map(([k, value]) => ({ fieldId: fieldId(object, k), value })) }) as EntryBody;
const entry = (shard: number, seq: number, stream: string, object: string, body: EntryBody, version = seq) => ({
  _id: `ledgerEntries:${shard}.${seq}`, orgId: ORG, streamId: `canonEntities:${stream}`, object, shard, seq, version, observedAt: 1_800_000_000_000,
  source: { kind: "user", ref: AVERY }, actor: { kind: "user", id: AVERY }, body, ...(seq === 2 ? { via: { client, name: "Agent" } } : {}),
});

function workspace(entries: ReturnType<typeof entry>[], rules: ObjectRule[] = []) {
  const heads = new Map<number, number>();
  for (const e of entries) heads.set(e.shard, Math.max(heads.get(e.shard) ?? 0, e.seq));
  return memoryDb({
    organizations: [{ _id: ORG }],
    users: [{ _id: AVERY, orgId: ORG, role: "rep", isActive: true }, { _id: ADMIN, orgId: ORG, role: "admin", isActive: true }],
    rolePermissions: [{ _id: "rolePermissions:rep", orgId: ORG, role: "rep", rules }],
    canonEntities: [
      { _id: "canonEntities:worker", orgId: ORG, entityType: "contact", projectionTable: "recordContacts", projectionId: "worker", createdAt: 1 },
      ...["atlas", "northstar"].map((id) => ({ _id: `canonEntities:${id}`, orgId: ORG, entityType: "account", projectionTable: "recordAccounts", projectionId: id, createdAt: 1 })),
      // Synced from the CRM before the register held it; its register id came later.
      { _id: "canonEntities:mirror", orgId: ORG, entityType: "account", projectionTable: "crmAccounts", projectionId: "crmAccounts:m", createdAt: 1 },
      // Synced and never edited here: only the register's rows name these streams.
      ...["synced", "nodomain"].map((id) => ({ _id: `canonEntities:${id}`, orgId: ORG, entityType: "account", projectionTable: "crmAccounts", projectionId: `crmAccounts:${id}`, createdAt: 1 })),
      { _id: "canonEntities:link", orgId: ORG, entityType: "association", projectionTable: "recordRows", projectionId: "link", createdAt: 1 },
    ],
    canonExternalIds: [
      { _id: "canonExternalIds:m", orgId: ORG, provider: ID.recordAccount, externalId: "acc_mirror", entityId: "canonEntities:mirror" },
      // The CRM moved it to a domain another company holds here.
      { _id: "canonExternalIds:s", orgId: ORG, provider: ID.domain, externalId: "atlas.example", entityId: "canonEntities:synced" },
    ],
    ledgerEntries: entries,
    ledgerShardHeads: [...heads].map(([shard, seq]) => ({ _id: `ledgerShardHeads:${shard}`, orgId: ORG, shard, seq })),
  });
}

async function reader(db: ReturnType<typeof memoryDb>, userId: string) {
  user = await db.get(userId);
  caller = { orgId: ORG, userId, access: await (M["permissions.ts"] as unknown as { accessFor: (ctx: unknown, user: unknown) => Promise<Access> }).accessFor({ db }, user) };
  const ctx = { db, runQuery: (_ref: unknown, args: Record<string, unknown>) => feed.page.handler({ db }, args) };
  return async (args: Record<string, unknown>) => JSON.parse(JSON.stringify(await feed.list.handler(ctx, args))) as Page;
}

test("a role that sees its own companies reads their changes only, without its hidden fields, and the cursor still passes the rest", async () => {
  await store.putAccounts(ORG, ([["atlas", AVERY], ["northstar", ADMIN], ["acc_synced", ADMIN, "synced"], ["acc_nodomain", AVERY, "nodomain"]] as const).map(([id, ownerId, stream]) =>
    ({ id, domain: stream === "nodomain" ? "" : `${stream ?? id}.example`, name: id, fit: 0.5, status: "new", segmentIds: [], source: "pdl", updatedAt: 1, version: 1, ownerId, ...(stream ? { stream: `canonEntities:${stream}` } : {}) }) as AccountRow));
  const db = workspace([
    entry(2, 1, "atlas", "account", set("account", { name: "Atlas", industry: "software" })),
    entry(2, 2, "atlas", "account", set("account", { industry: "biotech" })),
    entry(5, 1, "northstar", "account", set("account", { name: "Northstar" })),
    entry(7, 1, "link", "association", { kind: "lifecycle", op: "create" } as EntryBody),
    entry(9, 1, "mirror", "account", set("account", { name: "Mirror" })),
    entry(10, 1, "synced", "account", set("account", { name: "Synced" })),
    entry(11, 1, "nodomain", "account", set("account", { name: "No domain" })),
  ], [{ object: "account", visibility: "own", unowned: false, fields: [{ apiName: "industry", level: "hidden" }] }]);

  const rep = await (await reader(db, AVERY))({ from: "start" });
  assert.deepEqual(rep.changes.map((c) => [c.event, c.id, c.changedFields, c.values]), [
    ["record.created", "atlas", ["name"], { name: "Atlas" }],
    // Its own row judges a company the CRM brought first, not a domain: one is seen without any, one is hidden though it shares atlas's.
    ["record.created", "acc_nodomain", ["name"], { name: "No domain" }],
  ]);
  assert.equal(rep.hasMore, false);
  const admin = await reader(db, ADMIN);
  const all = await admin({ from: "start" });
  assert.deepEqual(all.changes.map((c) => [c.eventId, c.object, c.mine]), [["2.1", "account", false], ["2.2", "account", true], ["5.1", "account", false], ["7.1", "association", false], ["9.1", "account", false], ["10.1", "account", false], ["11.1", "account", false]]);
  // The id is the one the record routes take, also for a company the CRM brought first.
  assert.deepEqual(all.changes.map((c) => c.id), ["atlas", "atlas", "northstar", "canonEntities:link", "acc_mirror", "acc_synced", "acc_nodomain"]);
  // An app that members sign in to has one client for all of them, so a teammate's change is not the reader's own.
  client = "claude-desktop";
  const shared = workspace([entry(2, 1, "atlas", "account", set("account", { name: "Atlas" })), entry(2, 2, "atlas", "account", set("account", { name: "Atlas Inc" }))]);
  for (const [who, own] of [[AVERY, true], [ADMIN, false]] as const) assert.equal((await (await reader(shared, who))({ from: "start" })).changes[1]!.mine, own);
  client = "canon-cli:a1";
  // The same place for both, so nothing the rep was not shown holds their feed back.
  assert.equal(rep.cursor, all.cursor);
  assert.deepEqual(await admin({ cursor: all.cursor }), { changes: [], cursor: all.cursor, hasMore: false });
  await assert.rejects(admin({ cursor: all.cursor.replace(ORG, "organizations:other") }), /another workspace/);
  await assert.rejects(admin({ cursor: all.cursor.replace("-2-", "-9-") }), /no longer matches/);
  // A purge counts from 1 again: an old cursor would pass over the new history once it had grown past it.
  const purged = await reader(workspace([1, 2, 3, 4].flatMap((seq) => Array.from({ length: 16 }, (_, shard) => entry(shard, seq, "atlas", "account", set("account", { name: "Atlas" }))))), ADMIN);
  await assert.rejects(purged({ cursor: all.cursor }), /no longer matches/);
  // What the record service admitted under the access the call began with is not read under another.
  const narrowed = await reader(db, AVERY);
  caller = { ...caller, access: { ...caller.access, teamOwners: [AVERY, ADMIN] } };
  await assert.rejects(narrowed({ from: "start" }), /access changed/);
});

test("a job change note cannot name a hidden employer in the person feed", async () => {
  const values = { "custom.job_change": "Left Atlas. Now at Northstar.", linkedinUrl: "https://linkedin.com/in/worker" };
  const db = workspace([entry(2, 1, "worker", "contact", {
    kind: "assert", status: "accepted", assertions: Object.entries(values).map(([key, value]) => ({ fieldId: key as FieldId, value })),
  } as EntryBody, 2)], [{ object: "account", visibility: "own" }]);
  const all = await (await reader(db, ADMIN))({ from: "start" });
  assert.deepEqual(all.changes[0]?.values, values);
  const limited = await (await reader(db, AVERY))({ from: "start" });
  assert.deepEqual(limited.changes.map(c => [c.changedFields, c.values]), [[["linkedinUrl"], { linkedinUrl: values.linkedinUrl }]]);
  assert.equal(limited.cursor, all.cursor);
});

test("following the cursor reads every entry once, in order within a shard, however the pages fall", async () => {
  await hegel.testAsync(async (tc) => {
    const counts = Array.from({ length: 16 }, () => tc.draw(gs.integers({ minValue: 0, maxValue: 5 })));
    const entries = counts.flatMap((n, shard) => Array.from({ length: n }, (_, i) => entry(shard, i + 1, "atlas", "account", set("account", { name: `${shard}.${i + 1}` }))));
    const read = await reader(workspace(entries), ADMIN);
    const seen: string[] = [];
    let page = await read({ from: "start", limit: tc.draw(gs.integers({ minValue: 1, maxValue: 40 })) });
    for (;;) {
      seen.push(...page.changes.map((c) => c.eventId));
      if (!page.hasMore) break;
      const limit = tc.draw(gs.integers({ minValue: 1, maxValue: 40 }));
      page = await read({ cursor: page.cursor, limit });
      assert.ok(page.changes.length >= 1 && page.changes.length <= limit);
    }
    assert.deepEqual([...seen].sort(), entries.map((e) => `${e.shard}.${e.seq}`).sort());
    for (let shard = 0; shard < 16; shard++) assert.deepEqual(seen.filter((id) => id.startsWith(`${shard}.`)), Array.from({ length: counts[shard]! }, (_, i) => `${shard}.${i + 1}`));
  }, { profile: "ci", testCases: Number(process.env.CANONCRM_HEGEL_CASES ?? 60), seed: 42 });
});

test("a shard that keeps getting entries holds the others back no longer than a turn each", async () => {
  const db = workspace([1, 2, 3, 4, 5, 6, 7, 8, 9].map((seq) => entry(0, seq, "atlas", "account", set("account", { name: "Busy" }))).concat(entry(1, 1, "northstar", "account", set("account", { name: "Quiet" }))));
  const read = await reader(db, ADMIN);
  let page = await read({ from: "start", limit: 1 });
  const seen = page.changes.map((c) => c.eventId);
  for (let turn = 0; turn < 16; turn++) {
    await db.insert("ledgerEntries", entry(0, 10 + turn, "atlas", "account", set("account", { name: "Busy" })));
    await db.patch("ledgerShardHeads:0", { seq: 10 + turn });
    page = await read({ cursor: page.cursor, limit: 1 });
    seen.push(...page.changes.map((c) => c.eventId));
  }
  assert.ok(seen.includes("1.1"), seen.join(" "));
});
