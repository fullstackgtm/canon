/**
 * Links, unlinks, a new primary, a parent, a merge and its undo answer at commit (docs/object-contract.md W5b): the real
 * associations, recordMerges, objects and records functions over in-memory tables. Only the record service is a stub,
 * and its register never catches up on its own, as when its projector lags: what a page reads right after an action is
 * what Convex holds at commit.
 */
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { applyEdgeCommand, type EdgeStore } from "../convex/lib/objects/associations.ts";
import { loadConvex, memoryDb } from "./convexHandlers.ts";

process.env.RECORD_SERVICE_URL = "http://record-service.test";
process.env.RECORD_SERVICE_TOKEN = "test";

const ORG = "organizations:o";
const ADMIN = "users:admin";
let clock = Date.UTC(2026, 11, 6);
class TickingDate extends Date {
  constructor(...a: unknown[]) {
    super(...((a.length ? a : [clock]) as [number]));
  }
  static now() { return (clock += 1000); }
}

type Row = { id: string; ownerId?: string; updatedAt: number; [k: string]: unknown };
const service = {
  version: "1.58.0" as string,
  accounts: new Map<string, Row>(),
  contacts: new Map<string, Row>(),
  /** Every call it answered: `list:<object>`, `contacts`, `get:<id>`, `contact:<id>`, `objects:<object>`, `wait`. */
  calls: [] as string[],
  failWait: false,
};
type Scope = { field: "ownerId"; owners: string[]; unowned: boolean };
const inScope = (row: Row, scope?: Scope) => !scope || (row.ownerId ? scope.owners.includes(row.ownerId) : scope.unowned);
const listRow = (object: "account" | "contact", r: Row) => ({
  id: r.id, object, version: 0, status: "active", title: object === "account" ? r.name : r.fullName, createdAt: r.updatedAt, updatedAt: r.updatedAt, deletedAt: null,
  values: object === "account" ? { name: r.name, domain: r.domain, ownerId: r.ownerId, industry: r.industry } : { fullName: r.fullName, title: r.title, email: r.email, ownerId: r.ownerId },
  stream: null, ...(object === "contact" ? { accountId: r.accountId } : {}),
});
const stubClient = {
  mode: "http" as "http" | "fake",
  contractVersion: async () => service.version,
  listRegister: async (_ws: string, object: "account" | "contact", req: { filter?: Array<{ field: string; op: string; value: unknown }>; scope?: Scope; limit?: number }) => {
    service.calls.push(`list:${object}`);
    const table = object === "account" ? service.accounts : service.contacts;
    const ids = req.filter?.find((f) => f.field === "id");
    const wanted = ids ? new Set(ids.op === "in" ? ids.value as string[] : [ids.value as string]) : null;
    const rows = [...table.values()].filter((r) => (!wanted || wanted.has(r.id)) && inScope(r, req.scope)).map((r) => listRow(object, r));
    return { rows, nextCursor: null, total: rows.length, projectedThrough: {} };
  },
  listContacts: async (_ws: string, req: { filter?: { accountId?: string; accountIds?: string[]; scope?: Scope } }) => {
    service.calls.push("contacts");
    const of = req.filter?.accountIds ?? (req.filter?.accountId ? [req.filter.accountId] : null);
    const rows = [...service.contacts.values()].filter((c) => (!of || of.includes(c.accountId as string)) && inScope(c, req.filter?.scope)).map((c) => ({ ...c }));
    return { rows, nextCursor: null, total: rows.length };
  },
  get: async (_ws: string, id: string) => {
    service.calls.push(`get:${id}`);
    const account = service.accounts.get(id);
    return account ? { account: { ...account }, contacts: [] } : null;
  },
  getContact: async (_ws: string, id: string) => {
    service.calls.push(`contact:${id}`);
    const c = service.contacts.get(id);
    return c ? { ...c } : null;
  },
  listObjects: async (_ws: string, object: string) => {
    service.calls.push(`objects:${object}`);
    return { rows: [], nextCursor: null, total: 0, projectedThrough: {} };
  },
  nudgeProjector: async (_ws: string, _heads: unknown, _site: unknown, opts?: { wait?: boolean }) => {
    if (!opts?.wait) return;
    service.calls.push("wait");
    if (service.failWait) throw new Error("projector/nudge: 503");
  },
};

const M = loadConvex(["associations.ts", "recordMerges.ts", "objects.ts", "records.ts", "canon.ts", "ledgerFeed.ts", "permissions.ts", "dealCommittee.ts"], {
  "lib.ts": (real) => ({ ...real, getCurrentUser: async () => signedIn, requireUser: async () => signedIn }),
  "lib/recordClient.ts": (real) => ({ ...real, recordClient: () => stubClient }),
}, { Date: TickingDate });

let signedIn: unknown = null;
type Member = { id: string; role: string; rules?: Array<Record<string, unknown>>; capabilities?: string[] };

async function world(opts: { members?: Member[] } = {}) {
  service.version = "1.58.0";
  service.accounts.clear();
  service.contacts.clear();
  service.calls.length = 0;
  service.failWait = false;
  stubClient.mode = "http";
  const members = opts.members ?? [];
  const db = memoryDb({
    organizations: [{ _id: ORG }],
    users: [{ _id: ADMIN, orgId: ORG, role: "admin", name: "Admin", isActive: true }, ...members.map((m) => ({ _id: m.id, orgId: ORG, role: m.role, name: m.id, isActive: true, ...(m.capabilities ? { capabilities: m.capabilities } : {}) }))],
    orgRoles: [...new Set(members.map((m) => m.role))].map((role) => ({ _id: `orgRoles:${role}`, orgId: ORG, key: role, name: role, base: "rep", capabilities: members.find((m) => m.role === role)!.capabilities ?? [] })),
    rolePermissions: members.filter((m) => m.rules).map((m) => ({ _id: `rolePermissions:${m.role}`, orgId: ORG, role: m.role, rules: m.rules })),
  });
  /** What the actions scheduled (a ledger write's projector nudge, which waits for nothing). */
  const scheduled: string[] = [];
  const call = (ref: unknown, args: unknown): Promise<any> => {
    const parts = String(ref).split(".");
    const mod = M[`${parts.slice(1, -1).join("/")}.ts`];
    if (!mod) throw new Error(`test loads no ${parts.slice(1, -1).join("/")}.ts for ${String(ref)}`);
    return mod[parts.at(-1)!]!.handler(ctx, args);
  };
  const ctx = {
    db, auth: { getUserIdentity: async () => null },
    scheduler: { runAfter: async (_ms: number, ref: unknown) => { scheduled.push(String(ref)); return null; } },
    runQuery: call,
    // Convex rolls a failed mutation back whole.
    runMutation: async (ref: unknown, args: unknown) => {
      const cp = db.checkpoint();
      try { return await call(ref, args); } catch (cause) { db.rollback(cp); throw cause; }
    },
    runAction: call,
  };
  signedIn = await db.get(ADMIN);
  const as = async (id: string) => { signedIn = await db.get(id); };
  const company = (id: string, row: Partial<Row> = {}) => service.accounts.set(id, { id, domain: `${id.slice(4)}.example`, name: id.slice(4), status: "new", fit: 0.5, segmentIds: [], source: "tam", version: 1, updatedAt: clock - 60_000, ...row });
  const person = (id: string, row: Partial<Row> = {}) => service.contacts.set(id, { id, accountId: "", fullName: id.slice(4), status: "new", updatedAt: clock - 60_000, ...row });
  const streamOf = async (object: "account" | "contact", id: string) => (await db.query("canonExternalIds")
    .withIndex("by_orgId_provider_externalId", (q: any) => q.eq("orgId", ORG).eq("provider", `record:${object}`).eq("externalId", id)).first())?.entityId as string | undefined;
  const fn = (file: string, name: string) => (args: Record<string, unknown>) => M[file]![name]!.handler(ctx, args);
  const a = {
    link: fn("associations.ts", "link"), unlink: fn("associations.ts", "unlink"), makePrimary: fn("associations.ts", "makePrimary"), setParent: fn("associations.ts", "setParent"),
    related: fn("associations.ts", "related"), relatedBatch: fn("associations.ts", "relatedBatch"), merge: fn("recordMerges.ts", "merge"), undo: fn("recordMerges.ts", "undo"), preview: fn("recordMerges.ts", "preview"),
    writeScoped: fn("objects.ts", "writeScoped"),
  };
  const caller = async () => M["records.ts"]!.callerContext!.handler(ctx, {});
  const entries = () => db.rows("ledgerEntries").length;
  const reset = () => { service.calls.length = 0; scheduled.length = 0; };
  return { db, ctx, as, company, person, streamOf, ...a, caller, entries, reset, scheduled };
}

/** Values the loaded modules made, as this file's own: their arrays and objects come from another realm. */
const plain = <T>(x: T): T => JSON.parse(JSON.stringify(x));
async function answerOf(run: () => Promise<any>): Promise<string> {
  try { return `answered ${JSON.stringify(plain(await run()))}`; }
  catch (cause) {
    const data = (cause as { data?: unknown }).data;
    if (typeof data === "string") return data;
    if (data && typeof data === "object") return String((data as { code?: string; message?: string }).code ?? (data as { message?: string }).message);
    return (cause as Error).message;
  }
}
const people = (r: any) => plain(r.people).map((p: any) => `${p.id}${p.primary ? "*" : ""}`);
const companies = (r: any) => plain(r.companies).map((c: any) => `${c.id}${c.primary ? "*" : ""}`);

test("a CRM cannot restore a company a person removed through a merged company, even after an older CRM removal", async () => {
  const w = await world();
  w.company("acc_a");
  w.company("acc_b");
  w.person("con_y");
  const crm = (op: "link" | "unlink") => applyEdgeCommand(
    (M["associations.ts"].edgeStore as unknown as (ctx: unknown) => EdgeStore)(w.ctx),
    { orgId: ORG, source: { kind: "hubspot", ref: "hubspot:1" }, actor: { kind: "integration", id: "hubspot" }, now: TickingDate.now() },
    { op, fromId: "con_y", toId: "acc_b" },
  );
  await crm("link");
  await crm("unlink");
  await w.link({ contactId: "con_y", accountId: "acc_a" });
  await w.merge({ object: "account", survivorId: "acc_b", loserIds: ["acc_a"], picks: {} });
  await w.unlink({ contactId: "con_y", accountId: "acc_b" });
  await crm("link");
  assert.deepEqual(companies(await w.related({ object: "contact", id: "con_y" })), []);
  assert.equal(w.db.rows("parentDisagreements").length, 1);
});

test("a people merge copies the main company before an older secondary link that now shows the same company", async () => {
  const w = await world();
  w.company("acc_a");
  w.company("acc_b");
  w.person("con_x");
  w.person("con_y");
  await w.link({ contactId: "con_y", accountId: "acc_b" });
  await w.link({ contactId: "con_y", accountId: "acc_a" });
  await w.makePrimary({ contactId: "con_y", accountId: "acc_a" });
  await w.merge({ object: "account", survivorId: "acc_b", loserIds: ["acc_a"], picks: {} });
  await w.merge({ object: "contact", survivorId: "con_x", loserIds: ["con_y"], picks: {} });
  assert.deepEqual(companies(await w.related({ object: "contact", id: "con_x" })), ["acc_b*"]);
  assert.deepEqual(w.db.rows("associations").filter(e => e.fromId === "con_x" && e.active && e.primary).map(e => e.toId), ["acc_a"]);
});

for (const backend of ["record service 1.58.0", "record service 1.57.0", "no record service (the fake client)"] as const) {
  test(`with ${backend}, link, unlink, make primary and set parent answer at commit as before, and the related lists read them at once`, async () => {
    const w = await world();
    if (backend === "record service 1.57.0") service.version = "1.57.0";
    if (backend.startsWith("no record service")) stubClient.mode = "fake";
    w.company("acc_a");
    w.company("acc_b");
    w.company("acc_p");
    // The register names acc_a as Ada's company, and nothing writes that back here: the projector never catches up.
    w.person("con_ada", { accountId: "acc_a" });
    w.reset();
    const before = w.entries();
    assert.deepEqual(plain(await w.link({ contactId: "con_ada", accountId: "acc_b" })), { status: "applied" });
    // A double click lands once.
    const linked = w.entries();
    assert.ok(linked > before);
    assert.deepEqual(plain(await w.link({ contactId: "con_ada", accountId: "acc_b" })), { status: "unchanged" });
    assert.equal(w.entries(), linked);
    assert.deepEqual(plain(await w.makePrimary({ contactId: "con_ada", accountId: "acc_b" })), { status: "applied" });
    assert.deepEqual(plain(await w.makePrimary({ contactId: "con_ada", accountId: "acc_b" })), { status: "unchanged" });
    // The register still names acc_a; acc_a's people read Ada as there, not as primary, from the commit on.
    assert.deepEqual(people(await w.related({ object: "account", id: "acc_a" })), ["con_ada"]);
    assert.deepEqual(people(await w.related({ object: "account", id: "acc_b" })), ["con_ada*"]);
    assert.deepEqual(plain(await w.unlink({ contactId: "con_ada", accountId: "acc_a" })), { status: "applied" });
    assert.deepEqual(plain(await w.unlink({ contactId: "con_ada", accountId: "acc_a" })), { status: "unchanged" });
    assert.deepEqual(people(await w.related({ object: "account", id: "acc_a" })), []);
    assert.deepEqual(companies(await w.related({ object: "contact", id: "con_ada" })), ["acc_b*"]);
    assert.deepEqual(plain(await w.setParent({ accountId: "acc_a", parentId: "acc_p" })), { status: "applied" });
    assert.deepEqual(plain(await w.setParent({ accountId: "acc_a", parentId: "acc_p" })), { status: "unchanged" });
    const family = plain(await w.related({ object: "account", id: "acc_p" })) as any;
    assert.deepEqual(family.children.map((c: any) => c.id), ["acc_a"]);
    assert.deepEqual(plain(await w.setParent({ accountId: "acc_a", parentId: null })), { status: "applied" });
    assert.equal((plain(await w.related({ object: "account", id: "acc_a" })) as any).parent, null);
    // No action waited for the projector; each ledger write still nudged it, after commit, waiting for nothing.
    assert.deepEqual(service.calls.filter((c) => c === "wait"), []);
    if (stubClient.mode === "http") assert.ok(w.scheduled.includes("internal.ledgerFeed.nudge"));
  });
}

test("unlink then link while the register still names the old company lands each once, and never seeds the old company back", async () => {
  const w = await world();
  w.company("acc_a");
  w.company("acc_b");
  w.person("con_ben", { accountId: "acc_a" });
  // The first change seeds the register's company as Ben's primary.
  await w.link({ contactId: "con_ben", accountId: "acc_b" });
  assert.deepEqual(companies(await w.related({ object: "contact", id: "con_ben" })), ["acc_a*", "acc_b"]);
  await w.unlink({ contactId: "con_ben", accountId: "acc_a" });
  assert.deepEqual(companies(await w.related({ object: "contact", id: "con_ben" })), ["acc_b*"]);
  // The register (never written back here) still names acc_a: the link is a link, not a second seed of a primary.
  const before = w.entries();
  assert.deepEqual(plain(await w.link({ contactId: "con_ben", accountId: "acc_a" })), { status: "applied" });
  const after = w.entries();
  assert.deepEqual(plain(await w.link({ contactId: "con_ben", accountId: "acc_a" })), { status: "unchanged" });
  assert.equal(w.entries(), after);
  assert.ok(after > before);
  assert.deepEqual(companies(await w.related({ object: "contact", id: "con_ben" })), ["acc_b*", "acc_a"]);
});

test("a merge and its undo answer at commit as before; the same pair merged again, the register still listing the loser, is refused and writes nothing, and so is a second undo", async () => {
  const w = await world();
  w.company("acc_keep");
  w.company("acc_dup");
  w.person("con_cat", { accountId: "acc_dup" });
  await w.writeScoped({ object: "account", id: "acc_keep", values: { industry: "Retail" }, idempotencyKey: "work" });
  w.reset();
  const out = plain(await w.merge({ object: "account", survivorId: "acc_keep", loserIds: ["acc_dup"], picks: {} })) as { mergeId: string; survivorId: string };
  assert.deepEqual(Object.keys(out).sort(), ["mergeId", "survivorId"]);
  assert.equal(out.survivorId, "acc_keep");
  assert.deepEqual(service.calls.filter((c) => c === "wait"), []);
  // The loser's person is at the survivor from the commit on, though the register still names the loser.
  assert.deepEqual(people(await w.related({ object: "account", id: "acc_keep" })), ["con_cat*"]);
  assert.deepEqual(companies(await w.related({ object: "contact", id: "con_cat" })), ["acc_keep*"]);
  assert.equal(w.db.rows("associations").length, 0);
  const merged = w.entries();
  const again = await answerOf(() => w.merge({ object: "account", survivorId: "acc_keep", loserIds: ["acc_dup"], picks: {} }));
  assert.ok(!again.startsWith("answered"), again);
  assert.equal(w.entries(), merged);
  assert.equal(w.db.rows("recordMerges").length, 1);
  w.reset();
  assert.deepEqual(plain(await w.undo({ mergeId: out.mergeId })), { kept: [] });
  assert.deepEqual(service.calls.filter((c) => c === "wait"), []);
  assert.deepEqual(people(await w.related({ object: "account", id: "acc_keep" })), []);
  const undone = w.entries();
  assert.match(await answerOf(() => w.undo({ mergeId: out.mergeId })), /already undone/);
  assert.equal(w.entries(), undone);
});

test("a projector wait that fails after a committed change is logged, never reported as a failed change", async () => {
  const w = await world();
  w.company("acc_a");
  w.company("acc_p");
  w.company("acc_x");
  w.company("acc_y");
  const caller = await w.caller();
  service.failWait = true;
  const logged = mock.method(console, "error", () => {});
  try {
    const assoc = M["associations.ts"] as unknown as { changeAs: (...a: unknown[]) => Promise<unknown> };
    const merges = M["recordMerges.ts"] as unknown as { mergeAs: (...a: unknown[]) => Promise<any>; undoAs: (...a: unknown[]) => Promise<unknown> };
    // The callers that still wait (an approved hierarchy move or merge, a CRM claim taken) get the committed answer.
    assert.deepEqual(plain(await assoc.changeAs(w.ctx, caller, { op: "setParent", accountId: "acc_a", parentId: "acc_p" }, undefined, { settle: true })), { status: "applied" });
    const out = await merges.mergeAs(w.ctx, caller, { object: "account", survivorId: "acc_x", loserIds: ["acc_y"], picks: {} }, undefined, { settle: true });
    assert.equal(plain(out).survivorId, "acc_x");
    assert.deepEqual(plain(await merges.undoAs(w.ctx, caller, out.mergeId, { settle: true })), { kept: [] });
    assert.equal(service.calls.filter((c) => c === "wait").length, 3);
    assert.equal(logged.mock.calls.length, 3);
    assert.equal(w.db.rows("recordMerges").length, 1);
  } finally {
    logged.mock.restore();
  }
});

test("a member who may not see a record gets one answer for it whether it does not exist, nobody worked it or it was worked, by register or stream id, in every link and merge action", async () => {
  const w = await world({
    members: [
      { id: "users:rep", role: "ownRep", capabilities: ["cleanup.run"], rules: [{ object: "account", visibility: "own", unowned: false }, { object: "contact", visibility: "own", unowned: false }] },
      { id: "users:viewer", role: "viewer", rules: [{ object: "account", visibility: "all", edit: false }, { object: "contact", visibility: "all", edit: false }] },
    ],
  });
  // Theirs, and the admin's: one nobody worked and one worked, of each kind.
  w.company("acc_mine", { ownerId: "users:rep" });
  w.person("con_mine", { ownerId: "users:rep", accountId: "acc_mine" });
  w.company("acc_mkt", { ownerId: ADMIN });
  w.company("acc_wrk", { ownerId: ADMIN });
  w.person("con_mkt", { ownerId: ADMIN, accountId: "acc_mkt" });
  w.person("con_wrk", { ownerId: ADMIN, accountId: "acc_mkt" });
  await w.writeScoped({ object: "account", id: "acc_wrk", values: { industry: "Retail" }, idempotencyKey: "wa" });
  await w.writeScoped({ object: "contact", id: "con_wrk", values: { title: "CFO" }, idempotencyKey: "wc" });
  // Their person is linked to a company they cannot see (the admin linked it), and to their own.
  await w.link({ contactId: "con_mine", accountId: "acc_wrk" });
  const hidden = { account: ["acc_none", "acc_mkt", "acc_wrk", (await w.streamOf("account", "acc_wrk"))!], contact: ["con_none", "con_mkt", "con_wrk", (await w.streamOf("contact", "con_wrk"))!] };
  // A merge whose survivor they cannot see, and one that does not exist.
  const theirs = plain(await w.merge({ object: "account", survivorId: "acc_wrk", loserIds: ["acc_mkt"], picks: {} })) as { mergeId: string };
  // acc_mkt is now hidden AND merged away, and still listed (the projector lags); a hidden person merged away too.
  w.company("acc_mkt", { ownerId: ADMIN });
  w.person("con_gone", { ownerId: ADMIN, accountId: "acc_wrk" });
  await w.merge({ object: "contact", survivorId: "con_wrk", loserIds: ["con_gone"], picks: {} });
  w.person("con_gone", { ownerId: ADMIN, accountId: "acc_wrk" });
  hidden.contact.push("con_gone");
  const entries = w.entries();

  await w.as("users:rep");
  const alike = async (label: string, run: (id: string) => Promise<unknown>, ids: readonly string[]) => {
    const answers: string[] = [];
    for (const id of ids) answers.push((await answerOf(() => run(id))).split(id).join("<id>"));
    assert.equal(new Set(answers).size, 1, `${label}: ${answers.join(" | ")}`);
    return answers[0]!;
  };
  for (const op of ["link", "makePrimary"] as const) {
    assert.doesNotMatch(await alike(`${op} person`, (id) => w[op]({ contactId: id, accountId: "acc_mine" }), hidden.contact), /^answered/);
    assert.doesNotMatch(await alike(`${op} company`, (id) => w[op]({ contactId: "con_mine", accountId: id }), hidden.account), /^answered/);
  }
  assert.doesNotMatch(await alike("unlink person", (id) => w.unlink({ contactId: id, accountId: "acc_mine" }), hidden.contact), /^answered/);
  // Removing a company they cannot see says nothing of whether their person is linked to it.
  assert.doesNotMatch(await alike("unlink company", (id) => w.unlink({ contactId: "con_mine", accountId: id }), hidden.account), /^answered/);
  assert.doesNotMatch(await alike("set parent of", (id) => w.setParent({ accountId: id, parentId: "acc_mine" }), hidden.account), /^answered/);
  assert.doesNotMatch(await alike("set parent to", (id) => w.setParent({ accountId: "acc_mine", parentId: id }), hidden.account), /^answered/);
  assert.doesNotMatch(await alike("merge into", (id) => w.merge({ object: "account", survivorId: id, loserIds: ["acc_mine"], picks: {} }), hidden.account), /^answered/);
  assert.doesNotMatch(await alike("merge away", (id) => w.merge({ object: "account", survivorId: "acc_mine", loserIds: [id], picks: {} }), hidden.account), /^answered/);
  assert.doesNotMatch(await alike("merge people", (id) => w.merge({ object: "contact", survivorId: "con_mine", loserIds: [id], picks: {} }), hidden.contact), /^answered/);
  assert.equal(await alike("undo", (id) => w.undo({ mergeId: id }), [theirs.mergeId, "no-such-merge"]), "Merge not found");
  assert.equal(w.entries(), entries);

  // What needs no record is refused before the record service is read, whatever the ids.
  await w.as("users:viewer");
  for (const [label, run] of [
    ["link", () => w.link({ contactId: "con_mine", accountId: "acc_mkt" })], ["unlink", () => w.unlink({ contactId: "con_wrk", accountId: "acc_mkt" })],
    ["make primary", () => w.makePrimary({ contactId: "con_mine", accountId: "acc_mine" })], ["set parent", () => w.setParent({ accountId: "acc_mkt", parentId: null })],
    ["merge", () => w.merge({ object: "account", survivorId: "acc_wrk", loserIds: ["acc_mkt"], picks: {} })], ["undo", () => w.undo({ mergeId: theirs.mergeId })],
  ] as const) {
    w.reset();
    assert.doesNotMatch(await answerOf(run), /^answered/, label);
    assert.deepEqual(service.calls, [], `${label} read the record service before refusing`);
  }
  assert.equal(w.entries(), entries);
});

test("a role that can't see where a person works is told by no link, from either side, and one that can't see a deal's Account still gets the rest", async () => {
  const w = await world({
    members: [
      { id: "users:nocompany", role: "nocompany", rules: [{ object: "contact", fields: [{ apiName: "accountId", level: "hidden" }] }] },
      { id: "users:nodealcompany", role: "nodealcompany", rules: [{ object: "deal", fields: [{ apiName: "companyId", level: "hidden" }] }] },
    ],
  });
  w.company("acc_atlas");
  w.company("acc_other");
  w.person("con_ada", { accountId: "acc_atlas" });
  w.person("con_grace", { accountId: "acc_other" });
  await w.link({ contactId: "con_grace", accountId: "acc_atlas" });
  // What HubSpot says of where Grace works, held against what a person chose.
  w.company("acc_crm");
  await w.db.insert("parentDisagreements", { orgId: ORG, accountId: "con_grace", association: "contact_account", provider: "hubspot", crmRef: "hs", crmParentId: "acc_crm", seenAt: 1 });
  const reads = async (member: string) => {
    await w.as(member);
    const [company, person] = [await w.related({ object: "account", id: "acc_atlas" }), await w.related({ object: "contact", id: "con_grace" })];
    const links = async (object: string, id: string, targets: string[]) => (await w.relatedBatch({ object, ids: [id], targets }))[0].links.map((l: { id: string }) => l.id).sort();
    return plain({
      people: company.people.map((p: { id: string }) => p.id).sort(), companies: person.companies.map((c: { id: string }) => c.id).sort(), crm: person.crmCompanies.length,
      hidden: [company.companyHidden ?? false, person.companyHidden ?? false],
      batch: [await links("account", "acc_atlas", ["contact", "deal"]), await links("contact", "con_grace", ["account"])],
    });
  };
  const all = { people: ["con_ada", "con_grace"], companies: ["acc_atlas", "acc_other"], crm: 1, hidden: [false, false], batch: [["con_ada", "con_grace"], ["acc_atlas", "acc_other"]] };
  assert.deepEqual(await reads(ADMIN), all);
  assert.deepEqual(await reads("users:nodealcompany"), all);
  assert.deepEqual(await reads("users:nocompany"), { people: [], companies: [], crm: 0, hidden: [true, true], batch: [[], []] });
});

test("a role that can't change where a person works changes no link, the CRM's included, and the page is told so on both sides", async () => {
  const levels = ["readOnly", "hidden"] as const;
  const w = await world({ members: levels.map((level) => ({ id: `users:${level}`, role: level, rules: [{ object: "contact", fields: [{ apiName: "accountId", level }] }] })) });
  for (const id of ["acc_atlas", "acc_other", "acc_crm"]) w.company(id);
  w.person("con_grace", { accountId: "acc_other" });
  await w.link({ contactId: "con_grace", accountId: "acc_atlas" });
  // Nobody has changed Ada's company yet: a link that read no first company would replace it.
  w.person("con_ada", { accountId: "acc_other" });
  const claim = await w.db.insert("parentDisagreements", { orgId: ORG, accountId: "con_grace", association: "contact_account", provider: "hubspot", crmRef: "hs", crmParentId: "acc_crm", seenAt: 1 });
  const locked = async () => plain([(await w.related({ object: "account", id: "acc_atlas" })).companyLocked ?? false, (await w.related({ object: "contact", id: "con_grace" })).companyLocked ?? false]);
  assert.deepEqual(await locked(), [false, false]);
  const links = JSON.stringify(w.db.rows("associations"));
  for (const level of levels) {
    await w.as(`users:${level}`);
    assert.deepEqual(await locked(), [true, true], level);
    for (const [label, run] of [
      ["link", () => w.link({ contactId: "con_ada", accountId: "acc_atlas" })],
      ["unlink", () => w.unlink({ contactId: "con_grace", accountId: "acc_atlas" })],
      ["make primary", () => w.makePrimary({ contactId: "con_grace", accountId: "acc_atlas" })],
      ["use the CRM's", () => M["associations.ts"]!.useCrmCompany!.handler(w.ctx, { id: claim })],
    ] as const) assert.match(await answerOf(run), /^accountId is (read-only|hidden) for your role$/, `${label} as ${level}`);
    // A company's parent is not where a person works.
    assert.match(await answerOf(() => w.setParent({ accountId: "acc_atlas", parentId: "acc_other" })), /^answered/);
    await w.as(ADMIN);
    await w.setParent({ accountId: "acc_atlas", parentId: null });
  }
  assert.equal(JSON.stringify(w.db.rows("associations").filter((e) => e.association === "contact_account")), links);
});

// B1: a merge answers at commit, so its loser stays listed until the projector hides it. Its identities name its
// survivor (survivorOf): acting on the loser must be refused, never redirected onto the survivor.
test("a record merged a moment ago, still listed, cannot be merged again: not into another record, not as a survivor, while its survivor merges on", async () => {
  const w = await world();
  for (const id of ["acc_a", "acc_b", "acc_c", "acc_d"]) w.company(id);
  w.person("con_at_c", { accountId: "acc_c" });
  const first = plain(await w.merge({ object: "account", survivorId: "acc_b", loserIds: ["acc_a"], picks: {} })) as { mergeId: string };
  const streamB = await w.streamOf("account", "acc_b");
  const before = { entries: w.entries(), merges: w.db.rows("recordMerges").length, b: plain(await w.db.get(streamB!)) };
  // A into C: before this fix it merged B into C, hid acc_b without moving its links, and recorded A as the loser.
  assert.match(await answerOf(() => w.merge({ object: "account", survivorId: "acc_c", loserIds: ["acc_a"], picks: {} })), /acc_a was already merged/);
  // C into A: before this fix it moved C's people and links onto the dead loser's survivor.
  assert.match(await answerOf(() => w.merge({ object: "account", survivorId: "acc_a", loserIds: ["acc_c"], picks: {} })), /acc_a was already merged/);
  assert.deepEqual([w.entries(), w.db.rows("recordMerges").length, plain(await w.db.get(streamB!))], [before.entries, before.merges, before.b]);
  assert.deepEqual(people(await w.related({ object: "account", id: "acc_c" })), ["con_at_c*"]);
  // B, the survivor, merges on into D; then the first merge cannot be undone until that one is.
  const second = plain(await w.merge({ object: "account", survivorId: "acc_d", loserIds: ["acc_b"], picks: {} })) as { mergeId: string };
  assert.match(await answerOf(() => w.undo({ mergeId: first.mergeId })), /acc_b was merged into another record since/);
  assert.deepEqual(plain(await w.undo({ mergeId: second.mergeId })), { kept: [] });
  assert.deepEqual(plain(await w.undo({ mergeId: first.mergeId })), { kept: [] });
  // Both undone: every company is itself again, with its own links.
  for (const id of ["acc_a", "acc_b", "acc_d"]) assert.equal((await w.db.get((await w.streamOf("account", id))!))?.mergedInto, undefined, id);
  assert.deepEqual(people(await w.related({ object: "account", id: "acc_c" })), ["con_at_c*"]);
  assert.deepEqual(plain(await w.setParent({ accountId: "acc_a", parentId: "acc_b" })), { status: "applied" });
});

test("a manager who sees A and C but not B cannot merge A, just merged into B, into C: B is never touched", async () => {
  const w = await world({ members: [{ id: "users:mgr", role: "teamMgr", capabilities: ["cleanup.run"], rules: [{ object: "account", visibility: "own", unowned: false }] }] });
  w.company("acc_a", { ownerId: "users:mgr" });
  w.company("acc_b", { ownerId: ADMIN });
  w.company("acc_c", { ownerId: "users:mgr" });
  await w.merge({ object: "account", survivorId: "acc_b", loserIds: ["acc_a"], picks: {} });
  const streamB = await w.streamOf("account", "acc_b");
  const b = plain(await w.db.get(streamB!));
  const entries = w.entries();
  await w.as("users:mgr");
  assert.match(await answerOf(() => w.merge({ object: "account", survivorId: "acc_c", loserIds: ["acc_a"], picks: {} })), /acc_a was already merged/);
  assert.deepEqual([w.entries(), plain(await w.db.get(streamB!))], [entries, b]);
});

test("a link, unlink, new primary or parent naming a record merged a moment ago is refused, and writes nothing", async () => {
  const w = await world();
  for (const id of ["acc_a", "acc_b", "acc_p"]) w.company(id);
  w.person("con_x", { accountId: "acc_b" });
  w.person("con_y", { accountId: "acc_b" });
  await w.merge({ object: "account", survivorId: "acc_b", loserIds: ["acc_a"], picks: {} });
  await w.merge({ object: "contact", survivorId: "con_x", loserIds: ["con_y"], picks: {} });
  const entries = w.entries();
  for (const [label, run] of [
    ["link to the merged company", () => w.link({ contactId: "con_x", accountId: "acc_a" })],
    ["link the merged person", () => w.link({ contactId: "con_y", accountId: "acc_p" })],
    ["unlink the merged company", () => w.unlink({ contactId: "con_x", accountId: "acc_a" })],
    ["make the merged company primary", () => w.makePrimary({ contactId: "con_x", accountId: "acc_a" })],
    ["parent of the merged company", () => w.setParent({ accountId: "acc_a", parentId: "acc_p" })],
    ["the merged company as a parent", () => w.setParent({ accountId: "acc_p", parentId: "acc_a" })],
  ] as const) assert.match(await answerOf(run), /was merged into another record/, label);
  assert.equal(w.entries(), entries);
  // The survivors take links as usual.
  assert.deepEqual(plain(await w.setParent({ accountId: "acc_b", parentId: "acc_p" })), { status: "applied" });
});

test("a preview right after a merge into a company nobody worked shows what the merge left, though the register has not linked it yet", async () => {
  const w = await world();
  w.company("acc_keep", { industry: "Retail" });
  w.company("acc_dup", { industry: "Fintech" });
  w.company("acc_next", { industry: "Media" });
  await w.merge({ object: "account", survivorId: "acc_keep", loserIds: ["acc_dup"], picks: { industry: "acc_dup" } });
  // The register still lists acc_keep with no stream and its old industry.
  const preview = plain(await w.preview({ object: "account", ids: ["acc_keep", "acc_next"] })) as { records: Array<{ id: string; version: number; cells: Record<string, { value: unknown }> }> };
  assert.equal(preview.records.find((r) => r.id === "acc_keep")!.cells.industry!.value, "Fintech");
  // The version of what it read: the stream the merge wrote, past the register row (still at 0 here).
  assert.ok(preview.records.find((r) => r.id === "acc_keep")!.version > 0);
  // The survivor's page reads it by id ahead of the register, and is told the register trails (its fit is not in yet).
  const page = plain(await M["objects.ts"]!.list!.handler(w.ctx, { object: "account", filter: [{ field: "id", op: "eq", value: "acc_keep" }], limit: 1 })) as { rows: Array<{ version: number; stream: string | null; registerVersion?: number; values: Record<string, unknown> }> };
  assert.equal(page.rows[0]!.values.industry, "Fintech");
  assert.equal(page.rows[0]!.stream, await w.streamOf("account", "acc_keep"));
  assert.equal(page.rows[0]!.registerVersion, 0);
  assert.ok(page.rows[0]!.version > 0);
});

// N1: edits, archives and CRM claims naming a just-merged record, which the register still lists, never reach its survivor.
async function mergedWorld() {
  const w = await world({ members: [
    { id: "users:mgr", role: "ownMgr", capabilities: ["deals.write"], rules: [{ object: "account", visibility: "own", unowned: false }] },
    { id: "users:rep", role: "ownRep", capabilities: ["deals.write"], rules: [{ object: "account", visibility: "own", unowned: false }] },
  ] });
  w.company("acc_a", { ownerId: "users:mgr" });
  w.company("acc_b", { ownerId: ADMIN, industry: "Retail" });
  w.company("acc_c", { ownerId: "users:mgr" });
  w.company("acc_x", { ownerId: ADMIN });
  w.company("acc_y", { ownerId: ADMIN });
  w.company("acc_hid", { ownerId: ADMIN });
  const first = plain(await w.merge({ object: "account", survivorId: "acc_b", loserIds: ["acc_a"], picks: {} })) as { mergeId: string };
  await w.merge({ object: "account", survivorId: "acc_y", loserIds: ["acc_x"], picks: {} });
  const streamB = (await w.streamOf("account", "acc_b"))!;
  const b = async () => plain(await M["objects.ts"]!.hotRows!.handler(w.ctx, { streamIds: [streamB] }));
  const bulk = (args: Record<string, unknown>) => M["records.ts"]!.bulkRegister!.handler(w.ctx, { object: "account", ...args });
  return { w, first, streamB, b, bulk };
}

test("an edit or archive naming a record merged a moment ago is refused, owner and admin alike, and nothing lands on its survivor", async () => {
  const { w, b, bulk } = await mergedWorld();
  const before = { entries: w.entries(), b: await b() };
  for (const who of ["users:mgr", ADMIN]) {
    await w.as(who);
    const edited = await answerOf(() => w.writeScoped({ object: "account", id: "acc_a", values: { industry: "Fintech" }, idempotencyKey: `e:${who}` }));
    assert.match(edited, /acc_a was merged into another record/, who);
    assert.doesNotMatch(edited, /acc_b/);
    const archived = plain(await bulk({ op: "delete", ids: ["acc_a"], batchKey: `d:${who}` })) as { results: Array<{ result: { status: string; errors?: Array<{ message: string }> } }> };
    assert.match(archived.results[0]!.result.errors?.[0]?.message ?? archived.results[0]!.result.status, /acc_a was merged into another record/, who);
  }
  assert.deepEqual([w.entries(), await b()], [before.entries, before.b]);
});

test("a member who may not see a record gets one answer for it, missing, hidden or hidden and merged away, on an edit and an archive", async () => {
  const { w, bulk } = await mergedWorld();
  await w.as("users:rep");
  const answers: string[] = [];
  for (const id of ["acc_none", "acc_hid", "acc_x"]) {
    answers.push((await answerOf(() => w.writeScoped({ object: "account", id, values: { industry: "Fintech" }, idempotencyKey: `h:${id}` }))).split(id).join("<id>"));
  }
  assert.equal(new Set(answers).size, 1, answers.join(" | "));
  assert.doesNotMatch(answers[0]!, /merged/);
  const archived = plain(await bulk({ op: "delete", ids: ["acc_none", "acc_hid", "acc_x"], batchKey: "hid" })) as { results: Array<{ result: { status: string; errors?: Array<{ message: string }> } }> };
  const messages = archived.results.map((r) => (r.result.errors?.[0]?.message ?? r.result.status));
  assert.equal(new Set(messages.map((m, i) => m.split(["acc_none", "acc_hid", "acc_x"][i]!).join("<id>"))).size, 1, messages.join(" | "));
  // With no record service the same edits take the same transaction (W6: no other path), so the three still answer alike.
  const token = process.env.RECORD_SERVICE_TOKEN;
  delete process.env.RECORD_SERVICE_TOKEN;
  try {
    const sent: string[] = [];
    for (const id of ["acc_none", "acc_hid", "acc_x"]) {
      sent.push((await answerOf(() => w.writeScoped({ object: "account", id, values: { industry: "Fintech" }, idempotencyKey: `n:${id}` }))).split(id).join("<id>"));
    }
    assert.equal(new Set(sent).size, 1, sent.join(" | "));
    assert.doesNotMatch(sent[0]!, /merged/);
  } finally {
    process.env.RECORD_SERVICE_TOKEN = token;
  }
});

test("a bulk edit naming a merged and a live record applies the live one and reports the merged one on its row; after the undo the edit applies", async () => {
  const { w, first, bulk } = await mergedWorld();
  const out = plain(await bulk({ op: "update", ids: ["acc_a", "acc_c"], values: { industry: "Fintech" }, batchKey: "mix" })) as { results: Array<{ streamId: string; result: { status: string; errors?: Array<{ message: string }> } }> };
  const byId = Object.fromEntries(out.results.map((r) => [r.streamId, r.result]));
  assert.equal(byId.acc_c!.status, "applied");
  assert.match(byId.acc_a!.errors?.[0]?.message ?? byId.acc_a!.status, /acc_a was merged into another record/);
  await w.undo({ mergeId: first.mergeId });
  assert.equal((plain(await w.writeScoped({ object: "account", id: "acc_a", values: { industry: "Media" }, idempotencyKey: "after-undo-2" })) as { status: string }).status, "applied");
});

test("taking a CRM's company or parent for a record merged a moment ago is refused, and writes no edge", async () => {
  const { w } = await mergedWorld();
  w.person("con_p", { accountId: "acc_c" });
  await w.db.insert("parentDisagreements", { orgId: ORG, accountId: "acc_a", provider: "hubspot", crmRef: "hs:1", crmParentId: "acc_c", seenAt: 1 });
  const claim = (await w.db.query("parentDisagreements").withIndex("by_orgId_and_accountId_and_crmRef", (q: any) => q.eq("orgId", ORG).eq("accountId", "acc_a")).first())!;
  const entries = w.entries();
  const applyCrm = M["associations.ts"]!.applyCrm!.handler(w.ctx, { orgId: ORG, userId: ADMIN, id: claim._id, toId: "acc_c" });
  assert.match(JSON.stringify(plain(await applyCrm)), /acc_a was merged into another record/);
  assert.match(await answerOf(() => M["associations.ts"]!.useCrmParent!.handler(w.ctx, { accountId: "acc_a", crmRef: "hs:1" })), /merged/);
  assert.equal(w.entries(), entries);
});
