/**
 * A worked person's edit and lookups in one Convex transaction (docs/object-contract.md W4): the real objects,
 * records, canon and recordMerges functions over in-memory tables. Only the record service and the email provider are
 * stubs; the stub record service records every records/edit it is sent. Since W6 (docs/object-contract.md) nothing else
 * writes a person: the tests that asserted records.edit's fallback now assert what the one path does instead.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { appendHistory } from "../convex/lib/objects/write.ts";
import { loadConvex, memoryDb } from "./convexHandlers.ts";
import { editFixture } from "./partyEditFixture.ts";

process.env.RECORD_SERVICE_URL = "http://record-service.test";
process.env.RECORD_SERVICE_TOKEN = "test";

const ORG = "organizations:o";
const ADMIN = "users:admin";
/** Convex's clock moves a second each time it is read, so every write is newer than the last. */
let clock = Date.UTC(2026, 11, 5);
class TickingDate extends Date {
  constructor(...a: unknown[]) {
    super(...((a.length ? a : [clock]) as [number]));
  }
  static now() { return (clock += 1000); }
}
/** The record service's clock runs this far ahead of Convex's. */
const SERVICE_AHEAD = 500_000;

type Contact = { id: string; accountId: string; fullName: string; status: string; updatedAt: number; fieldUpdatedAt?: Record<string, number>; email?: string; emailStatus?: string; title?: string; stream?: string; ledgerVersion?: number; ownerId?: string };
const service = {
  version: "1.58.0" as string | null,
  /** How far the record service's clock runs ahead of Convex's (behind when negative). */
  ahead: SERVICE_AHEAD,
  contacts: new Map<string, Contact>(),
  edits: [] as Array<{ id: string; patch: Record<string, unknown> }>,
  /** Every contacts/get it answered, by id. */
  reads: [] as string[],
  /** Every accounts/get and contract read (/healthz) it answered. */
  gets: 0,
  contractReads: 0,
};
/** What the stub providers find next, and every call they answered. */
const lookup = { email: null as string | null, phone: null as string | null, calls: [] as string[], during: null as null | (() => Promise<unknown>) };

let signedIn: unknown = null;
const stubClient = {
  mode: "http" as const,
  contractVersion: async () => (service.contractReads++, service.version),
  get: async (_ws: string, id: string) => (service.gets++, id === "acc_1" ? { account: { id: "acc_1", domain: "atlas.example", name: "Atlas", status: "new", updatedAt: 1 }, contacts: [...service.contacts.values()].filter((c) => c.accountId === id) } : null),
  getContact: async (_ws: string, id: string) => { service.reads.push(id); return service.contacts.get(id) ?? null; },
  edit: async (_ws: string, req: { id: string; patch: Record<string, unknown> }) => {
    service.edits.push({ id: req.id, patch: req.patch });
    const row = service.contacts.get(req.id)!;
    Object.assign(row, req.patch);
    return { id: req.id, version: 1, at: clock + service.ahead };
  },
  nudgeProjector: async () => undefined,
  // A merge looks for activities naming its losers: none here.
  listObjects: async () => ({ rows: [], nextCursor: null, total: 0, projectedThrough: {} }),
  listRegister: async (_ws: string, object: string, req: { filter?: Array<{ value: string[] }> }) => ({
    // By the ids a filter names, else (the emailStatus runs' walk) every person.
    rows: (req.filter?.[0]?.value ?? [...service.contacts.keys()].sort()).flatMap((id) => {
      const c = service.contacts.get(id);
      return c ? [{ id, object, version: c.ledgerVersion ?? 0, status: "active", title: c.fullName, createdAt: c.updatedAt, updatedAt: c.updatedAt, deletedAt: null, stream: c.stream ?? null, accountId: c.accountId, values: { fullName: c.fullName, emailStatus: c.emailStatus ?? null, email: c.email ?? null } }] : [];
    }),
    nextCursor: null,
  }),
};

const M = loadConvex(["sequenceVariables.ts", "credits.ts", "objects.ts", "records.ts", "canon.ts", "recordMerges.ts", "ledgerFeed.ts", "failedEmails.ts"], {
  "lib.ts": (real) => ({ ...real, getCurrentUser: async () => signedIn, requireUser: async () => signedIn }),
  "lib/recordClient.ts": (real) => ({ ...real, recordClient: () => stubClient }),
  "lib/providers/emailFind.ts": (real) => ({ ...real, verifyExistingEmail: async () => {
    lookup.calls.push("verify");
    await lookup.during?.();
    return lookup.email ? { status: lookup.email === "invalid" ? "invalid" : "valid", found: { provider: "treg:millionverifier", callId: "providerCalls:check" } } : null;
  }, findWorkEmail: async () => { lookup.calls.push("email"); await lookup.during?.(); return { email: lookup.email, emailStatus: lookup.email ? "valid" : "not_found", provider: "treg", call: "providerCalls:call", paid: Boolean(lookup.email) }; } }),
  "lib/providers/phoneFind.ts": (real) => ({ ...real, findPhone: async () => { lookup.calls.push("phone"); return { status: lookup.phone ? "found" : "not_found", phone: lookup.phone, provider: "treg", call: "providerCalls:phone" }; } }),
  "lib/providers/meter.ts": (real) => ({ ...real, resolveFor: async () => ({ chain: [{ provider: "treg" }] }) }),
}, { Date: TickingDate });

/** A member: a workspace role based on rep, its rules for contacts, and the teams they lead or join. */
type Member = { id: string; role: string; rules?: Array<Record<string, unknown>> };

async function world(opts: { ownership?: Array<Record<string, unknown>>; members?: Member[]; teams?: Array<{ memberIds: string[]; managerId?: string }> } = {}) {
  service.version = "1.58.0";
  service.ahead = SERVICE_AHEAD;
  service.contacts.clear();
  service.edits.length = 0;
  service.reads.length = 0;
  service.gets = 0;
  service.contractReads = 0;
  Object.assign(lookup, { email: null, phone: null, calls: [], during: null });
  const members = opts.members ?? [];
  const db = memoryDb({
    organizations: [{ _id: ORG }],
    users: [{ _id: ADMIN, orgId: ORG, role: "admin", name: "Admin", isActive: true }, ...members.map((m) => ({ _id: m.id, orgId: ORG, role: m.role, name: m.id, isActive: true }))],
    orgRoles: [...new Set(members.map((m) => m.role))].map((role) => ({ _id: `orgRoles:${role}`, orgId: ORG, key: role, name: role, base: "rep", capabilities: [] })),
    rolePermissions: members.filter((m) => m.rules).map((m) => ({ _id: `rolePermissions:${m.role}`, orgId: ORG, role: m.role, rules: m.rules })),
    teamGroups: (opts.teams ?? []).map((t, i) => ({ _id: `teamGroups:${i}`, orgId: ORG, name: `team ${i}`, ...t })),
    canonFieldOwnership: (opts.ownership ?? []).map((o) => ({ orgId: ORG, updatedBy: ADMIN, updatedAt: 0, ...o })),
  });
  const run = (ref: unknown, args: unknown): Promise<any> => {
    if (String(ref) === "internal.sequenceVariables.plan") return Promise.resolve({ orgId: ORG, userId: (signedIn as { _id: string })._id, moduleId: "@canon/sequences", address: "usable", recipients: [{ contactId: "con_ada" }] });
    const parts = String(ref).split(".");
    return M[`${parts.slice(1, -1).join("/")}.ts`]![parts.at(-1)!]!.handler(ctx, args);
  };
  const ctx = { db, auth: { getUserIdentity: async () => null }, scheduler: { runAfter: async () => null }, runQuery: run, runMutation: run, runAction: run };
  signedIn = await db.get(ADMIN);
  const streamOf = async (id: string) => (await db.query("canonExternalIds").withIndex("by_orgId_provider_externalId", (q: any) => q.eq("orgId", ORG).eq("provider", "record:contact").eq("externalId", id)).first())?.entityId as string | undefined;
  /**
   * A person in the register; `worked` puts them on the ledger as a first edit does, their stream starting from the
   * row as of its last change, on the record service's clock (a while ago unless `updatedAt` says otherwise).
   */
  const person = async (id: string, row: Partial<Contact> = {}, worked = true) => {
    const contact: Contact = { id, accountId: "acc_1", fullName: id, status: "new", updatedAt: clock - 60_000, ...row };
    service.contacts.set(id, contact);
    if (!worked) return contact;
    await editFixture(M["canon.ts"]!)(ctx, {
      orgId: ORG, userId: ADMIN, object: "contact", recordId: id, patch: { linkedinUrl: `https://linkedin.com/in/${id}` }, idempotencyKey: `promote:${id}`,
      snapshot: { id, fullName: contact.fullName, updatedAt: contact.updatedAt, ...(contact.email ? { email: contact.email } : {}), ...(contact.emailStatus ? { emailStatus: contact.emailStatus } : {}) },
    });
    contact.stream = await streamOf(id);
    return contact;
  };
  const write = (args: Record<string, unknown>) => M["objects.ts"]!.writeAdmitted!.handler(ctx, { object: "contact", admitted: [], ...args });
  const hot = async (id: string) => (await M["objects.ts"]!.hotRows!.handler(ctx, { streamIds: [(await streamOf(id))!] }))[0];
  const findEmail = (contactId: string) => M["records.ts"]!.findEmail!.handler(ctx, { accountId: "acc_1", contactId });
  const findPhone = (contactId: string) => M["records.ts"]!.findPhone!.handler(ctx, { accountId: "acc_1", contactId });
  const writeScoped = (args: Record<string, unknown>) => M["objects.ts"]!.writeScoped!.handler(ctx, { object: "contact", ...args });
  const as = async (id: string) => { signedIn = await db.get(id); };
  /** The stream's entries for a person, newest last. */
  const entriesOf = async (id: string) => db.rows("ledgerEntries").filter((e: any) => e.streamId === streamOfSync.get(id)) as any[];
  const streamOfSync = new Map<string, string>();
  const remember = async (id: string) => { streamOfSync.set(id, (await streamOf(id))!); };
  return { db, ctx, person, write, hot, findEmail, findPhone, writeScoped, as, streamOf, remember, entriesOf, entries: () => db.rows("ledgerEntries").length };
}


test("a worked person's title edit commits in one transaction: no record-service call, the live row shows it, and it answers its version, shard and seq", async () => {
  const w = await world();
  const ada = await w.person("con_ada");
  const before = (await w.hot("con_ada")).version;
  const out = await w.write({ id: "con_ada", values: { title: "CTO" }, idempotencyKey: "title-1" });
  assert.equal(out.status, "applied");
  assert.equal(out.id, "con_ada");
  assert.ok(out.version > before && typeof out.shard === "number" && typeof out.seq === "number", JSON.stringify(out));
  assert.deepEqual(service.edits, []);
  assert.equal((await w.hot("con_ada")).values.title, "CTO");
  // Named by its stream, a replay answers as the first call did and appends nothing.
  const entries = w.entries();
  const again = await w.write({ id: ada.stream, values: { title: "CTO" }, idempotencyKey: "title-1" });
  assert.deepEqual([again.status, again.version, w.entries()], ["applied", out.version, entries]);
  // A stale version writes nothing and answers the version the person is at.
  const stale = await w.write({ id: "con_ada", values: { title: "VP" }, idempotencyKey: "title-2", expectedVersion: before });
  assert.deepEqual([stale.status, stale.version, w.entries()], ["conflict", out.version, entries]);
});

test("W6: a person nobody worked is promoted by their first edit; their triage status and emailStatus before the hand-over are refused, and nothing is written for them", async () => {
  const w = await world();
  await w.person("con_ada");
  await w.person("con_bob", {}, false);
  const entries = w.entries();
  // The triage status is no edit field: invalid, named, whatever the record (a worked one here, by register id and by stream).
  for (const id of ["con_ada", (await w.streamOf("con_ada"))!]) {
    for (const values of [{ status: "working" }, { title: "CTO", status: "working" }]) {
      assert.deepEqual(JSON.parse(JSON.stringify(await w.write({ id, values, idempotencyKey: `s:${id}:${Object.keys(values)}` }))), {
        status: "invalid", errors: [{ field: "status", message: "A person's status is not edited; set leadStatus instead" }],
      });
    }
  }
  // emailStatus while the record service does not own it (false), or from a caller that could not ask it (objects.write: undefined).
  await assert.rejects(w.write({ id: "con_ada", values: { emailStatus: "invalid" }, handedOver: false, idempotencyKey: "e1" }), /emailStatus cannot be saved until the record service is updated to contract 1\.58\.0; nothing was written\. Try again/);
  await assert.rejects(w.write({ id: "con_ada", values: { emailStatus: "invalid" }, idempotencyKey: "e2" }), /Save emailStatus with objects\.writeScoped/);
  // A first edit of a person nobody worked that came without their register row is refused, not sent anywhere else.
  await assert.rejects(w.write({ id: "con_bob", values: { title: "CTO" }, idempotencyKey: "b1" }), /reads its register row first; nothing was written/);
  assert.equal(w.entries(), entries);
  // objects.writeScoped reads the row and promotes Bob in the same transaction as his edit.
  const out = await w.writeScoped({ id: "con_bob", values: { title: "CTO" }, idempotencyKey: "b2" });
  assert.deepEqual([out.status, out.id, (await w.hot("con_bob")).values.title], ["applied", "con_bob", "CTO"]);
  assert.deepEqual(service.edits, []);
});

test("once the projector owns emailStatus, a person's edit of it lands over a value the record service's clock dated ahead of Convex's", async () => {
  const w = await world();
  // The row's status last changed on a record service clock running ahead of Convex's.
  await w.person("con_ada", { emailStatus: "valid", updatedAt: clock + SERVICE_AHEAD });
  assert.equal((await w.hot("con_ada")).values.emailStatus, "valid");
  const out = await w.write({ id: "con_ada", values: { emailStatus: "invalid" }, idempotencyKey: "status-1", handedOver: true });
  assert.equal(out.status, "applied");
  assert.equal((await w.hot("con_ada")).values.emailStatus, "invalid");
  assert.deepEqual(service.edits, []);
});

test("Find email on a worked person writes the email and its verdict in one transaction under the provider call, and answers the version", async () => {
  const w = await world();
  await w.person("con_ada");
  lookup.email = "ada@atlas.example";
  const out = await w.findEmail("con_ada");
  assert.deepEqual([out.status, out.emailStatus], ["found", "valid"]);
  const row = await w.hot("con_ada");
  assert.deepEqual([row.values.email, row.values.emailStatus, out.version], ["ada@atlas.example", "valid", row.version]);
  assert.deepEqual(service.edits, [], "an owning record service is sent nothing");
  const source = (w.db.rows("ledgerEntries").at(-1) as unknown as { source: { kind: string } }).source;
  assert.equal(source.kind, "enrichment");
});

test("Find email replaces an address an email failed at, a CRM's or a person's included, and a miss changes nothing", async () => {
  const w = await world();
  await w.person("con_ada");
  await w.writeScoped({ id: "con_ada", values: { email: "ada@old.example" }, idempotencyKey: "typed" });
  await w.db.insert("suppressions", { orgId: ORG, kind: "email", value: "ada@old.example", source: "bounce", state: "active", updatedAt: 1 });
  const entries = w.entries();
  const miss = await w.findEmail("con_ada");
  assert.deepEqual([miss.status, miss.email, w.entries(), lookup.calls.length], ["not_found", null, entries, 1]);
  lookup.email = "ada@atlas.example";
  const out = await w.findEmail("con_ada");
  const row = await w.hot("con_ada");
  assert.deepEqual([out.status, out.email, row.values.email, row.values.emailStatus], ["found", "ada@atlas.example", "ada@atlas.example", "valid"]);
  // The new address is free of the mark, so it is answered without a lookup.
  assert.equal((await w.findEmail("con_ada")).status, "already_has_email");
  assert.equal(lookup.calls.length, 2);
});

test("saying an email came back marks the address of someone the caller may edit, never any other address", async () => {
  const own = { object: "contact", visibility: "all" };
  const w = await world({ members: [{ id: "users:cy", role: "viewer", rules: [{ ...own, edit: false }] }, { id: "users:dee", role: "statusLocked", rules: [{ ...own, fields: [{ apiName: "emailStatus", level: "readOnly" }] }] }] });
  await w.person("con_ada", { email: "ada@old.example" });
  const sent = async (userId: string, to: string) => {
    const key = `email:msg:${userId}:${to}`;
    await w.db.insert("observations", { orgId: ORG, subject: { object: "contact", contactId: "con_ada" }, observedAt: 1000, body: { type: "email", key, event: { kind: "sent", userId, from: "", to, subject: "Hi", body: "Hi", own: true } } });
    return { id: await w.db.insert("unansweredEmails", { orgId: ORG, userId, contactId: "con_ada", key, at: 1000, showAt: 0, state: "waiting" }), sentAt: 1000 };
  };
  const cameBack = (args: Record<string, unknown>) => M["failedEmails.ts"]!.cameBack!.handler(w.ctx, args);
  for (const member of ["users:cy", "users:dee"]) {
    await w.as(member);
    await assert.rejects(cameBack(await sent(member, "ada@old.example")), /role can't change/, member);
  }
  await w.as(ADMIN);
  // Anyone can record an email to any address: it says nothing about an address this person doesn't have.
  await assert.rejects(cameBack(await sent(ADMIN, "ceo@elsewhere.example")), /another address/);
  assert.deepEqual(w.db.rows("suppressions"), []);
  assert.equal((await cameBack(await sent(ADMIN, "ada@old.example"))).address, "ada@old.example");
  assert.deepEqual([w.db.rows("suppressions").map((r) => r.value), (await w.hot("con_ada")).values.emailStatus], [["ada@old.example"], "invalid"]);
});

test("a paid lookup the write refuses after the provider answered (an email another person took) shows an error naming what it found, and writes neither the email nor its verdict", async () => {
  // Below 1.58.0 Find email is refused before the provider is called (the 1.57.0 tests below).
  for (const version of ["1.58.0"]) {
    // An email another person holds.
    const w = await world();
    await w.person("con_cara", { email: "cara@atlas.example" });
    await w.person("con_dan");
    service.version = version;
    lookup.email = "cara@atlas.example";
    const entries = w.entries();
    await assert.rejects(w.findEmail("con_dan"), /Found cara@atlas\.example, but it was not saved/, version);
    assert.equal(w.entries(), entries, version);
    assert.deepEqual([(await w.hot("con_dan")).values.email ?? null, (await w.hot("con_dan")).values.emailStatus ?? null], [null, null], version);
    assert.deepEqual(service.edits, [], version);
  }
});

test("a miss on a person nobody worked goes to the register alone and promotes nothing", async () => {
  const w = await world();
  await w.person("con_bob", {}, false);
  const out = await w.findEmail("con_bob");
  assert.deepEqual([out.status, out.version, out.emailStatus], ["not_found", 0, "not_found"]);
  assert.deepEqual(JSON.parse(JSON.stringify(service.edits.map((e) => e.patch))), [{ emailStatus: "not_found" }]);
  assert.equal(await w.streamOf("con_bob"), undefined);
  assert.equal(w.entries(), 0);
});

test("a miss on a person nobody worked when the lookup began, whom someone worked while the provider ran, lands on their stream, not the register", async () => {
  const w = await world();
  await w.person("con_bob", {}, false);
  // Someone's first edit of Bob lands while the provider is answering.
  lookup.during = () => w.writeScoped({ id: "con_bob", values: { title: "CTO" }, idempotencyKey: "meanwhile" });
  const out = await w.findEmail("con_bob");
  assert.equal(out.status, "not_found");
  assert.deepEqual(service.edits, [], "the register was not sent the verdict");
  const row = await w.hot("con_bob");
  assert.deepEqual([row.values.title, row.values.emailStatus, out.version], ["CTO", "not_found", row.version]);
});

test("a merge of people keeps the survivor's emailStatus: the preview shows it fixed, and a pick of another person's is refused", async () => {
  const w = await world();
  await w.person("con_ada", { emailStatus: "not_found" });
  await w.person("con_bob");
  await w.writeScoped({ id: "con_bob", values: { emailStatus: "valid" }, idempotencyKey: "b1" });
  const preview = await M["recordMerges.ts"]!.preview!.handler(w.ctx, { object: "contact", ids: ["con_ada", "con_bob"] });
  assert.equal(preview.picks.emailStatus, undefined);
  assert.equal(preview.fields.find((f: { apiName: string }) => f.apiName === "emailStatus").fixed, true);
  const merge = (picks: Record<string, string>) => M["recordMerges.ts"]!.merge!.handler(w.ctx, { object: "contact", survivorId: "con_ada", loserIds: ["con_bob"], picks });
  await assert.rejects(merge({ emailStatus: "con_bob" }), /emailStatus is not picked in a merge/);
  await merge(preview.picks);
  assert.equal((await w.hot("con_ada")).values.emailStatus, "not_found");
});

test("editing only a person's email clears the old address's status, in an entry of its own under the edit's version", async () => {
  const w = await world();
  await w.person("con_ada", { email: "ada@atlas.example", emailStatus: "valid", updatedAt: clock + SERVICE_AHEAD });
  await w.remember("con_ada");
  const out = await w.writeScoped({ id: "con_ada", values: { email: "ada.l@atlas.example" }, idempotencyKey: "e1" });
  const row = await w.hot("con_ada");
  assert.deepEqual([row.values.email, row.values.emailStatus, row.version], ["ada.l@atlas.example", null, out.version]);
  const [clear, edit] = (await w.entriesOf("con_ada")).slice(-2);
  assert.deepEqual([clear.source.ref, assertionsOf(clear).map((a) => a.fieldId).join()], ["canon:email-changed", "emailStatus"]);
  assert.deepEqual([edit.version, assertionsOf(edit).map((a) => a.fieldId).join()], [out.version, "email"]);
});

test("a lookup's answer never lands on an address the person was given while the provider ran", async () => {
  const w = await world();
  await w.person("con_ada");
  lookup.during = () => w.writeScoped({ id: "con_ada", values: { email: "ada@atlas.example", emailStatus: "valid" }, idempotencyKey: "meanwhile" });
  await assert.rejects(w.findEmail("con_ada"), /changed during the lookup/);
  assert.deepEqual([(await w.hot("con_ada")).values.email, (await w.hot("con_ada")).values.emailStatus], ["ada@atlas.example", "valid"]);
  // Nobody worked Bob, so his new address is in his register row alone, at a company he moved to meanwhile.
  await w.person("con_bob", {}, false);
  lookup.during = () => w.person("con_bob", { email: "bob@atlas.example", accountId: "acc_2" }, false);
  await assert.rejects(w.findEmail("con_bob"), /changed during the lookup/);
  assert.deepEqual(service.edits, []);
});

test("a bulk edit of emailStatus asks the record service's contract once for the selection, and below 1.58.0 refuses it before any row is read (S6)", async () => {
  const w = await world();
  for (const id of ["con_a", "con_b", "con_c"]) await w.person(id);
  const bulk = (key: string) => M["records.ts"]!.bulkRegister!.handler(w.ctx, { object: "contact", op: "update", ids: ["con_a", "con_b", "con_c"], values: { emailStatus: "invalid" }, batchKey: key });
  service.contractReads = 0;
  const out = await bulk("b1");
  assert.deepEqual(JSON.parse(JSON.stringify(out.results.map((r: any) => r.result.status))), ["applied", "applied", "applied"]);
  assert.equal(service.contractReads, 1);
  service.version = "1.57.0";
  const reads = service.reads.length;
  await assert.rejects(bulk("b2"), /cannot be saved until the record service is updated/);
  assert.equal(service.reads.length, reads, "no row read");
});

test("below 1.58.0 Find email is paused before any read, so a missing, a hidden and a visible person answer alike (S6)", async () => {
  const w = await world({ members: [{ id: "users:ana", role: "ownRep", rules: [{ object: "contact", visibility: "own", unowned: false }] }] });
  await w.person("con_mine", { ownerId: "users:ana" });
  await w.person("con_hid", { ownerId: ADMIN });
  service.version = "1.57.0";
  await w.as("users:ana");
  const answers = [];
  for (const [accountId, contactId] of [["acc_1", "con_mine"], ["acc_1", "con_hid"], ["acc_1", "con_none"], ["acc_none", "con_none"]]) {
    try { await M["records.ts"]!.findEmail!.handler(w.ctx, { accountId, contactId }); answers.push("found"); }
    catch (cause: any) { answers.push(String(cause?.data ?? cause?.message)); }
  }
  assert.equal(new Set(answers).size, 1, answers.join(" | "));
  assert.match(answers[0]!, /Find email is paused/);
  assert.deepEqual([service.gets, lookup.calls], [0, []]);
});

test("N2: with no clock skew, the emailStatus backfill never takes back a person's newer value because another column's write moved the row's time; the checker names the row; a copy onto a stream with none still lands", async () => {
  const w = await world();
  service.ahead = 0;
  await w.person("con_1");
  await w.person("con_2");
  // A person sets con_1's status; before the projector writes it back, another column's write touches the row.
  assert.equal((await w.writeScoped({ id: "con_1", values: { emailStatus: "valid" }, idempotencyKey: "p1" })).status, "applied");
  service.contacts.get("con_1")!.updatedAt = clock + 3_000;
  // con_2's register holds a status its stream never got, written by the register itself.
  Object.assign(service.contacts.get("con_2")!, { emailStatus: "catch_all", fieldUpdatedAt: { emailStatus: clock + 10 } });
  const run = (name: string) => M["records.ts"]![name]!.handler(w.ctx, { orgId: ORG });
  const backfill = await run("backfillContactEmailStatus");
  assert.equal(backfill.done, true);
  assert.equal((await w.hot("con_1")).values.emailStatus, "valid", "the person's value survives");
  assert.equal((await w.hot("con_2")).values.emailStatus, "catch_all", "the register's copy lands where the stream had none");
  const check = await run("checkContactEmailStatus");
  assert.deepEqual(JSON.parse(JSON.stringify(check.samples.map((s: { recordId: string; outcome: string }) => [s.recordId, s.outcome]))), [["con_1", "extra"]]);
});

test("a status kept from before a changed address cleared it is counted, then cleared; one its history ties to the address shown, or cannot place, stays", async () => {
  const w = await world();
  const A = "ada@atlas.example", B = "ada@beacon.example";
  const objects = M["objects.ts"] as any;
  const def = await objects.loadDef(w.ctx, ORG, "contact");
  /** Entries as they were stored then, past the clearing every write does now. */
  const old = async (id: string, writes: Array<{ values: Record<string, string | null>; ref?: string; copy?: "record" | "register"; confirm?: true }>) => {
    const stream = (await w.person(id)).stream!;
    const from = (await w.hot(id)).version;
    await appendHistory(objects.convexObjectStore(w.ctx), { orgId: ORG, def, now: clock }, stream, writes.map(({ values, ref, copy, confirm }, i) => ({
      streamId: stream, version: from + 1 + i, observedAt: clock + i, source: copy ? { kind: "import", ref: `${copy}:contact:${id}` } : { kind: "user", ref: ref ? `user:u1:${stream}:${ref}` : "user:u1" }, actor: { kind: "user", id: "u1" },
      body: confirm ? { kind: "confirm", fieldIds: Object.keys(values) } : { kind: "assert", status: "accepted", assertions: Object.entries(values).map(([fieldId, value]) => ({ fieldId, value: value && fieldId === "email" ? `${id}.${value}` : value })) },
    })) as never);
  };
  await old("con_moved", [{ values: { email: A, emailStatus: "valid" } }, { values: { email: B } }]);
  await old("con_missed", [{ values: { email: null } }, { values: { emailStatus: "not_found" } }, { values: { email: B } }]);
  await old("con_picked", [{ values: { email: A } }, { values: { emailStatus: "valid" }, ref: "merge:m1" }]);
  await old("con_case", [{ values: { email: A, emailStatus: "valid" } }, { values: { email: A.toUpperCase() } }]);
  await old("con_back", [{ values: { email: A, emailStatus: "valid" } }, { values: { email: B } }, { values: { emailStatus: "valid" }, confirm: true }, { values: { email: A } }]);
  await old("con_later", [{ values: { email: A } }, { values: { email: B } }, { values: { emailStatus: "valid" } }]);
  await old("con_unplaced", [{ values: { emailStatus: "valid" } }, { values: { email: B } }]);
  // The register row's own email and status, then another address; its status alone says nothing of the address.
  await old("con_seeded", [{ values: { email: A, emailStatus: "valid" }, copy: "record" }, { values: { email: B } }]);
  await old("con_seeded_kept", [{ values: { email: A, emailStatus: "valid" }, copy: "record" }]);
  await old("con_copied", [{ values: { email: A } }, { values: { emailStatus: "valid" }, copy: "register" }, { values: { email: B } }]);
  const run = async (name: string) => {
    const { counts, samples, done } = await M["records.ts"]![name]!.handler(w.ctx, { orgId: ORG });
    assert.equal(done, true);
    return [counts.contacts, counts.stale ?? 0, counts.cleared ?? 0, counts.fits, counts.unknown, samples.map((s: any) => s.recordId).sort().join()];
  };
  const entries = w.entries();
  assert.deepEqual(await run("checkStaleEmailStatus"), [10, 4, 0, 3, 3, "con_missed,con_moved,con_picked,con_seeded"]);
  assert.equal(w.entries(), entries, "the check writes nothing");
  assert.deepEqual((await run("clearStaleEmailStatus")).slice(0, 5), [10, 0, 4, 3, 3]);
  assert.deepEqual((await run("checkStaleEmailStatus")).slice(0, 5), [10, 0, 0, 3, 3]);
  for (const [id, status] of [["con_moved", null], ["con_missed", null], ["con_picked", null], ["con_seeded", null], ["con_back", "valid"], ["con_seeded_kept", "valid"], ["con_copied", "valid"], ["con_unplaced", "valid"]] as const) {
    assert.equal((await w.hot(id)).values.emailStatus, status, id);
  }
});

test("the emailStatus check's read of a page counts the worked people whose triage status is not new", async () => {
  const { workedEmailStatuses } = M["records.ts"] as unknown as {
    workedEmailStatuses(client: unknown, orgId: string): Promise<{ rows: unknown[]; statusNotNew: number }>;
  };
  const register = [{ id: "con_1", stream: "s1", status: "working" }, { id: "con_2", stream: "s2", status: "new" }, { id: "con_3", stream: null, status: "working" }];
  const client = {
    listRegister: async () => ({ rows: register.map(({ id, stream }) => ({ id, stream })), nextCursor: null }),
    getContact: async (_org: string, id: string) => {
      const c = register.find((r) => r.id === id)!;
      return { id, stream: c.stream, status: c.status, emailStatus: null, updatedAt: 1 };
    },
  };
  const page = await workedEmailStatuses(client, ORG);
  assert.deepEqual([page.rows.length, page.statusNotNew], [2, 1]);
});

const assertionsOf = (entry: any): Array<{ fieldId: string; value: unknown; validFrom?: number }> => (entry.body.kind === "assert" ? entry.body.assertions : []);

test("emailStatus written again and again on the one path lands in write order, whichever clock runs ahead", async () => {
  for (const ahead of [-5_000, 5_000]) {
    const w = await world();
    service.ahead = ahead;
    // The row's status last changed on the record service's clock, ahead of or behind Convex's.
    await w.person("con_ada", { emailStatus: "not_found", updatedAt: clock + ahead });
    for (const [i, status] of ["valid", "invalid", "catch_all"].entries()) {
      assert.equal((await w.write({ id: "con_ada", values: { emailStatus: status }, idempotencyKey: `${ahead}:${i}`, handedOver: true })).status, "applied");
      assert.equal((await w.hot("con_ada")).values.emailStatus, status, `service ${ahead} ms ahead, write ${i}`);
    }
    assert.deepEqual(service.edits, [], "an owning record service is sent no emailStatus");
  }
});

test("a write of a title and an emailStatus on the one path dates only emailStatus, and leaves the title on Convex's time", async () => {
  const w = await world();
  await w.person("con_ada", { emailStatus: "valid", updatedAt: clock + SERVICE_AHEAD });
  await w.remember("con_ada");
  const before = clock;
  await w.write({ id: "con_ada", values: { title: "CTO", emailStatus: "invalid" }, idempotencyKey: "t1", handedOver: true });
  const entries = await w.entriesOf("con_ada");
  const byField = Object.fromEntries(assertionsOf(entries.at(-1)).map((a) => [a.fieldId, a]));
  assert.equal(byField.title!.validFrom, undefined);
  // The promotion's seed is dated no later than the edit that promoted it (R7), whatever the service's clock said;
  // this write's emailStatus is dated after it.
  const seeded = entries.flatMap(assertionsOf).find((a) => a.fieldId === "emailStatus" && a.value === "valid")!;
  assert.ok(typeof seeded.validFrom === "number" && seeded.validFrom < clock, JSON.stringify(seeded));
  assert.ok(typeof byField.emailStatus!.validFrom === "number" && byField.emailStatus!.validFrom > seeded.validFrom!, JSON.stringify(byField));
  // Dated on Convex's clock, during this write: no record-service commit dated it.
  assert.ok(byField.emailStatus!.validFrom! > before && byField.emailStatus!.validFrom! <= clock, JSON.stringify(byField));
  assert.equal((await w.hot("con_ada")).values.emailStatus, "invalid");
});

test("a second Find email or Find phone right after a hit, before the register row has it, answers from the stream and calls no provider", async () => {
  const w = await world();
  await w.person("con_ada");
  lookup.email = "ada@atlas.example";
  lookup.phone = "+1 415 555 0100";
  const first = await w.findEmail("con_ada");
  assert.equal(first.status, "found");
  const again = await w.findEmail("con_ada");
  assert.deepEqual([again.status, again.email, again.version], ["already_has_email", "ada@atlas.example", first.version]);
  const phone = await w.findPhone("con_ada");
  assert.equal(phone.status, "found");
  const phoneAgain = await w.findPhone("con_ada");
  assert.deepEqual([phoneAgain.status, phoneAgain.phone, phoneAgain.version], ["already_has_phone", "+1 415 555 0100", phone.version]);
  assert.deepEqual(lookup.calls, ["email", "phone"]);
  assert.equal(w.db.rows("moduleRateLimits").reduce((n: number, r: any) => n + (r.key.startsWith("phone:day:") ? r.count : 0), 0), 1, "one phone reservation");
});

test("a lookup the write would refuse is refused before any provider call or reservation", async () => {
  for (const attribute of ["email", "emailStatus", "phone"]) {
    const w = await world({ ownership: [{ sourceKind: "enrichment", entityType: "contact", attribute, allowed: false }] });
    await w.person("con_ada");
    await assert.rejects(attribute === "phone" ? w.findPhone("con_ada") : w.findEmail("con_ada"), /does not let a lookup fill/, attribute);
    assert.deepEqual(lookup.calls, [], attribute);
  }
  // Archived on the ledger while the register row still lists the person.
  const w = await world();
  const ada = await w.person("con_ada");
  await M["canon.ts"]!.saveRecordLifecycle!.handler(w.ctx, { orgId: ORG, userId: ADMIN, object: "contact", recordId: "con_ada", op: "delete", streamId: ada.stream });
  await assert.rejects(w.findEmail("con_ada"), /archived; nothing was looked up/);
  await assert.rejects(w.findPhone("con_ada"), /archived; nothing was looked up/);
  assert.deepEqual(lookup.calls, []);
});

test("a write named by a stream is judged as one named by its register id: refusals name the field, and a company with no record service writes in the one transaction", async () => {
  const w = await world();
  const ada = await w.person("con_ada");
  const entries = w.entries();
  assert.deepEqual(JSON.parse(JSON.stringify(await w.write({ id: ada.stream, values: { status: "working" }, idempotencyKey: "s1" }))).errors.map((e: any) => e.field), ["status"]);
  await assert.rejects(w.write({ id: ada.stream, values: { emailStatus: "invalid" }, idempotencyKey: "s2" }), /Save emailStatus with objects\.writeScoped/);
  assert.equal(w.entries(), entries);
  // A worked company, written with no record service to write its row back: the one transaction takes it (W6).
  await editFixture(M["canon.ts"]!)(w.ctx, { orgId: ORG, userId: ADMIN, object: "account", recordId: "acc_9", patch: { industry: "Retail" }, idempotencyKey: "promote:acc_9", snapshot: { id: "acc_9", domain: "nine.example", name: "Nine", updatedAt: 0 } });
  const accountStream = (await w.db.query("canonExternalIds").withIndex("by_orgId_provider_externalId", (q: any) => q.eq("orgId", ORG).eq("provider", "record:account").eq("externalId", "acc_9")).first()).entityId;
  const url = process.env.RECORD_SERVICE_URL;
  delete process.env.RECORD_SERVICE_URL;
  try {
    const out = await M["objects.ts"]!.writeAdmitted!.handler(w.ctx, { object: "account", id: accountStream, values: { industry: "Fintech" }, idempotencyKey: "a1", admitted: [] });
    assert.deepEqual([out.status, out.id], ["applied", "acc_9"]);
  } finally { process.env.RECORD_SERVICE_URL = url; }
});

test("one idempotency key sent twice, by register id and by stream, through the action and the mutation, lands one edit (R4)", async () => {
  for (const order of [["scoped", "mutation"], ["mutation", "scoped"]] as const) {
    const w = await world();
    const ada = await w.person("con_ada");
    const before = w.entries();
    const key = `same-${order[0]}`;
    const answers = [];
    for (const path of order) {
      answers.push(path === "scoped"
        ? await w.writeScoped({ id: "con_ada", values: { title: "CTO" }, idempotencyKey: key })
        : await w.write({ id: ada.stream, values: { title: "CTO" }, idempotencyKey: key }));
    }
    assert.equal(w.entries(), before + 1, order.join(" then "));
    assert.deepEqual(answers.map((a: any) => [a.status, a.version]), [["applied", answers[0].version], ["applied", answers[0].version]], order.join(" then "));
    // The same key with another patch is refused, and writes nothing.
    const reused = await w.write({ id: "con_ada", values: { title: "VP" }, idempotencyKey: key });
    assert.equal(reused.status, "invalid");
    assert.equal(w.entries(), before + 1);
  }
  // A promoting first edit sent twice (a double submit) promotes once and lands once.
  const w = await world();
  await w.person("con_new", {}, false);
  const first = await w.writeScoped({ id: "con_new", values: { title: "CTO" }, idempotencyKey: "first" });
  const entries = w.entries();
  const second = await w.writeScoped({ id: "con_new", values: { title: "CTO" }, idempotencyKey: "first" });
  assert.deepEqual([second.status, second.version, w.entries()], [first.status, first.version, entries]);
});

test("through objects.writeScoped a member edits a person their role lets them see and edit, and nothing else", async () => {
  const own = { object: "contact", visibility: "own" };
  const w = await world({
    members: [
      { id: "users:ana", role: "ownRep", rules: [own] },
      { id: "users:ben", role: "teamRep", rules: [{ object: "contact", visibility: "team" }] },
      { id: "users:cy", role: "viewer", rules: [{ ...own, edit: false }] },
      { id: "users:dee", role: "titleLocked", rules: [{ ...own, fields: [{ apiName: "title", level: "readOnly" }] }] },
    ],
    teams: [{ memberIds: ["users:ana", "users:ben"] }],
  });
  for (const [id, owner] of [["con_ana", "users:ana"], ["con_cy", "users:cy"], ["con_dee", "users:dee"], ["con_zed", "users:admin"]]) {
    await w.person(id);
    await w.write({ id, values: { ownerId: owner }, idempotencyKey: `own:${id}` });
  }
  await w.person("con_nobody");
  const title = (id: string, key: string) => w.writeScoped({ id, values: { title: "CTO" }, idempotencyKey: key });
  await w.as("users:ana");
  assert.equal((await title("con_ana", "ana1")).status, "applied");
  await assert.rejects(title("con_zed", "ana2"), /Contact not found/);
  // A stream that names no owner leaves the owner to the register row: objects.writeScoped reads it (W5) and judges
  // the member by it, in the one transaction. Unowned, which this role sees.
  const reads = service.reads.length;
  assert.equal((await title("con_nobody", "ana3")).status, "applied");
  assert.deepEqual(service.reads.slice(reads), ["con_nobody"]);
  service.contacts.get("con_nobody")!.ownerId = "users:admin";
  await assert.rejects(title("con_nobody", "ana4"), /Contact not found/);
  await w.as("users:ben");
  assert.equal((await title("con_ana", "ben1")).status, "applied");
  await assert.rejects(title("con_zed", "ben2"), /Contact not found/);
  await w.as("users:cy");
  await assert.rejects(title("con_cy", "cy1"), /cannot edit|Your role/);
  await w.as("users:dee");
  await assert.rejects(title("con_dee", "dee1"), /title is read-only for your role/);
  assert.equal((await w.writeScoped({ id: "con_dee", values: { phone: "+1 415 555 0199" }, idempotencyKey: "dee2" })).status, "applied");
});

test("against a record service at 1.57.0 Find email is refused before any spend, an emailStatus edit is refused, and Find phone and other edits work", async () => {
  const w = await world();
  await w.person("con_ada");
  service.version = "1.57.0";
  lookup.email = "ada@atlas.example";
  lookup.phone = "+1 415 555 0100";
  const entries = w.entries();
  await assert.rejects(w.findEmail("con_ada"), /Find email is paused until the record service is updated to contract 1\.58\.0; nothing was looked up\. Try again/);
  assert.deepEqual(lookup.calls, [], "no provider call");
  assert.equal(w.db.rows("emailLookups").length, 0, "no reservation");
  await assert.rejects(w.writeScoped({ id: "con_ada", values: { emailStatus: "invalid" }, idempotencyKey: "es1" }), /cannot be saved until the record service is updated/);
  await assert.rejects(w.writeScoped({ id: "con_ada", values: { title: "CTO", emailStatus: "invalid" }, idempotencyKey: "es2" }), /cannot be saved until the record service is updated/);
  assert.equal(w.entries(), entries, "nothing half-written");
  assert.deepEqual(service.edits, [], "nothing sent to the register either");
  assert.equal((await w.findPhone("con_ada")).status, "found");
  assert.equal((await w.hot("con_ada")).values.phone, "+1 415 555 0100");
  assert.equal((await w.writeScoped({ id: "con_ada", values: { title: "CTO" }, idempotencyKey: "t1" })).status, "applied");
});

test("objects.writeScoped writes a worked person's title, and their emailStatus once the record service owns it", async () => {
  const w = await world();
  await w.person("con_ada");
  const out = await w.writeScoped({ id: "con_ada", values: { title: "CTO" }, idempotencyKey: "ws1" });
  assert.deepEqual([out.status, (await w.hot("con_ada")).values.title], ["applied", "CTO"]);
  assert.equal((await w.writeScoped({ id: "con_ada", values: { emailStatus: "invalid" }, idempotencyKey: "ws2" })).status, "applied");
  assert.equal((await w.hot("con_ada")).values.emailStatus, "invalid");
  assert.deepEqual(service.edits, []);
});

test("a member a reassignment moved off a person, before the register row says so, gets nothing of theirs back from a lookup and spends nothing", async () => {
  for (const held of [true, false]) {
    const w = await world({ members: [{ id: "users:ana", role: "ownRep", rules: [{ object: "contact", visibility: "own" }] }, { id: "users:ben", role: "ownRep", rules: [{ object: "contact", visibility: "own" }] }] });
    const ada = await w.person("con_ada", { ownerId: "users:ana" });
    await w.write({ id: "con_ada", values: { ownerId: "users:ana", ...(held ? { email: "ada@atlas.example", phone: "+1 415 555 0100" } : {}) }, idempotencyKey: "own:ana" });
    // An admin hands the person to Ben; the register row still names Ana.
    assert.equal((await w.writeScoped({ id: ada.stream, values: { ownerId: "users:ben" }, idempotencyKey: "own:ben" })).status, "applied");
    lookup.email = "found@atlas.example";
    lookup.phone = "+1 415 555 0101";
    await w.as("users:ana");
    for (const run of [() => w.findEmail("con_ada"), () => w.findPhone("con_ada")]) {
      await assert.rejects(run(), (cause: any) => !String(cause?.data ?? cause?.message).includes("atlas.example") && !String(cause?.data ?? cause?.message).includes("+1 415"), `held ${held}`);
    }
    assert.deepEqual(lookup.calls, [], `held ${held}`);
    // Ben, who owns them now, looks up as before once the register row says so.
    service.contacts.get("con_ada")!.ownerId = "users:ben";
    await w.as("users:ben");
    const out = await w.findEmail("con_ada");
    assert.equal(out.status, held ? "already_has_email" : "found");
  }
});

test("a restricted member's lookups run on a person they own and are refused before any spend on one they don't", async () => {
  const w = await world({ members: [{ id: "users:ana", role: "ownRep", rules: [{ object: "contact", visibility: "own" }] }] });
  await w.person("con_mine", { ownerId: "users:ana" });
  await w.write({ id: "con_mine", values: { ownerId: "users:ana" }, idempotencyKey: "o1" });
  await w.person("con_theirs", { ownerId: "users:admin" });
  await w.write({ id: "con_theirs", values: { ownerId: "users:admin" }, idempotencyKey: "o2" });
  lookup.email = "mine@atlas.example";
  lookup.phone = "+1 415 555 0102";
  await w.as("users:ana");
  assert.equal((await w.findEmail("con_mine")).status, "found");
  assert.equal((await w.findPhone("con_mine")).status, "found");
  assert.deepEqual(lookup.calls, ["email", "phone"]);
  await assert.rejects(w.findEmail("con_theirs"));
  await assert.rejects(w.findPhone("con_theirs"));
  assert.deepEqual(lookup.calls, ["email", "phone"]);
});

test("a person put on the ledger before their register row names the stream is answered from that stream; a merged one is refused before any spend", async () => {
  const w = await world();
  const adaStream = (await w.person("con_ada")).stream!;
  await w.write({ id: "con_ada", values: { email: "ada@atlas.example" }, idempotencyKey: "e1" });
  // The projector has not written the stream back: the row names none.
  delete service.contacts.get("con_ada")!.stream;
  lookup.email = "other@atlas.example";
  const out = await w.findEmail("con_ada");
  assert.deepEqual([out.status, out.email], ["already_has_email", "ada@atlas.example"]);
  assert.deepEqual(lookup.calls, []);
  // Merged into another person since the row was read.
  const bob = await w.person("con_bob");
  await w.db.patch(adaStream, { mergedInto: bob.stream });
  service.contacts.get("con_ada")!.stream = adaStream;
  delete (service.contacts.get("con_ada") as Partial<Contact>).email;
  await assert.rejects(w.findEmail("con_ada"), /merged; nothing was looked up/);
  await assert.rejects(w.findPhone("con_ada"), /merged; nothing was looked up/);
  assert.deepEqual(lookup.calls, []);
});

test("a member whose person moved to another owner on the ledger and was merged, before the register row says either, gets \"not found\" from a lookup, not \"merged\", and nothing is spent (#1585)", async () => {
  const w = await world({ members: [{ id: "users:ana", role: "ownRep", rules: [{ object: "contact", visibility: "own" }] }] });
  const ada = await w.person("con_ada", { ownerId: "users:ana" });
  await w.write({ id: "con_ada", values: { ownerId: "users:ana" }, idempotencyKey: "own:ana" });
  const bob = await w.person("con_bob");
  // An admin hands Ada to themself, then she is merged into Bob; the register row still names Ana and no stream change.
  await w.write({ id: "con_ada", values: { ownerId: ADMIN }, idempotencyKey: "own:admin" });
  await w.db.patch(ada.stream!, { mergedInto: bob.stream });
  await w.as("users:ana");
  for (const run of [() => w.findEmail("con_ada"), () => w.findPhone("con_ada")]) {
    await assert.rejects(run(), (cause: any) => /Contact not found/.test(String(cause?.data ?? cause?.message)) && !/merged/.test(String(cause?.data ?? cause?.message)));
  }
  assert.deepEqual(lookup.calls, []);
});

test("objects.write, which reads no register row, refuses any company or person write by a role that sees only some, before looking at the record", async () => {
  const w = await world({ members: [{ id: "users:ana", role: "ownRep", rules: [{ object: "contact", visibility: "own" }] }] });
  await w.person("con_mine", { ownerId: "users:ana" });
  await w.write({ id: "con_mine", values: { ownerId: "users:ana" }, idempotencyKey: "o1" });
  await w.person("con_hid", { ownerId: ADMIN });
  await w.write({ id: "con_hid", values: { ownerId: ADMIN }, idempotencyKey: "o2" });
  await w.person("con_new", {}, false);
  await w.as("users:ana");
  const answers: string[] = [];
  for (const id of ["con_mine", "con_hid", "con_new", "con_none"]) {
    try { await M["objects.ts"]!.write!.handler(w.ctx, { object: "contact", id, values: { title: "CTO" } }); answers.push("written"); }
    catch (cause: any) { answers.push(String(cause?.data ?? cause?.message)); }
  }
  assert.deepEqual(new Set(answers), new Set(["Your role edits people through objects.writeScoped"]));
  // objects.writeScoped writes their own person as before.
  assert.equal((await w.writeScoped({ id: "con_mine", values: { title: "CTO" }, idempotencyKey: "m1" })).status, "applied");
});

test("a write named by a stream that has a register row but no ledger entries yet reads that row and promotes it; one of another workspace is not found", async () => {
  const w = await world();
  service.contacts.set("con_new", { id: "con_new", accountId: "acc_1", fullName: "New", status: "new", updatedAt: clock });
  const stream = await w.db.insert("canonEntities", { orgId: ORG, entityType: "contact", projectionTable: "recordContacts", projectionId: "con_new" });
  // The mutation alone has no row to start the stream from, and says so.
  await assert.rejects(w.write({ id: stream, values: { title: "CTO" }, idempotencyKey: "n1" }), /reads its register row first/);
  const reads = service.reads.length;
  const out = await w.writeScoped({ id: stream, values: { title: "CTO" }, idempotencyKey: "n1" });
  assert.deepEqual([out.status, out.id, service.reads.slice(reads)], ["applied", "con_new", ["con_new"]]);
  // A stream id of no person of this workspace is refused as a missing one, and reads nothing.
  const other = await w.db.insert("canonEntities", { orgId: "organizations:other", entityType: "contact", projectionTable: "recordContacts", projectionId: "con_x" });
  await assert.rejects(w.writeScoped({ id: other, values: { title: "CTO" }, idempotencyKey: "n2" }), /Contact not found/);
  assert.deepEqual(service.reads.slice(reads), ["con_new"]);
});

test("Find email on a person nobody worked starts their stream from the row it read and lands the email and its verdict in one entry, sending records/edit nothing", async () => {
  const w = await world();
  await w.person("con_new", { title: "Engineer" }, false);
  lookup.email = "new@atlas.example";
  const out = await w.findEmail("con_new");
  assert.equal(out.status, "found");
  assert.deepEqual(service.edits, []);
  await w.remember("con_new");
  const entries = await w.entriesOf("con_new");
  assert.equal(entries.at(-1).source.kind, "enrichment");
  assert.equal(assertionsOf(entries.at(-1)).map((a) => a.fieldId).sort().join(), "email,emailStatus");
  assert.equal(out.version, entries.at(-1).version);
  const row = await w.hot("con_new");
  assert.deepEqual([row.values.email, row.values.emailStatus, row.values.title], ["new@atlas.example", "valid", "Engineer"]);
});

test("Find phone on a person nobody worked starts their stream from the row it read and lands the phone, sending records/edit nothing", async () => {
  const w = await world();
  await w.person("con_new", { title: "Engineer" }, false);
  lookup.phone = "+1 415 555 0123";
  const out = await w.findPhone("con_new");
  assert.equal(out.status, "found");
  assert.deepEqual(service.edits, []);
  const row = await w.hot("con_new");
  assert.deepEqual([row.values.phone, row.values.title], ["+1 415 555 0123", "Engineer"]);
});

test("against a record service at 1.57.0 Find email on a person nobody worked is refused before any spend, any mutation or any records/edit", async () => {
  const w = await world();
  service.version = "1.57.0";
  await w.person("con_new", {}, false);
  lookup.email = "new@atlas.example";
  const mutations: string[] = [];
  const run = w.ctx.runMutation;
  w.ctx.runMutation = (ref: unknown, args: unknown) => { mutations.push(String(ref)); return run(ref, args); };
  await assert.rejects(w.findEmail("con_new"), /Find email is paused/);
  assert.deepEqual([lookup.calls, mutations, service.edits], [[], [], []]);
});

test("a job transfer checks both live profiles and gives the URL to just the new contact", async () => {
  const w = await world();
  const from = "con_old", to = "con_new", profile = "https://linkedin.com/in/con_old";
  await w.person(from, {}, false);
  await editFixture(M["canon.ts"]!)(w.ctx, {
    orgId: ORG, userId: ADMIN, object: "contact", recordId: from, patch: { title: "VP" }, idempotencyKey: "title",
    snapshot: { id: from, fullName: from, updatedAt: 1, linkedinUrl: profile },
  });
  await w.person(to, {}, false);
  await M["canon.ts"].ensureCustomFields.handler(w.ctx, { orgId: ORG, object: "contact", fields: [{ attribute: "custom.job_change", value: "Joined" }] });
  const row = (id: string) => ({ snapshot: { id, fullName: id, updatedAt: 1 } });
  const transfer = (value: string) => M["objects.ts"].transferJobProfile.handler(w.ctx, {
    orgId: ORG, userId: ADMIN, ref: "job", callId: "providerCalls:job", from, to,
    oldRow: row(from), newRow: row(to), profile: value, note: "Joined",
  });
  await assert.rejects(transfer("https://linkedin.com/in/mismatch"));
  assert.equal((await w.hot(from)).values.linkedinUrl, profile);
  await transfer(profile);
  assert.equal((await w.hot(from)).values.linkedinUrl, null);
  assert.equal((await w.hot(to)).values.linkedinUrl, profile);
  const fill = (linkedinUrl: string) => M["objects.ts"].writeFor.handler(w.ctx, {
    orgId: ORG, userId: ADMIN, object: "contact", id: from, admitted: [], values: { linkedinUrl }, idempotencyKey: "fill:" + linkedinUrl,
    found: { provider: "leadmagic", callId: "providerCalls:fill" },
  });
  await fill("https://www.linkedin.com/in/con_old/?source=sync");
  assert.equal((await w.hot(from)).values.linkedinUrl, null);
  const replacement = "https://linkedin.com/in/different";
  await fill(replacement);
  assert.equal((await w.hot(from)).values.linkedinUrl, replacement);
});

/** What a launch review keeps of con_ada at this address; answers who is waiting on the checker. */
const reviewed = (w: Awaited<ReturnType<typeof world>>, email: string, sequenceKey = "intro") => M["sequenceVariables.ts"]!.saveChecks!.handler(w.ctx, { orgId: ORG, sequenceKey, checks: [
  { contactId: "con_ada", fullName: "Ada", address: email.trim().toLowerCase(), emailStatus: "not_checked", companyId: "acc_1", companyName: "Atlas", companyDomain: "atlas.example" }] });

test("sequence checks promote imports, release incomplete attempts and charge once even before projection", async () => {
  const w = await world();
  const email = "Ada@atlas.example";
  await w.person("con_ada", { email }, false);
  const verify = () => M["sequenceVariables.ts"]!.verifyEmail!.handler(w.ctx, { module: "sequences", key: "intro", contactId: "con_ada", email });
  const spent = () => w.db.rows("creditLedger").reduce((n, row) => n - Number(row.amountMicro), 0);
  const saveChecks = (sequenceKey: string) => reviewed(w, email, sequenceKey);
  assert.equal(await verify(), "changed", "an address no review read is not sent to the checker");
  await saveChecks("intro");
  assert.equal(await verify(), "pending");
  assert.equal(spent(), 0);
  // The checker is not asked again at once: not here, not after another review, and not from another sequence.
  lookup.email = email;
  assert.deepEqual(Object.keys(await saveChecks("intro")), ["con_ada"]);
  await saveChecks("other");
  assert.equal(await M["sequenceVariables.ts"]!.verifyEmail!.handler(w.ctx, { module: "sequences", key: "other", contactId: "con_ada", email }), "pending");
  assert.deepEqual(Object.keys(await saveChecks("other")), ["con_ada"]);
  assert.equal(lookup.calls.length, 1);
  clock += 10 * 60_000;
  assert.deepEqual(Object.keys(await saveChecks("intro")), []);
  lookup.during = async () => { assert.equal(await verify(), "busy"); };
  assert.equal(await verify(), "valid");
  const row = await w.hot("con_ada");
  assert.deepEqual([row.values.email, row.values.emailStatus], [email, "valid"]);
  assert.equal(await verify(), "changed");
  assert.deepEqual([lookup.calls.length, spent(), service.edits.length], [2, 1_000_000, 0]);
});

test("changing the imported address during verification discards the verdict and releases the credit", async () => {
  const w = await world();
  const email = "ada@atlas.example";
  const person = await w.person("con_ada", { email }, false);
  await reviewed(w, email);
  lookup.email = email;
  lookup.during = async () => { person.email = "replacement@atlas.example"; };
  assert.equal(await M["sequenceVariables.ts"]!.verifyEmail!.handler(w.ctx, { module: "sequences", key: "intro", contactId: "con_ada", email }), "changed");
  assert.equal(w.entries(), 0);
  assert.ok(w.db.rows("creditLedger").every(row => !row.pending && row.amountMicro === 0));
});

test("checking a padded import preserves hidden fields and bills a saved invalid verdict", async () => {
  const w = await world({ members: [{ id: "users:ana", role: "limited", rules: [{ object: "contact", fields: [{ apiName: "title", level: "hidden" }] }] }] });
  const email = " Ada@atlas.example ";
  await w.person("con_ada", { email, title: "VP Sales", ownerId: "users:ana" }, false);
  await w.as("users:ana");
  lookup.email = "invalid";
  await reviewed(w, email);
  assert.equal(await M["sequenceVariables.ts"]!.verifyEmail!.handler(w.ctx, { module: "sequences", key: "intro", contactId: "con_ada", email }), "invalid");
  await w.as(ADMIN);
  const row = await w.hot("con_ada");
  assert.deepEqual([row.values.title, row.values.email.trim(), row.values.emailStatus], ["VP Sales", email.trim(), "invalid"]);
  assert.equal(w.db.rows("creditLedger").reduce((n, r) => n - Number(r.amountMicro), 0), 1_000_000);
});

test("a worked person whose address only the import holds gets it on the ledger with its verdict, never one the ledger cleared", async () => {
  const w = await world();
  const email = "Ada@atlas.example";
  const verify = () => M["sequenceVariables.ts"]!.verifyEmail!.handler(w.ctx, { module: "sequences", key: "intro", contactId: "con_ada", email });
  const spent = () => w.db.rows("creditLedger").reduce((n, row) => n - Number(row.amountMicro), 0);
  const person = await w.person("con_ada");
  person.email = email;
  await reviewed(w, email);
  lookup.email = email;
  // An edit that lands during the check: nothing is saved or charged, and the next recipient can go on.
  lookup.during = () => w.write({ id: "con_ada", values: { email: "new@atlas.example" }, idempotencyKey: "during" });
  assert.equal(await verify(), "changed");
  await w.write({ id: "con_ada", values: { email: null }, idempotencyKey: "cleared" });
  assert.equal(await verify(), "changed");
  assert.deepEqual([(await w.hot("con_ada")).values.email, spent(), lookup.calls.length], [null, 0, 1]);

  const again = await world();
  const imported = await again.person("con_ada");
  imported.email = email;
  await reviewed(again, email);
  lookup.email = email;
  // An import replaces the address after the caller's last read of it, before the save's own.
  lookup.during = async () => { const at = service.reads.length + 1; Object.defineProperty(imported, "email", { configurable: true, enumerable: true, get: () => service.reads.length > at ? "later@atlas.example" : email }); };
  assert.equal(await M["sequenceVariables.ts"]!.verifyEmail!.handler(again.ctx, { module: "sequences", key: "intro", contactId: "con_ada", email }), "changed");
  Object.defineProperty(imported, "email", { configurable: true, enumerable: true, writable: true, value: email });
  lookup.during = null;
  assert.equal(await M["sequenceVariables.ts"]!.verifyEmail!.handler(again.ctx, { module: "sequences", key: "intro", contactId: "con_ada", email }), "valid");
  const { values } = await again.hot("con_ada");
  assert.deepEqual([values.email, values.emailStatus], [email, "valid"]);
});

test("a person reassigned out of a rep's sight during their check is skipped uncharged, so the rep's other checks go on", async () => {
  const w = await world({ members: [{ id: "users:ana", role: "own", rules: [{ object: "contact", visibility: "own", unowned: false }] }] });
  const email = "ada@atlas.example";
  await w.person("con_ada", { email, ownerId: "users:ana" });
  await reviewed(w, email);
  lookup.email = email;
  lookup.during = async () => { await w.as(ADMIN); await w.write({ id: "con_ada", values: { ownerId: ADMIN }, idempotencyKey: "reassign" }); await w.as("users:ana"); };
  await w.as("users:ana");
  assert.equal(await M["sequenceVariables.ts"]!.verifyEmail!.handler(w.ctx, { module: "sequences", key: "intro", contactId: "con_ada", email }), "changed");
  assert.deepEqual([lookup.calls.length, w.db.rows("creditLedger").every(row => !row.pending && row.amountMicro === 0)], [1, true]);
});

test("verification skips an import that would attach to another person's email identity before spending", async () => {
  const w = await world();
  const email = "ada@atlas.example";
  await w.person("con_other", { email });
  await w.person("con_ada", { email }, false);
  lookup.email = email;
  assert.equal(await M["sequenceVariables.ts"]!.verifyEmail!.handler(w.ctx, { module: "sequences", key: "intro", contactId: "con_ada", email }), "changed");
  assert.deepEqual([lookup.calls.length, w.db.rows("creditLedger").length, await w.streamOf("con_ada")], [0, 0, undefined]);
});
