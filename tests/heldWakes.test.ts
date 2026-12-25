import assert from "node:assert/strict";
import test from "node:test";
import { loadConvex, memoryDb } from "./convexHandlers.ts";

const files = loadConvex(["hubspot.ts", "canon.ts", "objects.ts"], {});

function world() {
  const db = memoryDb({ organizations: [{ _id: "org" }], users: [{ _id: "users:ana", orgId: "org", name: "ana", role: "admin", isActive: true }] });
  const scheduled: unknown[] = [];
  const ctx = (): any => ({ db, scheduler: { runAfter: async (_ms: number, fn: unknown) => void scheduled.push(fn) } });
  const sync = (crmId: string, hold?: true) =>
    files["hubspot.ts"].upsertAccounts.handler(ctx(), { orgId: "org", accounts: [{ crmId, name: `Co ${crmId}`, domain: `${crmId}.test`, ownerId: "users:ana" }], ...(hold ? { hold } : {}) });
  const queued = () => db.query("partyMirrorQueue").withIndex("by_orgId", (q: any) => q.eq("orgId", "org")).collect();
  return { db, ctx, scheduled, sync, queued };
}

test("a sync write that holds its wakes schedules nothing, and the sync's wake starts the mirror's drain once", async () => {
  const w = world();
  await w.sync("C1", true);
  assert.equal(w.scheduled.length, 0, "a held write wakes no reader and no drain");
  assert.equal((await w.queued()).length > 0, true, "its mirror job is still queued");

  // How many functions one wake schedules.
  const wake = async (drain?: true) => {
    const before = w.scheduled.length;
    await (files["objects.ts"] as any).wakeHeldWrites.handler(w.ctx(), { orgId: "org", ...(drain ? { drain } : {}) });
    return w.scheduled.length - before;
  };
  const names = (from: number) => w.scheduled.slice(from).map(String).filter((n) => /drainPartyMirror|companyFill/.test(n)).sort();
  const readers = await wake();
  assert.equal(await w.db.query("partyMirrorDrains").withIndex("by_orgId", (q: any) => q.eq("orgId", "org")).first(), null, "a wake during the sync leaves the drain for its end");
  assert.equal(await wake(true), readers + 2, "the sync's last wake also schedules the drain and the lookup of its companies' blanks");
  assert.deepEqual(names(0), ["internal.canon.drainPartyMirror", "internal.companyFill.start"]);
  assert.equal(await wake(true), readers, "a drain and a lookup already scheduled are not scheduled again");
});

test("a write that holds nothing still schedules its mirror's drain", async () => {
  const w = world();
  await w.sync("C2");
  assert.equal(w.scheduled.length > 0, true);
});

test("bulkWaker swallows finish() flush failures without cancelling fallback, retries rejected fallback, and drains only on finish/fallback", async () => {
  const { bulkWaker } = loadConvex(["lib/heldWakes.ts"], {})["lib/heldWakes.ts"] as any;
  let runAfterAttempts = 0;
  const scheduled: Array<{ delay: number; args: Record<string, unknown> }> = [];
  const cancelled: string[] = [];
  const wakeCalls: Array<Record<string, unknown>> = [];
  let failFinalWake = true;
  const ctx = {
    scheduler: {
      runAfter: async (delay: number, _fn: unknown, args: Record<string, unknown>) => {
        runAfterAttempts++;
        if (runAfterAttempts === 1) throw new Error("transient scheduler failure");
        scheduled.push({ delay, args });
        return "job-1";
      },
      cancel: async (id: string) => { cancelled.push(id); },
    },
    runMutation: async (_fn: unknown, args: Record<string, unknown>) => {
      wakeCalls.push(args);
      if (args.drain && failFinalWake) throw new Error("transient OCC on wakeHeldWrites");
    },
  } as any;
  const waker = bulkWaker(ctx, "org1" as any);
  await assert.rejects(() => waker.write(async () => "first"), /transient scheduler failure/);
  // Cleared rejected fallback allows retry to re-arm cleanly.
  assert.equal(await waker.write(async () => "second"), "second");
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].args.drain, true);
  // Explicit non-drain flush sends { orgId } without drain.
  await waker.flush();
  assert.equal(wakeCalls.at(-1)?.drain, undefined);
  // Another write marks pending again; finish() fails to flush -> swallows error and leaves fallback armed!
  await waker.write(async () => "third");
  await waker.finish();
  assert.equal(cancelled.length, 0, "fallback must remain armed when final flush fails");
  // When final flush succeeds, finish() cancels the fallback.
  failFinalWake = false;
  await waker.finish();
  assert.deepEqual(cancelled, ["job-1"]);
});

test("bulkWaker finish() still sends a drain wake and preserves fallback on failure after a non-draining flush with no intervening write", async () => {
  const { bulkWaker } = loadConvex(["lib/heldWakes.ts"], {})["lib/heldWakes.ts"] as any;
  const cancelled: string[] = [];
  const wakeCalls: Array<Record<string, unknown>> = [];
  let failDrain = true;
  const ctx = {
    scheduler: {
      runAfter: async () => "job-2",
      cancel: async (id: string) => { cancelled.push(id); },
    },
    runMutation: async (_fn: unknown, args: Record<string, unknown>) => {
      wakeCalls.push({ ...args });
      if (args.drain && failDrain) throw new Error("transient OCC on drain wake");
    },
  } as any;
  const waker = bulkWaker(ctx, "org1" as any);
  await waker.write(async () => "only-write");
  // Non-draining checkpoint/periodic flush wakes readers only.
  await waker.flush();
  assert.deepEqual(wakeCalls, [{ orgId: "org1" }]);
  // No intervening write: finish() must still attempt drain: true and keep fallback armed if it fails.
  await waker.finish();
  assert.deepEqual(wakeCalls, [{ orgId: "org1" }, { orgId: "org1", drain: true }]);
  assert.deepEqual(cancelled, [], "fallback stays armed until drain wake succeeds");
  // Retry succeeds -> drain runs and fallback is cancelled once.
  failDrain = false;
  await waker.finish();
  assert.deepEqual(wakeCalls, [{ orgId: "org1" }, { orgId: "org1", drain: true }, { orgId: "org1", drain: true }]);
  assert.deepEqual(cancelled, ["job-2"]);
  // Subsequent finish() is a no-op.
  await waker.finish();
  assert.equal(wakeCalls.length, 3);
  assert.deepEqual(cancelled, ["job-2"]);
});
