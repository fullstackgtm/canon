import assert from "node:assert/strict";
import test from "node:test";
import { loadConvex, memoryDb } from "./convexHandlers.ts";
import { overlaid, overlaidParty, type HotRow } from "../src/components/records/hot-overlay.ts";
import { editFixture } from "./partyEditFixture.ts";

/** A clock that moves a second each time it is read, so every write is newer than the last. */
let clock = Date.UTC(2026, 11, 5);
class TickingDate extends Date {
  constructor(...a: unknown[]) {
    super(...((a.length ? a : [clock]) as [number]));
  }
  static now() { return (clock += 1000); }
}
let signedIn: unknown = null;
const files = loadConvex(["hubspot.ts", "canon.ts", "objects.ts", "recordWebhooks.ts", "automations.ts"], {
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
  await editFixture(files["canon.ts"])(ctx(), {
    orgId: "org", userId: "users:admin", object: "account", recordId: "acc_2", patch: { industry: "Retail" }, idempotencyKey: "promote", snapshot: { id: "acc_2", domain: "initech.test", name: "Initech", updatedAt: 0 },
  });
  let op = 0;
  const edit = (patch: Record<string, unknown>) => editFixture(files["canon.ts"])(ctx(), {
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

test("a row read before the projector links it names the stream it is written on, so a page follows its live row", async () => {
  // acc_2 was promoted by its first write (a merge into it does the same); the register row still has no stream.
  const w = await world();
  signedIn = await w.db.get("users:admin");
  const laid = await files["objects.ts"]!.registerRowNow!.handler({ db: w.db, scheduler: { runAfter: async () => null } }, { object: "account", id: "acc_2", stream: null, version: 0 });
  assert.equal(laid.stream, w.ownerless);
  assert.equal(laid.values.industry, "Retail");
});

test("a company with no hot row still reads at its stream's version", async () => {
  const w = await world();
  await w.edit({ industry: "Fintech" });
  const { version } = await w.now("users:admin");
  for (const row of w.db.rows("recordRows")) await w.db.delete(row._id);
  assert.equal((await w.now("users:admin")).version, version);
});

test("a member who no longer owns the company is answered hidden, and a merged loser follows its survivor", async () => {
  const w = await world();
  await w.edit({ ownerId: "users:ben" });
  assert.deepEqual(JSON.parse(JSON.stringify(await w.now("users:ana"))), { hidden: true });
  assert.equal((await w.now("users:ben")).values.ownerId, "users:ben");
  // A merged loser follows mergedInto to the survivor's stream.
  await w.db.patch(w.ownerless, { mergedInto: w.stream });
  signedIn = await w.db.get("users:ben");
  const survivor = await files["objects.ts"]!.registerRowNow!.handler({ db: w.db } as any, { object: "account", id: "acc_2", stream: w.ownerless, version: 0 });
  assert.equal(survivor.values.ownerId, "users:ben");
});

test("recordVisibleTo folds an onDemand account without a hot row so automations see owned accounts and refuse others", async () => {
  const w = await world();
  for (const row of w.db.rows("recordRows")) await w.db.delete(row._id);
  const visible = files["objects.ts"]!.recordVisibleTo as unknown as (ctx: unknown, access: unknown, orgId: string, streamId: string) => Promise<boolean>;
  const accessFor = (userId: string) => ({ userId, role: "rep", teamIds: [], teamMemberIds: [], rules: { account: { object: "account", visibility: "own" } }, preview: null });
  assert.equal(await visible({ db: w.db }, accessFor("users:ana"), "org", w.stream), true);
  assert.equal(await visible({ db: w.db }, accessFor("users:ben"), "org", w.stream), false);
});

/**
 * world() plus worked contacts from a HubSpot sync, each edited once, with a webhook endpoint and a "person updated"
 * automation rule already caught up with the ledger: what either sees next is what came after.
 */
async function people(n: number) {
  const w = await world();
  const ctx = (): any => ({ db: w.db, scheduler: { runAfter: async () => null } });
  const contacts = Array.from({ length: n }, (_, i) => ({ crmId: `P${i}`, firstName: "Ada", lastName: `L${i}` }));
  await files["hubspot.ts"]!.upsertContacts!.handler(ctx(), { orgId: "org", contacts });
  const streams: string[] = [];
  for (const [i, c] of contacts.entries()) {
    const ext = await w.db.query("canonExternalIds").withIndex("by_orgId_provider_externalId", (q: any) => q.eq("orgId", "org").eq("provider", "hubspot:contact").eq("externalId", c.crmId)).first();
    streams.push(String(ext.entityId));
    await editFixture(files["canon.ts"])(ctx(), { orgId: "org", userId: "users:admin", object: "contact", recordId: `con_${i}`, patch: { title: "CTO" }, idempotencyKey: `t${i}`, streamId: ext.entityId });
  }
  await w.db.insert("recordWebhookEndpoints", { orgId: "org", url: "http://127.0.0.1:9/hook", objects: ["contact"], events: ["record.updated", "record.created"], enabled: true, createdBy: "users:admin", cursors: {}, secret: { v: 1, iv: "a", ct: "b" }, createdAt: 0 });
  await w.db.insert("automationRules", {
    orgId: "org", name: "Person updated", object: "contact", trigger: { kind: "updated" }, conditions: [], actions: [], status: "active", createdBy: "users:admin", activeSince: 0, startSeqs: {}, createdAt: 0, updatedAt: 0,
  });
  /** The webhook deliveries and automation runs the entries since the last call queue. */
  const fanout = async () => {
    const [deliveries, runs] = [w.db.rows("recordWebhookDeliveries").length, w.db.rows("automationRuns").length];
    await files["recordWebhooks.ts"]!.fanout!.handler(ctx(), { orgId: "org" });
    await files["automations.ts"]!.fanout!.handler(ctx(), { orgId: "org" });
    return { deliveries: w.db.rows("recordWebhookDeliveries").slice(deliveries).map((d: any) => JSON.parse(d.payload)), runs: w.db.rows("automationRuns").length - runs };
  };
  await fanout();
  await fanout();
  const row = (i: number, emailStatus: string | null, at = Date.now()) => ({ recordId: `con_${i}`, streamId: streams[i], emailStatus, at });
  const copy = (rows: unknown[]) => files["canon.ts"]!.copyRegisterEmailStatuses!.handler(ctx(), { orgId: "org", rows });
  const check = (rows: unknown[]) => files["canon.ts"]!.compareRegisterEmailStatuses!.handler(ctx(), { orgId: "org", rows });
  return { ...w, ctx, streams, fanout, row, copy, check };
}

const tally = (outcomes: Array<Record<string, string>>, key: string) => outcomes.reduce<Record<string, number>>((t, o) => ({ ...t, [o[key]]: (t[o[key]] ?? 0) + 1 }), {});

test("a backfill run over worked contacts after the narrow step queues no webhook delivery and no rule run, and a read takes the copied status", async () => {
  const w = await people(3);
  signedIn = await w.db.get("users:admin");
  const read = () => files["objects.ts"]!.registerRowNow!.handler(w.ctx(), { object: "contact", id: "con_0", stream: w.streams[0], version: 0 });
  assert.equal((await read()).values.title, "CTO");
  const rows = w.streams.map((_, i) => w.row(i, "valid"));
  assert.deepEqual(tally((await w.check(rows)).outcomes, "verdict"), { missing: 3 });
  assert.deepEqual(tally((await w.copy(rows)).outcomes, "outcome"), { copied: 3 });
  assert.deepEqual(tally((await w.check(rows)).outcomes, "verdict"), { equal: 3 });
  assert.equal((await read()).values.emailStatus, "valid", "the stream's status is read like any other field");
  assert.deepEqual(await w.fanout(), { deliveries: [], runs: 0 }, "a copy of the register's value is no change of the record to a webhook or a rule");
  assert.deepEqual(tally((await w.copy(rows)).outcomes, "outcome"), { same: 3 }, "a second run copies nothing");
});

test("a lookup is one entry under its provider call: a hit sends one update naming the email and its status, a miss one naming the status, each one rule run", async () => {
  const w = await people(1);
  const found = { provider: "treg:hunter", callId: "providerCalls:1" };
  const lookup = (patch: Record<string, string>, key: string) => editFixture(files["canon.ts"])(w.ctx(), {
    orgId: "org", userId: "users:admin", object: "contact", recordId: "con_0", patch, idempotencyKey: key, streamId: w.streams[0], found,
  });
  const entries = () => w.db.rows("ledgerEntries").filter((e: any) => e.streamId === w.streams[0]).length;
  const before = entries();
  await lookup({ email: "ada.l@acme.test", emailStatus: "valid" }, "hit");
  assert.equal(entries(), before + 1);
  const hit = await w.fanout();
  assert.deepEqual(hit.deliveries.map((d) => [d.event, d.changedFields]), [["record.updated", ["email", "emailStatus"]]]);
  assert.equal(hit.runs, 1);
  await lookup({ emailStatus: "invalid" }, "miss");
  const miss = await w.fanout();
  assert.deepEqual(miss.deliveries.map((d) => [d.event, d.changedFields]), [["record.updated", ["emailStatus"]]]);
  assert.equal(miss.runs, 1);
  // A record's history names the provider call, not the person's own edit.
  const last: any = w.db.rows("ledgerEntries").filter((e: any) => e.streamId === w.streams[0]).sort((x: any, y: any) => y.version - x.version)[0];
  assert.deepEqual([last.source.kind, last.source.ref], ["enrichment", "treg:hunter:providerCalls:1"]);
});

/** `n` more entries on a stream, and its hot row gone, so a read folds them all. */
async function pad(w: Awaited<ReturnType<typeof people>>, stream: string, n: number) {
  const { _id, _creationTime, ...last }: Record<string, any> = w.db.rows("ledgerEntries").filter((e: any) => e.streamId === stream).sort((a: any, b: any) => b.version - a.version)[0];
  for (let i = 1; i <= n; i++) await w.db.insert("ledgerEntries", { ...last, version: last.version + i, seq: last.seq + 100_000 + i });
  for (const r of w.db.rows("recordRows").filter((r: any) => r.streamId === stream)) await w.db.delete(r._id);
}

test("the backfill and the check stop at their read budget and hand back the rows they did not reach; a stream too long to fold is skipped and the rest copied", async () => {
  const w = await people(5);
  // Four streams of WRITE_FOLD_CAP entries fill a check's budget; the fifth is past the cap.
  for (const stream of w.streams.slice(0, 4)) await pad(w, stream, 1_000 - w.db.rows("ledgerEntries").filter((e: any) => e.streamId === stream).length);
  await pad(w, w.streams[4], 1_100);
  const rows = w.streams.map((_, i) => w.row(i, "valid"));
  const first = await w.check(rows);
  assert.ok(first.unprocessed.length > 0 && first.outcomes.length + first.unprocessed.length === 5);
  const second = await w.check(first.unprocessed);
  const checked = tally([...first.outcomes, ...second.outcomes], "verdict");
  assert.deepEqual(checked, { missing: 4, tooLong: 1 });

  const copies: Array<Record<string, string>> = [];
  let calls = 0;
  for (let left = rows; left.length; calls++) {
    const out = await w.copy(left);
    assert.ok(out.outcomes.length > 0);
    copies.push(...out.outcomes);
    left = out.unprocessed;
  }
  assert.ok(calls > 1, "the copy stopped at its entry budget");
  assert.deepEqual(tally(copies, "outcome"), { copied: 4, tooLong: 1 });
  assert.equal(copies.find((o) => o.outcome === "tooLong")!.recordId, "con_4");
  assert.deepEqual(tally((await w.check(rows.slice(0, 4))).outcomes, "verdict"), { equal: 4 });
});

test("a row read before its record was merged is skipped, not copied onto the survivor", async () => {
  const w = await people(2);
  await w.db.patch(w.streams[1], { mergedInto: w.streams[0] });
  assert.deepEqual(tally((await w.copy([w.row(1, "invalid")])).outcomes, "outcome"), { merged: 1 });
  assert.deepEqual(tally((await w.check([w.row(0, null)])).outcomes, "verdict"), { equal: 1 }, "the survivor's stream took nothing");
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
  assert.equal(overlaidParty(row, hot(3, { status: "working" })).status, "qualified");
  assert.deepEqual(overlaidParty(row, hot(4, { status: "working" })), { ...row, ledgerVersion: 4, status: "working" });
  assert.equal(overlaidParty(row, hot(4, { status: null })).status, "new");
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

test("the emailStatus runs read a page through a dropped record service request, and a read that keeps failing fails the page with none left running", async () => {
  const { workedEmailStatuses } = loadConvex(["records.ts"])["records.ts"] as unknown as {
    workedEmailStatuses(client: unknown, orgId: string, cursor?: string): Promise<{ rows: Array<{ recordId: string; emailStatus: string | null }>; nextCursor: string | null }>;
  };
  const ids = Array.from({ length: 12 }, (_, i) => `con_${i}`);
  const client = (down: (id: string, call: number) => boolean) => {
    const calls = new Map<string, number>();
    let running = 0;
    return {
      running: () => running,
      listRegister: async () => ({ rows: ids.map((id) => ({ id, stream: `s_${id}` })), nextCursor: null }),
      getContact: async (_org: string, id: string) => {
        const call = (calls.get(id) ?? 0) + 1;
        calls.set(id, call);
        running++;
        try {
          await new Promise((resolve) => setTimeout(resolve, 5));
          if (down(id, call)) throw new Error("error sending request");
          return { id, stream: `s_${id}`, emailStatus: "valid", updatedAt: 1 };
        } finally { running--; }
      },
    };
  };
  const flaky = client((id, call) => id === "con_3" && call < 3);
  assert.deepEqual(Array.from((await workedEmailStatuses(flaky, "org")).rows, (r) => r.recordId), ids);
  const dead = client((id) => id === "con_3");
  await assert.rejects(workedEmailStatuses(dead, "org"), /error sending request/);
  assert.equal(dead.running(), 0);
});
