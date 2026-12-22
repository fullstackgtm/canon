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
import { ConvexError, v, type Infer } from "convex/values";
import { action, internalAction, internalMutation, internalQuery, mutation, query, type ActionCtx, type MutationCtx, type QueryCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { getCurrentUser, memberInOrg, requireCap, requireUser } from "./lib";
import { principalAccess } from "./permissions";
import { can, refusal } from "./lib/capabilities";
import { sealedV } from "./lib/sealed";
import { encryptForStorage } from "./lib/tokenHelpers";
import { readPartyDef, registerTypedCustomFields } from "./canon";
import { resolveObjectDef, STANDARD_OBJECTS } from "./lib/objects/registry";
import { registerListDef, type RegisterListRow } from "./lib/objects/listSpec";
import type { AutomationMark } from "./lib/automations";
import { agentSlug } from "./lib/research/agentLoop";
import { admitProposalTargets, proposedFactValidator, submitProposalBatch } from "./canonGate";
import { apiSourceLabel } from "./lib/agents/attribution";
import { admitMethod, apiSourceMethod, parseApiMethodName, type MethodCaller, type MethodResult } from "./lib/objects/methods";
import { visibleIds } from "./lib/scopedRecordClient";
import { callerClient, principalClient, type ActionCaller } from "./records";
import { REFRESH_SELECTION_MAX, runPool, type Attempt } from "./lib/apiSources/pool";
import { API_FIELD_TYPES, API_SOURCE_LIMITS, isValuePath, recordVariables, requestProblem, requestVariables, type ApiRequestSpec } from "./lib/apiSources/request";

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
  refreshEveryDays: s.refresh?.everyDays ?? null, nextRefreshAt: s.nextRefreshAt ?? null,
  // A refresh that stopped without reporting (a crash, a deploy) reads as over, as refreshAll treats it: it can start again.
  run: s.run ? { ...s.run, running: running(s, Date.now()) } : null,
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
      fields, enabled: existing?.enabled ?? true,
      // An edit keeps the source's schedule and its latest refresh: a refresh still running carries on with the new request.
      ...(existing?.refresh ? { refresh: existing.refresh } : {}), ...(existing?.nextRefreshAt !== undefined ? { nextRefreshAt: existing.nextRefreshAt } : {}),
      ...(existing?.run ? { run: existing.run } : {}),
      createdBy: existing?.createdBy ?? user._id, createdAt: existing?.createdAt ?? now, updatedAt: now,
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

/** A call's source: its request and fields, its stored credential, and the record fields a placeholder may name. */
type CallContext = {
  source: { id: Id<"apiSources">; name: string; spec: ApiRequestSpec; fields: Doc<"apiSources">["fields"] };
  sealed: string | null;
  variables: Array<{ apiName: string; fieldId: string }>;
};
const contextOf = (source: Doc<"apiSources">, variables: CallContext["variables"]): CallContext => ({
  source: { id: source._id, name: source.name, spec: specOf(source), fields: source.fields },
  sealed: source.authSecret ?? null,
  variables: variables.map(({ apiName, fieldId }) => ({ apiName, fieldId })),
});

/** A run of a source as admitRun admitted it: what to call, on which object, and who it runs as. */
export type ApiRun = { context: CallContext; object: Party; caller: ActionCaller };

const runV = v.union(
  v.object({ as: v.literal("refresh"), sourceId: v.id("apiSources"), startedAt: v.number() }),
  v.object({
    as: v.union(v.literal("caller"), v.literal("automation")), orgId: v.id("organizations"), userId: v.id("users"), object: v.string(), method: v.string(),
    args: v.optional(v.record(v.string(), v.any())), maxCredits: v.optional(v.number()),
  }),
);
type RunRequest = Infer<typeof runV>;

/**
 * Admit a run of a source, now: every way a source runs comes through here, so each refuses for the same reasons.
 * - caller: a member objects.admitRole admitted with their agent client (objects.callScoped, with one id or several);
 * - automation: a rule's step, as the rule's approver, checked as when the rule was saved (checkApiStep);
 * - refresh: a refresh of every record, as the admin who started or scheduled it, who must still change the data model.
 * The source must be enabled and the person still a member. Null when a refresh was replaced or its source deleted.
 */
export const admitRun = internalQuery({
  args: { run: runV },
  handler: async (ctx, { run }): Promise<ApiRun | { refused: string } | null> => {
    let source: Doc<"apiSources"> | null;
    let userId: Id<"users">;
    let who: string;
    if (run.as === "refresh") {
      source = await ctx.db.get(run.sourceId);
      if (!source?.run || source.run.startedAt !== run.startedAt || source.run.finishedAt !== undefined) return null;
      if (!source.enabled) return { refused: "The source was turned off" };
      userId = source.run.by;
      who = "The admin who started it";
    } else {
      source = await sourceOfMethod(ctx, run.orgId, run.object, run.method);
      if (!source) return { refused: `${run.object} has no method ${run.method}: the API source was deleted or turned off` };
      userId = run.userId;
      who = run.as === "automation" ? "The rule's approver" : "The caller";
    }
    const user = await memberInOrg(ctx, userId, source.orgId);
    const access = user ? (await principalAccess(ctx, source.orgId, [user._id]))?.[0] : undefined;
    if (!user || !access) return { refused: `${who} is no longer a workspace member` };
    let refused: string | null = null;
    if (run.as === "refresh") {
      refused = can(user, "dataModel.edit")
        ? admitMethod({ access, member: user, agent: null }, { object: source.object, decl: apiSourceMethod(source) })
        : `${user.name ?? who} can no longer change the data model`;
    } else if (run.as === "automation") {
      refused = apiStepProblem(source, { access, member: user, agent: "automation" }, run.args ?? {}, run.maxCredits);
    }
    if (refused) return { refused };
    return {
      context: contextOf(source, await variablesOf(ctx, source.orgId, source.object)), object: source.object,
      caller: { orgId: source.orgId, userId: user._id, name: user.name, role: user.role, ...(user.capabilities ? { capabilities: user.capabilities } : {}), access },
    };
  },
});

/** admitRun from an action, for a run that is refused with an error. */
export async function admitApiRun(ctx: ActionCtx, run: Exclude<RunRequest, { as: "refresh" }>): Promise<ApiRun> {
  const got: ApiRun | { refused: string } | null = await ctx.runQuery(internal.apiSources.admitRun, { run });
  if (!got) throw new ConvexError("API source not found");
  if ("refused" in got) throw new ConvexError(got.refused);
  return got;
}

const markV = v.object({ ruleId: v.string(), depth: v.number() });

/** Propose a call's values through the write gate, as the caller, under the source's label. */
export const submit = internalMutation({
  args: { orgId: v.id("organizations"), userId: v.id("users"), sourceId: v.id("apiSources"), facts: v.array(proposedFactValidator), admitted: v.array(v.string()), automation: v.optional(markV) },
  handler: async (ctx, args) => {
    const source = await ctx.db.get(args.sourceId);
    if (!source || source.orgId !== args.orgId || !source.enabled) throw new ConvexError("API source not found");
    const out = await submitProposalBatch(ctx, {
      attribution: { kind: "user", orgId: args.orgId, userId: args.userId, label: apiSourceLabel(source._id) },
      sourceKind: "enrichment",
      title: `${source.name}: ${args.facts.length} value${args.facts.length === 1 ? "" : "s"}`,
      reason: `API source "${source.name}"`,
      facts: args.facts,
      admitted: args.admitted,
      // Read by code from the reply (lib/apiSources/request.ts readPath), not by a model: exact.
      reads: args.facts.map(() => 1),
      knownCustomOnly: true,
      ...(args.automation ? { automation: args.automation } : {}),
    });
    return { proposed: out.proposed, unchanged: out.unchanged, rejected: out.rejected.map((r) => ({ attribute: r.attribute, reason: r.reason })) };
  },
});

export type SourceCall = {
  ok: true; status: number; method: string; display: string;
  values: Array<{ slug: string; label: string; path: string; value: string | number | boolean | null; reason: string | null; evidence: string | null }>;
} | { ok: false; display: string | null; error: string; retryAfterMs?: number };

/**
 * Run an `api_<id>` method on one company or person (objects.callScoped, or an automation step): read the record as the
 * run's caller sees it, call the source, and propose what it answered. `admitted` holds the record when the caller sees
 * it. `automation`: the rule step running it, whose mark its facts carry.
 */
export async function runApiMethod(ctx: ActionCtx, id: string, run: ApiRun, admitted: readonly string[], automation?: AutomationMark): Promise<MethodResult> {
  if (!admitted.includes(id)) return { status: "invalid", id, errors: [{ message: "Record not found" }] };
  const page = await callerClient(ctx, run.caller).listRegister(run.caller.orgId, run.object, { filter: [{ field: "id", op: "eq", value: id }], limit: 1 });
  const row = page.rows[0];
  if (!row) return { status: "invalid", id, errors: [{ message: "Record not found" }] };
  const [result] = await runPool([row], (r) => tryRow(ctx, run, r, automation));
  return result;
}

/** One try of the source on one register row the caller sees, proposing what it answered as the caller. */
async function tryRow(ctx: ActionCtx, run: ApiRun, row: RegisterListRow, automation?: AutomationMark): Promise<Attempt<MethodResult>> {
  const { context, object, caller } = run;
  const result: SourceCall = await ctx.runAction(internal.apiSourceActions.callSource, {
    name: context.source.name, spec: { ...context.source.spec, headers: [...context.source.spec.headers] }, fields: context.source.fields,
    vars: recordVariables(row, context.variables), ...(context.sealed ? { sealed: context.sealed } : {}),
  });
  if (!result.ok) {
    return { value: { status: "invalid", id: row.id, errors: [{ message: result.error }] }, ...(result.retryAfterMs !== undefined ? { retryAfterMs: result.retryAfterMs } : {}) };
  }
  const facts = result.values.filter((x) => x.value !== null && x.evidence !== null).map((x) => ({
    entityType: object, recordId: row.id, attribute: attributeOf(x.slug), value: x.value as string | number | boolean, evidence: x.evidence!, confidence: 1,
  }));
  const shown = result.values.map(({ label, path, value, reason }) => ({ label, path, value, reason }));
  if (!facts.length) return { value: { status: "unchanged", id: row.id, value: { request: `${result.method} ${result.display}`, status: result.status, values: shown, proposed: 0 } } };
  const orgId = caller.orgId as Id<"organizations">, userId = caller.userId as Id<"users">;
  const targets = await admitProposalTargets(ctx, orgId, userId, facts);
  const out: { proposed: number; unchanged: number; rejected: Array<{ attribute: string; reason: string }> } =
    await ctx.runMutation(internal.apiSources.submit, { orgId, userId, sourceId: context.source.id, facts, admitted: targets, ...(automation ? { automation } : {}) });
  return {
    value: {
      status: out.proposed ? "applied" : "unchanged", id: row.id,
      value: { request: `${result.method} ${result.display}`, status: result.status, values: shown, ...out },
    },
  };
}

const messageOf = (cause: unknown, fallback: string) =>
  cause instanceof ConvexError && typeof cause.data === "string" ? cause.data : cause instanceof Error ? cause.message : fallback;

/** What a run on many records did: each record applied, unchanged, skipped (nothing to ask with, or every value refused), or failed. `error`: the first failure. `skipReason`: why records were skipped, each kind once. */
export type RefreshTally = { records: number; applied: number; unchanged: number; skipped: number; failed: number; error?: string; skipReason?: string; failedIds: string[] };

/**
 * Run a source on many rows the run's caller sees, a few at a time and waiting when the API is busy
 * (lib/apiSources/pool.ts). A row without what the request names (a company with no domain) has nothing to ask: skipped.
 */
async function refreshRows(ctx: ActionCtx, run: ApiRun, rows: readonly RegisterListRow[]): Promise<RefreshTally> {
  const needs = requestVariables(run.context.source.spec);
  const asked = rows.filter((row) => {
    const vars = recordVariables(row, run.context.variables);
    return needs.every((n) => vars[n]?.trim());
  });
  const tally: RefreshTally = { records: rows.length, applied: 0, unchanged: 0, skipped: rows.length - asked.length, failed: 0, failedIds: [] };
  let refused: string | undefined;
  const results = await runPool(asked, async (row): Promise<Attempt<MethodResult>> => {
    try {
      return await tryRow(ctx, run, row);
    } catch (cause) {
      return { value: { status: "invalid", id: row.id, errors: [{ message: messageOf(cause, "failed") }] } };
    }
  });
  results.forEach((out, i) => {
    if (out.status === "applied") tally.applied++;
    else if (out.status === "invalid" || out.status === "conflict") {
      tally.failed++;
      tally.failedIds.push(asked[i].id);
      tally.error ??= `${asked[i].title || asked[i].id}: ${out.errors.map((e) => e.message).join("; ")}`;
    } else {
      // Values came back and the fact gate refused every one: nothing changed, and asking again would not help.
      const { proposed, unchanged, rejected } = ((out as { value?: unknown }).value ?? {}) as { proposed?: number; unchanged?: number; rejected?: Array<{ attribute: string; reason: string }> };
      if (rejected?.length && !proposed && !unchanged) {
        tally.skipped++;
        refused ??= `${asked[i].title || asked[i].id}: ${rejected.map((r) => `${r.attribute} ${r.reason}`).join("; ")}`;
      } else tally.unchanged++;
    }
  });
  const reasons = [...(asked.length < rows.length ? ["missing what the request needs"] : []), ...(refused ? [refused] : [])];
  if (reasons.length) tally.skipReason = reasons.join("; ");
  return tally;
}

/** An automation step's summary of a run (automations.execute records it as the step's detail). */
export function apiStepDetail(name: string, result: MethodResult): string {
  if (result.status === "invalid") throw new ConvexError(result.errors.map((e) => e.message).join("; "));
  const value = (result as { value?: { proposed?: number; rejected?: unknown[] } }).value;
  const rejected = value?.rejected?.length ?? 0;
  if (result.status === "applied") return `Refreshed from ${name}: ${value?.proposed ?? 0} value${value?.proposed === 1 ? "" : "s"} recorded${rejected ? `, ${rejected} refused` : ""}`;
  return `Refreshed from ${name}: nothing changed${rejected ? `, ${rejected} refused` : ""}`;
}

// ───────────────────────────── Refreshing many records ─────────────────────────────
//
// A member refreshes the records they picked in a list (objects.callScoped with ids), or an admin refreshes every
// company or person a source covers, now or on a schedule. Both run the source's method on each record as the person
// who asked: the call a record page makes, through refreshRows.

/**
 * Run a source's method on several companies or people a member picked (a list's selection): objects.callScoped with
 * `ids`, after admitRole and admitRun. Only the records the member's scoped client returns are called, through
 * refreshRows; one they can't see counts as failed. The result's value is the tally.
 */
export async function runApiMethodOnMany(ctx: ActionCtx, ids: readonly string[], run: ApiRun): Promise<MethodResult> {
  const unique = [...new Set(ids.map((id) => id.trim()).filter(Boolean))];
  if (!unique.length || unique.length > REFRESH_SELECTION_MAX) return { status: "invalid", errors: [{ field: "ids", message: `Pass 1 to ${REFRESH_SELECTION_MAX} ids` }] };
  const page = await callerClient(ctx, run.caller).listRegister(run.caller.orgId, run.object, { filter: [{ field: "id", op: "in", value: unique }], limit: unique.length });
  const tally = await refreshRows(ctx, run, page.rows);
  const found = new Set(page.rows.map((r) => r.id));
  const missing = unique.filter((id) => !found.has(id));
  const value: RefreshTally = missing.length
    ? { ...tally, records: tally.records + missing.length, failed: tally.failed + missing.length, failedIds: [...tally.failedIds, ...missing], error: tally.error ?? "Record not found" }
    : tally;
  return { status: "done", value };
}

const DAY_MS = 24 * 60 * 60 * 1000;
export const REFRESH_EVERY_DAYS = [1, 7, 30] as const;
/** Records a refresh of every record reaches, so a large workspace's run ends; the rest wait for the next. */
export const REFRESH_MAX_RECORDS = 5000;
const REFRESH_PAGE = 50;
/** A run that has not reported for this long stopped (a crash, a deploy): another may start. */
export const RUN_STALE_MS = 2 * 60 * 60 * 1000;

const running = (s: Doc<"apiSources">, now: number) => s.run !== undefined && s.run.finishedAt === undefined && s.run.startedAt > now - RUN_STALE_MS;

async function startRun(ctx: MutationCtx, source: Doc<"apiSources">, by: Id<"users">, scheduled: boolean, now: number) {
  await ctx.db.patch(source._id, { run: { startedAt: now, by, scheduled, records: 0, applied: 0, unchanged: 0, skipped: 0, failed: 0 } });
  await ctx.scheduler.runAfter(0, internal.apiSources.refreshPage, { sourceId: source._id, startedAt: now });
}

/** Refresh every record now, as the admin who asks. */
export const refreshAll = mutation({
  args: { id: v.id("apiSources") },
  handler: async (ctx, args) => {
    const user = await requireCap(ctx, "dataModel.edit");
    const source = await ownSource(ctx, user, args.id);
    if (!source.enabled) throw new ConvexError("Turn the source on first");
    const now = Date.now();
    if (running(source, now)) throw new ConvexError("A refresh of every record is already running");
    await startRun(ctx, source, user._id, false, now);
    await ctx.db.insert("operationAuditLog", { orgId: user.orgId, userId: user._id, verb: "do", operation: "api_source.refresh", status: "applied", details: { id: source._id, name: source.name }, createdAt: now });
    return null;
  },
});

/** Refresh every record every `everyDays` days as the admin who sets it, or never (null). */
export const setSchedule = mutation({
  args: { id: v.id("apiSources"), everyDays: v.union(v.null(), v.number()) },
  handler: async (ctx, args) => {
    const user = await requireCap(ctx, "dataModel.edit");
    const source = await ownSource(ctx, user, args.id);
    if (args.everyDays !== null && !(REFRESH_EVERY_DAYS as readonly number[]).includes(args.everyDays)) throw new ConvexError(`Refresh every ${REFRESH_EVERY_DAYS.join(", ")} days, or never`);
    const now = Date.now();
    if (args.everyDays === null) await ctx.db.patch(source._id, { refresh: undefined, nextRefreshAt: undefined, updatedAt: now });
    else await ctx.db.patch(source._id, { refresh: { everyDays: args.everyDays, by: user._id }, nextRefreshAt: now + args.everyDays * DAY_MS, updatedAt: now });
    await ctx.db.insert("operationAuditLog", { orgId: user.orgId, userId: user._id, verb: "do", operation: "api_source.schedule", status: "applied", details: { id: source._id, everyDays: args.everyDays }, createdAt: now });
    return null;
  },
});

/** The cron's hourly turn: start each scheduled refresh that is due, as the admin who scheduled it. */
export const startDueRefreshes = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    const due = await ctx.db.query("apiSources").withIndex("by_nextRefreshAt", (q) => q.gt("nextRefreshAt", 0).lte("nextRefreshAt", now)).take(50);
    for (const source of due) {
      if (!source.refresh) {
        await ctx.db.patch(source._id, { nextRefreshAt: undefined });
        continue;
      }
      await ctx.db.patch(source._id, { nextRefreshAt: now + source.refresh.everyDays * DAY_MS });
      if (source.enabled && !running(source, now)) await startRun(ctx, source, source.refresh.by, true, now);
    }
    return null;
  },
});

export const recordRefresh = internalMutation({
  args: {
    sourceId: v.id("apiSources"), startedAt: v.number(), done: v.boolean(), error: v.optional(v.string()),
    records: v.number(), applied: v.number(), unchanged: v.number(), skipped: v.number(), failed: v.number(),
  },
  handler: async (ctx, args) => {
    const source = await ctx.db.get(args.sourceId);
    if (!source?.run || source.run.startedAt !== args.startedAt || source.run.finishedAt !== undefined) return false;
    const run = source.run;
    await ctx.db.patch(source._id, { run: {
      ...run, records: run.records + args.records, applied: run.applied + args.applied, unchanged: run.unchanged + args.unchanged,
      skipped: run.skipped + args.skipped, failed: run.failed + args.failed,
      ...(args.error && !run.error ? { error: args.error.slice(0, 300) } : {}), ...(args.done ? { finishedAt: Date.now() } : {}),
    } });
    return true;
  },
});

/** One page of a refresh of every record: the next records the admin sees, each run through the source, then the page after. */
export const refreshPage = internalAction({
  args: { sourceId: v.id("apiSources"), startedAt: v.number(), cursor: v.optional(v.string()), seen: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const base = { sourceId: args.sourceId, startedAt: args.startedAt };
    let counts = { records: 0, applied: 0, unchanged: 0, skipped: 0, failed: 0 };
    const run: ApiRun | { refused: string } | null = await ctx.runQuery(internal.apiSources.admitRun, { run: { as: "refresh", ...base } });
    if (run === null) return null;
    if ("refused" in run) {
      await ctx.runMutation(internal.apiSources.recordRefresh, { ...base, ...counts, done: true, error: run.refused });
      return null;
    }
    const seen = args.seen ?? 0;
    let error: string | undefined;
    let next: string | null = null;
    try {
      const page = await principalClient(ctx, run.caller.orgId, [run.caller.access]).listRegister(run.caller.orgId, run.object, {
        limit: Math.min(REFRESH_PAGE, REFRESH_MAX_RECORDS - seen), ...(args.cursor ? { cursor: args.cursor } : {}),
      });
      next = page.nextCursor;
      const tally = await refreshRows(ctx, run, page.rows);
      counts = { records: tally.records, applied: tally.applied, unchanged: tally.unchanged, skipped: tally.skipped, failed: tally.failed };
      error = tally.error;
    } catch (cause) {
      error = messageOf(cause, "The records could not be read");
      next = null;
    }
    const total = seen + counts.records;
    const done = next === null || total >= REFRESH_MAX_RECORDS;
    const kept: boolean = await ctx.runMutation(internal.apiSources.recordRefresh, { ...base, ...counts, done, ...(error ? { error } : {}) });
    if (kept && !done) await ctx.scheduler.runAfter(0, internal.apiSources.refreshPage, { ...base, cursor: next!, seen: total });
    return null;
  },
});

// ───────────────────────────── In automation rules ─────────────────────────────

/** Why a rule may not run a source's method as `caller`: it names arguments or a credit cap, or admitMethod refuses. */
function apiStepProblem(source: Doc<"apiSources">, caller: MethodCaller, args: Record<string, unknown>, maxCredits?: number): string | null {
  if (Object.keys(args).length) return `${apiSourceMethod(source).label} takes no arguments`;
  if (maxCredits !== undefined) return "This method does not use a workspace credit cap";
  return admitMethod(caller, { object: source.object, decl: apiSourceMethod(source) });
}

/**
 * An automation step that runs an API source's method, checked when the rule is saved (automations.ts checkSteps, step):
 * the source is one of the object's enabled sources, and apiStepProblem finds nothing. admitRun checks it again when
 * the step runs.
 */
export async function checkApiStep(ctx: QueryCtx, orgId: Id<"organizations">, caller: MethodCaller, object: string, method: string, args: Record<string, unknown>, maxCredits?: number): Promise<Doc<"apiSources">> {
  const source = await sourceOfMethod(ctx, orgId, object, method);
  if (!source) throw new ConvexError(`${object} has no method ${method}: the API source was deleted or turned off`);
  const problem = apiStepProblem(source, caller, args, maxCredits);
  if (problem) throw new ConvexError(problem);
  return source;
}

/** Run an automation step's API method on its record, as the rule's approver, marked as the rule's write. */
export async function runApiAutomationJob(ctx: ActionCtx, job: { orgId: Id<"organizations">; userId: Id<"users">; object: string; method: string; id: string; args: Record<string, unknown>; maxCredits?: number; mark: AutomationMark }): Promise<string> {
  if (job.object !== "account" && job.object !== "contact") throw new ConvexError(`${job.object} has no method ${job.method}`);
  const run = await admitApiRun(ctx, {
    as: "automation", orgId: job.orgId, userId: job.userId, object: job.object, method: job.method, args: job.args, ...(job.maxCredits !== undefined ? { maxCredits: job.maxCredits } : {}),
  });
  const admitted = await visibleIds(principalClient(ctx, job.orgId, [run.caller.access]), job.orgId, job.object, [job.id]);
  return apiStepDetail(run.context.source.name, await runApiMethod(ctx, job.id, run, [...admitted], job.mark));
}
