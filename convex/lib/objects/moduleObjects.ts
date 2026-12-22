/**
 * A module's records served as Canon objects (docs/module-objects.md, D3): describe, list, read and call for the object
 * `module.<slug>.<collection>`. Every answer comes from the module's scope (lib/modules/scope.ts) as the caller; this
 * file maps names and shapes, and decides nothing about access.
 */
import { ConvexError } from "convex/values";
import { jsonSchema } from "../../../modules/kernel/schema.ts";
import { moduleMethods, moduleObjectName, parseModuleObject, type ModuleMethod } from "../../../modules/kernel/objects.ts";
import type { AgentMode, CollectionDecl } from "../../../modules/kernel/manifest.ts";
import type { ModuleDoc, ModuleScope } from "../modules/scope";
import type { MethodResult } from "./methods.ts";

export type ModuleMethodResult = MethodResult | { status: "proposed"; id?: string; patchPlanId: string };
/** A call on a module's record or, for a create, on its object. `expectedVersion` is the version the caller read. */
export type ModuleCall = { object: string; id?: string; method: string; args?: Record<string, unknown>; expectedVersion?: number; reason?: string };

export function requireModuleObject(object: string): { module: string; collection: string } {
  const named = parseModuleObject(object);
  if (!named) throw new ConvexError(`${object} is not a module's object; name one as module.<slug>.<collection>.`);
  return named;
}

/** The collection an object names, in a module's scope: refused when the module has none by that name. */
export function collectionIn(scope: ModuleScope, object: string): { collection: string; decl: CollectionDecl } {
  const { collection } = requireModuleObject(object);
  if (!Object.hasOwn(scope.manifest.collections, collection)) throw new ConvexError(`${scope.manifest.title} has no collection ${collection}.`);
  return { collection, decl: scope.manifest.collections[collection]! };
}

export type DescribedModuleMethod = {
  name: string; source: "module"; label: string; target: "record" | "object"; kind: "write"; latency: "sync"; risk: "dangerous";
  /** As the module declares it: "propose" makes a patch plan a person approves, "human" refuses an agent. */
  agent: AgentMode; reason?: string; guards: string[]; from?: readonly string[]; allowed: boolean; args: Record<string, unknown>;
};

/** A transition that records where a person ran it (`evidence`) runs only from the web app, never by this path. */
const webOnly = (m: ModuleMethod) => "evidence" in m.decl && !!m.decl.evidence?.length;
const describeMethod = (scope: ModuleScope, m: ModuleMethod): DescribedModuleMethod => ({
  name: m.name, source: "module", label: m.decl.label, target: m.target, kind: "write", latency: "sync", risk: "dangerous",
  agent: m.agent.mode, ...(webOnly(m) ? { reason: "It records where a person runs it, so it runs only in the web app." } : m.agent.reason ? { reason: m.agent.reason } : {}),
  guards: (m.decl.guards ?? []).map((g) => g.message), ...("from" in m.decl ? { from: m.decl.from } : {}),
  allowed: !webOnly(m) && scope.admission({ ...m.decl, agent: m.agent.mode, ...(m.agent.reason ? { reason: m.agent.reason } : {}) }) === null, args: jsonSchema(m.args),
});

export function describeModuleObject(scope: ModuleScope, object: string) {
  const { collection, decl } = collectionIn(scope, object);
  const { manifest } = scope;
  return {
    apiName: object, label: decl.label ?? collection, source: "module" as const, module: { id: manifest.id, title: manifest.title, version: manifest.version },
    schema: jsonSchema(decl.schema), owner: decl.owner ?? null, title: decl.title ?? null,
    /** A set's docs are listed under one doc of this object, named by `parent`. */
    parent: decl.setOf ? moduleObjectName(manifest.id, decl.setOf.parent) : null,
    methods: moduleMethods(manifest, collection).map((m) => describeMethod(scope, m)),
  };
}

const recordOf = (object: string, doc: ModuleDoc) => ({ object, id: doc.key, version: doc.version, values: doc.data, owner: doc.owner, parent: doc.parentKey, createdAt: doc.createdAt, updatedAt: doc.updatedAt });
export type ModuleRecord = ReturnType<typeof recordOf>;

export async function listModuleRecords(scope: ModuleScope, object: string, at: { parent?: string; cursor?: string; limit?: number }): Promise<{ rows: ModuleRecord[]; nextCursor: string | null }> {
  const { collection } = collectionIn(scope, object);
  const page = await scope.page(collection, at);
  return { rows: page.docs.map((d) => recordOf(object, d)), nextCursor: page.cursor };
}

export async function readModuleRecord(scope: ModuleScope, object: string, id: string): Promise<ModuleRecord | null> {
  const doc = await scope.doc(collectionIn(scope, object).collection, id);
  return doc && recordOf(object, doc);
}

const invalid = (field: string, message: string): ModuleMethodResult => ({ status: "invalid", errors: [{ field, message }] });
const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

/** Run a method through the scope's own op or transition, which admits the caller, judges the guards and writes. */
export async function callModuleMethod(scope: ModuleScope, call: ModuleCall): Promise<ModuleMethodResult> {
  const { collection } = collectionIn(scope, call.object);
  const method = moduleMethods(scope.manifest, collection).find((m) => m.name === call.method);
  if (!method) throw new ConvexError(`${call.object} has no method ${call.method}; canon_describe_object lists its methods.`);
  const { id, expectedVersion } = call, args = call.args ?? {};
  if (method.target === "object") {
    if (id !== undefined) return invalid("id", `${method.decl.label} makes a record, so it takes no id.`);
  } else {
    if (id === undefined) return invalid("id", `${method.decl.label} runs on one record: pass its id.`);
    if (expectedVersion === undefined) return invalid("expectedVersion", "Pass the version you read as expectedVersion.");
    const seen = await scope.peek(collection, id);
    if (!seen) throw new ConvexError(`${collection} has no ${id} you can see.`);
    if (seen.version !== expectedVersion) return { status: "conflict", id, version: seen.version, errors: [{ message: "This record changed since you read it. Read it again and retry." }] };
  }
  if (method.ref.kind === "transition") {
    const out = await scope.transition(method.ref.machine, method.ref.name, { key: id!, expect: expectedVersion!, args, ...(call.reason ? { reason: call.reason } : {}) });
    if ("proposed" in out) return { status: "proposed", id, patchPlanId: out.proposed };
    return { status: "applied", id: out.key, version: out.version, value: { state: out.state, ...(out.created ? { created: out.created } : {}) } };
  }
  const { data, unset, parentKey } = args;
  const extra = Object.keys(args).filter((k) => !Object.hasOwn(method.args.value, k));
  if (extra.length) return invalid(`args.${extra[0]}`, `${method.decl.label} takes no ${extra.join(", ")}.${Object.hasOwn(method.args.value, "data") ? " An op's fields go in args.data." : ""}`);
  if (data !== undefined && !isRecord(data)) return invalid("args.data", "data is an object of field values.");
  if (unset !== undefined && !(Array.isArray(unset) && unset.every((x) => typeof x === "string"))) return invalid("args.unset", "unset is a list of field names.");
  if (parentKey !== undefined && typeof parentKey !== "string") return invalid("args.parentKey", "parentKey is a record's id.");
  const out = await scope.op(method.ref.op, { key: id, expect: expectedVersion, data, unset: unset as string[] | undefined, parentKey });
  if ("proposed" in out) return { status: "proposed", ...(id !== undefined ? { id } : {}), patchPlanId: out.proposed };
  if ("deleted" in out) return { status: "applied", id: out.key };
  return { status: "applied", id: out.key, version: out.version, ...(method.target === "object" ? { created: { object: call.object, id: out.key } } : {}) };
}
