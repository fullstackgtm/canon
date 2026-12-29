/**
 * The record API answers as its OpenAPI document says. Every operation runs
 * through its real Next route handler, whose Convex calls reach the real
 * handlers in process (tests/convexHandlers.ts) over a fake HTTP transport.
 * Each request sent and each answer is checked against the live document of
 * the fixture workspace, and standard-object exchanges also against the
 * shipped docs/openapi.json. Validation is strict: an answer with a property
 * the document does not declare fails.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { ConvexError, convexToJson, jsonToConvex, type Value } from "convex/values";
import { loadConvex, memoryDb } from "./convexHandlers.ts";
import { type ApprovalMode } from "../convex/lib/mcpApproval.ts";
import type { OrgObjectExtension } from "../convex/lib/objects/registry.ts";
import { OPERATIONS } from "../src/app/api/v1/_contract.ts";

const ORG = "organizations:org";
const ADMIN = { _id: "users:ada", orgId: ORG, role: "admin", name: "Ada", isActive: true, clerkUserId: "user_ada" };
const REP = { ...ADMIN, _id: "users:avery", role: "rep", name: "Avery", clerkUserId: "user_avery" };
/** An admin of another workspace, and a member of this one turned off on the Team page. */
const OUTSIDER = { ...ADMIN, _id: "users:olga", orgId: "organizations:other", name: "Olga", clerkUserId: "user_olga" };
const GONE = { ...ADMIN, _id: "users:gus", role: "rep", name: "Gus", isActive: false, clerkUserId: "user_gus" };
const PROJECT: OrgObjectExtension & { apiName: string } = {
  apiName: "custom_project", registryVersion: 1,
  object: { label: "Project", pluralLabel: "Projects", icon: "folder", titleField: "custom.name" },
  customFields: [
    { fieldId: "custom.name", apiName: "custom.name", label: "Name", type: "text", required: true },
    { fieldId: "custom.budget", apiName: "custom.budget", label: "Budget", type: "currency" },
    { fieldId: "custom.phase", apiName: "custom.phase", label: "Phase", type: "picklist", options: [{ value: "plan", label: "Plan", active: true }, { value: "build", label: "Build", active: true }] },
  ] as never,
};

let user = ADMIN;
const FILES = ["mcpApprovals.ts", "ledgerFeed.ts", "objects.ts", "automations.ts", "records.ts", "deals.ts", "customObjects.ts", "permissions.ts", "canon.ts", "activityTargets.ts", "observations.ts", "apiIdempotency.ts", "onboarding.ts", "leadConversion.ts", "callSuggestions.ts", "companyPeople.ts", "associations.ts", "recordMerges.ts", "dealTwins.ts", "moduleActivities.ts", "dealLineItems.ts", "marketActions.ts", "offerings.ts", "recordChanges.ts", "addRecords.ts", "addPerson.ts"];
const websitePriceQuote = "USD 49 per month";
let websitePlanConnected = false;
const M = loadConvex(FILES, {
  "lib.ts": (real) => ({ ...real, agentClientOf: async () => "canon-cli:fixture", getCurrentUser: async () => user, requireUser: async () => user, currentMemberInOrg: async (_ctx: unknown, orgId: string) => (user.orgId === orgId ? user : null) }),
  "lib/llmResolver.ts": (real) => ({ ...real, resolveLlm: async () => websitePlanConnected ? { provider: "chatgpt", model: "fixture" } : null }),
  "../engine/src/publicHttp.ts": (real) => ({
    ...real,
    publicHttpGet: async (url: string) => {
      const html = { "https://atlas.example/": '<a href="/plans">Plans</a>', "https://atlas.example/plans": `<p>${websitePriceQuote}</p>` }[url];
      assert.ok(html, `Unexpected capture: ${url}`);
      return { finalUrl: url, status: 200, body: new TextEncoder().encode(html) };
    },
  }),
  "../engine/src/llm.ts": (real) => ({
    ...real,
    forcedToolCall: async (_prompt: string, tool: string) => tool === "discover_competitors"
      ? { competitors: [{ name: "Atlas plans", url: "https://plans.atlas.example" }, { name: "Rival A", url: "https://rival.example/" }] }
      : { startingPrice: { value: 4900, page: 1, quote: websitePriceQuote }, pricingNotes: { value: "Discounts", page: 1, quote: "Discounts offered" } },
  }),
});

// ---- the workspace ----

const db = memoryDb({
  mcpApprovalPolicy: [{ _id: "policy", orgId: ORG, mode: "automatic", overrides: {} }],
  organizations: [{ _id: ORG, name: "Acme", defaultCurrency: "USD" }],
  users: [ADMIN, REP, OUTSIDER, GONE],
  objectDefs: [{ _id: "objectDefs:project", orgId: ORG, ...PROJECT, updatedAt: 1 }],
  rolePermissions: [{ _id: "rolePermissions:rep", orgId: ORG, role: "rep", rules: [{ object: "custom_project", fields: [{ apiName: "custom.budget", level: "hidden" }] }] }],
});
// ---- Convex over a fake HTTP transport ----

const CONVEX_URL = "http://convex.test";
/** Canned answers, also to the calls a handler makes; a function answers from the call's arguments. */
const STUBS: Record<string, unknown> = {
  "mcpApprovals:restMode": "automatic",
  // A find-people run is never started here: it would call providers. A test inserts the run this names.
  "companyPeople:start": "companyPeopleRuns:none",
  "users:me": null,
  "staging:knownCompanies": {},
  "prospectResearch:context": { canResearch: false, gates: [], names: {}, labels: {} },
  "duplicates:list": [{ ids: ["acc_a", "acc_b"] }],
  "duplicates:dismiss": null,
  "recordMerges:preview": { fields: [], records: [], picks: {} },
  "recordMerges:merge": { mergeId: "merge_1", survivorId: "acc_a" },
  "recordMerges:prepareUndo": { object: "account", survivorId: "acc_a" },
  "recordMerges:undo": { kept: ["acc_b"] },
  "associations:related": { people: [], companies: [], parent: null },
  "associations:link": { ok: true }, "associations:unlink": { ok: true }, "associations:makePrimary": { ok: true }, "associations:setParent": { ok: true },
  "dealCommittee:forDeal": [], "dealCommittee:setRole": { ok: true }, "dealCommittee:removeFromDeal": { ok: true },
  "activityTargets:forRecord": { activities: [], projectedThrough: {} },
  "salesforceImport:spotCheck": [],
  "moduleObjects:describe": { methods: [["create", "object"], ["update", "record"]].map(([op, target]) => ({ name: `op:visits.${op}`, label: op, target, allowed: true })) },
};

type Kind = "query" | "mutation" | "action";
/** Convex runs mutations serializably; here one at a time, so concurrent requests interleave only as they would there. */
let mutations = Promise.resolve();
function serially<T>(run: () => Promise<T>): Promise<T> {
  const result = mutations.then(run);
  mutations = result.then(() => undefined, () => undefined);
  return result;
}
const stubbed = (path: string, args: unknown) => (typeof STUBS[path] === "function" ? (STUBS[path] as (a: unknown) => unknown)(args) : STUBS[path]);
const runner = (kind: Kind) => async (path: string, args: unknown): Promise<unknown> => {
  if (path in STUBS) return stubbed(path, args);
  const [file, name] = path.split(":");
  const fn = M[`${file}.ts`]?.[name!];
  if (!fn) throw new Error(`no in-process handler for ${path}`);
  const via = (as: Kind) => (ref: unknown, a: unknown) => {
    const parts = String(ref).split(".");
    const call = () => runner(as)(`${parts.slice(1, -1).join("/")}:${parts.at(-1)}`, a);
    return as === "mutation" && kind === "action" ? serially(call) : call();
  };
  const ctx = { db, auth: { getUserIdentity: async () => null }, scheduler: { runAfter: async () => null }, runQuery: via("query"), runMutation: via("mutation"), runAction: via("action"), kind };
  return fn.handler(ctx, args);
};

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  const kind = url.match(/\/api\/(query|mutation|action)$/)?.[1] as "query" | "mutation" | "action" | undefined;
  if (!url.startsWith(CONVEX_URL) || !kind) throw new Error(`unexpected fetch ${url}`);
  const { path, args } = JSON.parse(String(init?.body));
  try {
    const run = () => runner(kind)(path, jsonToConvex(args[0]));
    const value = path === "users:me" ? user : path in STUBS ? stubbed(path, jsonToConvex(args[0])) : await (kind === "mutation" ? serially(run) : run());
    return Response.json({ status: "success", value: convexToJson(JSON.parse(JSON.stringify(value ?? null)) as Value), logLines: [] });
  } catch (error) {
    // By name: the handlers' ConvexError is another copy of the class than this file's.
    const convexError = error instanceof ConvexError || (error as Error)?.name === "ConvexError" ? (error as ConvexError<Value>) : null;
    const data = convexError ? { errorData: convexToJson(convexError.data) } : {};
    return Response.json({ status: "error", errorMessage: convexError ? convexError.message : `[Request ID: test] Server Error\nUncaught ${String(error)}`, ...data, logLines: [] }, { status: 560 });
  }
}) as typeof fetch;
process.env.NEXT_PUBLIC_CONVEX_URL = CONVEX_URL;
// The sweep sends more requests than one minute's budget allows; the rate limit test sets its own.
for (const name of ["CANON_API_TOKEN_READS_PER_MINUTE", "CANON_API_TOKEN_WRITES_PER_MINUTE", "CANON_API_WORKSPACE_READS_PER_MINUTE", "CANON_API_WORKSPACE_WRITES_PER_MINUTE"]) process.env[name] = "0";

// ---- a strict JSON Schema check, for the keywords the document uses ----

type Schema = Record<string, unknown>;
type Doc = Schema & { paths: Record<string, Record<string, Schema>>; components: Record<string, Record<string, Schema>> };
const KNOWN = new Set(["type", "properties", "required", "additionalProperties", "items", "enum", "const", "anyOf", "oneOf", "format", "pattern", "minimum", "maximum", "minItems", "maxItems", "minLength", "maxLength", "uniqueItems", "$ref", "description", "title", "readOnly"]);
const typeOf = (x: unknown) => (x === null ? "null" : Array.isArray(x) ? "array" : Number.isInteger(x) ? "integer" : typeof x);

function problems(doc: Doc, schema: Schema, value: unknown, at = "$"): string[] {
  if (typeof schema.$ref === "string") return problems(doc, resolve(doc, schema.$ref), value, at);
  for (const k of Object.keys(schema)) if (!KNOWN.has(k) && !k.startsWith("x-")) throw new Error(`the check does not know the keyword ${k} (${at})`);
  if (schema.anyOf || schema.oneOf) {
    const branches = (schema.anyOf ?? schema.oneOf) as Schema[];
    const ok = branches.filter((b) => !problems(doc, b, value, at).length).length;
    if (schema.oneOf ? ok !== 1 : ok === 0) return [`${at}: matches ${ok} of its ${branches.length} shapes`];
  }
  const out: string[] = [];
  const t = typeOf(value);
  const types = schema.type === undefined ? null : ([schema.type].flat() as string[]);
  if (types && !types.includes(t) && !(t === "integer" && types.includes("number"))) return [`${at}: is ${t}, not ${types.join("|")}`];
  if ("const" in schema && value !== schema.const) out.push(`${at}: is not ${JSON.stringify(schema.const)}`);
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) out.push(`${at}: ${JSON.stringify(value)} is not one of ${JSON.stringify(schema.enum)}`);
  if (typeof value === "string") {
    if (typeof schema.pattern === "string" && !new RegExp(schema.pattern).test(value)) out.push(`${at}: does not match ${schema.pattern}`);
    if (typeof schema.minLength === "number" && value.length < schema.minLength) out.push(`${at}: too short`);
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) out.push(`${at}: too long`);
    if (schema.format === "date" && !/^\d{4}-\d{2}-\d{2}$/.test(value)) out.push(`${at}: not a date`);
    if (schema.format === "date-time" && Number.isNaN(Date.parse(value))) out.push(`${at}: not a date-time`);
  }
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) out.push(`${at}: below ${schema.minimum}`);
    if (typeof schema.maximum === "number" && value > schema.maximum) out.push(`${at}: above ${schema.maximum}`);
  }
  if (Array.isArray(value)) {
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) out.push(`${at}: more than ${schema.maxItems} items`);
    if (typeof schema.minItems === "number" && value.length < schema.minItems) out.push(`${at}: fewer than ${schema.minItems} items`);
    if (schema.items) value.forEach((v, i) => out.push(...problems(doc, schema.items as Schema, v, `${at}[${i}]`)));
  }
  if (t === "object" && (schema.properties || schema.additionalProperties !== undefined)) {
    const obj = value as Record<string, unknown>;
    const props = (schema.properties ?? {}) as Record<string, Schema>;
    for (const name of (schema.required ?? []) as string[]) if (!(name in obj)) out.push(`${at}: lacks required ${name}`);
    for (const [name, v] of Object.entries(obj)) {
      if (props[name]) out.push(...problems(doc, props[name]!, v, `${at}.${name}`));
      else if (typeof schema.additionalProperties === "object") out.push(...problems(doc, schema.additionalProperties as Schema, v, `${at}.${name}`));
      // Strict: a property the document does not name fails, whether or not it says additionalProperties.
      else if (schema.additionalProperties !== true) out.push(`${at}: has undeclared ${name}`);
    }
  }
  return out;
}

function resolve(doc: Doc, pointer: string): Schema {
  return pointer.slice(2).split("/").reduce<unknown>((node, key) => (node as Record<string, unknown>)[key], doc) as Schema;
}

// ---- exchanges ----

const routeFiles = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
  const path = join(dir, name);
  return statSync(path).isDirectory() ? routeFiles(path) : name === "route.ts" ? [path] : [];
});
const V1 = join(import.meta.dirname, "../src/app/api/v1");
/** Each route folder and the methods its file exports a handler for (the rest are its 405 fallbacks). */
const routes = new Map(routeFiles(V1).map((file) => [file.slice(V1.length + 1, -"/route.ts".length), {
  file, methods: [...readFileSync(file, "utf8").matchAll(/^export (?:const|async function) (GET|POST|PATCH|PUT|DELETE)\b/gm)].map((m) => m[1]!),
}]));

const covered = new Set<string>();

/** The route folder and params a concrete path names, most specific first ("records/[object]/groups" before "records/[object]/[id]"). */
function routeFor(path: string): { route: string; params: Record<string, string> } {
  const segs = path.split("/").filter(Boolean);
  const candidates = [...routes.keys()].filter((r) => !r.startsWith("[...")).map((r) => r.split("/")).filter((r) => r.length === segs.length)
    .filter((r) => r.every((s, i) => s.startsWith("[") || s === segs[i])).sort((a, b) => a.filter((s) => s.startsWith("[")).length - b.filter((s) => s.startsWith("[")).length);
  const route = candidates[0];
  if (!route) throw new Error(`no route for ${path}`);
  return { route: route.join("/"), params: Object.fromEntries(route.flatMap((s, i) => (s.startsWith("[") ? [[s.slice(1, -1), segs[i]!]] : []))) };
}

/** The document's operation for a concrete path: a per-object path is in the document as itself, the rest as their template. */
function operationIn(doc: Doc, method: string, path: string): { template: string; op: Schema } | null {
  const params = (t: string) => (t.match(/\{/g) ?? []).length;
  for (const [template, ops] of Object.entries(doc.paths).sort(([a], [b]) => params(a) - params(b))) {
    const re = new RegExp(`^${template.replace(/\{[^}]+\}/g, "[^/]+")}$`);
    if (re.test(path) && ops[method]) return { template, op: ops[method]! };
  }
  return null;
}

/** `invalid`: a request the document does not allow, sent to see the error it gets; only its answer is checked. */
type Exchange = { query?: Array<[string, string]>; body?: unknown; invalid?: true; bearer?: string; idempotencyKey?: string };

async function call(docs: Doc[], method: string, path: string, { query = [], body, invalid, bearer, idempotencyKey }: Exchange = {}) {
  for (const doc of invalid ? [] : docs) {
    const found = operationIn(doc, method, path);
    assert.ok(found, `${method.toUpperCase()} ${path} is not in the document`);
    const declared = ((found.op.parameters ?? []) as Schema[]).map((p) => (p.$ref ? resolve(doc, p.$ref as string) : p)).filter((p) => p.in === "query");
    for (const [name, value] of query) {
      const p = declared.find((d) => d.name === name);
      assert.ok(p, `${path}: ${name} is not a declared parameter`);
      const schema = p.schema as Schema;
      assert.deepEqual(problems(doc, schema.type === "array" ? (schema.items as Schema) : schema, value), [], `${path}?${name}`);
    }
    if (body !== undefined) {
      const schema = ((found.op.requestBody as Schema).content as Record<string, Schema>)["application/json"]!.schema as Schema;
      assert.deepEqual(problems(doc, schema, body), [], `request ${method} ${path}`);
    }
  }
  const { route, params } = routeFor(path);
  const handler = (await import(routes.get(route)!.file))[method.toUpperCase()] as (r: Request, c: { params: Promise<unknown> }) => Promise<Response>;
  const url = `http://canon.test/api/v1${path}${query.length ? `?${new URLSearchParams(query)}` : ""}`;
  if (idempotencyKey) for (const doc of docs) assert.ok(((operationIn(doc, method, path)!.op.parameters ?? []) as Schema[]).some((p) => p.in === "header" && p.name === "Idempotency-Key"), `${method} ${path} takes no Idempotency-Key`);
  const headers = { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}) };
  const response = await handler(new Request(url, { method: method.toUpperCase(), headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }), { params: Promise.resolve(params) });
  const json = await response.json();
  for (const doc of docs) {
    const { template, op } = operationIn(doc, method, path)!;
    const declared = (op.responses as Record<string, Schema>)[String(response.status)];
    assert.ok(declared, `${method.toUpperCase()} ${path} answered ${response.status}, which the document does not list: ${JSON.stringify(json).slice(0, 300)}`);
    const resolved = declared.$ref ? resolve(doc, declared.$ref as string) : declared;
    const schema = ((resolved.content as Record<string, Schema>)["application/json"]!).schema as Schema;
    assert.deepEqual(problems(doc, schema, json), [], `answer of ${method.toUpperCase()} ${path} (${response.status})`);
    if (doc === docs[0]) covered.add(`${method} ${template} ${response.status < 300 ? "ok" : "error"}`);
  }
  return { status: response.status, body: json, headers: response.headers };
}

const staticDoc = JSON.parse(readFileSync(join(import.meta.dirname, "../docs/openapi.json"), "utf8")) as Doc;

test("every route method is an operation in the contract, and every operation a route method", () => {
  const real = [...routes].filter(([r]) => !r.startsWith("[...")).flatMap(([route, { methods }]) => methods.map((m) => `${m.toLowerCase()} ${route}`));
  assert.deepEqual(real.sort(), OPERATIONS.map((o) => `${o.method} ${o.route}`).sort());
});

test("every described operation answers as the document says, through the real routes", async () => {
  const live = (await call([staticDoc], "get", "/openapi.json")).body as Doc;
  assert.deepEqual(Object.keys(live.paths).filter((p) => p.includes("custom_project")).sort(), ["/records/custom_project", "/records/custom_project/groups", "/records/custom_project/{id}", "/records/custom_project/{id}/methods/{method}", "/records/custom_project/{id}/restore"]);
  const both = [live, staticDoc];
  await call(both, "get", "/tools");
  await call(both, "get", "/tools/canon_approvals");
  await call(both, "post", "/tools/canon_approvals", { body: { action: "list", args: {} } });
  const objects = (await call(both, "get", "/objects")).body as { data: Array<{ object: string; fields: Array<{ apiName: string }>; methods: Array<{ name: string; allowed: boolean }> }> };
  assert.ok(objects.data.find((o) => o.object === "custom_project")!.fields.some((f) => f.apiName === "custom.budget"));
  assert.deepEqual(objects.data.find((o) => o.object === "deal")!.methods.map((m) => [m.name, m.allowed]), [["setRole", true], ["removeRole", true], ["logActivity", true], ["regenerateState", true], ["roles", true], ["replaceLineItems", true], ["applyLineItemsAmount", true], ["activities", true], ["duplicates", true], ["dismissDuplicates", true], ["merge", true], ["undoMerge", true]]);

  // A ledger object, every verb.
  const lead = await call(both, "post", "/records/lead", { body: { values: { lastName: "Rivera", company: "Acme", status: "new" } } });
  assert.equal(lead.status, 201);
  const leadId = (lead.body as { id: string }).id;
  await call(both, "get", "/records/lead", { query: [["filter", "company:contains:acme"], ["sort", "updatedAt:desc"], ["limit", "10"]] });
  await call(both, "get", `/records/lead/${leadId}`);
  assert.equal((await call(both, "post", `/records/lead/${leadId}/methods/logActivity`, { body: { args: { kind: "note", values: { body: "Asked for a demo" } } } })).status, 201);
  const updated = await call(both, "patch", `/records/lead/${leadId}`, { body: { values: { company: "Acme Inc" }, expectedVersion: (lead.body as { version: number }).version } });
  assert.equal(updated.status, 200);
  const proposed = await call(both, "patch", `/records/lead/${leadId}`, { body: { values: { title: "CTO" }, source: "agent_run", evidence: "https://acme.example/team", confidence: 0.8 } });
  assert.equal(proposed.status, 202);
  assert.equal((await call(both, "patch", `/records/lead/${leadId}`, { body: { values: { company: "X" }, expectedVersion: 0 } })).status, 409);
  assert.equal((await call(both, "post", "/records/lead", { body: { values: { company: "No name" } }, invalid: true })).status, 422);
  assert.equal((await call(both, "get", "/records/lead", { query: [["sort", "company:sideways"]], invalid: true })).status, 400);
  const refused = await call(both, "post", "/tools/canon_research", { body: { action: "start", args: {} } });
  assert.deepEqual([refused.status, refused.body], [422, { error: { code: "tool_refused", message: "Enter a company domain." } }]);
  const staleTool = await call(both, "post", "/tools/canon_update_record", { body: { object: "lead", id: leadId, values: { company: "X" }, expectedVersion: 0 } });
  assert.equal(staleTool.status, 422);
  const toolRefusal = (staleTool.body as { error: { code: string; value: { status: string } } }).error;
  assert.deepEqual([toolRefusal.code, toolRefusal.value.status], ["tool_refused", "conflict"]);
  await call(both, "get", "/records/lead/groups", { query: [["field", "status"]] });
  const archived = await call(both, "delete", `/records/lead/${leadId}`);
  await call(both, "get", "/records/lead", { query: [["deleted", "true"]] });
  const restore = `/records/lead/${leadId}/restore`;
  const { version } = archived.body as { version: number };
  await db.patch("policy", { overrides: { "canon_records.archive": "agent", "canon_module.op": "agent" } });
  try {
    const before = db.rows("pendingActions").length;
    assert.equal((await call(both, "post", restore, { query: [["expectedVersion", "0"]] })).status, 409);
    assert.equal((await call(both, "post", "/records/lead/missing/restore")).status, 404);
    const op = { object: "module.visit-log.visits", method: "op:visits.update", id: "visit", args: { data: {} } };
    for (const [status, never] of [[422, {}], [422, { id: undefined }], [422, { method: "op:visits.create" }], [404, { method: "op:visits.nosuch" }]] as const) {
      assert.equal((await call(both, "post", "/tools/canon_call", { body: { ...op, ...never } })).status, status, JSON.stringify(never));
    }
    assert.equal(db.rows("pendingActions").length, before);
    // Held as /mcp holds them: the handler ignores a reason on an op, and restoring many records is restoring one.
    for (const [tool, body] of [["canon_call", { ...op, expectedVersion: 1, reason: "typo" }], ["canon_records", { action: "restore", args: { object: "lead", streamIds: [leadId] } }]] as const) {
      assert.equal((await call(both, "post", `/tools/${tool}`, { body })).status, 202, tool);
    }
    const held = await call(both, "post", restore, { query: [["expectedVersion", String(version)]] });
    assert.equal(held.status, 202);
    assert.equal((await call(both, "get", `/records/lead/${leadId}`)).body.data.status, "deleted");
    const { pendingActionId } = held.body as { pendingActionId: string };
    const stored = await db.get(pendingActionId);
    assert.equal(stored?.tool, "canon_delete_record");
    assert.deepEqual(stored?.args, { object: "lead", streamId: leadId, restore: true, expectedVersion: version });
    const confirm = { action: "confirm", args: { id: pendingActionId } };
    const ran = await call(both, "post", "/tools/canon_approvals", { body: confirm });
    assert.equal(ran.status, 200, JSON.stringify(ran.body));
    assert.deepEqual([ran.body.status, ran.body.value.status], ["ran", "applied"]);
  } finally {
    await db.patch("policy", { overrides: {} });
  }
  assert.equal((await call(both, "get", "/records/lead/kNotARecord")).status, 404);

  // What changed: the lead's own events, and no more once they are read.
  const changes = (await call(both, "get", "/changes", { query: [["from", "start"], ["objects", "lead"], ["limit", "200"]] })).body as { data: Array<{ id: string; event: string }>; cursor: string; hasMore: boolean };
  assert.deepEqual(changes.data.filter((c) => c.id === leadId).map((c) => c.event), ["record.created", "record.updated", "record.deleted", "record.restored"]);
  assert.deepEqual((await call(both, "get", "/changes", { query: [["cursor", changes.cursor]] })).body, { data: [], cursor: changes.cursor, hasMore: false });
  assert.equal((await call(both, "get", "/changes", { query: [["cursor", "nonsense"]] })).status, 400);

  // The workspace's own object, in the live document only.
  const project = await call([live], "post", "/records/custom_project", { body: { values: { "custom.name": "Rollout", "custom.budget": 120000, "custom.phase": "plan" } } });
  const projectId = (project.body as { id: string }).id;
  await call([live], "patch", `/records/custom_project/${projectId}`, { body: { values: { "custom.phase": "build" } } });
  await call([live], "get", `/records/custom_project/${projectId}`);
  await call([live], "get", "/records/custom_project");
  await call([live], "get", "/records/custom_project/groups", { query: [["field", "custom.phase"]] });
  // A custom object's records take logActivity, as leads, companies, people and deals do.
  assert.equal((await call([live], "post", `/records/custom_project/${projectId}/methods/logActivity`, { body: { args: { kind: "note", values: { body: "Kickoff" } } } })).status, 201);
  await call([live], "delete", `/records/custom_project/${projectId}`);
  await call([live], "post", `/records/custom_project/${projectId}/restore`);
  assert.equal((await call([live], "patch", `/records/custom_project/${projectId}`, { body: { values: { "custom.phase": "ship" } }, invalid: true })).status, 422);

  // Companies and people, from the register.
  const company = await call(both, "post", "/records/account", { body: { values: { domain: "a.example", name: "A" } } });
  assert.equal(company.status, 201);
  const acc = (company.body as { id: string }).id;
  await call(both, "get", "/records/account", { query: [["limit", "5"]] });
  await call(both, "get", `/records/account/${acc}`);
  await call(both, "patch", `/records/account/${acc}`, { body: { values: { industry: "software" } } });
  assert.equal((await call(both, "patch", `/records/account/${acc}`, { body: { values: { domain: "c.example" } }, invalid: true })).status, 422);
  await call(both, "get", "/records/contact");
  await call(both, "get", "/records/account/groups", { query: [["field", "industry"]] });
  await call(both, "delete", `/records/account/${acc}`);
  await call(both, "post", `/records/account/${acc}/restore`);

  // Deals: created through deals.create.
  const deal = await call(both, "post", "/records/deal", { body: { values: { name: "Acme expansion", closeDate: "2026-12-31", stage: "prospecting", amount: 500000 } } });
  const dealId = (deal.body as { id: string }).id;
  await call(both, "get", `/records/deal/${dealId}`);

  // Relationship routes: their `data` is not described yet, so the Convex functions behind them answer canned values.
  await call(both, "get", "/records/account/duplicates");
  await call(both, "post", "/records/account/duplicates/dismiss", { body: { ids: [acc, "acc_b"] } });
  await call(both, "post", "/records/account/merge/preview", { body: { ids: [acc, "acc_b"] } });
  await call(both, "post", "/records/account/merge", { body: { survivorId: acc, loserIds: ["acc_b"], picks: { industry: "acc_b" } } });
  assert.equal((await call(both, "post", "/records/account/merge", { body: { survivorId: acc }, invalid: true })).status, 422);
  await call(both, "post", "/merges/merge_1/undo");
  await call(both, "get", "/associations", { query: [["object", "account"], ["id", acc]] });
  await call(both, "post", "/associations", { body: { op: "link", contactId: "con_1", accountId: acc, primary: true } });
  await call(both, "post", "/associations", { body: { op: "set_parent", accountId: acc, parentId: null } });
  await call(both, "get", `/deals/${dealId}/roles`);
  await call(both, "post", `/deals/${dealId}/roles`, { body: { contactId: "con_1", role: "champion", reason: "ran the pilot" } });
  await call(both, "delete", `/deals/${dealId}/roles/con_1`);
  await call(both, "post", "/activities", { body: { object: "note", values: { body: "Intro call" }, targets: [{ object: "account", id: acc }] } });
  await call(both, "get", `/records/account/${acc}/activities`);
  await call(both, "post", "/salesforce/spot-check", { body: { object: "Account", sfIds: ["001A"] } });

  // People, and the remaining ledger objects' verbs.
  const person = await call(both, "post", "/records/contact", { body: { values: { fullName: "Ann Lee", accountDomain: "a.example", email: "ann@a.example" } } });
  const personId = (person.body as { id: string }).id;
  await call(both, "get", `/records/contact/${personId}`);
  await call(both, "patch", `/records/contact/${personId}`, { body: { values: { title: "CFO" } } });
  await call(both, "delete", `/records/contact/${personId}`);
  await call(both, "post", `/records/contact/${personId}/restore`);
  await call(both, "get", "/records/contact/groups", { query: [["field", "ownerId"]] });
  await call(both, "get", "/records/contact/duplicates");
  await call(both, "post", "/records/contact/duplicates/dismiss", { body: { ids: [personId, "con_x"] } });
  await call(both, "post", "/records/contact/merge/preview", { body: { ids: [personId, "con_x"] } });
  await call(both, "post", "/records/contact/merge", { body: { survivorId: personId, loserIds: ["con_x"] } });
  await call(both, "get", `/records/contact/${personId}/activities`);

  const role = (r: string) => call(both, "post", `/records/deal/${dealId}/methods/setRole`, { body: { args: { contactId: personId, role: r } } });
  assert.deepEqual([(await role("champion")).status, (await role("champion")).body], [200, { status: "unchanged", id: dealId }]);
  const wizard = await role("wizard");
  assert.deepEqual([wizard.status, (wizard.body as { error: { code: string } }).error.code], [422, "validation_failed"]);
  assert.equal((await call(both, "post", `/records/deal/${dealId}/methods/removeRole`, { body: { args: { contactId: personId } } })).status, 200);
  for (const [object, id] of [["account", acc], ["contact", personId], ["deal", dealId]]) {
    const logged = await call(both, "post", `/records/${object}/${id}/methods/logActivity`, { body: { args: { kind: "note", values: { body: "Pilot signed" } } }, idempotencyKey: `method-note-${object}` });
    assert.equal(logged.status, 201, JSON.stringify(logged.body));
  }
  // The key in the body, trimmed as the header is: sent again with the same key as a header, it answers the first note.
  const keyed = { args: { kind: "note", values: { body: "Kickoff booked" } }, idempotencyKey: "  method-note-body  " };
  const noted = (headerKey?: string) => call(both, "post", `/records/deal/${dealId}/methods/logActivity`, { body: keyed, ...(headerKey ? { idempotencyKey: headerKey } : {}) });
  const [first, again] = [await noted(), await noted("method-note-body")];
  const made = (r: { body: unknown }) => (r.body as { created?: { id: string } }).created?.id;
  assert.deepEqual([first.status, again.status, made(again)], [201, 201, made(first)]);
  assert.equal((await noted("another-key")).status, 400);
  const run = await peopleRun(acc);
  const started = await call(both, "post", `/records/account/${acc}/methods/findPeople`, { body: { args: { maxCredits: 1_000_000 } } });
  assert.deepEqual([started.status, started.body], [202, { status: "started", id: acc, job: { id: run, kind: "companyPeople" } }]);
  assert.equal(((await call(both, "get", `/jobs/companyPeople/${run}`)).body as { data: { state: string } }).data.state, "running");
  assert.equal((await call(both, "get", "/jobs/companyPeople/companyPeopleRuns:nowhere")).status, 404);
  assert.equal((await call(both, "get", "/jobs/nightly/x", { invalid: true })).status, 404);
  assert.equal((await call(both, "post", `/records/deal/${dealId}/methods/explode`, { body: {}, invalid: true })).status, 404);
  // A read method answers done; a method on the object takes no id, and one on several records takes ids in the body.
  assert.equal((await call(both, "post", `/records/deal/${dealId}/methods/roles`, { body: {} })).status, 200);
  for (const object of ["account", "contact", "deal"]) assert.equal((await call(both, "post", `/records/${object}/methods/duplicates`, { body: {} })).status, 200);
  assert.equal((await call(both, "post", "/records/account/methods/previewMerge", { body: {}, invalid: true })).status, 400);
  assert.equal((await call([], "post", "/records/deal/methods/setRole", { body: { args: { contactId: personId, role: "champion" } } })).status, 405);
  // The workspace's first offering, from the research its creator claimed at signup; a second call finds it there.
  await db.insert("researchSessions", { token: "conformance", domain: "atlas.example", status: "ready", invitedEmail: "a@x", createdAt: 1, claimedByOrgId: ORG, companyFinding: { name: "Atlas", summary: "Renewals software", evidence: [] } });
  const filled = await call(both, "post", "/records/offering/methods/fillFromResearch", { body: {} });
  assert.equal(filled.status, 201);
  const offeringId = (filled.body as { id: string }).id;
  const refresh = await call(both, "post", `/records/offering/${offeringId}/methods/refreshFromWebsite`, { body: { args: { overwrite: true } } });
  assert.deepEqual([refresh.status, refresh.body], [200, { status: "done", id: offeringId, value: { connected: false } }]);
  websitePlanConnected = true;
  try {
    const updated = await call(both, "post", `/records/offering/${offeringId}/methods/refreshFromWebsite`, { body: {} });
    assert.deepEqual([updated.status, updated.body], [200, { status: "done", id: offeringId, value: { connected: true, status: "found", version: 2 } }]);
    const history = db.rows("ledgerEntries").filter((entry) => entry.streamId === offeringId);
    assert.equal(history.length, 2);
    assert.deepEqual({ ...history[1]!.actor as object }, { kind: "user", id: ADMIN._id });
    const entry = history[1]!.body as { assertions: Array<{ fieldId: string; value: unknown; evidence: string }> };
    assert.deepEqual(Object.fromEntries(entry.assertions.map((fact) => [fact.fieldId, [fact.value, fact.evidence]])), {
      startingPrice: [4900, `"${websitePriceQuote}" (https://atlas.example/plans)`],
      competitors: ["Rival A (rival.example)", "Market competitor discovery:\nRival A (rival.example)"],
    });
  } finally {
    websitePlanConnected = false;
  }
  assert.equal((await call(both, "post", "/records/offering/methods/fillFromResearch", { body: {}, invalid: true })).status, 422);

  await call(both, "get", "/records/deal", { query: [["filter", "amount:gte:1000"]] });
  await call(both, "patch", `/records/deal/${dealId}`, { body: { values: { nextStep: "Send the order form" } } });
  await call(both, "get", "/records/deal/groups", { query: [["field", "closeDate"], ["bucket", "quarter"]] });
  await call(both, "get", `/records/deal/${dealId}/activities`);
  await call(both, "delete", `/records/deal/${dealId}`);
  await call(both, "post", `/records/deal/${dealId}/restore`);
  const product = (await call(both, "post", "/records/product", { body: { values: { name: "Seat", active: true, unitPrice: 1200 } } })).body as { id: string };
  // Lines read at another version answer 409 with the deal's lines as they are now; nothing is saved.
  const stale = await call(both, "post", `/records/deal/${dealId}/methods/replaceLineItems`, { body: { args: { expected: [{ id: product.id, version: 1 }], lines: [] } }, invalid: true });
  const conflict = (stale.body as { error: { code: string; current?: unknown } }).error;
  assert.deepEqual([stale.status, conflict.code, conflict.current], [409, "version_conflict", { expected: [] }]);
  const created: Record<string, Record<string, unknown>> = {
    task: { subject: "Call back", dueDate: "2026-11-20", status: "not_started" }, note: { body: "Met at the fair" }, call: { subject: "Intro", callAt: "2026-11-09T15:00:00Z", durationSeconds: 300 },
    meeting: { title: "Kickoff", startAt: Date.UTC(2026, 10, 12, 16) }, lineItem: { dealId, productId: product.id, quantity: 2, unitPrice: 1200, totalPrice: 2400 },
    offering: { name: "Team plan", pricingModel: "per_seat", startingPrice: 4900, competitors: "Rival A\nRival B" },
  };
  for (const [object, values] of Object.entries({ product: null, ...created })) {
    const id = values ? ((await call(both, "post", `/records/${object}`, { body: { values } })).body as { id: string }).id : product.id;
    await call(both, "get", `/records/${object}`);
    await call(both, "get", `/records/${object}/${id}`);
    await call(both, "get", `/records/${object}/groups`, { query: [["field", "createdAt"], ["bucket", "day"]] });
    // A line item's every change names the version it expects.
    const version = async () => String(((await call(both, "get", `/records/${object}/${id}`)).body as { data: { version: number } }).data.version);
    const expected = object === "lineItem" ? { expectedVersion: Number(await version()) } : {};
    await call(both, "patch", `/records/${object}/${id}`, { body: { values: object === "lineItem" ? { quantity: 3, totalPrice: 3600 } : { [Object.keys(values ?? { name: 1 })[0]!]: "Edited" }, ...expected } });
    await call(both, "delete", `/records/${object}/${id}`, object === "lineItem" ? { query: [["expectedVersion", await version()]] } : {});
    await call(both, "post", `/records/${object}/${id}/restore`, object === "lineItem" ? { query: [["expectedVersion", await version()]] } : {});
  }

  const protocol = (op: Schema) => String(op["x-canon-undescribed"] ?? "").includes("protocol");
  const missing = Object.entries(live.paths).flatMap(([template, ops]) =>
    Object.entries(ops).filter(([method, op]) => !protocol(op) && !covered.has(`${method} ${template} ok`)).map(([method]) => `${method} ${template}`));
  assert.deepEqual(missing, [], "operations no exchange succeeded on");
});

/** A find-people run on a company, as companyPeople.start would leave it queued; `companyPeople:start` answers it. */
async function peopleRun(accountId: string): Promise<string> {
  const run = await db.insert("companyPeopleRuns", { orgId: ORG, userId: ADMIN._id, accountId, domain: "a.example", jobId: "backgroundJobs:none", status: "queued", people: [], notes: [], sourceCounts: {}, spentCredits: 0, createdAt: 1 });
  STUBS["companyPeople:start"] = run;
  return run;
}

test("a method over HTTP is held, refused and hidden as the routes and canon_call are", async () => {
  const company = ((await call([staticDoc], "post", "/records/account", { body: { values: { domain: "a.example", name: "Methods Co" } } })).body as { id: string }).id;
  const person = ((await call([staticDoc], "post", "/records/contact", { body: { values: { fullName: "Mo Method", accountDomain: "a.example" } } })).body as { id: string }).id;
  const deal = ((await call([staticDoc], "post", "/records/deal", { body: { values: { name: "Methods deal", closeDate: "2026-12-31", stage: "prospecting" } } })).body as { id: string }).id;
  const people = () => db.rows("associations").filter((e) => e.association === "deal_contact" && e.active && e.fromId === deal).map((e) => e.toId);
  assert.equal((await call([staticDoc], "post", `/records/deal/${deal}/methods/setRole`, { body: { args: { contactId: person, role: "champion" } } })).status, 200);
  assert.deepEqual(people(), [person]);

  // Even when restMode reports automatic, the policy at hold time governs both forms.
  const held = { mode: "automatic" as ApprovalMode, overrides: { "canon_deal_roles.remove": "agent" as ApprovalMode } };
  await db.patch("policy", held);
  try {
    const route = await call([staticDoc], "delete", `/deals/${deal}/roles/${person}`);
    const method = await call([staticDoc], "post", `/records/deal/${deal}/methods/removeRole`, { body: { args: { contactId: person } } });
    for (const res of [route, method]) {
      assert.equal(res.status, 202);
      const pending = res.body as { status: string; pendingActionId: string };
      assert.equal(pending.status, "pending");
      assert.deepEqual((await db.get(pending.pendingActionId))?.args, { object: "deal", method: "removeRole", id: deal, args: { contactId: person } });
    }
    assert.deepEqual(people(), [person]);
  } finally {
    await db.patch("policy", { overrides: {} });
  }

  // A refusal toV1Error has no rule for is still a 403 when the role may not run the method; no lookup runs.
  const rules = structuredClone((await db.get("rolePermissions:rep"))!.rules);
  await db.patch("rolePermissions:rep", { rules: [...rules as unknown[], { object: "contact", fields: [{ apiName: "email", level: "readOnly" }] }] });
  user = REP;
  try {
    const locked = await call([staticDoc], "post", `/records/contact/${person}/methods/findEmail`, { body: { args: { accountId: company } }, invalid: true });
    assert.deepEqual([locked.status, (locked.body as { error: { code: string } }).error.code], [403, "forbidden"], JSON.stringify(locked.body));
  } finally {
    user = ADMIN;
    await db.patch("rolePermissions:rep", { rules });
  }

  // Another workspace's deal and job read as missing, never refused.
  const run = await peopleRun(company);
  user = OUTSIDER;
  try {
    assert.equal((await call([staticDoc], "post", `/records/deal/${deal}/methods/setRole`, { body: { args: { contactId: person, role: "signer" } }, invalid: true })).status, 404);
    assert.equal((await call([staticDoc], "get", `/jobs/companyPeople/${run}`, { invalid: true })).status, 404);
  } finally {
    user = ADMIN;
  }
  assert.deepEqual(people(), [person]);
});

test("the live record method route starts a workspace rule and keeps the existing approval hold", async () => {
  const { id: deal } = (await call([staticDoc], "post", "/records/deal", {
    body: { values: { name: "Manual rule deal", closeDate: "2026-12-31", stage: "prospecting" } },
  })).body as { id: string };
  const ruleId = await db.insert("automationRules", {
    _id: "httpmanualrule", orgId: ORG, object: "deal", name: "Set next step", status: "active", createdBy: ADMIN._id,
    trigger: { kind: "manual" }, conditions: [], actions: [{ kind: "set_field", field: "nextStep", value: "Follow up" }],
  });
  const name = `rule_${ruleId}`;
  const path = `/records/deal/${deal}/methods/${name}`;
  const live = (await call([staticDoc], "get", "/openapi.json")).body as Doc;
  const method = (live.paths["/records/deal/{id}/methods/{method}"]!.post!.parameters as Schema[]).find((p) => p.name === "method");
  assert.ok(((method?.schema as Schema).enum as string[]).includes(name));

  const held = { mode: "automatic" as const, overrides: { "canon_automations.run_on_record": "agent" as const } };
  await db.patch("policy", held);
  try {
    const pending = await call([live], "post", path, { body: {} });
    assert.equal(pending.status, 202);
    assert.equal((pending.body as { status: string }).status, "pending");
  } finally {
    await db.patch("policy", { overrides: {} });
  }
  assert.equal((await call([], "post", `/records/deal/methods/${name}`, { body: {} })).status, 405);
  const toolStart = await call([live], "post", "/tools/canon_call", { body: { object: "deal", id: deal, method: name } });
  const answer = toolStart.body as { status: string; tool: string; value: { status: string } };
  assert.deepEqual([toolStart.status, answer.status, answer.tool, answer.value.status], [200, "ran", "canon_call", "started"]);
  const started = await call([live], "post", path, { body: {} });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const { job } = started.body as { job: { id: string; kind: string } };
  const polled = await call([live, staticDoc], "get", `/jobs/${job.kind}/${job.id}`);
  assert.equal((polled.body as { data: { state: string } }).data.state, "running");
});

test("links, a parent, a merge and its undo run by method over HTTP; a held merge or line replacement waits, and a stale amount is 409", async () => {
  const company = ((await call([staticDoc], "post", "/records/account", { body: { values: { domain: "m5b-one.example", name: "Merge One" } } })).body as { id: string }).id;
  const other = ((await call([staticDoc], "post", "/records/account", { body: { values: { domain: "m5b-two.example", name: "Merge Two" } } })).body as { id: string }).id;
  const person = ((await call([staticDoc], "post", "/records/contact", { body: { values: { fullName: "Mia Method", accountDomain: "m5b-one.example" } } })).body as { id: string }).id;
  const deal = ((await call([staticDoc], "post", "/records/deal", { body: { values: { name: "M5b deal", closeDate: "2026-12-31", stage: "prospecting" } } })).body as { id: string }).id;
  const method = (path: string, args: Record<string, unknown>, invalid?: true) => call([staticDoc], "post", path, { body: { args }, ...(invalid ? { invalid } : {}) });
  const linked = await method(`/records/contact/${person}/methods/linkAccount`, { accountId: other });
  assert.deepEqual([linked.status, linked.body], [200, { status: "applied", id: person }]);
  assert.deepEqual((await method(`/records/contact/${person}/methods/makePrimaryAccount`, { accountId: other })).body, { status: "applied", id: person });
  assert.deepEqual((await method(`/records/account/${company}/methods/setParent`, { parentId: other })).body, { status: "applied", id: company });
  assert.ok(db.rows("associations").some((e) => e.association === "account_parent" && e.active && e.fromId === company && e.toId === other));

  // Where the workspace holds canon_duplicates.merge or archiving records, the corresponding methods wait.
  const held = { mode: "automatic" as ApprovalMode, overrides: { "canon_duplicates.merge": "agent" as ApprovalMode, canon_delete_record: "agent" as ApprovalMode } };
  await db.patch("policy", held);
  try {
    for (const r of [
      await method(`/records/account/${company}/methods/merge`, { loserIds: [other], picks: {} }),
      await method(`/records/deal/${deal}/methods/replaceLineItems`, { expected: [], lines: [] }),
    ]) assert.deepEqual([r.status, (r.body as { status: string }).status], [202, "pending"]);
    assert.equal(db.rows("recordMerges").length, 0);
    const before = db.rows("pendingActions").length;
    assert.equal((await call([staticDoc], "post", "/records/account/merge", { body: { survivorId: company, loserIds: [company] } })).status, 422);
    assert.equal((await call([], "delete", "/records/unknown/bad")).status, 404);
    assert.equal((await call([], "delete", "/records/activity/bad")).status, 405);
    user = REP;
    assert.equal((await call([staticDoc], "delete", `/records/account/${company}`)).status, 403);
    assert.equal(db.rows("pendingActions").length, before);
  } finally {
    user = ADMIN;
    await db.patch("policy", { overrides: {} });
  }

  const merged = await method(`/records/account/${company}/methods/merge`, { loserIds: [other], picks: {} });
  const { value } = merged.body as { value: { mergeId: string; survivorId: string } };
  assert.deepEqual([merged.status, value.survivorId, typeof value.mergeId], [200, company, "string"]);
  delete STUBS["recordMerges:prepareUndo"];
  await db.patch("policy", { mode: "agent" });
  try {
    const undoPath = `/merges/${value.mergeId}/undo`;
    user = REP;
    assert.equal((await call([staticDoc], "post", undoPath)).status, 403);
    user = { ...ADMIN, role: "manager" };
    await db.insert("rolePermissions", { _id: "rolePermissions:manager", orgId: ORG, role: "manager", rules: [{ object: "account", visibility: "own", unowned: true }] });
    const pending = await call([staticDoc], "post", undoPath);
    assert.equal(pending.status, 202, JSON.stringify(pending.body));
    const row = await db.get((pending.body as { pendingActionId: string }).pendingActionId);
    assert.deepEqual(row?.args, { object: "account", id: company, method: "undoMerge", args: { mergeId: value.mergeId } });
  } finally {
    user = ADMIN;
    await db.delete("rolePermissions:manager");
    await db.patch("policy", { mode: "automatic" });
  }
  const undone = await method(`/records/account/${company}/methods/undoMerge`, { mergeId: value.mergeId });
  assert.deepEqual([undone.status, undone.body], [200, { status: "applied", id: company, value: { kept: [] } }]);
  await db.patch("policy", { mode: "agent" });
  try {
    assert.equal((await call([staticDoc], "post", `/merges/${value.mergeId}/undo`)).status, 400);
  } finally {
    await db.patch("policy", { mode: "automatic" });
  }
  assert.equal((await method(`/records/account/${company}/methods/undoMerge`, { mergeId: value.mergeId }, true)).status, 400);
  assert.equal((await call([staticDoc], "post", `/records/contact/${person}/methods/activities`, { body: {} })).status, 200);

  // A method on several records takes its ids in the body.
  const dismissed = await call([staticDoc], "post", "/records/account/methods/dismissDuplicates", { body: { ids: [company, other] } });
  assert.deepEqual([dismissed.status, dismissed.body], [200, { status: "applied" }]);
  const tooMany = await call([staticDoc], "post", "/records/account/methods/dismissDuplicates", { body: { ids: Array.from({ length: 51 }, (_, i) => `acc_${i}`) }, invalid: true });
  assert.equal(tooMany.status, 422);

  // The amount from the lines, with a deal version that is not the deal's: 409 with the deal's version.
  const product = ((await call([staticDoc], "post", "/records/product", { body: { values: { name: "Seat M5b", active: true, unitPrice: 100 } } })).body as { id: string }).id;
  await method(`/records/deal/${deal}/methods/replaceLineItems`, { expected: [], lines: [{ productId: product, quantity: 1, unitPrice: 100, totalPrice: 100 }] });
  const lines = (await M["dealLineItems.ts"]!.forDeal!.handler({ db, auth: { getUserIdentity: async () => null } }, { deal })) as { lines: Array<{ id: string; version: number }> };
  const expected = lines.lines.map(({ id, version }) => ({ id, version }));
  const version = ((await call([staticDoc], "get", `/records/deal/${deal}`)).body as { data: { version: number } }).data.version;
  const stale = await method(`/records/deal/${deal}/methods/applyLineItemsAmount`, { expectedVersion: version + 7, expected }, true);
  assert.deepEqual([stale.status, (stale.body as { error: { code: string; currentVersion?: number } }).error.code, (stale.body as { error: { currentVersion?: number } }).error.currentVersion], [409, "version_conflict", version]);
  assert.equal((await method(`/records/deal/${deal}/methods/applyLineItemsAmount`, { expectedVersion: version, expected })).status, 200);
});

test("archiving a company or person through the API is the dashboard's archive (records.bulkRegister)", async () => {
  // The in-process register does not project the ledger's archive back onto its rows (the record service does), so
  // lists and the record's state are proved on a local stack; this proves the path, the actor and the refusals.
  for (const [object, values] of [["account", { domain: "archive.example", name: "Archive Co" }], ["contact", { fullName: "Ari Archive", accountDomain: "archive.example" }]] as const) {
    const id = ((await call([staticDoc], "post", `/records/${object}`, { body: { values } })).body as { id: string }).id;
    const archived = (await call([staticDoc], "delete", `/records/${object}/${id}`)).body;
    assert.equal(archived.status, "applied");
    assert.equal((await call([staticDoc], "delete", `/records/${object}/${id}`)).body.status, "unchanged");
    const entries = (await db.query("ledgerEntries").collect()) as unknown as Array<{ object: string; actor: unknown; body: unknown }>;
    assert.equal(entries.filter((e) => e.object === object && JSON.stringify(e.body).includes('"delete"')).map((e) => JSON.stringify(e.actor)).at(-1), JSON.stringify({ kind: "user", id: "users:ada" }));
    // A rep is refused as the dashboard refuses them, not told the verb does not exist.
    user = REP;
    try {
      assert.equal((await call([staticDoc], "post", `/records/${object}/${id}/restore`, { invalid: true })).status, 403);
    } finally {
      user = ADMIN;
    }
    // The archived row is visible before the hold. Only the readback after the write fails.
    STUBS["objects:list"] = ({ deleted }: { deleted?: boolean }) => {
      if (deleted) return { rows: [archived.data] };
      throw new Error("Session ended after restore");
    };
    try {
      const receipt = (await call([staticDoc], "post", `/records/${object}/${id}/restore`)).body;
      assert.equal(receipt.status, "applied");
      assert.equal(receipt.data, undefined);
    } finally {
      delete STUBS["objects:list"];
    }
    assert.equal((await call([staticDoc], "delete", `/records/${object}/${object === "account" ? "acc" : "con"}_missing`)).status, 404);
  }
  const dealId = ((await call([staticDoc], "post", "/records/deal", { body: { values: { name: "Admin deal", closeDate: "2026-12-31", stage: "prospecting" } } })).body as { id: string }).id;
  user = REP;
  try {
    assert.equal((await call([staticDoc], "post", "/records/deal", { body: { values: { name: "Rep deal", closeDate: "2026-12-31", stage: "prospecting" } }, invalid: true })).status, 403);
    assert.equal((await call([staticDoc], "delete", `/records/deal/${dealId}`, { invalid: true })).status, 403);
  } finally {
    user = ADMIN;
  }
});

test("a company or person has one version: the get's, the write's and expectedVersion's, 0 before its first edit", async () => {
  for (const [object, values, edit] of [
    ["account", { domain: "versioned.example", name: "Versioned Co" }, "industry"],
    ["contact", { fullName: "Vera Version", accountDomain: "versioned.example" }, "title"],
  ] as const) {
    const id = ((await call([staticDoc], "post", `/records/${object}`, { body: { values } })).body as { id: string }).id;
    const version = async () => ((await call([staticDoc], "get", `/records/${object}/${id}`)).body as { data: { version: number } }).data.version;
    const patch = (value: string, expectedVersion: number) => call([staticDoc], "patch", `/records/${object}/${id}`, { body: { values: { [edit]: value }, expectedVersion } });
    assert.equal(await version(), 0, `an unworked ${object} reads at version 0`);
    assert.equal((await call([staticDoc], "delete", `/records/${object}/${id}`, { query: [["expectedVersion", "1"]] })).status, 409);
    assert.equal(await version(), 0, "a refused archive does not promote the row");
    const first = await patch("First", 0);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const written = (first.body as { version: number }).version;
    const again = await patch("Second", 0);
    assert.equal(again.status, 409, `expectedVersion 0 matches a ${object} with no stream only`);
    assert.deepEqual((again.body as { error: { currentVersion: number } }).error.currentVersion, written);
    assert.equal(await version(), written, "a get reports the version the write answered");
    assert.equal((await patch("Second", written)).status, 200);
    assert.equal((await patch("Third", written)).status, 409, `a stale expectedVersion on a ${object} answers 409`);
    assert.equal((await call([staticDoc], "delete", `/records/${object}/${id}`, { query: [["expectedVersion", String(written)]] })).status, 409, "and so does a stale archive");
    const current = await version();
    const archived = await call([staticDoc], "delete", `/records/${object}/${id}`, { query: [["expectedVersion", String(current)]] });
    assert.equal((archived.body as { status: string }).status, "applied");
    // The register row trails the archive here (nothing projects it back): the answer is the version the archive wrote,
    // and a client that sends it back as expectedVersion is not refused.
    const answered = archived.body as { version: number; data: { version: number } };
    assert.ok(answered.version > current, `an archive of a ${object} answers the version it wrote, not the row's ${current}`);
    assert.equal(answered.data.version, answered.version);
    const restored = await call([staticDoc], "post", `/records/${object}/${id}/restore`, { query: [["expectedVersion", String(answered.version)]] });
    assert.equal(restored.status, 200, JSON.stringify(restored.body));
    assert.ok((restored.body as { version: number }).version > answered.version);
  }
});

test("a create retried with its Idempotency-Key makes one record and answers as the first did, even when both arrive at once", async () => {
  const streams = () => db.rows("canonEntities").length;
  const creates: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
    ["/records/lead", { values: { lastName: "Once", company: "Retry Co" } }, { values: { lastName: "Twice", company: "Retry Co" } }],
    ["/records/deal", { values: { name: "Retry deal", closeDate: "2026-12-31", stage: "prospecting" } }, { values: { name: "Other deal", closeDate: "2026-12-31", stage: "prospecting" } }],
    ["/activities", { object: "note", values: { body: "Retried note" }, targets: [] }, { object: "note", values: { body: "Other note" }, targets: [] }],
  ];
  for (const [path, body, other] of creates) {
    const idempotencyKey = `key-${path}`;
    const before = streams();
    const [first, second] = await Promise.all([call([staticDoc], "post", path, { body, idempotencyKey }), call([staticDoc], "post", path, { body, idempotencyKey })]);
    assert.equal(streams(), before + 1, `${path}: one record`);
    assert.deepEqual(second.body, first.body, path);
    assert.equal(second.status, first.status, path);
    const replay = await call([staticDoc], "post", path, { body, idempotencyKey });
    assert.deepEqual([replay.status, replay.body], [first.status, first.body], `${path}: a later retry`);
    const reused = await call([staticDoc], "post", path, { body: other, idempotencyKey });
    assert.deepEqual([reused.status, (reused.body as { error: { code: string } }).error.code], [422, "idempotency_key_reused"], path);
    assert.equal(streams(), before + 1, `${path}: still one record`);
  }
  // Companies and people: the record service replays the key; the same key with other values is refused.
  const company = { values: { domain: "retry.example", name: "Retry" } };
  const added = await call([staticDoc], "post", "/records/account", { body: company, idempotencyKey: "company-key" });
  assert.deepEqual((await call([staticDoc], "post", "/records/account", { body: company, idempotencyKey: "company-key" })).body, added.body);
  const reused = await call([staticDoc], "post", "/records/account", { body: { values: { domain: "other.example", name: "Other" } }, idempotencyKey: "company-key" });
  assert.equal((reused.body as { error: { code: string } }).error.code, "idempotency_key_reused");
  // A key is the caller's own: another user's same key creates their own record.
  user = REP;
  try {
    const before = streams();
    const theirs = await call([staticDoc], "post", "/records/lead", { body: creates[0]![1], idempotencyKey: "key-/records/lead" });
    assert.equal(theirs.status, 201);
    assert.equal(streams(), before + 1);
  } finally {
    user = ADMIN;
  }
});

test("past its budget a token is answered 429 with Retry-After, as the document says", async () => {
  process.env.CANON_API_TOKEN_READS_PER_MINUTE = "2";
  try {
    const answers = [];
    for (let i = 0; i < 3; i++) answers.push(await call([staticDoc], "get", "/records/lead"));
    const refused = answers.find((a) => a.status === 429)!;
    assert.equal((refused.body as { error: { code: string } }).error.code, "rate_limited");
    assert.ok(Number(refused.headers.get("retry-after")) >= 1);
    assert.equal(refused.headers.get("ratelimit-remaining"), "0");
    assert.equal(answers[0]!.headers.get("ratelimit-limit"), "2");
    // Two people's sessions in one workspace share its ceiling.
    process.env.CANON_API_TOKEN_READS_PER_MINUTE = "100";
    process.env.CANON_API_WORKSPACE_READS_PER_MINUTE = "3";
    const as = async (who: typeof ADMIN, bearer: string) => {
      user = who;
      try {
        return (await call([staticDoc], "get", "/records/lead", { bearer })).status;
      } finally {
        user = ADMIN;
      }
    };
    assert.deepEqual([await as(ADMIN, "session-ada"), await as(ADMIN, "session-ada"), await as(REP, "session-avery"), await as(REP, "session-avery")], [200, 200, 200, 429]);
  } finally {
    process.env.CANON_API_TOKEN_READS_PER_MINUTE = "0";
    process.env.CANON_API_WORKSPACE_READS_PER_MINUTE = "0";
  }
});

/** An object with a field of every filterable type, and a unique code. Added by the tests that use it, so the sweep above does not cover it. */
const KIT = {
  apiName: "custom_kit", registryVersion: 1, object: { label: "Kit", pluralLabel: "Kits", icon: "box", titleField: "custom.name" },
  customFields: [
    { fieldId: "custom.name", apiName: "custom.name", label: "Name", type: "text", required: true },
    { fieldId: "custom.code", apiName: "custom.code", label: "Code", type: "text", unique: true },
    { fieldId: "custom.seats", apiName: "custom.seats", label: "Seats", type: "number" },
    { fieldId: "custom.budget", apiName: "custom.budget", label: "Budget", type: "currency" },
    { fieldId: "custom.due", apiName: "custom.due", label: "Due", type: "date" },
    { fieldId: "custom.kickoff", apiName: "custom.kickoff", label: "Kickoff", type: "datetime" },
    { fieldId: "custom.signed", apiName: "custom.signed", label: "Signed", type: "checkbox" },
    { fieldId: "custom.stage", apiName: "custom.stage", label: "Stage", type: "picklist", options: [{ value: "plan", label: "Plan", active: true }] },
    { fieldId: "custom.tags", apiName: "custom.tags", label: "Tags", type: "multipicklist", options: [{ value: "red", label: "Red", active: true }] },
    { fieldId: "custom.inboxes", apiName: "custom.inboxes", label: "Inboxes", type: "emails" },
    { fieldId: "custom.sponsor", apiName: "custom.sponsor", label: "Sponsor", type: "user" },
    { fieldId: "custom.client", apiName: "custom.client", label: "Client", type: "lookup", lookupTo: "account" },
    { fieldId: "custom.parent", apiName: "custom.parent", label: "Parent kit", type: "lookup", lookupTo: "custom_kit" },
    { fieldId: "custom.double", apiName: "custom.double", label: "Double", type: "formula", formula: "custom.seats * 2", returns: "number" },
  ],
};
let kitAdded = false;
async function withKit() {
  if (kitAdded) return;
  kitAdded = true;
  await db.insert("objectDefs", { orgId: ORG, ...KIT, updatedAt: 1 });
  await db.patch("rolePermissions:rep", { rules: [{ object: "custom_project", fields: [{ apiName: "custom.budget", level: "hidden" }] }, { object: "custom_kit", visibility: "own", unowned: false }] });
}

test("a list filters by a field of every filterable type, each value typed as its field is", async () => {
  await withKit();
  const live = (await call([staticDoc], "get", "/openapi.json")).body as Doc;
  const kickoff = Date.UTC(2026, 11, 1, 15, 30);
  const client = ((await call([staticDoc], "post", "/records/account", { body: { values: { domain: "kit-client.example", name: "Kit client" } } })).body as { id: string }).id;
  const values = {
    "custom.name": "Starter kit", "custom.seats": 12, "custom.budget": 2400050, "custom.due": "2026-12-01", "custom.kickoff": kickoff, "custom.signed": true,
    "custom.stage": "plan", "custom.tags": ["red"], "custom.inboxes": ["a@kit.example"], "custom.sponsor": "users:ada", "custom.client": client,
  };
  const id = ((await call([live], "post", "/records/custom_kit", { body: { values } })).body as { id: string }).id;
  const matched = [
    "custom.seats:gt:5", "custom.budget:gte:2400050", "custom.due:lt:2027-01-01", "custom.kickoff:gt:2026-12-01T15:00:00Z", `custom.kickoff:lte:${kickoff}`,
    "custom.signed:eq:true", "custom.stage:in:plan", "custom.tags:hasAny:red", "custom.inboxes:hasAll:a@kit.example", "custom.sponsor:eq:users:ada",
    `custom.client:eq:${client}`, "recordTitle:startsWith:Starter", `id:eq:${id}`, "createdAt:gt:2000-01-01T00:00:00Z", "custom.code:empty",
  ];
  for (const filter of matched) {
    const res = await call([live], "get", "/records/custom_kit", { query: [["filter", filter]] });
    assert.deepEqual([res.status, (res.body as { data: Array<{ id: string }> }).data.map((r) => r.id)], [200, [id]], filter);
  }
  // A formula filters as the type it gives (its values are computed by the record service, not here).
  assert.equal((await call([live], "get", "/records/custom_kit", { query: [["filter", "custom.double:gt:5"]] })).status, 200);
  assert.equal((await call([live], "get", "/records/custom_kit", { query: [["filter", "custom.kickoff:gt:tomorrow"]], invalid: true })).status, 400);
});

test("a value another record holds on a unique field is refused with 422 naming the field, and names the holder only to someone who sees it", async () => {
  await withKit();
  const live = (await call([staticDoc], "get", "/openapi.json")).body as Doc;
  assert.equal((await call([live], "post", "/records/custom_kit", { body: { values: { "custom.name": "Admin's kit", "custom.code": "K-1" } } })).status, 201);
  const refused = async () => {
    const res = await call([live], "post", "/records/custom_kit", { body: { values: { "custom.name": "Second kit", "custom.code": "k-1" } }, invalid: true });
    const { error } = res.body as { error: { code: string; errors: Array<{ field: string; message: string }> } };
    assert.equal(res.status, 422, JSON.stringify(res.body));
    assert.deepEqual([error.code, error.errors.map((e) => e.field)], ["validation_failed", ["custom.code"]]);
    return error.errors[0]!.message;
  };
  assert.match(await refused(), /Admin's kit/);
  user = REP;
  try {
    assert.doesNotMatch(await refused(), /Admin's kit/);
  } finally {
    user = ADMIN;
  }
});

test("a write names only active members of the workspace and records the caller sees, refused with 422 naming the field", async () => {
  await withKit();
  const live = (await call([staticDoc], "get", "/openapi.json")).body as Doc;
  const kit = (values: Record<string, unknown>) => ({ values: { "custom.name": "Kit", ...values } });
  const refusal = async (docs: Doc[], method: string, path: string, body: unknown) => {
    const res = await call(docs, method, path, { body, invalid: true });
    const { error } = res.body as { error: { code: string; errors?: Array<{ field: string; message: string }> } };
    assert.deepEqual([res.status, error.code], [422, "validation_failed"], `${method} ${path} ${JSON.stringify(body)}: ${JSON.stringify(res.body)}`);
    return error.errors!.map((e) => [e.field, e.message] as const);
  };
  const company = ((await call([staticDoc], "post", "/records/account", { body: { values: { domain: "refs.example", name: "Refs" } } })).body as { id: string }).id;
  const own = ((await call([live], "post", "/records/custom_kit", { body: kit({ "custom.sponsor": "users:ada", "custom.client": company }) })).body as { id: string }).id;
  assert.equal((await call([live], "post", "/records/custom_kit", { body: kit({ "custom.parent": own }) })).status, 201);
  const theirs = await db.insert("canonEntities", { orgId: OUTSIDER.orgId, entityType: "custom_kit", projectionTable: "recordRows", projectionId: "x" });
  for (const sponsor of ["users:nobody", OUTSIDER._id, GONE._id]) assert.deepEqual((await refusal([live], "post", "/records/custom_kit", kit({ "custom.sponsor": sponsor }))).map(([f]) => f), ["custom.sponsor"], sponsor);
  assert.deepEqual((await refusal([live], "post", "/records/custom_kit", kit({ "custom.client": "acc_nowhere" }))).map(([f]) => f), ["custom.client"]);
  const missing = await refusal([live], "patch", `/records/custom_kit/${own}`, { values: { "custom.parent": "canonEntities:nowhere" } });
  assert.deepEqual(missing.map(([f]) => f), ["custom.parent"]);
  assert.deepEqual(await refusal([live], "patch", `/records/custom_kit/${own}`, { values: { "custom.parent": theirs } }), missing);
  assert.deepEqual((await refusal([staticDoc], "post", "/records/task", { values: { subject: "Call", ownerId: GONE._id, dealId: "canonEntities:nowhere" } })).map(([f]) => f).sort(), ["dealId", "ownerId"]);
  const deal = ((await call([staticDoc], "post", "/records/deal", { body: { values: { name: "Refs deal", closeDate: "2026-12-31", stage: "prospecting", companyId: company } } })).body as { id: string }).id;
  assert.deepEqual((await refusal([staticDoc], "patch", `/records/deal/${deal}`, { values: { ownerId: GONE._id } })).map(([f]) => f), ["ownerId"]);
  assert.deepEqual((await refusal([staticDoc], "patch", `/records/account/${company}`, { values: { ownerId: OUTSIDER._id } })).map(([f]) => f), ["ownerId"]);
  assert.deepEqual((await refusal([staticDoc], "post", "/records/deal", { values: { name: "Refs deal", closeDate: "2026-12-31", stage: "prospecting", primaryRepId: GONE._id, companyId: "acc_nowhere" } })).map(([f]) => f).sort(), ["companyId", "primaryRepId"]);
  // A company id is not a person, though the caller sees it.
  assert.deepEqual((await refusal([staticDoc], "post", "/records/task", { values: { subject: "Call", contactId: company } })).map(([f]) => f), ["contactId"]);
  // A list's bulk edit admits the companies it names as a single edit does.
  const task = ((await call([staticDoc], "post", "/records/task", { body: { values: { subject: "Bulk" } } })).body as { id: string }).id;
  const bulk = async (accountId: string) => ((await runner("action")("objects:bulkScoped", { object: "task", op: "update", streamIds: [task], values: { accountId } })) as { results: Array<{ result: { status: string } }> }).results[0]!.result.status;
  assert.deepEqual([await bulk(company), await bulk("acc_nowhere")], ["applied", "invalid"]);
  // A record the caller cannot see is refused as one that does not exist.
  user = REP;
  try {
    assert.deepEqual(await refusal([live], "post", "/records/custom_kit", kit({ ownerId: REP._id, "custom.parent": own })), [["custom.parent", missing[0]![1]]]);
  } finally {
    user = ADMIN;
  }
});

test("the live document leaves out a field the caller's role cannot see", async () => {
  user = REP;
  try {
    const live = (await call([staticDoc], "get", "/openapi.json")).body as Doc;
    const values = live.components.schemas!.CustomProjectValues as { properties: Record<string, unknown> };
    assert.deepEqual(Object.keys(values.properties).sort(), ["createdAt", "custom.name", "custom.phase", "ownerId", "updatedAt"]);
  } finally {
    user = ADMIN;
  }
});

test("bulk ledger admission checks every row before changing any row and retains the server cap", async () => {
  await withKit();
  user = ADMIN;
  const create = async (ownerId: string) => (await runner("action")("objects:writeScoped", { object: "custom_kit", values: { "custom.name": "Batch admission", ownerId } }) as { streamId: string }).streamId;
  const own = await create(REP._id);
  const hidden = await create(ADMIN._id);
  user = REP;
  try {
    const input = { object: "custom_kit", op: "update", streamIds: [own, hidden], values: { "custom.name": "Changed" } };
    const before = db.rows("ledgerEntries").length;
    await assert.rejects(runner("action")("objects:bulkScoped", input));
    assert.equal(db.rows("ledgerEntries").length, before);
    await assert.rejects(runner("action")("objects:bulkScoped", { ...input, streamIds: Array(26).fill(own), cap: 1000 }));
    assert.equal(db.rows("ledgerEntries").length, before);
    const result = await runner("action")("objects:bulkScoped", { ...input, streamIds: [own] }) as { results: Array<{ result: { status: string } }> };
    assert.equal(result.results[0]!.result.status, "applied");
  } finally { user = ADMIN; }
});


test("a rows edit judges each row alone: its values, its version, and a hidden record like a missing one", async () => {
  await withKit();
  user = ADMIN;
  const create = async (ownerId: string) => (await runner("action")("objects:writeScoped", { object: "custom_kit", values: { "custom.name": "Rows", ownerId } }) as { streamId: string }).streamId;
  const [first, second, stale, hidden] = [await create(REP._id), await create(REP._id), await create(REP._id), await create(ADMIN._id)];
  const deal = ((await call([staticDoc], "post", "/records/deal", { body: { values: { name: "Rows deal", closeDate: "2026-12-31", stage: "prospecting" } } })).body as { id: string }).id;
  type Rows = { results: Array<{ id: string; result: { status: string; version?: number; expectedVersion?: number; errors?: Array<{ field: string }> } }>; unprocessed: string[] };
  const edit = (object: string, rows: Array<{ id: string; values: Record<string, unknown>; expectedVersion?: number }>) => runner("action")("objects:updateRowsScoped", { object, rows }) as Promise<Rows>;
  const name = async (id: string) => (await runner("action")("objects:read", { id }) as { version: number; values: Record<string, unknown> });
  const { version } = await name(first);
  const hiddenBefore = await name(hidden);
  user = REP;
  try {
    const out = await edit("custom_kit", [
      { id: first, values: { "custom.name": "One" }, expectedVersion: version },
      { id: stale, values: { "custom.name": "Lost" }, expectedVersion: version + 5 },
      { id: hidden, values: { "custom.name": "Taken" } },
      { id: "canonEntities:none", values: { "custom.name": "None" } },
      { id: deal, values: { "custom.name": "Wrong object" } },
      { id: second, values: { "custom.name": "Two" }, expectedVersion: version },
    ]);
    const missing = { status: "invalid", errors: [{ field: "id", message: "Record not found" }] };
    assert.deepEqual(JSON.parse(JSON.stringify(out)), { results: [
      { id: first, result: { status: "applied", version: version + 1 } },
      { id: stale, result: { status: "conflict", version, expectedVersion: version + 5 } },
      { id: hidden, result: missing }, { id: "canonEntities:none", result: missing }, { id: deal, result: missing },
      { id: second, result: { status: "applied", version: version + 1 } },
    ], unprocessed: [] });
    assert.deepEqual([(await name(first)).values["custom.name"], (await name(stale)).values["custom.name"], (await name(second)).values["custom.name"]], ["One", "Rows", "Two"]);
    await assert.rejects(edit("custom_kit", [{ id: first, values: {} }, { id: first, values: {} }]), /each record once/);
    await assert.rejects(edit("custom_kit", Array.from({ length: 26 }, (_, i) => ({ id: `x${i}`, values: {} }))), /at most 25/);
    // Only admins and managers edit deals, one at a time or many.
    await assert.rejects(edit("deal", [{ id: deal, values: { nextStep: "Call" } }]));
  } finally { user = ADMIN; }
  assert.deepEqual(await name(hidden), hiddenBefore);
  // A reference is checked on its own row, and a deal saves through the deal's writer.
  const mixed = await edit("deal", [{ id: deal, values: { ownerId: GONE._id } }]);
  assert.deepEqual([mixed.results[0]!.result.status, mixed.results[0]!.result.errors![0]!.field], ["invalid", "ownerId"]);
  const before = (await name(deal)).version;
  const saved = await edit("deal", [{ id: deal, values: { nextStep: "Send the order form" }, expectedVersion: before }]);
  const { version: current } = await name(deal);
  assert.deepEqual([saved.results[0]!.result.status, saved.results[0]!.result.version], ["applied", current]);
  // A stale version is refused, on a deal with no hot row too.
  const hot = db.rows("recordRows").find((r) => r.streamId === deal)!;
  await db.delete(hot._id);
  assert.deepEqual(JSON.parse(JSON.stringify((await edit("deal", [{ id: deal, values: { nextStep: "Lost" }, expectedVersion: before }])).results[0]!.result)), { status: "conflict", version: current, expectedVersion: before });
});

test("reading several records answers each exactly as reading it alone, a hidden one like a missing one", async () => {
  await withKit();
  user = ADMIN;
  const kit = async (ownerId: string) => (await runner("action")("objects:writeScoped", { object: "custom_kit", values: { "custom.name": "Read", ownerId } }) as { streamId: string }).streamId;
  const [own, hidden] = [await kit(REP._id), await kit(ADMIN._id)];
  const account = ((await call([staticDoc], "post", "/records/account", { body: { values: { domain: "read-many.example", name: "Read many" } } })).body as { id: string }).id;
  const person = ((await call([staticDoc], "post", "/records/contact", { body: { values: { fullName: "Rae Many", accountId: account } } })).body as { id: string }).id;
  const ids = [hidden, account, "acc_nowhere", person, own];
  const read = (id: string) => runner("action")("objects:read", { id });
  const plain = (x: unknown) => JSON.parse(JSON.stringify(x)) as unknown;
  try {
    for (const who of [ADMIN, REP]) {
      user = who;
      const { records } = plain(await runner("action")("objects:readMany", { ids: [...ids, own] })) as { records: Array<{ id: string; record: unknown }> };
      assert.deepEqual(records.map((r) => r.id), ids);
      for (const { id, record } of records) assert.deepEqual(record, plain(await read(id)), id);
      assert.deepEqual(records.map((r) => r.record !== null), [who === ADMIN, true, false, true, true]);
    }
  } finally { user = ADMIN; }
  await assert.rejects(runner("action")("objects:readMany", { ids: Array.from({ length: 26 }, (_, i) => `x${i}`) }), /at most 25/);
});

test("scoped custom creates admit every row before any write and keep the server cap", async () => {
  await withKit();
  const run = (rows: Record<string, unknown>[], object = "custom_kit") => runner("action")("objects:createManyScoped", { object, rows });
  const valid = { "custom.name": "Batch kit", "custom.sponsor": ADMIN._id };
  const before = db.rows("ledgerEntries").length;
  for (const invalid of [{ "custom.client": "acc_missing" }, { "custom.sponsor": GONE._id }, { "custom.seats": "not a number" }]) {
    await assert.rejects(run([valid, { ...valid, ...invalid }]));
    assert.equal(db.rows("ledgerEntries").length, before);
  }
  await assert.rejects(run(Array(26).fill(valid)));
  await assert.rejects(run([valid], "account"));
  user = REP;
  try {
    await assert.rejects(run([{ "custom.name": "Restricted", "custom.budget": 1 }], "custom_project"));
    assert.equal(db.rows("ledgerEntries").length, before);
  } finally { user = ADMIN; }
  const result = await run([valid, valid]) as Array<{ status: string }>;
  assert.deepEqual(Array.from(result, (r) => r.status), ["applied", "applied"]);
  assert.equal(db.rows("ledgerEntries").length, before + 2);
});

test("a lead stays untouched on an impossible close date and converts on leap day", async () => {
  const run = runner("action");
  const lead = await run("objects:writeScoped", { object: "lead", values: { lastName: "Park", company: "Jupiter", email: "lee@jupiter.example", status: "qualified" } }) as { streamId: string };
  const convert = (closeDate: string) => run("leadConversion:convert", {
    leadId: lead.streamId, domain: "jupiter.example", deal: { name: "Jupiter pilot", stage: "proposal", pipelineId: null, closeDate },
  });
  const before = db.checkpoint();
  await assert.rejects(convert("2027-02-31"), /close date/i);
  assert.deepEqual(db.checkpoint(), before);
  const { deal } = await convert("2028-02-29") as { deal: { streamId: string } };
  const read = await call([staticDoc], "get", `/records/deal/${deal.streamId}`);
  assert.equal((read.body as { data: { values: { closeDate: string } } }).data.values.closeDate, "2028-02-29");
});

test("an impossible close date override leaves a suggested deal, person and company pending", async () => {
  const source = { orgId: ORG, userId: ADMIN._id, meetingStreamId: "meeting:pilot", status: "pending", createdAt: 1 };
  const id = await db.insert("callSuggestions", { ...source, kind: "deal", key: "meeting:pilot", values: { name: "Pilot", closeDate: "2028-02-29" } });
  await db.insert("callSuggestions", { ...source, kind: "account", key: "pilot.example", values: { name: "Pilot", domain: "pilot.example" } });
  await db.insert("callSuggestions", { ...source, kind: "contact", key: "sam@pilot.example", values: { name: "Sam", domain: "pilot.example", email: "sam@pilot.example" } });
  const before = db.checkpoint();
  await assert.rejects(runner("action")("callSuggestions:create", { ids: [id], deal: { closeDate: "2027-04-31" } }), /close date/i);
  assert.deepEqual(db.checkpoint(), before);
});

test("conversion refuses a caller-supplied domain matching a hidden company before writing", async () => {
  const domain = "hidden-conversion.example";
  await runner("action")("records:upsert", { object: "account", accounts: [{ domain, name: "Hidden conversion", ownerId: ADMIN._id }], idempotencyKey: "hidden-conversion-fixture" });
  const perms = await db.get("rolePermissions:rep");
  const rules = structuredClone(perms!.rules);
  await db.patch("rolePermissions:rep", { rules: [...perms!.rules as unknown[], { object: "account", visibility: "own", unowned: false }] });
  user = REP;
  try {
    const lead = await runner("action")("objects:writeScoped", { object: "lead", values: { lastName: "Convert", company: "Hidden conversion", ownerId: REP._id } }) as { streamId: string };
    const before = db.checkpoint();
    await assert.rejects(runner("action")("leadConversion:convert", { leadId: lead.streamId, domain }));
    assert.deepEqual(db.checkpoint(), before);
  } finally {
    user = ADMIN;
    await db.patch("rolePermissions:rep", { rules });
  }
});

test("contact imports admit company references and respect the accountId field rule", async () => {
  const run = runner("action");
  await run("records:upsert", { object: "account", accounts: [{ domain: "admit.example", name: "Admit" }], idempotencyKey: "admit-company" });
  const page = await run("records:list", { filter: { q: "admit.example" } }) as { rows: Array<{ id: string }> };
  const accountId = page.rows[0]!.id;
  const original = (await db.get("rolePermissions:rep"))!.rules;
  try {
    user = REP;
    for (const link of [{ accountId }, { accountDomain: "admit.example" }]) {
      await db.patch("rolePermissions:rep", { rules: [{ object: "contact", fields: [{ apiName: "accountId", level: "readOnly" }] }] });
      await assert.rejects(() => run("records:upsert", { object: "contact", contacts: [{ fullName: "Locked", ...link }], idempotencyKey: `locked-${JSON.stringify(link)}` }));
    }
    await db.patch("rolePermissions:rep", { rules: [{ object: "account", visibility: "own", unowned: false }] });
    const errors: string[] = [];
    for (const accountDomain of ["admit.example", "missing-admit.example"]) {
      await assert.rejects(() => run("records:upsert", { object: "contact", contacts: [{ fullName: "Hidden", accountDomain }], idempotencyKey: accountDomain }), (e: Error) => { errors.push(e.message); return true; });
    }
    assert.equal(errors[0], errors[1]);
    user = ADMIN;
    for (const [i, link] of [{ accountId }, { accountDomain: "admit.example" }].entries()) {
      const args = { object: "contact", contacts: [{ fullName: `Admitted ${i}`, email: `admitted${i}@admit.example`, ...link }], idempotencyKey: `admitted-${i}` };
      const first = await run("records:upsert", args);
      assert.deepEqual(await run("records:upsert", args), first);
      await run("records:upsert", { ...args, contacts: [{ ...args.contacts[0], fullName: "Replacement", title: "Filled" }], idempotencyKey: `fill-${i}` });
      const people = await run("records:listContacts", { accountId }) as { rows: Array<{ email: string; fullName: string; title: string }> };
      assert.equal(people.rows.find((p) => p.email === args.contacts[0].email)?.fullName, `Admitted ${i}`);
      assert.equal(people.rows.find((p) => p.email === args.contacts[0].email)?.title, "Filled");
    }
    await assert.rejects(() => run("records:upsert", { object: "contact", contacts: [{ fullName: "No company" }], idempotencyKey: "no-company" }));
    // A company sent with its person is written only once nothing about either is left to refuse.
    const together = (i: number) => ({ object: "contact", company: { domain: "together.example", name: "Together" }, contacts: [{ fullName: "Ada", accountDomain: "together.example", email: "ada@together.example", title: "CEO" }], idempotencyKey: `together-${i}` });
    user = REP;
    for (const [i, rule] of [
      { object: "contact", fields: [{ apiName: "title", level: "readOnly" }] }, { object: "contact", edit: false },
      { object: "account", create: false }, { object: "account", fields: [{ apiName: "name", level: "readOnly" }] }, { object: "account", visibility: "own", unowned: false },
    ].entries()) {
      await db.patch("rolePermissions:rep", { rules: [rule] });
      const before = db.checkpoint();
      await assert.rejects(() => run("records:upsert", together(i)));
      assert.deepEqual(db.checkpoint(), before);
    }
    await db.patch("rolePermissions:rep", { rules: [] });
    const { ids } = await run("records:upsert", together(9)) as { ids: string[] };
    const added = await run("records:list", { filter: { q: "together.example" } }) as { rows: Array<{ id: string; name: string }> };
    const there = await run("records:listContacts", { accountId: added.rows[0]!.id }) as { rows: Array<{ id: string }> };
    assert.equal(added.rows[0]!.name, "Together");
    assert.equal(there.rows.map((p) => p.id).join(), ids.join());
  } finally { user = ADMIN; await db.patch("rolePermissions:rep", { rules: original }); }
});

test("a person met with only their company's name joins the company Canon has, and a hidden one is neither doubled nor given away", async () => {
  const run = runner("action");
  await run("records:upsert", { object: "account", accounts: [{ domain: "met.example", name: "Met Works" }], idempotencyKey: "met-company" });
  const [company] = (await run("records:list", { filter: { q: "met.example" } }) as { rows: Array<{ id: string }> }).rows;
  const original = (await db.get("rolePermissions:rep"))!.rules;
  const lookup = { domains: [], names: [], emails: [], linkedinUrls: [] };
  try {
    const args = { person: { fullName: "Dana Met", phone: "(415) 555-0129" }, company: { name: "Met Works, Inc." }, idempotencyKey: "met-1" };
    const added = await run("addPerson:add", args) as { id: string; accountId?: string };
    assert.equal(added.accountId, company!.id);
    assert.deepEqual(await run("addPerson:add", args), added);
    // Another person of that name there: their number must not land on the first one's record.
    await assert.rejects(() => run("addPerson:add", { ...args, person: { fullName: "Dana Met", phone: "0113 496 0158" }, idempotencyKey: "met-2" }), /already has a Dana Met/);
    // Two saves at one new company at once make one company.
    const start = (key: string, name: string) => runner("mutation")("addPerson:start", { orgId: ORG, userId: ADMIN._id, object: "account", values: { name }, key });
    assert.equal(await start("a", "Brand New Works"), await start("b", "Brand New Works Ltd"));
    // An email that is someone else's is refused before a company is made for it.
    await run("addPerson:add", { person: { fullName: "Eve Met", email: "eve@met.example" }, company: { name: "Met Works" }, idempotencyKey: "met-3" });
    const untouched = db.checkpoint();
    await assert.rejects(() => run("addPerson:add", { person: { fullName: "Someone Else", email: "eve@met.example", phone: "0113 496 0159" }, company: { name: "Yet Another Works" }, idempotencyKey: "met-4" }), /is Eve Met's/);
    assert.deepEqual(db.checkpoint(), untouched);
    // Two people of one name saved there at the same moment don't end up on one record.
    const twins = await Promise.allSettled(["0113 496 0161", "0113 496 0162"].map((phone, i) => run("addPerson:add", { person: { fullName: "Twin Met", phone }, company: { name: "Met Works" }, idempotencyKey: `twin-${i}` })));
    assert.deepEqual(twins.map((t) => t.status).sort(), ["fulfilled", "rejected"]);
    // An email the ledger has as someone's, though no list shows them, is not given to a new person.
    await runner("mutation")("addPerson:start", { orgId: ORG, userId: ADMIN._id, object: "contact", values: { fullName: "Gone Met", email: "gone@met.example" }, key: "gone-person" });
    const held = db.checkpoint();
    for (const company of [undefined, { name: "Met Works" }]) {
      await assert.rejects(() => run("addPerson:add", { person: { fullName: "New Met", email: "Gone@met.example" }, ...(company ? { company } : {}), idempotencyKey: "held" }), /is or was on another record/);
    }
    assert.deepEqual(db.checkpoint(), held);
    user = REP;
    await db.patch("rolePermissions:rep", { rules: [{ object: "account", visibility: "own", unowned: false }] });
    const before = db.checkpoint();
    const words: string[] = [];
    for (const name of ["Met Works", "Nowhere Works"]) {
      await assert.rejects(() => run("addPerson:add", { ...args, company: { name }, idempotencyKey: name }), (e: Error) => { words.push(e.message.replace(name, "X")); return true; });
    }
    assert.equal(words[0], words[1]);
    assert.deepEqual(db.checkpoint(), before);
    // A number the role may not see is not told by a lookup, nor found by.
    await db.patch("rolePermissions:rep", { rules: [{ object: "contact", fields: [{ apiName: "phone", level: "hidden" }] }] });
    const named = await run("addRecords:lookup", { ...lookup, people: ["Dana Met"] }) as { people: Array<Record<string, unknown>> };
    assert.equal(named.people.length, 1);
    assert.equal(named.people[0]!.id, added.id);
    assert.equal("phones" in named.people[0]!, false);
    assert.equal((await run("addRecords:lookup", { ...lookup, phones: ["415 555 0129"] }) as { people: unknown[] }).people.length, 0);
  } finally { user = ADMIN; await db.patch("rolePermissions:rep", { rules: original }); }
});

test("records.list query lines cannot probe fields hidden by the caller's role", async () => {
  const original = (await db.get("rolePermissions:rep"))!.rules;
  user = REP;
  try {
    for (const [field, line] of [["annualRevenue", "revenue:50m+"], ["industry", "industry:Software"], ["country", "country:US"], ["employees", "size:1-10"], ["city", "city:Boston"], ["ownerId", "owner:none"]]) {
      await db.patch("rolePermissions:rep", { rules: [{ object: "account", fields: [{ apiName: field, level: "hidden" }] }] });
      await assert.rejects(() => runner("action")("records:list", { lines: [line] }));
      await db.patch("rolePermissions:rep", { rules: [] });
      await runner("action")("records:list", { lines: [line] });
    }
  } finally { user = ADMIN; await db.patch("rolePermissions:rep", { rules: original }); }
});

test("create-only imports serialize competing domains, replay commits and release rejected keys", async () => {
  const original = (await db.get("rolePermissions:rep"))!.rules;
  await db.patch("rolePermissions:rep", { rules: [{ object: "account", visibility: "own", unowned: false }] });
  user = REP;
  try {
    const add = (idempotencyKey: string, domain = "competing.example") => runner("action")("records:upsert", {
      object: "account", accounts: [{ domain, name: "Competing" }], idempotencyKey,
    });
    const keys = ["compete-a", "compete-b"];
    const results = await Promise.allSettled(keys.map(key => add(key)));
    const winner = results.findIndex(r => r.status === "fulfilled");
    assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
    const rejected = results[1 - winner];
    // loadConvex loads the CommonJS copy of convex/values.
    const { ConvexError } = createRequire(import.meta.url)("convex/values") as typeof import("convex/values");
    assert.ok(rejected?.status === "rejected" && rejected.reason instanceof ConvexError);
    assert.deepEqual(await Promise.allSettled([add(keys[winner]!)]), [results[winner]]);
    await assert.rejects(add(keys[winner]!, "changed.example"), /different request/);
    await add(keys[1 - winner]!, "corrected.example");
  } finally {
    user = ADMIN;
    await db.patch("rolePermissions:rep", { rules: original });
  }
});

test("a rejected attempt cannot unbind a concurrent or committed upsert", async () => {
  const run = runner("mutation");
  const key = "shared-reservation";
  const claim = (attempt: string, request = "original") => run("apiIdempotency:claim", { key, request, attempt });
  const one = await claim("one") as object;
  const two = await claim("two") as object;
  await run("apiIdempotency:settle", { ...one, committed: false });
  await assert.rejects(claim("three", "changed"), /different request/);
  await run("apiIdempotency:settle", { ...two, committed: true });
  await run("apiIdempotency:settle", { ...two, committed: false });
  await assert.rejects(claim("four", "changed"), /different request/);
});

test("HubSpot and Salesforce product updates preserve the offering set in Canon", async () => {
  const create = async (object: string, values: Record<string, unknown>) => {
    const result = await call([staticDoc], "post", `/records/${object}`, { body: { values } });
    assert.equal(result.status, 201, JSON.stringify(result.body));
    return (result.body as { id: string }).id;
  };
  const offeringId = await create("offering", { name: "Enterprise" });
  const id = await create("product", { name: "Seat", offeringId });
  for (const [route, prefix, path, body, status] of [
    [await import("../src/app/hubspot/[...path]/route.ts"), "hubspot", `crm/v3/objects/products/${id}`, { properties: { price: "15.25" } }, 200],
    [await import("../src/app/services/[...path]/route.ts"), "services", `data/v66.0/sobjects/Product2/${id}`, { ProductCode: "ENT" }, 204],
  ] as const) {
    const request = new Request(`http://canon.test/${prefix}/${path}`, { method: "PATCH", headers: { authorization: "Bearer fixture" }, body: JSON.stringify(body) });
    const response = await route.PATCH(request, { params: Promise.resolve({ path: path.split("/") }) });
    assert.equal(response.status, status, await response.text());
  }
  const result = await call([staticDoc], "get", `/records/product/${id}`);
  const { values } = (result.body as { data: { values: Record<string, unknown> } }).data;
  assert.deepEqual([values.sku, values.unitPrice, values.offeringId], ["ENT", 1525, offeringId]);
});
