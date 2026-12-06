/**
 * A worked person's edit and lookups in one Convex transaction (docs/object-contract.md W4): the real objects,
 * records, canon and recordMerges functions over in-memory tables. Only the record service and the email provider are
 * stubs; the stub record service records every records/edit it is sent.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { loadConvex, memoryDb } from "./convexHandlers.ts";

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

type Contact = { id: string; accountId: string; fullName: string; status: string; updatedAt: number; email?: string; emailStatus?: string; title?: string; stream?: string; ledgerVersion?: number; ownerId?: string };
const service = {
  version: "1.58.0" as string | null,
  /** How far the record service's clock runs ahead of Convex's (behind when negative). */
  ahead: SERVICE_AHEAD,
  contacts: new Map<string, Contact>(),
  edits: [] as Array<{ id: string; patch: Record<string, unknown> }>,
  /** Every contacts/get it answered, by id. */
  reads: [] as string[],
};
/** What the stub providers find next, and every call they answered. */
const lookup = { email: null as string | null, phone: null as string | null, calls: [] as string[] };

let signedIn: unknown = null;
const stubClient = {
  mode: "http" as const,
  contractVersion: async () => service.version,
  get: async (_ws: string, id: string) => (id === "acc_1" ? { account: { id: "acc_1", domain: "atlas.example", name: "Atlas", status: "new", updatedAt: 1 }, contacts: [...service.contacts.values()] } : null),
  getContact: async (_ws: string, id: string) => { service.reads.push(id); return service.contacts.get(id) ?? null; },
  edit: async (_ws: string, req: { id: string; patch: Record<string, unknown> }) => {
    service.edits.push({ id: req.id, patch: req.patch });
    const row = service.contacts.get(req.id)!;
    Object.assign(row, req.patch);
    return { id: req.id, version: 1, at: clock + service.ahead };
  },
  nudgeProjector: async () => undefined,
  listRegister: async (_ws: string, object: string, req: { filter: Array<{ value: string[] }> }) => ({
    rows: req.filter[0]!.value.flatMap((id) => {
      const c = service.contacts.get(id);
      return c ? [{ id, object, version: c.ledgerVersion ?? 0, status: "active", title: c.fullName, createdAt: c.updatedAt, updatedAt: c.updatedAt, deletedAt: null, stream: c.stream ?? null, accountId: c.accountId, values: { fullName: c.fullName, emailStatus: c.emailStatus ?? null, email: c.email ?? null } }] : [];
    }),
    nextCursor: null,
  }),
};

const M = loadConvex(["objects.ts", "records.ts", "canon.ts", "recordMerges.ts", "ledgerFeed.ts"], {
  "lib.ts": (real) => ({ ...real, getCurrentUser: async () => signedIn, requireUser: async () => signedIn }),
  "lib/recordClient.ts": (real) => ({ ...real, recordClient: () => stubClient }),
  "lib/providers/emailFind.ts": (real) => ({ ...real, findWorkEmail: async () => { lookup.calls.push("email"); return { email: lookup.email, emailStatus: lookup.email ? "valid" : "not_found", provider: "treg", call: "providerCalls:call", paid: Boolean(lookup.email) }; } }),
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
  Object.assign(lookup, { email: null, phone: null, calls: [] });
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
    await M["canon.ts"]!.saveRecordEdit!.handler(ctx, {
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
  const edit = (args: Record<string, unknown>) => M["records.ts"]!.edit!.handler(ctx, { object: "contact", ...args });
  const as = async (id: string) => { signedIn = await db.get(id); };
  /** The stream's entries for a person, newest last. */
  const entriesOf = async (id: string) => db.rows("ledgerEntries").filter((e: any) => e.streamId === streamOfSync.get(id)) as any[];
  const streamOfSync = new Map<string, string>();
  const remember = async (id: string) => { streamOfSync.set(id, (await streamOf(id))!); };
  return { db, ctx, person, write, hot, findEmail, findPhone, writeScoped, edit, as, streamOf, remember, entriesOf, entries: () => db.rows("ledgerEntries").length };
}

const code = (cause: unknown) => (cause as { data?: { code?: string } }).data?.code;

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

test("a person nobody worked, their triage status, and emailStatus before the hand-over go to records.edit, and nothing is written", async () => {
  const w = await world();
  await w.person("con_ada");
  await w.person("con_bob", {}, false);
  const entries = w.entries();
  for (const args of [
    { id: "con_bob", values: { title: "CTO" } },
    { id: "con_ada", values: { status: "working" } },
    { id: "con_ada", values: { title: "CTO", status: "working" } },
    { id: "con_ada", values: { emailStatus: "invalid" } },
    { id: "con_ada", values: { emailStatus: "invalid" }, handedOver: false },
  ]) {
    await assert.rejects(w.write({ ...args, idempotencyKey: `k:${JSON.stringify(args)}` }), (cause) => code(cause) === "promotion_required", JSON.stringify(args));
  }
  assert.equal(w.entries(), entries);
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

test("a paid lookup the write refuses after the provider answered (an email another person took) shows an error naming what it found, and writes neither the email nor its verdict", async () => {
  for (const version of ["1.58.0", "1.57.0"]) {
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

test("a merge preview of people picks a lookup's verdict over a newer copy of the register's", async () => {
  const w = await world();
  // Ada's verdict came from a lookup; Bob's newer status only the register holds.
  await w.person("con_ada");
  lookup.email = null;
  await w.findEmail("con_ada");
  await w.person("con_bob", { emailStatus: "valid", updatedAt: clock + SERVICE_AHEAD * 2 }, false);
  const preview = await M["recordMerges.ts"]!.preview!.handler(w.ctx, { object: "contact", ids: ["con_ada", "con_bob"] });
  assert.equal(preview.picks.emailStatus, "con_ada");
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

test("emailStatus written on the one path and then through records.edit against an owning service lands in write order, whichever clock runs ahead", async () => {
  for (const ahead of [-5_000, 5_000]) {
    const w = await world();
    service.ahead = ahead;
    await w.person("con_ada");
    const first = await w.write({ id: "con_ada", values: { emailStatus: "valid" }, idempotencyKey: `a${ahead}`, handedOver: true });
    assert.equal(first.status, "applied");
    // A later edit the old path takes (a triage status rides along): the service is not sent emailStatus, so its clock does not date it.
    await w.edit({ id: "con_ada", patch: { emailStatus: "invalid", status: "working" }, idempotencyKey: `b${ahead}` });
    assert.ok(!service.edits.some((e) => Object.hasOwn(e.patch, "emailStatus")), JSON.stringify(service.edits));
    assert.equal((await w.hot("con_ada")).values.emailStatus, "invalid", `service ${ahead} ms ahead`);
    // And the one path after it lands over it in turn.
    await w.write({ id: "con_ada", values: { emailStatus: "catch_all" }, idempotencyKey: `c${ahead}`, handedOver: true });
    assert.equal((await w.hot("con_ada")).values.emailStatus, "catch_all", `service ${ahead} ms ahead`);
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

test("a write named by a stream that records.edit must make answers the register id, for a person and a company alike", async () => {
  const w = await world();
  const ada = await w.person("con_ada");
  await assert.rejects(w.write({ id: ada.stream, values: { status: "working" }, idempotencyKey: "s1" }), (cause: any) => code(cause) === "promotion_required" && cause.data.id === "con_ada");
  await assert.rejects(w.write({ id: ada.stream, values: { emailStatus: "invalid" }, idempotencyKey: "s2" }), (cause: any) => code(cause) === "promotion_required" && cause.data.id === "con_ada");
  // A company with no record service to write its row back.
  await M["canon.ts"]!.saveRecordEdit!.handler(w.ctx, { orgId: ORG, userId: ADMIN, object: "account", recordId: "acc_9", patch: { industry: "Retail" }, idempotencyKey: "promote:acc_9", snapshot: { id: "acc_9", domain: "nine.example", name: "Nine", updatedAt: 0 } });
  const accountStream = (await w.db.query("canonExternalIds").withIndex("by_orgId_provider_externalId", (q: any) => q.eq("orgId", ORG).eq("provider", "record:account").eq("externalId", "acc_9")).first()).entityId;
  const url = process.env.RECORD_SERVICE_URL;
  delete process.env.RECORD_SERVICE_URL;
  try {
    await assert.rejects(M["objects.ts"]!.writeAdmitted!.handler(w.ctx, { object: "account", id: accountStream, values: { industry: "Fintech" }, idempotencyKey: "a1", admitted: [] }),
      (cause: any) => code(cause) === "promotion_required" && cause.data.id === "acc_9");
  } finally { process.env.RECORD_SERVICE_URL = url; }
});

test("one idempotency key sent to records.edit and to the one path lands one edit, in either order", async () => {
  for (const order of [["edit", "write"], ["write", "edit"]] as const) {
    const w = await world();
    await w.person("con_ada");
    const before = w.entries();
    const key = `same-${order[0]}`;
    for (const path of order) {
      if (path === "edit") await w.edit({ id: "con_ada", patch: { title: "CTO" }, idempotencyKey: key });
      else assert.notEqual((await w.write({ id: "con_ada", values: { title: "CTO" }, idempotencyKey: key })).status, "invalid");
    }
    assert.equal(w.entries(), before + 1, order.join(" then "));
  }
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
  await assert.rejects(title("con_zed", "ana2"), (cause: any) => code(cause) !== "promotion_required");
  // A stream that names no owner leaves the owner to the register row: objects.writeScoped reads it (W5) and judges
  // the member by it, in the one transaction. Unowned, which this role sees.
  const reads = service.reads.length;
  assert.equal((await title("con_nobody", "ana3")).status, "applied");
  assert.deepEqual(service.reads.slice(reads), ["con_nobody"]);
  service.contacts.get("con_nobody")!.ownerId = "users:admin";
  await assert.rejects(title("con_nobody", "ana4"), /Contact not found/);
  await w.as("users:ben");
  assert.equal((await title("con_ana", "ben1")).status, "applied");
  await assert.rejects(title("con_zed", "ben2"), (cause: any) => code(cause) !== "promotion_required");
  await w.as("users:cy");
  await assert.rejects(title("con_cy", "cy1"), /cannot edit|Your role/);
  await w.as("users:dee");
  await assert.rejects(title("con_dee", "dee1"), /title is read-only for your role/);
  assert.equal((await w.writeScoped({ id: "con_dee", values: { phone: "+1 415 555 0199" }, idempotencyKey: "dee2" })).status, "applied");
});

test("against a record service at 1.57.0 Find email, Find phone and an emailStatus edit behave as before the hand-over", async () => {
  const w = await world();
  await w.person("con_ada");
  service.version = "1.57.0";
  lookup.email = "ada@atlas.example";
  lookup.phone = "+1 415 555 0100";
  assert.equal((await w.findEmail("con_ada")).status, "found");
  // The register still keeps emailStatus: it takes the verdict, and the ledger the email and verdict.
  assert.ok(service.edits.some((e) => e.patch.emailStatus === "valid"), JSON.stringify(service.edits));
  const row = await w.hot("con_ada");
  assert.deepEqual([row.values.email, row.values.emailStatus], ["ada@atlas.example", "valid"]);
  assert.equal((await w.findPhone("con_ada")).status, "found");
  assert.equal((await w.hot("con_ada")).values.phone, "+1 415 555 0100");
  await assert.rejects(w.writeScoped({ id: "con_ada", values: { emailStatus: "invalid" }, idempotencyKey: "es1" }), (cause) => code(cause) === "promotion_required");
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

test("a write named by a stream that has a register row but no ledger entries yet answers the register id", async () => {
  const w = await world();
  service.contacts.set("con_new", { id: "con_new", accountId: "acc_1", fullName: "New", status: "new", updatedAt: clock });
  const stream = await w.db.insert("canonEntities", { orgId: ORG, entityType: "contact", projectionTable: "recordContacts", projectionId: "con_new" });
  await assert.rejects(w.write({ id: stream, values: { title: "CTO" }, idempotencyKey: "n1" }), (cause: any) => code(cause) === "promotion_required" && cause.data.id === "con_new");
  // A stream id of no person of this workspace is refused, not sent on.
  const other = await w.db.insert("canonEntities", { orgId: "organizations:other", entityType: "contact", projectionTable: "recordContacts", projectionId: "con_x" });
  await assert.rejects(w.write({ id: other, values: { title: "CTO" }, idempotencyKey: "n2" }), (cause: any) => code(cause) !== "promotion_required");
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

test("against a record service at 1.57.0 Find email on a person nobody worked takes records.edit's path without a mutation that could only refuse", async () => {
  const w = await world();
  service.version = "1.57.0";
  await w.person("con_new", {}, false);
  lookup.email = "new@atlas.example";
  const mutations: string[] = [];
  const run = w.ctx.runMutation;
  w.ctx.runMutation = (ref: unknown, args: unknown) => { mutations.push(String(ref)); return run(ref, args); };
  assert.equal((await w.findEmail("con_new")).status, "found");
  assert.ok(!mutations.includes("internal.objects.writeAdmitted"), mutations.join());
  assert.equal(service.edits.length, 1);
});
