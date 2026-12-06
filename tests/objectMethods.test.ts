import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { accessOf } from "../convex/lib/access.ts";
import { admitMethod, type MethodDecl } from "../convex/lib/objects/methods.ts";
import type { ModuleScope } from "../convex/lib/modules/scope.ts";
import { ROLES } from "../modules/kernel/manifest.ts";
import { loadConvex, memoryDb } from "./convexHandlers.ts";
import { DEAL, ORG, OWNER, providerCalls, stubs, world } from "./objectMethodsWorld.ts";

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
  assert.notEqual(admitMethod({ access, member: await w.methodMember(access), agent: null }, { object: "deal", name: "read", key: "deal.setRole", decl }), null);
});

test("describe lists each object's methods, allowed by the caller's role", async () => {
  const w = world([{ id: "users:admin", role: "admin" }, { id: "users:viewer", role: "role_viewer", capabilities: [], rules: NO_DEAL_EDITS }]);
  const allowed = async (object: string) => Object.fromEntries((await w.describe(object)).methods.map((m: { name: string; allowed: boolean }) => [m.name, m.allowed]));
  w.as("users:admin");
  assert.deepEqual(await allowed("deal"), { setRole: true, removeRole: true, logActivity: true, regenerateState: true });
  assert.deepEqual(await allowed("contact"), { logActivity: true, findEmail: true, findPhone: true });
  w.as("users:viewer");
  assert.deepEqual(await allowed("deal"), { setRole: false, removeRole: false, logActivity: true, regenerateState: false });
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
  assert.deepEqual(plain(await w.callScoped(findEmail)), { status: "done", id: "con_1", value: { status: "found", email: "ada@atlas.example", paid: true, emailStatus: "valid" } });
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
 * refuse. A sync method runs in callAs; a job method's action runs from callScoped only after admitJob.
 */
const WAYS_IN = { call: "mutation", callScoped: "action" } as const;
/** The surfaces that run a method through a way in: the MCP tool and the record API's method routes call objects.callScoped. */
const SURFACES = ["src/app/api/v1/_methods.ts#callMethod", "src/app/mcp/_canonCallTool.ts#canonCallTool"];
const body = (name: string) => readFileSync("convex/objects.ts", "utf8").match(new RegExp(`(?:async function|export const) ${name}\\b[\\s\\S]*?\\n}\\)?;?\\n`))![0];

test("every way to run a method passes admitMethod and admitRecord", async () => {
  assert.match(body("admitCall"), /admitMethod\(caller, method\) \?\? admitRecord\(caller, method,[\s\S]*throw new ConvexError\(refused\)/);
  assert.deepEqual(namers(/(?<!function )\badmitCall\(/), ["convex/objects.ts#admitJob", "convex/objects.ts#callAs"]);
  assert.deepEqual(namers(/\bMETHOD_HANDLERS\b/), ["convex/objects.ts#METHOD_HANDLERS", "convex/objects.ts#callAs"]);
  assert.match(body("callAs"), /await admitCall\([\s\S]*METHOD_HANDLERS\[/);
  assert.deepEqual(namers(/\bJOB_RUNNERS\b/), ["convex/objects.ts#JOB_RUNNERS", "convex/objects.ts#callScoped"]);
  assert.match(body("callScoped"), /await ctx\.runQuery\(internal\.objects\.admitJob[\s\S]*JOB_RUNNERS\[/);
  assert.deepEqual(namers(/(?<!function )\bcallAs\(/), ["convex/objects.ts#call", "convex/objects.ts#callAdmitted"]);
  assert.deepEqual(namers(/\bobjects\.(?:callAdmitted|admitJob)\b/), ["convex/objects.ts#callScoped"]);
  assert.deepEqual(namers(/\bapi\.objects\.call(?:Scoped)?\b/), SURFACES);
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
    const core = admitMethod({ access: accessOf({ userId: m.id, role: m.role }), member: m, agent }, { object: "deal", name: "act", key: "deal.setRole", decl });
    assert.equal(core === null, scope.admission({ roles: ROLES, capability: "deals.write", agent: mode, label: "Act", ...(decl.reason ? { reason: decl.reason } : {}) }) === null, `${m.id} ${agent} ${mode}`);
  }
});
