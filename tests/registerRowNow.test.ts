import assert from "node:assert/strict";
import test from "node:test";
import { loadConvex, memoryDb } from "./convexHandlers.ts";

/** A clock that moves a second each time it is read, so every write is newer than the last. */
let clock = Date.UTC(2026, 11, 5);
class TickingDate extends Date {
  constructor(...a: unknown[]) {
    super(...((a.length ? a : [clock]) as [number]));
  }
  static now() { return (clock += 1000); }
}
let signedIn: unknown = null;
const files = loadConvex(["hubspot.ts", "canon.ts", "objects.ts"], {
  "lib.ts": (real) => ({ ...real, getCurrentUser: async () => signedIn, requireUser: async () => signedIn }),
}, { Date: TickingDate });

/**
 * A company a CRM sync wrote, owned by ana, which a person then edits: the ledger is ahead of the register row until
 * the projector writes it back. The stream never names a country, so only the register row holds one.
 */
async function world() {
  const db = memoryDb({
    organizations: [{ _id: "org" }],
    users: [{ _id: "users:admin", role: "admin" }, { _id: "users:ana", role: "rep" }, { _id: "users:ben", role: "rep" }].map((u) => ({ ...u, orgId: "org", name: u._id, isActive: true })),
    rolePermissions: [{ _id: "rolePermissions:rep", orgId: "org", role: "rep", rules: [{ object: "account", visibility: "own" }] }],
  });
  const ctx = (): any => ({ db, scheduler: { runAfter: async () => null } });
  await files["hubspot.ts"]!.upsertAccounts!.handler(ctx(), { orgId: "org", accounts: [{ crmId: "C1", name: "Acme", domain: "acme.test", industry: "Software", ownerId: "users:ana" }] });
  const ext = await db.query("canonExternalIds").withIndex("by_orgId_provider_externalId", (q: any) => q.eq("orgId", "org").eq("provider", "hubspot:account").eq("externalId", "C1")).first();
  const stream = ext.entityId as string;
  let op = 0;
  const edit = (patch: Record<string, unknown>) => files["canon.ts"]!.saveRecordEdit!.handler(ctx(), {
    orgId: "org", userId: "users:admin", object: "account", recordId: "acc_1", patch, idempotencyKey: `edit${++op}`, streamId: stream,
  });
  /** What a single-record read lays over the register row, which still reports `version`. */
  const now = async (as: string, version = 0) => {
    signedIn = await db.get(as);
    return files["objects.ts"]!.registerRowNow!.handler(ctx(), { object: "account", id: "acc_1", stream, version });
  };
  return { db, edit, now };
}

test("a read ahead of the projector takes the fields the stream resolved and leaves the rest to the register", async () => {
  const w = await world();
  await w.edit({ industry: "Fintech" });
  const laid = await w.now("users:admin");
  assert.equal(laid.values.industry, "Fintech");
  assert.equal(Object.hasOwn(laid.values, "country"), false);
  assert.equal(laid.title, "Acme");
  assert.equal(await w.now("users:admin", laid.version), null);
});

test("a company with no hot row still reads at its stream's version", async () => {
  const w = await world();
  await w.edit({ industry: "Fintech" });
  const { version } = await w.now("users:admin");
  for (const row of w.db.rows("recordRows")) await w.db.delete(row._id);
  assert.equal((await w.now("users:admin")).version, version);
});

test("a member who no longer owns the company gets nothing laid over the row their role still lists", async () => {
  const w = await world();
  await w.edit({ ownerId: "users:ben" });
  assert.equal(await w.now("users:ana"), null);
  assert.equal((await w.now("users:ben")).values.ownerId, "users:ben");
});
