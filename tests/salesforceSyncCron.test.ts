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

test("shadow sync projects distinct rows together and sees reversals before checkpointing", async () => {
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
      nudgeProjector: () => {
        batches.push(pending.size);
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
        next: (cursor: { done?: boolean }) => ({
          cursor: { done: true },
          events: cursor.done ? [] : ["001a", "001b", "001a"].map((id, i) => ({
            sfObject: "Account", sfIds: [id], changeType: "UPDATE", changedFields: ["Name"],
            values: { Name: i === 2 ? "Original" : "Changed" }, commitTimestamp: i + 1,
          })),
        }),
      }),
    }),
  }, { process: { env } })["salesforceSync.ts"];
  const stats = await sync.tickOrg.handler({
    runAction: () => ({ instanceUrl: "https://sf.test" }),
    runQuery: () => ({ objects: [], fields: [] }),
    runMutation: (ref: unknown, args: { sfId: string; patch: { name: string } }) => {
      switch (String(ref)) {
        case "internal.salesforceSync.claimTick": return { mode: "poll", inboundCursor: {}, outboxCursor: 0 };
        case "internal.canon.saveSyncedRecordPatch":
          pending.set(args.sfId, args.patch.name);
          return { rejected: [] };
        case "internal.salesforceSync.saveCursors": assert.equal(pending.size, 0);
      }
    },
  }, { orgId: "org" });
  assert.equal(stats.inboundEdits, 3);
  assert.equal(projected.get("001a"), "Original");
  assert.equal(projected.get("001b"), "Changed");
  assert.deepEqual(batches, [2, 1]);
  assert.equal(reads, 3);
});
