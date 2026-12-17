import assert from "node:assert/strict";
import test from "node:test";
import { loadConvex, memoryDb } from "./convexHandlers.ts";

const env = { RECORD_SERVICE_URL: "https://records.test", RECORD_SERVICE_TOKEN: "test" };

test("shadow cron skips idle and leased orgs and rechecks eligibility when claiming", async () => {
  const sync = loadConvex(["salesforceSync.ts"], {}, { process: { env } })["salesforceSync.ts"];
  const now = Date.now();
  const orgs = ["idle", "busy", "expired", "cdc", "new"];
  const db = memoryDb({
    integrations: orgs.map(orgId => ({ _id: orgId, orgId, provider: "salesforce", instanceUrl: "https://sf.test", clientCredentials: "configured" })),
    sfSyncState: orgs.slice(0, 4).map(orgId => ({
      _id: orgId + "-state", orgId, mode: orgId === "cdc" ? "cdc" : "poll", pollIntervalMs: 60_000,
      lastPollAt: orgId === "idle" || orgId === "cdc" ? now : now - 61_000,
      tickLeaseUntil: orgId === "busy" ? now + 60_000 : now - 1,
    })),
  });
  const scheduled = new Map<string, number>();
  await sync.tick.handler({
    runQuery: () => sync.activeOrgs.handler({ db }, {}),
    scheduler: { runAfter: (delay: number, _: unknown, { orgId }: { orgId: string }) => scheduled.set(orgId, delay) },
  }, {});
  assert.deepEqual([...scheduled.keys()], ["expired", "cdc", "new"]);
  assert.ok(new Set(scheduled.values()).size > 1);
  assert.equal(await sync.claimTick.handler({ db }, { orgId: "idle" }), null);
  assert.equal((await db.get("idle-state"))?.lastTickAt, undefined);
  assert.equal(await sync.claimTick.handler({ db }, { orgId: "busy", force: true }), null);
  assert.ok(await sync.claimTick.handler({ db }, { orgId: "idle", force: true }));
});

function shadowSync({ failOnce = false, pollIntervalMs = 60_000 } = {}) {
  const ids = failOnce ? ["001a"] : ["001a", "001b", "001a"];
  let now = 1_800_000_000_000;
  const orgId = "org";
  const db = memoryDb({
    integrations: [{ _id: "sf", orgId, provider: "salesforce", instanceUrl: "https://sf.test", clientCredentials: "configured" }],
    sfSyncState: [{ _id: "state", orgId, mode: "poll", pollIntervalMs, inboundCursor: { modstampByObject: {} }, outboxCursor: 7 }],
  });
  const keys: string[] = [];
  const projected = new Map<string, string>();
  const pending = new Map<string, string>();
  const batches: number[] = [];
  let reads = 0;
  const row = (_object: string, id: string) => ({
    id, sfId: id, version: 1, fieldUpdatedAt: {}, fields: { stream: id, name: projected.get(id) ?? "Original" },
  });
  const sync = loadConvex(["salesforceSync.ts"], {
    "records.ts": real => ({ ...real, clientFor: () => ({
      mode: "http",
      nudgeProjector: async () => {
        batches.push(pending.size);
        if (failOnce) {
          failOnce = false;
          throw new Error("projector unavailable");
        }
        for (const [id, value] of pending) projected.set(id, value);
        pending.clear();
      },
    }) }),
    "../engine/src/sync/salesforceSync/httpPorts.ts": real => ({
      ...real,
      recordServicePort: () => ({
        findBySfId: row,
        get: (object: string, id: string) => { reads++; return row(object, id); },
      }),
    }),
    "../engine/src/sync/salesforceSync/cdc.ts": real => ({
      ...real,
      pollingSource: () => ({
        next: (cursor: { modstampByObject: { Account?: number } }) => ({
          cursor: { modstampByObject: { Account: ids.length } },
          events: cursor.modstampByObject.Account ? [] : ids.map((id, i) => ({
            sfObject: "Account", sfIds: [id], changeType: "UPDATE", changedFields: ["Name"],
            values: { Name: i === 2 ? "Original" : "Changed" }, commitTimestamp: i + 1,
          })),
        }),
      }),
    }),
  }, { process: { env }, Date: class extends Date { static now() { return now; } } })["salesforceSync.ts"];
  const ctx = {
    runAction: () => { now += 300; return { instanceUrl: "https://sf.test" }; },
    runQuery: async (ref: unknown) => {
      if (!String(ref).endsWith(".activeOrgs")) return { objects: [], fields: [] };
      const res = await sync.activeOrgs.handler({ db }, {});
      // Simulate query latency between eligibility check and return so a post-query timestamp would skip the next 15s tick.
      now += 100;
      return res;
    },
    runMutation: (ref: unknown, args: { sfId: string; patch: { name: string }; idempotencyKey: string }) => {
      if (String(ref) === "internal.canon.saveSyncedRecordPatch") {
        keys.push(args.idempotencyKey);
        pending.set(args.sfId, args.patch.name);
        return { rejected: [] };
      }
      if (String(ref).endsWith(".saveCursors")) assert.equal(pending.size, 0);
      return sync[String(ref).split(".").pop()!].handler({ db }, args);
    },
  };
  async function cron(at: number) {
    now = at;
    const scheduled: unknown[] = [];
    await sync.tick.handler({ ...ctx, scheduler: { runAfter: (_ms: number, _ref: unknown, args: unknown) => scheduled.push(args) } }, {});
    now += 4_000;
    for (const args of scheduled) await sync.tickOrg.handler(ctx, args);
    return scheduled.length;
  }
  return { projected, batches, keys, reads: () => reads, cron, state: () => db.get("state"), tick: (at = now, args: { scheduledAt?: number; force?: boolean } = {}) => {
    now = at;
    return sync.tickOrg.handler(ctx, { orgId, ...args });
  } };
}

test("shadow sync projects distinct rows together and sees reversals before checkpointing", async () => {
  const { tick, projected, batches, reads } = shadowSync();
  const stats = await tick();
  assert.equal(stats.inboundEdits, 3);
  assert.equal(projected.get("001a"), "Original");
  assert.equal(projected.get("001b"), "Changed");
  assert.deepEqual(batches, [2, 1]);
  assert.equal(reads(), 3);
});

test("a failed projection leaves the ledger batch replayable with the same write key", async () => {
  const { tick, keys, projected, state } = shadowSync({ failOnce: true });
  await assert.rejects(tick, /projector unavailable/);
  const failed = await state();
  assert.equal(keys.length, 1);
  assert.deepEqual(failed?.inboundCursor, { modstampByObject: {} });
  assert.equal(failed?.outboxCursor, 7);
  assert.equal(failed?.lastPollAt, undefined);
  await tick();
  assert.ok(keys[0]);
  assert.deepEqual(keys, [keys[0], keys[0]]);
  assert.equal(projected.get("001a"), "Changed");
  assert.deepEqual(structuredClone((await state())?.inboundCursor), { modstampByObject: { Account: 1 } });
  assert.equal((await state())?.outboxCursor, 7);
});

test("four seconds of jitter and connection setup do not cost another cron interval", async () => {
  const { cron } = shadowSync();
  const polls = [];
  for (let i = 0; i <= 8; i++) polls.push(await cron(1_800_000_000_000 + i * 15_000));
  assert.deepEqual(polls, [1, 0, 0, 0, 1, 0, 0, 0, 1]);
  const fast = shadowSync({ pollIntervalMs: 15_000 });
  assert.equal(await fast.cron(1_800_000_000_000), 1);
  assert.equal((await fast.state())?.lastPollAt, 1_800_000_000_000);
  assert.equal(await fast.cron(1_800_000_015_000), 1);
  assert.equal((await fast.state())?.lastPollAt, 1_800_000_015_000);
});

test("delayed, forced and stale ticks use the actual start time", async () => {
  const start = 1_800_000_000_000;
  const { tick, state } = shadowSync();
  await tick(start, { scheduledAt: start - 15_000 });
  assert.equal((await state())?.lastPollAt, start);
  await tick(start + 65_000, { scheduledAt: start + 60_000, force: true });
  assert.equal((await state())?.lastPollAt, start + 65_000);
  await tick(start + 126_000, { scheduledAt: start + 124_999 });
  assert.equal((await state())?.lastPollAt, start + 126_000);
});
