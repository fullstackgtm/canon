import assert from "node:assert/strict";
import test from "node:test";
import { loadConvex, memoryDb } from "./convexHandlers.ts";
import { overlaid, overlaidAccount, type HotRow } from "../src/components/records/hot-overlay.ts";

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
    // An import never sets an owner, so a stream it starts names none.
    canonFieldOwnership: [{ orgId: "org", sourceKind: "import", entityType: "account", attribute: "ownerId", allowed: false, updatedBy: "users:admin", updatedAt: 0 }],
  });
  const ctx = (): any => ({ db, scheduler: { runAfter: async () => null } });
  await files["hubspot.ts"]!.upsertAccounts!.handler(ctx(), { orgId: "org", accounts: [{ crmId: "C1", name: "Acme", domain: "acme.test", industry: "Software", ownerId: "users:ana" }] });
  const streamOf = async (provider: string, id: string) => (await db.query("canonExternalIds").withIndex("by_orgId_provider_externalId", (q: any) => q.eq("orgId", "org").eq("provider", provider).eq("externalId", id)).first()).entityId as string;
  const stream = await streamOf("hubspot:account", "C1");
  // A register row first worked from the dashboard: its stream starts from the row, and only the register knows its owner.
  await files["canon.ts"]!.saveRecordEdit!.handler(ctx(), {
    orgId: "org", userId: "users:admin", object: "account", recordId: "acc_2", patch: { industry: "Retail" }, idempotencyKey: "promote", snapshot: { id: "acc_2", domain: "initech.test", name: "Initech", updatedAt: 0 },
  });
  let op = 0;
  const edit = (patch: Record<string, unknown>) => files["canon.ts"]!.saveRecordEdit!.handler(ctx(), {
    orgId: "org", userId: "users:admin", object: "account", recordId: "acc_1", patch, idempotencyKey: `edit${++op}`, streamId: stream,
  });
  /** What a single-record read lays over the register row, which still reports `version`. */
  const now = async (as: string, version = 0) => {
    signedIn = await db.get(as);
    return files["objects.ts"]!.registerRowNow!.handler(ctx(), { object: "account", id: "acc_1", stream, version });
  };
  /** The company's live row, as a list's overlay reads it. */
  const hot = async (as: string, id = stream) => {
    signedIn = await db.get(as);
    return (await files["objects.ts"]!.hotRows!.handler(ctx(), { streamIds: [id] }))[0];
  };
  return { db, edit, now, hot, stream, ownerless: await streamOf("record:account", "acc_2") };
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

test("a listed row takes the fields its hot row resolved, a cleared one included, and keeps fit and what only the register holds", async () => {
  const w = await world();
  await w.edit({ industry: null, name: "Acme Corp" });
  const row = { id: "acc_1", object: "account", version: 1, status: "active" as const, title: "Acme", createdAt: 0, updatedAt: 0, deletedAt: null, stream: w.stream,
    values: { name: "Acme", industry: "Software", country: "US", fit: 0.8 } };
  const shown = overlaid(row, await w.hot("users:admin"));
  assert.deepEqual([shown?.title, shown?.values.name, shown?.values.industry, shown?.values.country, shown?.values.fit], ["Acme Corp", "Acme Corp", null, "US", 0.8]);
  assert.equal(overlaid({ ...row, version: shown!.version + 1 }, await w.hot("users:admin"))?.values.industry, "Software");
});

test("an accounts row keeps what a person just set until a newer hot row arrives, and a cleared status reads as new", () => {
  const hot = (version: number, values: Record<string, unknown>): HotRow => ({ streamId: "s", version, title: "Acme", values, updatedAt: 0, lifecycle: { status: "active" } });
  const row = { stream: "s", ledgerVersion: 3, status: "qualified", industry: "Software" };
  assert.equal(overlaidAccount(row, hot(3, { status: "working" })).status, "qualified");
  assert.deepEqual(overlaidAccount(row, hot(4, { status: "working" })), { ...row, ledgerVersion: 4, status: "working" });
  assert.equal(overlaidAccount(row, hot(4, { status: null })).status, "new");
});

test("a list's live rows show a company only as the member's role sees it", async () => {
  const w = await world();
  await w.edit({ ownerId: "users:ben" });
  assert.equal(await w.hot("users:ana"), null);
  await w.db.patch("rolePermissions:rep", { rules: [{ object: "account", visibility: "own", fields: [{ apiName: "industry", level: "hidden" }] }] });
  const ben = await w.hot("users:ben");
  assert.equal(ben.values.ownerId, "users:ben");
  assert.equal(Object.hasOwn(ben.values, "industry"), false);
  // A stream that names no owner leaves it to the register row, which only a role that sees every company may skip.
  assert.equal(await w.hot("users:ana", w.ownerless), null);
  assert.equal((await w.hot("users:admin", w.ownerless)).values.name, "Initech");
});
