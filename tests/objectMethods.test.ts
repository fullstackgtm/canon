import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { accessOf } from "../convex/lib/access.ts";
import { admitMethod, ruleMethodName, type DescribedMethod, type MethodDecl } from "../convex/lib/objects/methods.ts";
import { newObject } from "../convex/lib/objects/customObjects.ts";
import { fromStored } from "../convex/lib/objects/validators.ts";
import { METHOD_COVERS, methodCoverGaps } from "../src/app/mcp/_canonCallTool.ts";
import type { ModuleScope } from "../convex/lib/modules/scope.ts";
import { ROLES } from "../modules/kernel/manifest.ts";
import { loadConvex, memoryDb } from "./convexHandlers.ts";
import { DEAL, ORG, OWNER, providerCalls, stubs, world, type Member } from "./objectMethodsWorld.ts";

const NO_DEAL_EDITS = [{ object: "deal", edit: false }];
const setRole = (role: string) => ({ object: "deal", id: DEAL, method: "setRole", args: { contactId: "con_1", role } });

test("a deal's owner sets a person's role by method, and the deal's people show it", async () => {
  const w = world([]);
  w.as(OWNER);
  assert.deepEqual({ ...await w.callScoped(setRole("champion")) }, { status: "applied", id: DEAL });
  assert.deepEqual(w.roles(), ["con_1:champion"]);
});

test("a role that may not edit deals cannot set a role", async () => {
  const w = world([{ id: "users:viewer", role: "role_viewer", capabilities: [], rules: NO_DEAL_EDITS }]);
  w.as("users:viewer");
  await assert.rejects(w.callScoped(setRole("champion")));
  assert.deepEqual(w.roles(), []);
});

test("a rep who does not own the deal is refused, and a role that edits deals is not", async () => {
  const w = world([{ id: "users:rep", role: "rep" }, { id: "users:ops", role: "role_ops", capabilities: ["deals.write"] }]);
  w.as("users:rep");
  await assert.rejects(w.callScoped(setRole("champion")));
  w.as("users:ops");
  assert.equal((await w.callScoped(setRole("champion"))).status, "applied");
});

test("arguments the declaration refuses answer invalid and change nothing", async () => {
  const w = world([]);
  w.as(OWNER);
  const answer = await w.callScoped(setRole("wizard"));
  assert.equal(answer.status, "invalid");
  assert.equal(answer.errors.length, 1);
  assert.deepEqual(w.roles(), []);
});

test("a company id where a person is declared answers invalid and adds no one to the deal", async () => {
  const w = world([]);
  w.as(OWNER);
  assert.equal((await w.callScoped({ ...setRole("champion"), args: { contactId: "acc_1", role: "champion" } })).status, "invalid");
  assert.deepEqual(w.roles(), []);
});

test("logActivity admits a person its field values name, as logScoped does", async () => {
  const w = world([{ id: "users:peer", role: "rep", rules: [{ object: "contact", visibility: "own" }] }]);
  w.as(OWNER);
  const answer = await w.callScoped({ object: "deal", id: DEAL, method: "logActivity", args: { kind: "task", values: { subject: "Send the order form", contactId: "con_1" } } });
  assert.equal(answer.status, "applied");
});

test("a logged call is its author's and was just made, unless the call says otherwise", async () => {
  const w = world([]);
  w.as(OWNER);
  const saved = async (values: Record<string, unknown>) => {
    const { created } = await w.callScoped({ object: "deal", id: DEAL, method: "logActivity", args: { kind: "call", values: { outcome: "connected", ...values } } });
    const row = w.db.rows("recordRows").find((r) => r.streamId === created.id)!;
    return fromStored<Record<string, unknown>>(row.values as Record<string, unknown>);
  };
  const from = Date.now();
  const plain = await saved({});
  assert.deepEqual([plain.ownerId, Number(plain.callAt) >= from], [OWNER, true]);
  const past = await saved({ callAt: 1000, ownerId: null });
  assert.deepEqual([past.ownerId ?? null, past.callAt], [null, 1000]);
});

test("logActivity saves one note about the deal, its company and its person, and names the note", async () => {
  const w = world([]);
  w.as(OWNER);
  const answer = await w.callScoped({ object: "deal", id: DEAL, method: "logActivity", args: { kind: "note", values: { body: "Budget approved" }, accounts: ["acc_1"], contacts: ["con_1"] } });
  assert.equal(answer.status, "applied");
  assert.equal(answer.created.object, "note");
  const about = w.db.rows("associations").filter((e) => e.association === "activity_target" && e.fromId === answer.created.id).map((e) => e.toId);
  assert.deepEqual(about.sort(), [DEAL, "acc_1", "con_1"].sort());
});

test("logActivity answers invalid for a company's id passed as a deal, or more than 8 records, and saves no note", async () => {
  const w = world([]);
  w.as(OWNER);
  const note = (extra: Record<string, unknown>) => w.callScoped({ object: "deal", id: DEAL, method: "logActivity", args: { kind: "note", values: { body: "Budget approved" }, ...extra } });
  assert.equal((await note({ deals: ["acc_1"] })).status, "invalid");
  const deals: string[] = [];
  for (let i = 0; i < 8; i++) {
    const row = await w.db.insert("deals", { orgId: ORG, name: `Deal ${i}`, primaryRepId: OWNER });
    deals.push(await w.db.insert("canonEntities", { orgId: ORG, entityType: "opportunity", projectionTable: "deals", projectionId: row }));
  }
  const before = w.written();
  assert.equal((await note({ deals })).status, "invalid");
  assert.deepEqual(w.written(), before);
});

test("logActivity holds to the role's rule and field locks on the activity it saves", async () => {
  const w = world([{ id: "users:quiet", role: "rep", rules: [{ object: "note", create: false }, { object: "task", fields: [{ apiName: "subject", level: "readOnly" }] }] }]);
  w.as("users:quiet");
  const log = (kind: string, values: Record<string, unknown>) => w.callScoped({ object: "deal", id: DEAL, method: "logActivity", args: { kind, values } });
  await assert.rejects(log("note", { body: "Budget approved" }), /cannot create note/);
  await assert.rejects(log("task", { subject: "Send the order form" }), /read-only/);
  assert.deepEqual(w.written(), []);
});

test("callScoped admits a person's id with spaces around it, and call points a person in values to callScoped", async () => {
  const w = world([]);
  w.as(OWNER);
  const task = { object: "deal", id: DEAL, method: "logActivity", args: { kind: "task", values: { subject: "Send the order form", contactId: " con_1 " } } };
  await assert.rejects(w.call(task), /objects\.callScoped/);
  assert.equal((await w.callScoped(task)).status, "applied");
});

test("a member whose scoped client hides a company is refused a method on it, and nothing is written", async () => {
  const w = world([{ id: "users:narrow", role: "rep", hides: ["acc_1"] }]);
  w.as("users:narrow");
  await assert.rejects(w.callScoped({ object: "account", id: "acc_1", method: "logActivity", args: { kind: "note", values: { body: "Budget approved" } } }), /Record not found/);
  assert.deepEqual(w.written(), []);
});

test("an admin viewing as a member is judged by that member's capabilities", async () => {
  const w = world([{ id: "users:admin", role: "admin" }, { id: "users:viewer", role: "role_viewer", capabilities: [] }]);
  w.as("users:admin");
  const access = accessOf({ userId: "users:viewer", role: "role_viewer" as never, preview: { adminId: "users:admin", asUserId: "users:viewer", asName: "Viewer" } });
  const decl: MethodDecl = { label: "Read", description: "", target: "record", kind: "read", latency: "sync", access: { may: "read", row: "visible" }, capability: "deals.write", risk: "read", agent: "allowed", stability: "preview", since: "test" };
  assert.notEqual(admitMethod({ access, member: await w.methodMember(access), agent: null }, { object: "deal", of: "deal", name: "read", key: "deal.setRole", decl }), null);
});

test("describe lists each object's methods, allowed by the caller's role", async () => {
  const w = world([{ id: "users:admin", role: "admin" }, { id: "users:viewer", role: "role_viewer", capabilities: [], rules: NO_DEAL_EDITS }]);
  const allowed = async (object: string) => Object.fromEntries((await w.describe(object)).methods.map((m: { name: string; allowed: boolean }) => [m.name, m.allowed]));
  w.as("users:admin");
  assert.deepEqual(await allowed("deal"), { setRole: true, removeRole: true, logActivity: true, regenerateState: true, roles: true, replaceLineItems: true, applyLineItemsAmount: true, activities: true, duplicates: true, dismissDuplicates: true, merge: true, undoMerge: true });
  assert.deepEqual(await allowed("contact"), {
    setAutomaticMerges: true, logActivity: true, related: true, duplicates: true, previewMerge: true, dismissDuplicates: true, linkAccount: true, unlinkAccount: true, makePrimaryAccount: true, merge: true, undoMerge: true, activities: true, findEmail: true, findPhone: true, reach: true, findWays: true,
  });
  assert.deepEqual(await allowed("account"), { logActivity: true, findPeople: true, findPeopleStatus: true, findBuyersCheck: true, findBuyers: true, related: true, dealRoles: true, duplicates: true, previewMerge: true, dismissDuplicates: true, setParent: true, merge: true, undoMerge: true, activities: true });
  assert.deepEqual(await allowed("lead"), { logActivity: true, activities: true });
  w.as("users:viewer");
  assert.deepEqual(await allowed("deal"), { setRole: false, removeRole: false, logActivity: true, regenerateState: false, roles: true, replaceLineItems: false, applyLineItemsAmount: false, activities: true, duplicates: true, dismissDuplicates: false, merge: false, undoMerge: false });
  assert.deepEqual(await allowed("account"), { logActivity: true, findPeople: false, findPeopleStatus: true, findBuyersCheck: false, findBuyers: false, related: true, dealRoles: true, duplicates: true, previewMerge: false, dismissDuplicates: false, setParent: true, merge: false, undoMerge: false, activities: true });
});

const MANUAL_RULE = {
  _id: "manualrule1", orgId: ORG, object: "deal", name: "Set next step", status: "active",
  trigger: { kind: "manual" }, conditions: [], actions: [{ kind: "set_field", field: "nextStep", value: "Follow up" }],
  createdBy: "users:admin",
};

test("describe lists active manual rules for the workspace and object with the caller's write admission", async () => {
  const w = world([
    { id: "users:admin", role: "admin" },
    { id: "users:viewer", role: "role_viewer", capabilities: [], rules: NO_DEAL_EDITS },
  ]);
  for (const rule of [
    MANUAL_RULE,
    { ...MANUAL_RULE, _id: "paused", status: "paused" },
    { ...MANUAL_RULE, _id: "created", trigger: { kind: "created" } },
    { ...MANUAL_RULE, _id: "foreign", orgId: "organizations:other" },
    { ...MANUAL_RULE, _id: "lead", object: "lead" },
  ]) await w.db.insert("automationRules", rule);
  const methods = async () => (await w.describe("deal")).methods as DescribedMethod[];
  const ruleMethods = async () => Array.from(await methods()).filter((m) => m.source === "rule");
  w.as(OWNER);
  assert.deepEqual((await ruleMethods()).map(({ name, ruleId, target, risk, latency, allowed }) => ({ name, ruleId, target, risk, latency, allowed })), [
    { name: ruleMethodName(MANUAL_RULE._id), ruleId: MANUAL_RULE._id, target: "record", risk: "write", latency: "job", allowed: true },
  ]);
  const [rule] = await w.fn("automations.manualRules", { object: "deal" });
  const [method] = await ruleMethods();
  assert.deepEqual([method?.label, method?.description], [rule.name, rule.sentence]);
  assert.equal((await methods()).find((m) => m.name === "setRole")?.source, "core");
  w.as("users:viewer");
  assert.equal((await ruleMethods())[0]?.allowed, false);
  await w.preview("users:admin", OWNER);
  w.as("users:admin");
  assert.equal((await ruleMethods())[0]?.allowed, false);
});

test("describe without methods answers the same fields and permissions, methods empty, and reads no rules or sources", async () => {
  const w = world([{ id: "users:admin", role: "admin" }]);
  await w.db.insert("automationRules", MANUAL_RULE);
  w.as("users:admin");
  const tables: string[] = [];
  const query = w.db.query.bind(w.db);
  (w.db as { query: (table: string) => unknown }).query = (table: string) => (tables.push(table), query(table));
  for (const object of ["deal", "account", "contact", "lead"]) {
    const full = await w.describe(object);
    assert.equal(JSON.stringify(await w.describe(object, { includeMethods: true })), JSON.stringify(full), object);
    assert.ok(full.methods.length > 0, object);
    tables.length = 0;
    const lean = await w.describe(object, { includeMethods: false });
    assert.equal(JSON.stringify(lean.methods), "[]", object);
    assert.equal(JSON.stringify({ ...lean, methods: full.methods }), JSON.stringify(full), object);
    assert.deepEqual(tables.filter((t) => t === "automationRules" || t === "apiSources"), [], object);
  }
});

test("describe without methods keeps a restricted role's hidden and locked fields, signed in or viewed as", async () => {
  const rules: Member["rules"] = [
    { object: "deal", fields: [{ apiName: "amount", level: "hidden" }, { apiName: "name", level: "readOnly" }] },
    { object: "contact", fields: [{ apiName: "phone", level: "hidden" }, { apiName: "title", level: "readOnly" }] },
  ];
  const w = world([{ id: "users:admin", role: "admin" }, { id: "users:limited", role: "role_limited", capabilities: [], rules }]);
  await w.db.insert("automationRules", MANUAL_RULE);
  await w.preview("users:admin", "users:limited");
  const expected = { deal: { hidden: "amount", locked: "name" }, contact: { hidden: "phone", locked: "title" } } as const;
  // The limited member themselves, then an admin viewing as them: methodMember differs, the fields must not.
  for (const caller of ["users:limited", "users:admin"]) {
    w.as(caller);
    for (const object of ["deal", "contact"] as const) {
      const full = await w.describe(object);
      const lean = await w.describe(object, { includeMethods: false });
      const at = `${caller} ${object}`;
      assert.ok(full.methods.length > 0, `${at} has methods when asked`);
      assert.equal(JSON.stringify(lean.methods), "[]", at);
      // Viewing as another member is read-only, with or without methods.
      if (caller === "users:admin") assert.equal(lean.writable, false, `${at} preview is read-only`);
      assert.equal(JSON.stringify({ ...lean, methods: full.methods }), JSON.stringify(full), at);
      const names = lean.fields.map((f: { apiName: string }) => f.apiName);
      assert.ok(!names.includes(expected[object].hidden), `${at} hides ${expected[object].hidden}`);
      assert.ok(names.includes(expected[object].locked), `${at} shows ${expected[object].locked}`);
      assert.ok(lean.readOnlyFields.includes(expected[object].locked), `${at} locks ${expected[object].locked}`);
    }
  }
});

test("calling a manual rule starts an audited job that only readers of the target may poll", async () => {
  const w = world([
    { id: "users:admin", role: "admin" },
    { id: "users:viewer", role: "role_viewer", capabilities: [], rules: NO_DEAL_EDITS },
    { id: "users:hidden", role: "role_hidden", capabilities: [], rules: [{ object: "deal", visibility: "own", unowned: false }] },
  ]);
  await w.db.insert("automationRules", MANUAL_RULE);
  await w.db.insert("automationRules", { ...MANUAL_RULE, _id: "foreign", orgId: "organizations:other" });
  await w.db.insert("ledgerEntries", { orgId: ORG, streamId: DEAL, version: 1, observedAt: 1, source: { kind: "user" }, body: { kind: "lifecycle", op: "create" } });
  const call = { object: "deal", id: DEAL, method: ruleMethodName(MANUAL_RULE._id) };
  w.as(OWNER);
  await assert.rejects(w.callScoped({ ...call, object: "lead" }), /Rule not found/);
  await assert.rejects(w.callScoped({ ...call, method: ruleMethodName("foreign") }), /Rule not found/);
  await assert.rejects(w.callScoped({ ...call, ids: [DEAL] }), /runs on one record/);
  await assert.rejects(w.callScoped({ ...call, idempotencyKey: "retry" }), /takes no idempotencyKey/);
  assert.equal((await w.callScoped({ ...call, args: { nextStep: "Override" } })).status, "invalid");
  const started = await w.callScoped(call);
  assert.equal(started.status, "started");
  assert.equal(started.id, DEAL);
  assert.equal(started.job?.kind, "automationRun");
  assert.equal((await w.call(call)).status, "started");
  assert.equal(w.db.rows("operationAuditLog").filter((row) => row.operation === "automation_rule.run").length, 2);
  w.as("users:viewer");
  await assert.rejects(w.callScoped(call), /cannot edit/);
  assert.equal((await w.job(started.job)).state, "running");
  await w.db.patch(started.job.id, { status: "done", steps: [{ kind: "set_field", status: "done", detail: "approver-only detail" }] });
  assert.deepEqual(plain(await w.job(started.job)), {
    kind: "automationRun", id: started.job.id, state: "done",
    result: { ruleId: MANUAL_RULE._id, steps: [{ kind: "set_field", status: "done" }] },
  });
  w.as("users:hidden");
  await assert.rejects(w.callScoped(call), /Record not found/);
  await assert.rejects(w.job(started.job), /Job not found/);
  w.as(OWNER);
  await w.db.patch(started.job.id, { orgId: "organizations:other" });
  await assert.rejects(w.job(started.job), /Job not found/);
  await w.db.patch(MANUAL_RULE._id, { status: "paused" });
  await assert.rejects(w.callScoped(call), /paused/);
});

test("manual rules require scoped register admission to run or poll a worked account", async () => {
  const w = world([{ id: "users:admin", role: "admin" }, { id: "users:hidden", role: "rep", hides: ["acc_1"] }]);
  const streamId = "canonEntities:acc1";
  await w.db.insert("canonEntities", { _id: streamId, orgId: ORG, entityType: "account", projectionTable: "recordAccounts", projectionId: "acc_1" });
  await w.db.insert("ledgerEntries", { orgId: ORG, streamId, version: 1, observedAt: 1, source: { kind: "user" }, body: { kind: "lifecycle", op: "create" } });
  await w.db.insert("automationRules", { ...MANUAL_RULE, object: "account", actions: [{ kind: "set_field", field: "industry", value: "Software" }] });
  const call = { object: "account", id: "acc_1", method: ruleMethodName(MANUAL_RULE._id) };
  w.as(OWNER);
  await assert.rejects(w.call(call), /objects.callScoped/);
  await assert.rejects(w.callScoped({ ...call, id: "acc_2" }), /worked it in Canon/);
  const started = await w.callScoped({ ...call, id: streamId });
  assert.equal(started.status, "started");
  assert.equal(started.id, "acc_1");
  assert.equal((await w.job(started.job)).state, "running");
  w.as("users:hidden");
  await assert.rejects(w.callScoped(call), /Record not found/);
  await assert.rejects(w.job(started.job), /Job not found/);
  assert.equal(w.db.rows("automationRuns").length, 1);
});

const plain = (value: unknown) => JSON.parse(JSON.stringify(value));
const findEmail = { object: "contact", id: "con_1", method: "findEmail", args: { accountId: "acc_1" } };
const findPeople = (maxCredits: number) => ({ object: "account", id: "acc_1", method: "findPeople", args: { maxCredits } });

test("findEmail answers done with the lookup's result, and a role with email locked is refused before any lookup", async () => {
  const w = world([{ id: "users:locked", role: "role_locked", capabilities: [], rules: [{ object: "contact", fields: [{ apiName: "email", level: "readOnly" }] }] }]);
  w.as("users:locked");
  await assert.rejects(w.callScoped(findEmail), /email is hidden or read-only/);
  assert.deepEqual(providerCalls, []);
  w.as(OWNER);
  stubs.email = "ada@atlas.example";
  // Since W6 the lookup's write is the one transaction's (no stubbed records.edit path), so it answers the person's version too.
  const out = plain(await w.callScoped(findEmail));
  assert.equal(typeof out.value.version, "number");
  const { version: _version, ...value } = out.value;
  assert.deepEqual({ ...out, value }, { status: "done", id: "con_1", value: { status: "found", email: "ada@atlas.example", paid: true, emailStatus: "valid" } });
});

test("findPeople starts a run only within the credits the person agreed to, and objects.job reads it to members who see the company", async () => {
  const w = world([{ id: "users:admin", role: "admin" }, { id: "users:narrow", role: "admin", hides: ["acc_1"] }]);
  w.as("users:admin");
  const short = await w.callScoped(findPeople(1));
  assert.equal(short.status, "invalid");
  assert.deepEqual(w.db.rows("companyPeopleRuns"), []);
  const started = await w.callScoped(findPeople(1000));
  assert.equal(started.status, "started");
  assert.equal(started.job.kind, "companyPeople");
  assert.equal((await w.callScoped(findPeople(1000))).job.id, started.job.id);
  assert.equal((await w.job(started.job)).state, "running");
  w.as("users:narrow");
  await assert.rejects(w.job(started.job), /Job not found/);
  await w.db.patch(started.job.id, { orgId: "organizations:other" });
  w.as("users:admin");
  await assert.rejects(w.job(started.job), /Job not found/);
});

test("regenerateState answers started, and objects.job reads the deal's state run only for a member who sees the deal", async () => {
  const w = world([{ id: "users:peer", role: "role_peer", capabilities: [], rules: [{ object: "deal", visibility: "own" }] }]);
  w.as(OWNER);
  stubs.llm = true;
  const started = await w.callScoped({ object: "deal", id: DEAL, method: "regenerateState" });
  assert.deepEqual(plain(started), { status: "started", id: DEAL, job: { id: DEAL, kind: "dealState" } });
  assert.equal((await w.job(started.job)).state, "running");
  w.as("users:peer");
  await assert.rejects(w.job(started.job), /Job not found/);
  w.as(OWNER);
  await w.db.patch("deals:d", { archivedAt: 1 });
  await assert.rejects(w.job(started.job), /Job not found/);
});

test("callScoped accepts an account stream id and answers its public register id (D6)", async () => {
  const w = world([{ id: "users:admin", role: "admin" }]);
  await w.db.insert("canonEntities", { _id: "canonEntities:acc1", orgId: ORG, entityType: "account", projectionTable: "recordAccounts", projectionId: "acc_1", createdAt: 0 });
  w.as("users:admin");
  const out = await w.callScoped({ object: "account", id: "canonEntities:acc1", method: "logActivity", args: { kind: "note", values: { body: "Stream target" } } });
  assert.equal(out.status, "applied");
  assert.equal(out.id, "acc_1");
});

const ADMIN = { id: "users:admin", role: "admin" };
/**
 * What a call came to, for comparing a method with the function it wraps: denied, or the value it read. A read function
 * answers null for a record the caller does not see, where a method refuses; both are denied.
 */
const outcome = (p: Promise<unknown>, unwrap: (v: any) => unknown = (v) => v) => p.then((v) => (v === null ? "denied" : plain(unwrap(v))), () => "denied");
/** The method's answer as the member signed in, and the wrapped function's, compared: the same value, or both denied. */
async function sameAsWrapped(w: ReturnType<typeof world>, call: Record<string, unknown>, fn: string, args: Record<string, unknown>) {
  const direct = await outcome(w.fn(fn, args));
  assert.deepEqual(await outcome(w.callScoped(call), (r) => r.value), direct, `${String(call.object)}.${String(call.method)} as the wrapped ${fn}`);
  return direct;
}

async function withLines(w: ReturnType<typeof world>) {
  w.as(ADMIN.id);
  const product = await w.fn("objects.write", { object: "product", values: { name: "Seat", unitPrice: 500, active: true } });
  const line = { productId: product.streamId, quantity: 2, unitPrice: 500, totalPrice: 1000 };
  const saved = plain(await w.callScoped({ object: "deal", id: DEAL, method: "replaceLineItems", args: { expected: [], lines: [line] } }));
  const lines = async () => (await w.fn("dealLineItems.forDeal", { deal: DEAL })).lines.map((l: { id: string; version: number; totalPrice: number }) => ({ id: l.id, version: l.version, totalPrice: l.totalPrice }));
  // The answer carries the versions the next change needs, so nothing has to read the lines again.
  assert.deepEqual(saved, { status: "applied", id: DEAL, value: { expected: (await lines()).map(({ id, version }: { id: string; version: number }) => ({ id, version })) } });
  return { line, lines };
}

test("replaceLineItems sets the deal's lines, and a stale line version answers conflict with the current versions and writes nothing", async () => {
  const w = world([ADMIN]);
  const { line, lines } = await withLines(w);
  const now = await lines();
  assert.equal(now.length, 1);
  const before = w.written();
  const stale = plain(await w.callScoped({ object: "deal", id: DEAL, method: "replaceLineItems", args: { expected: [], lines: [line, line] } }));
  assert.deepEqual(stale, { status: "conflict", id: DEAL, errors: [{ message: "The line items changed. Reload them before saving" }], value: { expected: now.map(({ id, version }: { id: string; version: number }) => ({ id, version })) } });
  assert.deepEqual(w.written(), before);
  // The dashboard's mutation refuses the same stale save with the same words.
  await assert.rejects(w.fn("dealLineItems.replace", { deal: DEAL, expected: [], lines: [line] }), /The line items changed/);
  // A kept line read at another version is stale too.
  const kept = { ...line, id: now[0].id, version: now[0].version + 1 };
  assert.equal((await w.callScoped({ object: "deal", id: DEAL, method: "replaceLineItems", args: { expected: [{ id: now[0].id, version: now[0].version }], lines: [kept] } })).status, "conflict");
  assert.deepEqual(await lines(), now);
});

test("applyLineItemsAmount sets the amount from the lines and answers the deal's version; stale lines or a stale deal version answer conflict", async () => {
  const w = world([ADMIN]);
  const { lines } = await withLines(w);
  const expected = (await lines()).map(({ id, version }: { id: string; version: number }) => ({ id, version }));
  const applied = await w.callScoped({ object: "deal", id: DEAL, method: "applyLineItemsAmount", args: { expectedVersion: 0, expected } });
  assert.equal(applied.status, "applied");
  assert.equal(typeof applied.version, "number");
  assert.equal((await w.fn("objects.get", { streamId: DEAL }))?.values.amount, 1000);
  const staleDeal = await w.callScoped({ object: "deal", id: DEAL, method: "applyLineItemsAmount", args: { expectedVersion: applied.version - 1, expected } });
  assert.deepEqual([staleDeal.status, staleDeal.version], ["conflict", applied.version]);
  const staleLines = await w.callScoped({ object: "deal", id: DEAL, method: "applyLineItemsAmount", args: { expectedVersion: applied.version, expected: [] } });
  assert.deepEqual(plain(staleLines.value), { expected });
});

test("the line-item methods admit exactly the roles the Products section's mutations admit", async () => {
  const members = [
    ADMIN,
    { id: "users:ops", role: "role_ops", capabilities: ["deals.write"] },
    { id: "users:nototal", role: "role_nototal", capabilities: ["deals.write"], rules: [{ object: "lineItem", fields: [{ apiName: "totalPrice", level: "hidden" as const }] }] },
    { id: "users:noread", role: "role_noread", capabilities: ["deals.write"], rules: [{ object: "lineItem", read: false }] },
    { id: "users:noamount", role: "role_noamount", capabilities: ["deals.write"], rules: [{ object: "deal", fields: [{ apiName: "amount", level: "readOnly" as const }] }] },
    { id: "users:rep", role: "rep" },
  ];
  /** In a deal with one line, as `member`: whether the method (or the mutation it wraps) saved, and what describe said. */
  const attempt = async (member: string, way: "method" | "mutation", method: "replaceLineItems" | "applyLineItemsAmount") => {
    const w = world(members);
    const { line, lines } = await withLines(w);
    const expected = (await lines()).map(({ id, version }: { id: string; version: number }) => ({ id, version }));
    const expectedVersion = (await w.fn("objects.get", { streamId: DEAL }))?.version ?? 0;
    w.as(member);
    const allowed = (await w.describe("deal")).methods.find((d: { name: string }) => d.name === method).allowed as boolean;
    const replace = { expected, lines: [{ ...line, id: expected[0].id, version: expected[0].version, quantity: 3, totalPrice: 1500 }] };
    const saved = (r: { status?: string } | null) => r === null || r.status === "applied" || r.status === "unchanged";
    const ran = way === "method"
      ? w.callScoped({ object: "deal", id: DEAL, method, args: method === "replaceLineItems" ? replace : { expectedVersion, expected } })
      : method === "replaceLineItems" ? w.fn("dealLineItems.replace", { deal: DEAL, ...replace }) : w.fn("dealLineItems.useAsAmount", { deal: DEAL, expectedVersion, expected });
    return { allowed, saved: await ran.then(saved, () => false) };
  };
  for (const m of members) for (const method of ["replaceLineItems", "applyLineItemsAmount"] as const) {
    const byMethod = await attempt(m.id, "method", method);
    const byMutation = await attempt(m.id, "mutation", method);
    assert.equal(byMethod.saved, byMutation.saved, `${method} as ${m.id}`);
    assert.equal(byMethod.allowed, byMutation.saved, `describe ${method} as ${m.id}`);
  }
});

test("findPeopleStatus reads what companyPeople.read reads, to the same members, before and after a run, and a hidden company as missing", async () => {
  const members: Member[] = [
    { id: "users:admin", role: "admin" }, { id: "users:rep", role: "rep" },
    { id: "users:finder", role: "role_finder", capabilities: ["imports.run"] },
    { id: "users:narrow", role: "role_narrow", capabilities: ["imports.run"], rules: [{ object: "contact", visibility: "own", unowned: false }] },
    { id: "users:locked", role: "role_locked", capabilities: ["imports.run"], rules: [{ object: "contact", fields: [{ apiName: "email", level: "readOnly" }] }] },
    { id: "users:noAccounts", role: "role_noaccounts", capabilities: ["imports.run"], rules: [{ object: "account", read: false }] },
    { id: "users:hides", role: "admin", hides: ["acc_1"] },
  ];
  const w = world(members);
  const status = { object: "account", id: "acc_1", method: "findPeopleStatus" };
  const compare = async () => {
    for (const { id } of members) {
      for (const agent of [null, "claude"]) {
        w.as(id, agent);
        const direct = await outcome(w.fn("companyPeople.read", { accountId: "acc_1" }));
        const byMethod = await outcome(w.callScoped(status), (r) => r.value);
        // A company the caller does not see is refused by both, and the method says so as every method does (D4).
        if (direct === "denied") assert.equal(byMethod, "denied", `${id} ${agent}`);
        else assert.deepEqual(byMethod, direct, `findPeopleStatus as ${id} ${agent}`);
        // describe never allows what the read refuses for the role.
        if (direct === "denied" && id !== "users:hides") assert.equal((await w.describe("account")).methods.find((m: { name: string }) => m.name === "findPeopleStatus").allowed, false, id);
      }
    }
  };
  await compare();
  w.as("users:admin");
  assert.equal((await w.callScoped(findPeople(1000))).status, "started");
  await compare();
  w.as("users:admin");
  const read = await w.callScoped(status);
  assert.deepEqual([read.status, read.id, read.value.canFind, read.value.run?.status], ["done", "acc_1", true, "queued"]);
  w.as("users:hides");
  await assert.rejects(w.callScoped(status), /Record not found/);
  // An admin viewing as a member reads it as that member.
  await w.preview("users:admin", "users:rep");
  w.as("users:admin");
  const asRep = await w.callScoped(status);
  assert.equal(asRep.value.canFind, false);
  assert.equal(asRep.value.run, null);
});

test("deal.roles and account.dealRoles read what forDeal and forCompany read, to the same members", async () => {
  const w = world([
    { id: "users:peer", role: "role_peer", capabilities: [], rules: [{ object: "deal", visibility: "own" }] },
    { id: "users:nocompany", role: "role_nocompany", capabilities: [], rules: [{ object: "deal", fields: [{ apiName: "companyId", level: "hidden" }] }] },
    { id: "users:narrow", role: "role_narrow", capabilities: [], rules: [{ object: "account", visibility: "own", unowned: false }, { object: "contact", visibility: "own", unowned: false }] },
  ]);
  await w.db.patch("deals:d", { companyId: "acc_1" });
  w.as(OWNER);
  assert.equal((await w.callScoped(setRole("champion"))).status, "applied");
  for (const member of [OWNER, "users:peer", "users:nocompany", "users:narrow"]) {
    w.as(member);
    await sameAsWrapped(w, { object: "deal", id: DEAL, method: "roles" }, "dealCommittee.forDeal", { streamId: DEAL });
    if (member !== "users:narrow") await sameAsWrapped(w, { object: "account", id: "acc_1", method: "dealRoles", args: { domain: "atlas.example" } }, "dealCommittee.forCompany", { companyId: "acc_1", domain: "atlas.example" });
  }
  // A role that can't see a deal's Account gets the people on the deal, and neither its company nor the company's people.
  w.as("users:nocompany");
  const seen = await w.fn("dealCommittee.forDeal", { streamId: DEAL });
  assert.deepEqual(plain([seen.companyId, seen.companyHidden, seen.companyPeople, seen.members.map((m: { contactId: string }) => m.contactId)]), [null, true, [], ["con_1"]]);
  // forCompany answers a company the caller does not see with no roles; the method refuses it as not found (D4).
  w.as("users:narrow");
  assert.deepEqual(plain(await w.fn("dealCommittee.forCompany", { companyId: "acc_1" })), []);
  await assert.rejects(w.callScoped({ object: "account", id: "acc_1", method: "dealRoles" }), /Record not found/);
  w.as(OWNER);
  const roles = await w.callScoped({ object: "deal", id: DEAL, method: "roles" });
  assert.deepEqual(roles.value.members.map((m: { contactId: string; role: string }) => `${m.contactId}:${m.role}`), ["con_1:champion"]);
  w.as("users:nocompany");
  await assert.rejects(w.callScoped({ object: "account", id: "acc_1", method: "dealRoles" }), /companyId is hidden/);
});

test("related reads a company's and a person's related records as associations.related does, and a hidden record reads as missing", async () => {
  const w = world([{ id: "users:narrow", role: "rep", hides: ["con_1"] }, { id: "users:nocontacts", role: "role_nocontacts", capabilities: [], rules: [{ object: "contact", read: false }] }]);
  for (const member of [OWNER, "users:narrow", "users:nocontacts"]) {
    w.as(member);
    await sameAsWrapped(w, { object: "account", id: "acc_1", method: "related" }, "associations.related", { object: "account", id: "acc_1" });
    await sameAsWrapped(w, { object: "contact", id: "con_1", method: "related" }, "associations.related", { object: "contact", id: "con_1" });
  }
  w.as("users:narrow");
  await assert.rejects(w.callScoped({ object: "contact", id: "con_1", method: "related" }), /Record not found/);
});

test("duplicates, previewMerge and dismissDuplicates answer as the duplicates view does, to the same members", async () => {
  const w = world([
    ADMIN,
    { id: "users:narrow", role: "admin", hides: ["acc_2"] },
    { id: "users:cleaner", role: "role_cleaner", capabilities: ["cleanup.run"], rules: [{ object: "account", fields: [{ apiName: "industry", level: "readOnly" }] }] },
  ]);
  const pair = ["acc_1", "acc_2"];
  for (const member of [ADMIN.id, "users:narrow", "users:cleaner", OWNER]) {
    w.as(member);
    await sameAsWrapped(w, { object: "account", method: "duplicates" }, "duplicates.list", { object: "account" });
    // A member who sees both records gets the preview; previewMerge refuses one it does not see where the view leaves it out.
    if (member !== "users:narrow") await sameAsWrapped(w, { object: "account", ids: pair, method: "previewMerge" }, "recordMerges.preview", { object: "account", ids: pair });
  }
  w.as(ADMIN.id);
  assert.deepEqual((await w.callScoped({ object: "account", method: "duplicates" })).value.cards.map((c: { ids: string[] }) => c.ids), [pair]);
  w.as("users:narrow");
  await assert.rejects(w.callScoped({ object: "account", ids: pair, method: "previewMerge" }), /Record not found/);
  w.as("users:cleaner");
  await assert.rejects(w.callScoped({ object: "account", ids: pair, method: "previewMerge" }), /industry is hidden or read-only/);
  w.as(OWNER);
  await assert.rejects(w.callScoped({ object: "account", ids: pair, method: "dismissDuplicates" }), /cleanup|admins and managers|can't/i);
  await assert.rejects(w.fn("duplicates.dismiss", { object: "account", ids: pair }), /admins and managers/);
  w.as(ADMIN.id);
  assert.deepEqual(plain(await w.callScoped({ object: "account", ids: pair, method: "dismissDuplicates" })), { status: "applied" });
  assert.deepEqual((await w.callScoped({ object: "account", method: "duplicates" })).value.cards, []);
});

test("related companies go under one parent and back, by an admin or manager and among the companies they see", async () => {
  const w = world([ADMIN, { id: "users:narrow", role: "admin", hides: ["acc_3"] }]);
  const family = { ids: ["acc_1", "acc_2", "acc_3"], parent: { id: "acc_1" }, idempotencyKey: "k" };
  w.as(OWNER);
  await assert.rejects(w.fn("duplicates.group", family), /admins and managers/);
  w.as("users:narrow");
  await assert.rejects(w.fn("duplicates.group", family), /Company not found/);
  w.as(ADMIN.id);
  assert.deepEqual(plain(await w.fn("duplicates.group", { ...family, ids: ["acc_1", "acc_2"] })), { parentId: "acc_1", placed: [{ id: "acc_2", was: null }], added: false });
  // One that has a parent keeps it, and undoing takes out only those this press placed.
  assert.deepEqual(plain(await w.fn("duplicates.group", family)), { parentId: "acc_1", placed: [{ id: "acc_3", was: null }], added: false });
  await assert.rejects(w.fn("duplicates.group", family), /has a parent already/);
  await w.fn("duplicates.ungroup", { parentId: "acc_1", placed: [{ id: "acc_3", was: null }] });
  const parents = () => w.links().filter((l: string) => l.startsWith("account_parent"));
  assert.deepEqual(parents(), ["account_parent:acc_2>acc_1"]);
  // A parent in the archive is none, as on the company's page.
  await w.fn("duplicates.ungroup", { parentId: "acc_1", placed: [{ id: "acc_2", was: null }] });
  await w.fn("duplicates.group", { ...family, ids: ["acc_1", "acc_3"], parent: { id: "acc_3" } });
  await w.db.delete("fakeRecordAccounts:3");
  const { placed } = plain(await w.fn("duplicates.group", { ...family, ids: ["acc_1", "acc_2"], parent: { id: "acc_2" } }));
  assert.deepEqual([placed, parents()], [[{ id: "acc_1", was: "acc_3" }], ["account_parent:acc_1>acc_2"]]);
  // Undoing gives it the archived one back, should that come out of the archive; never a parent it did not have.
  await w.fn("duplicates.ungroup", { parentId: "acc_2", placed });
  assert.deepEqual(parents(), ["account_parent:acc_1>acc_3"]);
});

test("a method's target is the one its declaration names: an object method takes no id, a records method takes ids", async () => {
  const w = world([ADMIN]);
  w.as(ADMIN.id);
  await assert.rejects(w.callScoped({ object: "account", id: "acc_1", method: "duplicates" }), /runs on the object/);
  await assert.rejects(w.callScoped({ object: "account", method: "previewMerge" }), /runs on several records/);
  await assert.rejects(w.callScoped({ object: "account", ids: ["acc_1"], method: "related" }), /runs on one record/);
  await assert.rejects(w.call({ object: "deal", id: DEAL, method: "roles" }), /runs in an action/);
});

async function leadOf(w: ReturnType<typeof world>) {
  w.as(OWNER);
  return (await w.fn("objects.write", { object: "lead", values: { lastName: "Byron", company: "Analytical", ownerId: OWNER } })).streamId as string;
}
const note = (object: string, id: string, values: Record<string, unknown> = { body: "Met at the conference" }, kind = "note") => ({ object, id, method: "logActivity", args: { kind, values } });

test("logActivity on a lead saves the note about the lead, and holds to the same create permission, field locks and sight as logScoped", async () => {
  const w = world([
    { id: "users:quiet", role: "role_quiet", capabilities: [], rules: [{ object: "note", create: false }, { object: "task", fields: [{ apiName: "subject", level: "readOnly" }] }] },
    { id: "users:peer", role: "role_peer", capabilities: [], rules: [{ object: "lead", visibility: "own", unowned: false }] },
  ]);
  const lead = await leadOf(w);
  const answer = await w.callScoped(note("lead", lead));
  assert.equal(answer.status, "applied");
  assert.deepEqual(w.db.rows("associations").filter((e) => e.association === "activity_target" && e.fromId === answer.created.id).map((e) => e.toId), [lead]);
  const before = w.written();
  for (const [member, call, refusal] of [
    ["users:quiet", note("lead", lead), /cannot create note/],
    ["users:quiet", note("lead", lead, { subject: "Send the deck" }, "task"), /read-only/],
    ["users:peer", note("lead", lead), /Record not found/],
  ] as const) {
    w.as(member);
    await assert.rejects(w.callScoped(call), refusal, `${member} ${call.args.kind}`);
    await assert.rejects(w.fn("activityTargets.logScoped", { object: call.args.kind, values: call.args.values, targets: [{ object: "lead", id: lead }] }), Error, `logScoped as ${member}`);
  }
  assert.deepEqual(w.written(), before);
});

test("a role that can't set a call's owner or deal still owns the call it logs, with the deal on its timeline and not in the field", async () => {
  const w = world([{ id: "users:nolink", role: "role_nolink", capabilities: [], rules: [{ object: "call", fields: [{ apiName: "dealId", level: "readOnly" }, { apiName: "ownerId", level: "readOnly" }] }] }]);
  const log = async () => (await w.fn("activityTargets.logScoped", { object: "call", values: { outcome: "connected" }, targets: [{ object: "deal", id: DEAL }] })).streamId as string;
  const linksOf = async (id: string) => { const { values } = await w.fn("objects.get", { streamId: id }); return [values.ownerId, values.dealId ?? null]; };
  w.as(OWNER);
  assert.deepEqual(plain(await linksOf(await log())), [OWNER, DEAL]);
  w.as("users:nolink");
  const locked = await log();
  assert.deepEqual(plain(await linksOf(locked)), ["users:nolink", null]);
  assert.deepEqual(w.db.rows("associations").filter((e) => e.association === "activity_target" && e.fromId === locked).map((e) => e.toId), [DEAL]);
});

test("logActivity on a custom object's record needs edit on the object, as logScoped does, and describe says so", async () => {
  const w = world([{ id: "users:readonly", role: "role_readonly", capabilities: [], rules: [{ object: "custom_project", edit: false }] }]);
  const { apiName, ext } = newObject({ label: "Project", pluralLabel: "Projects", icon: "briefcase", titleLabel: "Name" }, []);
  await w.db.insert("objectDefs", { orgId: ORG, apiName, ...ext });
  w.as(OWNER);
  const record = (await w.fn("objects.write", { object: apiName, values: { "custom.name": "Relaunch" } })).streamId as string;
  const answer = await w.callScoped(note(apiName, record));
  assert.deepEqual([answer.status, answer.created.object], ["applied", "note"]);
  assert.deepEqual(plain((await w.describe(apiName)).methods.map((m: { name: string; allowed: boolean }) => [m.name, m.allowed])), [["logActivity", true], ["activities", true]]);
  w.as("users:readonly");
  assert.deepEqual(plain((await w.describe(apiName)).methods.map((m: { name: string; allowed: boolean }) => [m.name, m.allowed])), [["logActivity", false], ["activities", true]]);
  const before = w.written();
  await assert.rejects(w.callScoped(note(apiName, record)), /cannot edit custom_project/);
  await assert.rejects(w.fn("activityTargets.logScoped", { object: "note", values: { body: "Kickoff" }, targets: [{ object: apiName, id: record }] }), /unavailable for editing/);
  assert.deepEqual(w.written(), before);
  // A custom object the workspace never made has no methods to call.
  w.as(OWNER);
  await assert.rejects(w.callScoped(note("custom_missing", record)), /Record not found/);
});

test("the parity list counts a function covered only where a method reaches it on every object it acts on", () => {
  assert.deepEqual(methodCoverGaps(), []);
  const withoutLeads = Object.fromEntries(Object.entries(METHOD_COVERS).filter(([key]) => key !== "lead.logActivity" && key !== "custom.logActivity"));
  assert.deepEqual(methodCoverGaps(withoutLeads), ["activityTargets:logScoped on lead", "activityTargets:logScoped on custom"]);
});

/** Every top-level declaration in convex/ and src/ that names `pattern`, as `file#name`. */
function namers(pattern: RegExp): string[] {
  const out = new Set<string>();
  for (const dir of ["convex", "src"]) {
    for (const file of readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((f) => /\.tsx?$/.test(f) && !f.includes("_generated"))) {
      const text = readFileSync(join(dir, file), "utf8");
      const starts = [...text.matchAll(/^(?:export )?(?:const|async function|function) (\w+)/gm)];
      for (const hit of text.matchAll(new RegExp(pattern, "g"))) out.add(`${dir}/${file}#${starts.findLast((s) => s.index! <= hit.index!)?.[1] ?? "(top)"}`);
    }
  }
  return [...out].sort();
}

/**
 * I7: every way to run a method. A new one must be listed here, and must refuse what admitMethod and admitRecord
 * refuse. A method runs in callAs, or its action runs after the scoped call or job passes admission.
 */
const WAYS_IN = { call: "mutation", callScoped: "action" } as const;
/**
 * The surfaces that run a method through a way in: the MCP tool, the record API's method routes and a record page's
 * method button (pinned, or a row of its Actions & rules rail) all call objects.callScoped. Prospect research logs
 * its note on the account through callScoped too, as the member who clicked. A company or people list runs an API
 * source's method on its selected rows through callScoped with their ids (docs/api-sources.md).
 */
const SURFACES = ["convex/prospectResearch.ts#startResearch", "src/app/api/v1/_methods.ts#callMethod", "src/app/mcp/_canonCallTool.ts#canonCallTool", "src/components/records/list-operations.ts#refreshSelection", "src/components/records/method-action.tsx#MethodAction"];
const body = (name: string) => readFileSync("convex/objects.ts", "utf8").match(new RegExp(`(?:async function|export const) ${name}\\b[\\s\\S]*?\\n}\\)?;?\\n`))![0];

test("every way to run a method passes admitMethod and admitRecord", async () => {
  assert.match(body("admitCall"), /let refused = admitMethod\(caller, method\);\n.*\n  for \(const id of targetsOf\(call\)\) refused \?\?= admitRecord\(caller, method,[\s\S]*throw new ConvexError\(refused\)/);
  assert.deepEqual(namers(/(?<!function )\badmitCall\(/), ["convex/objects.ts#admitAction", "convex/objects.ts#admitAutomationJob", "convex/objects.ts#callAs"]);
  assert.deepEqual(namers(/\bMETHOD_HANDLERS\b/), ["convex/objects.ts#METHOD_HANDLERS", "convex/objects.ts#callAs"]);
  assert.match(body("admitAutomationJob"), /await admitCall\(/);
  assert.deepEqual(namers(/\bobjects\.admitAutomationJob\b/), ["convex/objects.ts#runAutomationJob"]);
  assert.deepEqual(namers(/(?<!function )\brunAutomationJob\(/), ["convex/automations.ts#execute"]);
  assert.match(body("runAutomationJob"), /await ctx\.runQuery\(internal\.objects\.admitAutomationJob[\s\S]*ACTION_RUNNERS\[/);
  assert.match(body("callAs"), /await admitCall\([\s\S]*METHOD_HANDLERS\[/);
  assert.deepEqual(namers(/\bACTION_RUNNERS\b/), ["convex/objects.ts#ACTION_RUNNERS", "convex/objects.ts#callScoped", "convex/objects.ts#inAction", "convex/objects.ts#runAutomationJob"]);
  assert.match(body("callScoped"), /await ctx\.runQuery\(internal\.objects\.admitAction[\s\S]*ACTION_RUNNERS\[/);
  assert.deepEqual(namers(/(?<!function )\bcallAs\(/), ["convex/objects.ts#call", "convex/objects.ts#callAdmitted", "convex/objects.ts#callAutomationMethod"]);
  assert.deepEqual(namers(/(?<!function )\bcallAutomationMethod\(/), ["convex/automations.ts#perform"]);
  assert.match(body("callAutomationMethod"), /checkAutomationMethod\([\s\S]*return callAs\(/);
  assert.deepEqual(namers(/\bobjects\.(?:callAdmitted|admitAction)\b/), ["convex/objects.ts#callScoped"]);
  // METHOD_COVERS names the generic dashboard action when a method uses it directly.
  assert.deepEqual(namers(/\bapi\.objects\.call(?:Scoped)?\b/), [...SURFACES, "src/app/mcp/_canonCallTool.ts#METHOD_COVERS"].sort());
  const w = world([
    { id: "users:viewer", role: "role_viewer", capabilities: [], rules: [...NO_DEAL_EDITS, { object: "contact", edit: false }] },
    { id: "users:rep", role: "rep", hides: ["con_1"] },
  ]);
  const remove = { object: "deal", id: DEAL, method: "removeRole", args: { contactId: "con_1" } };
  for (const way of Object.keys(WAYS_IN) as Array<keyof typeof WAYS_IN>) {
    for (const member of ["users:viewer", "users:rep"]) {
      w.as(member);
      for (const c of [remove, findEmail]) await assert.rejects(way === "call" ? w.call(c) : w.callScoped(c), Error, `${way} ${c.method} as ${member}`);
    }
  }
  assert.deepEqual(providerCalls, []);
  w.as(OWNER);
  await assert.rejects(w.call(setRole("champion")));
  await assert.rejects(w.call({ object: "deal", id: DEAL, method: "regenerateState" }), /objects\.callScoped/);
  await assert.rejects(w.call({ object: "deal", id: DEAL, method: "roles" }), /objects\.callScoped/);
  assert.deepEqual(providerCalls, []);
});

test("admitMethod agrees with module admission on capabilities and agent modes", async () => {
  const raw = readFileSync("modules/examples/work/module.json", "utf8");
  const scopes = loadConvex(["lib/modules/scope.ts"])["lib/modules/scope.ts"] as unknown as { personScope: (...args: unknown[]) => Promise<ModuleScope | null> };
  const org = "organizations:o";
  const members: Array<{ id: string; role: string; capabilities?: string[] }> = [...ROLES.map((role) => ({ id: `users:${role}`, role })), { id: "users:holder", role: "role_holder", capabilities: ["deals.write"] }, { id: "users:none", role: "role_none", capabilities: [] }];
  const db = memoryDb({
    organizations: [{ _id: org }],
    users: members.map((m) => ({ _id: m.id, orgId: org, role: m.role, name: m.id, isActive: true })),
    orgRoles: members.filter((m) => m.capabilities).map((m) => ({ _id: `orgRoles:${m.role}`, orgId: org, key: m.role, name: m.role, base: "rep", capabilities: m.capabilities })),
    modulePackages: [{ _id: "modulePackages:w", orgId: org, moduleId: "@canon/work", slug: "work", version: JSON.parse(raw).version, manifest: raw, manifestHash: "test", bundleHash: "test", bundleStorageId: "storage:work", status: "installed" }],
    recipeEnablements: [{ _id: "recipeEnablements:w", orgId: org, point: "module", recipeId: "@canon/work", contributionKey: "nav", enabled: true }],
  });
  for (const m of members) for (const agent of [null, "claude"]) for (const mode of ["allowed", "human"] as const) {
    const decl: MethodDecl = { label: "Act", description: "", target: "record", kind: "write", latency: "sync", access: { may: "read", row: "visible" }, capability: "deals.write", risk: "write", agent: mode, ...(mode === "human" ? { reason: "a person decides" } : {}), stability: "preview", since: "test" };
    const scope = (await scopes.personScope({ db, scheduler: { runAfter: async () => null } }, org, m.id, "work", undefined, agent))!;
    const core = admitMethod({ access: accessOf({ userId: m.id, role: m.role }), member: m, agent }, { object: "deal", of: "deal", name: "act", key: "deal.setRole", decl });
    assert.equal(core === null, scope.admission({ roles: ROLES, capability: "deals.write", agent: mode, label: "Act", ...(decl.reason ? { reason: decl.reason } : {}) }) === null, `${m.id} ${agent} ${mode}`);
  }
});

test("buyers are searched at the companies picked, but not at one on the do-not-contact list, and only by a role that can add them", async () => {
  const w = world([
    { id: "users:admin", role: "admin" },
    { id: "users:own", role: "manager", rules: [{ object: "contact", visibility: "own" }] },
    { id: "users:hides", role: "admin", hides: ["acc_3"] },
    { id: "users:rep", role: "rep" },
  ]);
  w.as("users:admin");
  await w.fn("suppressions.add", { kind: "domain", value: "babbage.example", source: "manual" });
  const ids = ["acc_1", "acc_3"];
  const check = await w.callScoped({ object: "account", ids, method: "findBuyersCheck" });
  assert.deepEqual(plain(check.value), { gone: 0, accounts: [
    { id: "acc_1", name: "Atlas", domain: "atlas.example", people: 2, customer: false, skip: null },
    { id: "acc_3", name: "Babbage Engines", domain: "babbage.example", people: 1, customer: false, skip: "do_not_contact" },
  ] });
  assert.deepEqual(w.db.rows("stagedRuns"), []);
  assert.equal((await w.callScoped({ object: "account", ids, method: "findBuyers", args: { levels: ["vp"], icpId: "x" } })).status, "invalid");
  const started = await w.callScoped({ object: "account", ids, method: "findBuyers", args: { levels: ["vp"], departments: ["Sales"] } });
  assert.equal(started.status, "applied");
  assert.equal(started.value.searched, 1);
  const [run] = w.db.rows("stagedRuns");
  assert.deepEqual(plain(run!.companies), [{ id: "acc_1", domain: "atlas.example", name: "Atlas" }]);

  for (const [id, why] of [["users:own", /sees only some records/], ["users:hides", /Record not found/]] as const) {
    w.as(id);
    for (const method of ["findBuyersCheck", "findBuyers"]) await assert.rejects(w.callScoped({ object: "account", ids, method }), why);
  }
  w.as("users:own");
  await assert.rejects(w.fn("addRecords.chosenAccounts", { accountIds: ids }), /sees only some records/);
  w.as("users:rep");
  await assert.rejects(w.fn("addRecords.chosenAccounts", { accountIds: ids }), /Only admins and managers/);
  assert.equal(w.db.rows("stagedRuns").length, 1);
});
