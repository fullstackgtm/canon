/**
 * API sources (docs/api-sources.md): fields filled from any HTTP API. An admin defines a source on Customization, Data
 * model, for companies or people: the request, its credential, and which values of the JSON reply fill which custom
 * fields. Nothing here is a new kind of record or run. A source is
 * - custom fields: each mapped value is a `custom.<slug>` field of the object, typed once;
 * - an object method: `api_<id>` (lib/objects/methods.ts), listed by objects.describe and run through
 *   objects.callScoped, so record pages, canon_call and the record API reach it as they reach any method;
 * - facts through the write gate: each value is proposed as `enrichment` under the label `api:<id>`, with the request
 *   and the reply's value as its evidence, as the caller who ran it. The source's auto-accept rule accepts it.
 */
import { ConvexError, v } from "convex/values";
import { action, internalMutation, internalQuery, mutation, query, type ActionCtx, type MutationCtx, type QueryCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { getCurrentUser, requireCap, requireUser } from "./lib";
import { can, refusal } from "./lib/capabilities";
import { sealedV } from "./lib/sealed";
import { encryptForStorage } from "./lib/tokenHelpers";
import { readPartyDef, registerTypedCustomFields } from "./canon";
import { resolveObjectDef, STANDARD_OBJECTS } from "./lib/objects/registry";
import { registerListDef } from "./lib/objects/listSpec";
import { agentSlug } from "./lib/research/agentLoop";
import { admitProposalTargets, proposedFactValidator, submitProposalBatch } from "./canonGate";
import { apiSourceLabel } from "./lib/agents/attribution";
import { parseApiMethodName, type MethodResult } from "./lib/objects/methods";
import { callerClient, type ActionCaller } from "./records";
import { API_FIELD_TYPES, API_SOURCE_LIMITS, isValuePath, recordVariables, requestProblem, type ApiRequestSpec } from "./lib/apiSources/request";

const MAX_SOURCES = 25;
/** An API source's values are read by code from the reply, so the write gate's rule for them takes them as they are. */
const AUTO_ACCEPT = 1;
const objectV = v.union(v.literal("account"), v.literal("contact"));
const methodV = v.union(v.literal("GET"), v.literal("POST"));
const headerV = v.object({ name: v.string(), value: v.string() });
const fieldTypeV = v.union(...API_FIELD_TYPES.map((t) => v.literal(t)));
const fieldDraftV = v.object({ slug: v.optional(v.string()), label: v.string(), path: v.string(), type: fieldTypeV });
const authInV = v.union(v.literal("header"), v.literal("query"));
type Party = "account" | "contact";

const attributeOf = (slug: string) => `custom.${slug}`;
const isEditor = (user: Doc<"users">) => can(user, "dataModel.edit");

/** The record fields a placeholder may name, as the register lists them: each field's api name and the key its row uses. */
async function variablesOf(ctx: QueryCtx, orgId: Id<"organizations">, object: Party) {
  const def = registerListDef(object, resolveObjectDef(STANDARD_OBJECTS[object], (await readPartyDef(ctx, orgId, object)).ext));
  return def.fields.filter((f) => !f.system).map((f) => ({ apiName: f.apiName, fieldId: f.fieldId, label: f.label }));
}

const knownNames = (vars: ReadonlyArray<{ apiName: string }>) => new Set(["id", "title", ...vars.map((x) => x.apiName)]);

export const specOf = (s: Pick<Doc<"apiSources">, "method" | "url" | "body" | "headers" | "auth">): ApiRequestSpec => ({
  method: s.method, url: s.url, ...(s.body ? { body: s.body } : {}), headers: s.headers, ...(s.auth ? { auth: { in: s.auth.in, name: s.auth.name } } : {}),
});

const sourceView = (s: Doc<"apiSources">) => ({
  id: s._id, name: s.name, object: s.object, method: s.method, url: s.url, body: s.body ?? null, headers: s.headers,
  auth: s.auth ? { in: s.auth.in, name: s.auth.name, hint: s.auth.hint } : null,
  fields: s.fields.map((f) => ({ ...f, attribute: attributeOf(f.slug) })), enabled: s.enabled, updatedAt: s.updatedAt,
});

/** A workspace's enabled sources for an object: what objects.describe lists as its methods. */
export async function enabledSources(ctx: QueryCtx, orgId: Id<"organizations">, object: string) {
  if (object !== "account" && object !== "contact") return [];
  const rows = await ctx.db.query("apiSources").withIndex("by_orgId_and_object", (q) => q.eq("orgId", orgId).eq("object", object)).take(MAX_SOURCES);
  return rows.filter((s) => s.enabled).map((s) => ({ id: s._id as string, name: s.name, fields: s.fields }));
}

/** The source an `api_<id>` method names, when it is one of the workspace's enabled sources for that object. */
export async function sourceOfMethod(ctx: QueryCtx, orgId: Id<"organizations">, object: string, method: string): Promise<Doc<"apiSources"> | null> {
  const raw = parseApiMethodName(method);
  const id = raw === null ? null : ctx.db.normalizeId("apiSources", raw);
  const source = id ? await ctx.db.get(id) : null;
  return source && source.orgId === orgId && source.object === object && source.enabled ? source : null;
}

// ───────────────────────────── Admin surface ─────────────────────────────

/** An object's sources and the fields a placeholder can name. Null for anyone who can't change the data model. */
export const list = query({
  args: { object: v.string() },
  handler: async (ctx, args) => {
    const user = await getCurrentUser(ctx);
    if (!user || !isEditor(user) || (args.object !== "account" && args.object !== "contact")) return null;
    const object: Party = args.object;
    const rows = await ctx.db.query("apiSources").withIndex("by_orgId_and_object", (q) => q.eq("orgId", user.orgId).eq("object", object)).take(MAX_SOURCES);
    const vars = await variablesOf(ctx, user.orgId, object);
    return {
      sources: rows.map(sourceView),
      variables: [{ name: "id", label: "Record id" }, { name: "title", label: "Name" }, ...vars.map((x) => ({ name: x.apiName, label: x.label }))],
    };
  },
});

const authDraftV = v.union(v.null(), v.object({ in: authInV, name: v.string(), secret: v.optional(v.string()) }));
const saveArgs = {
  id: v.optional(v.id("apiSources")),
  object: objectV,
  name: v.string(),
  method: methodV,
  url: v.string(),
  body: v.optional(v.string()),
  headers: v.array(headerV),
  auth: authDraftV,
  fields: v.array(fieldDraftV),
};

/** Make or change a source. A new credential is sealed here; one left out keeps the stored one. */
export const save = action({
  args: saveArgs,
  handler: async (ctx, args): Promise<Id<"apiSources">> => {
    const secret = args.auth?.secret?.trim();
    const auth = args.auth === null ? null : {
      in: args.auth.in, name: args.auth.name,
      ...(secret ? { secret: await encryptForStorage(secret), hint: secret.slice(-4) } : {}),
    };
    return ctx.runMutation(internal.apiSources.store, { ...args, auth });
  },
});

export const store = internalMutation({
  args: {
    ...saveArgs,
    auth: v.union(v.null(), v.object({ in: authInV, name: v.string(), secret: v.optional(sealedV), hint: v.optional(v.string()) })),
  },
  handler: async (ctx, args): Promise<Id<"apiSources">> => {
    const user = await requireCap(ctx, "dataModel.edit");
    const existing = args.id ? await ctx.db.get(args.id) : null;
    if (args.id && (!existing || existing.orgId !== user.orgId)) throw new ConvexError("API source not found");
    if (existing && existing.object !== args.object) throw new ConvexError("A source keeps the object it was made for");
    const name = args.name.trim();
    if (!name || name.length > API_SOURCE_LIMITS.name) throw new ConvexError(`Name the source in 1 to ${API_SOURCE_LIMITS.name} characters`);
    const body = args.method === "POST" && args.body?.trim() ? args.body.trim() : undefined;
    const headers = args.headers.map((h) => ({ name: h.name.trim(), value: h.value.trim() })).filter((h) => h.name || h.value);
    const spec: ApiRequestSpec = { method: args.method, url: args.url.trim(), ...(body ? { body } : {}), headers, ...(args.auth ? { auth: { in: args.auth.in, name: args.auth.name.trim() } } : {}) };
    const problem = requestProblem(spec, knownNames(await variablesOf(ctx, user.orgId, args.object)));
    if (problem) throw new ConvexError(problem);
    let auth: Doc<"apiSources">["auth"];
    let authSecret: Doc<"apiSources">["authSecret"];
    if (args.auth) {
      authSecret = args.auth.secret ?? existing?.authSecret;
      if (!authSecret) throw new ConvexError("Enter the credential the API takes");
      auth = { in: args.auth.in, name: args.auth.name.trim(), hint: args.auth.secret ? args.auth.hint ?? "" : existing?.auth?.hint ?? "" };
    }

    if (!args.fields.length || args.fields.length > API_SOURCE_LIMITS.fields) throw new ConvexError(`Map 1 to ${API_SOURCE_LIMITS.fields} values of the reply`);
    const kept = new Map((existing?.fields ?? []).map((f) => [f.slug, f]));
    const taken = await takenSlugs(ctx, user.orgId, args.object);
    const fields: Doc<"apiSources">["fields"] = [];
    for (const f of args.fields) {
      const label = f.label.trim();
      if (!label || label.length > API_SOURCE_LIMITS.label) throw new ConvexError(`Name each field in 1 to ${API_SOURCE_LIMITS.label} characters`);
      if (!isValuePath(f.path)) throw new ConvexError(`"${f.path}" is not a path into the reply. Write it like data.company.employees or items[0].name.`);
      if (f.slug !== undefined) {
        const before = kept.get(f.slug);
        if (!before) throw new ConvexError(`${label} is not a field of this source`);
        if (before.type !== f.type) throw new ConvexError(`${label} keeps its type: its values are already recorded. Map a new field for another type.`);
        fields.push({ slug: f.slug, label, path: f.path.trim(), type: f.type });
        continue;
      }
      const slug = await freeSlug(ctx, user.orgId, label, taken);
      taken.add(slug);
      fields.push({ slug, label, path: f.path.trim(), type: f.type });
    }
    if (new Set(fields.map((f) => f.slug)).size !== fields.length) throw new ConvexError("Map each field once");

    const now = Date.now();
    const doc = {
      orgId: user.orgId, name, object: args.object, method: args.method, url: spec.url, ...(body ? { body } : {}), headers, ...(auth ? { auth, authSecret } : {}),
      fields, enabled: existing?.enabled ?? true, createdBy: existing?.createdBy ?? user._id, createdAt: existing?.createdAt ?? now, updatedAt: now,
    };
    let id: Id<"apiSources">;
    if (existing) {
      await ctx.db.replace(existing._id, doc);
      id = existing._id;
    } else {
      const count = await ctx.db.query("apiSources").withIndex("by_orgId_and_object", (q) => q.eq("orgId", user.orgId)).take(MAX_SOURCES + 1);
      if (count.length >= MAX_SOURCES) throw new ConvexError(`A workspace can have ${MAX_SOURCES} API sources`);
      id = await ctx.db.insert("apiSources", doc);
    }
    await registerTypedCustomFields(
      ctx, user.orgId, args.object,
      Object.fromEntries(fields.map((f) => [attributeOf(f.slug), f.type === "number" ? 0 : f.type === "boolean" ? false : ""])),
      Object.fromEntries(fields.map((f) => [attributeOf(f.slug), f.label])),
    );
    const dropped = (existing?.fields ?? []).filter((f) => !fields.some((x) => x.slug === f.slug)).map((f) => attributeOf(f.slug));
    await setRules(ctx, user, args.object, fields.map((f) => attributeOf(f.slug)), dropped);
    await ctx.db.insert("operationAuditLog", { orgId: user.orgId, userId: user._id, verb: "do", operation: existing ? "api_source.update" : "api_source.create", status: "applied", details: { id, name, host: new URL(spec.url.replace(/\{\{[^}]*\}\}/g, "x")).host }, createdAt: now });
    return id;
  },
});

/** Slugs a new field must not take: the object's custom fields, AI fields, other sources' and any the ledger or a rule has used. */
async function takenSlugs(ctx: QueryCtx, orgId: Id<"organizations">, object: Party): Promise<Set<string>> {
  const taken = new Set<string>();
  const { ext } = await readPartyDef(ctx, orgId, object);
  for (const f of resolveObjectDef(STANDARD_OBJECTS[object], ext).fields) if (f.apiName.startsWith("custom.")) taken.add(f.apiName.slice("custom.".length));
  for (const a of await ctx.db.query("researchAgents").withIndex("by_orgId_and_slug", (q) => q.eq("orgId", orgId)).take(100)) taken.add(a.slug);
  for (const r of await ctx.db.query("canonAutoAcceptRules").withIndex("by_orgId", (q) => q.eq("orgId", orgId)).take(500)) {
    if (r.attribute.startsWith("custom.")) taken.add(r.attribute.slice("custom.".length));
  }
  return taken;
}

/** A slug for a new field that nothing has used: a deleted field's values stay in the ledger, and would show under it. */
async function freeSlug(ctx: QueryCtx, orgId: Id<"organizations">, label: string, taken: Set<string>): Promise<string> {
  for (;;) {
    const slug = agentSlug(label, taken);
    const used = await ctx.db.query("facts").withIndex("by_orgId_attribute_observedAt", (q) => q.eq("orgId", orgId).eq("attribute", attributeOf(slug))).first();
    if (!used) return slug;
    taken.add(slug);
  }
}

/**
 * The write gate's rules for a source's fields: its values are accepted as they come (the code read them from the
 * reply, so there is nothing for Jev to check), and a field it no longer maps stops being accepted. Only someone who
 * may change the write gate turns a rule on; everyone else's fields wait in Fact Review.
 */
async function setRules(ctx: MutationCtx, user: Doc<"users">, object: Party, on: readonly string[], off: readonly string[]) {
  const rules = await ctx.db.query("canonAutoAcceptRules").withIndex("by_orgId", (q) => q.eq("orgId", user.orgId)).take(500);
  const mayGate = can(user, "writeGate.edit");
  const now = Date.now();
  for (const attribute of [...on, ...off]) {
    const enabled = on.includes(attribute) && mayGate;
    const existing = rules.find((r) => r.sourceKind === "enrichment" && r.entityType === object && r.attribute === attribute);
    if (existing) {
      if (existing.enabled !== enabled || (enabled && existing.minConfidence !== AUTO_ACCEPT)) await ctx.db.patch(existing._id, { enabled, minConfidence: enabled ? AUTO_ACCEPT : existing.minConfidence, updatedBy: user._id, updatedAt: now });
    } else if (enabled) {
      await ctx.db.insert("canonAutoAcceptRules", { orgId: user.orgId, sourceKind: "enrichment", entityType: object, attribute, minConfidence: AUTO_ACCEPT, enabled: true, updatedBy: user._id, updatedAt: now });
    }
  }
}

async function ownSource(ctx: MutationCtx, user: Doc<"users">, id: Id<"apiSources">) {
  const source = await ctx.db.get(id);
  if (!source || source.orgId !== user.orgId) throw new ConvexError("API source not found");
  return source;
}

/** Turn a source's method off or on. Off, no record page, agent or API call can run it. */
export const setEnabled = mutation({
  args: { id: v.id("apiSources"), enabled: v.boolean() },
  handler: async (ctx, args) => {
    const user = await requireCap(ctx, "dataModel.edit");
    const source = await ownSource(ctx, user, args.id);
    await ctx.db.patch(source._id, { enabled: args.enabled, updatedAt: Date.now() });
    return null;
  },
});

/** Delete a source. Its fields and the values it recorded stay; its write-gate rules turn off. */
export const remove = mutation({
  args: { id: v.id("apiSources") },
  handler: async (ctx, args) => {
    const user = await requireCap(ctx, "dataModel.edit");
    const source = await ownSource(ctx, user, args.id);
    // Turning a rule off only narrows the gate, so anyone who may delete the source may.
    const rules = await ctx.db.query("canonAutoAcceptRules").withIndex("by_orgId", (q) => q.eq("orgId", user.orgId)).take(500);
    const now = Date.now();
    for (const f of source.fields) {
      const rule = rules.find((r) => r.sourceKind === "enrichment" && r.entityType === source.object && r.attribute === attributeOf(f.slug) && r.enabled);
      if (rule) await ctx.db.patch(rule._id, { enabled: false, updatedBy: user._id, updatedAt: now });
    }
    await ctx.db.delete(source._id);
    await ctx.db.insert("operationAuditLog", { orgId: user.orgId, userId: user._id, verb: "do", operation: "api_source.delete", status: "applied", details: { id: source._id, name: source.name }, createdAt: now });
    return null;
  },
});

// ───────────────────────────── Calling a source ─────────────────────────────

/** What a test of a draft needs: the fields a placeholder may name, and the stored credential of the source it edits. */
export const testContext = internalQuery({
  args: { object: objectV, id: v.optional(v.id("apiSources")) },
  handler: async (ctx, args) => {
    const user = await requireUser(ctx);
    if (!isEditor(user)) throw new ConvexError(refusal("dataModel.edit"));
    const source = args.id ? await ctx.db.get(args.id) : null;
    if (args.id && (!source || source.orgId !== user.orgId)) throw new ConvexError("API source not found");
    return { variables: await variablesOf(ctx, user.orgId, args.object), sealed: source?.authSecret ?? null };
  },
});

/** A method call's source, the record's variables and the stored credential, after objects.admitRole admitted the role. */
export const callContext = internalQuery({
  args: { object: objectV, method: v.string() },
  handler: async (ctx, args) => {
    const user = await requireUser(ctx);
    const source = await sourceOfMethod(ctx, user.orgId, args.object, args.method);
    if (!source) throw new ConvexError(`${args.object} has no method ${args.method}; objects.describe lists its methods`);
    return {
      source: { id: source._id, name: source.name, spec: specOf(source), fields: source.fields },
      sealed: source.authSecret ?? null,
      variables: await variablesOf(ctx, user.orgId, args.object),
    };
  },
});

/** Propose a call's values through the write gate, as the caller, under the source's label. */
export const submit = internalMutation({
  args: { sourceId: v.id("apiSources"), facts: v.array(proposedFactValidator), admitted: v.array(v.string()) },
  handler: async (ctx, args) => {
    const user = await requireUser(ctx);
    const source = await ctx.db.get(args.sourceId);
    if (!source || source.orgId !== user.orgId || !source.enabled) throw new ConvexError("API source not found");
    const out = await submitProposalBatch(ctx, {
      attribution: { kind: "user", orgId: user.orgId, userId: user._id, label: apiSourceLabel(source._id) },
      sourceKind: "enrichment",
      title: `${source.name}: ${args.facts.length} value${args.facts.length === 1 ? "" : "s"}`,
      reason: `API source "${source.name}"`,
      facts: args.facts,
      admitted: args.admitted,
      // Read by code from the reply (lib/apiSources/request.ts readPath), not by a model: exact.
      reads: args.facts.map(() => 1),
      knownCustomOnly: true,
    });
    return { proposed: out.proposed, unchanged: out.unchanged, rejected: out.rejected.map((r) => ({ attribute: r.attribute, reason: r.reason })) };
  },
});

export type SourceCall = {
  ok: true; status: number; method: string; display: string;
  values: Array<{ slug: string; label: string; path: string; value: string | number | boolean | null; reason: string | null; evidence: string | null }>;
} | { ok: false; display: string | null; error: string };

/**
 * Run an `api_<id>` method on one company or person (objects.callScoped, after admitRole): read the record as the
 * caller sees it, call the source, and propose what it answered. `admitted` holds the record when the caller sees it.
 */
export async function runApiMethod(ctx: ActionCtx, call: { object: Party; id: string; method: string }, caller: ActionCaller, admitted: readonly string[]): Promise<MethodResult> {
  if (!admitted.includes(call.id)) return { status: "invalid", id: call.id, errors: [{ message: "Record not found" }] };
  const context: { source: { id: Id<"apiSources">; name: string; spec: ApiRequestSpec; fields: Doc<"apiSources">["fields"] }; sealed: string | null; variables: Array<{ apiName: string; fieldId: string }> } =
    await ctx.runQuery(internal.apiSources.callContext, { object: call.object, method: call.method });
  const page = await callerClient(ctx, caller).listRegister(caller.orgId, call.object, { filter: [{ field: "id", op: "eq", value: call.id }], limit: 1 });
  const row = page.rows[0];
  if (!row) return { status: "invalid", id: call.id, errors: [{ message: "Record not found" }] };
  const result: SourceCall = await ctx.runAction(internal.apiSourceActions.callSource, {
    name: context.source.name, spec: { ...context.source.spec, headers: [...context.source.spec.headers] }, fields: context.source.fields,
    vars: recordVariables(row, context.variables), ...(context.sealed ? { sealed: context.sealed } : {}),
  });
  if (!result.ok) return { status: "invalid", id: call.id, errors: [{ message: result.error }] };
  const facts = result.values.filter((x) => x.value !== null && x.evidence !== null).map((x) => ({
    entityType: call.object, recordId: call.id, attribute: attributeOf(x.slug), value: x.value as string | number | boolean, evidence: x.evidence!, confidence: 1,
  }));
  const shown = result.values.map(({ label, path, value, reason }) => ({ label, path, value, reason }));
  if (!facts.length) return { status: "unchanged", id: call.id, value: { request: `${result.method} ${result.display}`, status: result.status, values: shown, proposed: 0 } };
  const targets = await admitProposalTargets(ctx, caller.orgId as Id<"organizations">, caller.userId as Id<"users">, facts);
  const out: { proposed: number; unchanged: number; rejected: Array<{ attribute: string; reason: string }> } =
    await ctx.runMutation(internal.apiSources.submit, { sourceId: context.source.id, facts, admitted: targets });
  return {
    status: out.proposed ? "applied" : "unchanged", id: call.id,
    value: { request: `${result.method} ${result.display}`, status: result.status, values: shown, ...out },
  };
}
