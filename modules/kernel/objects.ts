/**
 * A module's collections as Canon objects (docs/module-objects.md, D1–D2): the object `module.<slug>.<collection>`,
 * whose methods are the ops and transitions the manifest already declares for that collection. Nothing here is a second
 * declaration, and nothing here admits a caller: convex/lib/modules/scope.ts does, when it describes and runs one.
 *
 * Pure: no database access, no Node-only imports.
 */
import { agentModeOf } from "./machines.ts";
import { moduleSlug, type AgentMode, type ModuleManifest, type OpDecl, type TransitionDecl } from "./manifest.ts";
import type { FieldSpec, ObjectValidator } from "./schema.ts";

export const MODULE_OBJECT = /^module\.([a-z0-9][a-z0-9-]{0,62})\.([A-Za-z][A-Za-z0-9_]{0,63})$/;
export const moduleObjectName = (moduleId: string, collection: string) => `module.${moduleSlug(moduleId)}.${collection}`;
export function parseModuleObject(object: string): { module: string; collection: string } | null {
  const m = MODULE_OBJECT.exec(object);
  return m && { module: m[1]!, collection: m[2]! };
}

/** The two kinds of module method, as `op:<name>` and `transition:<machine>.<name>`. */
export type ModuleMethodRef = { kind: "op"; op: string } | { kind: "transition"; machine: string; name: string };
export function parseModuleMethod(method: string): ModuleMethodRef | null {
  if (method.startsWith("op:")) return method.length > 3 ? { kind: "op", op: method.slice(3) } : null;
  if (!method.startsWith("transition:")) return null;
  const rest = method.slice("transition:".length), dot = rest.indexOf(".");
  return dot > 0 && dot < rest.length - 1 ? { kind: "transition", machine: rest.slice(0, dot), name: rest.slice(dot + 1) } : null;
}

export type ModuleMethod = {
  name: string;
  ref: ModuleMethodRef;
  /** A create runs on the object; every other method on one record. */
  target: "record" | "object";
  decl: OpDecl | TransitionDecl;
  agent: { mode: AgentMode; reason?: string };
  args: ObjectValidator;
};

const NO_ARGS: ObjectValidator = { type: "object", value: {} };
const field = (fieldType: FieldSpec["fieldType"], label: string, optional = false): FieldSpec => ({ fieldType, label, optional });

/** What an op takes: its fields under `data`, the optional ones an update may clear in `unset`, and a set doc's parent. */
function opArgs(m: ModuleManifest, op: OpDecl): ObjectValidator {
  if (op.kind === "delete") return NO_ARGS;
  const c = m.collections[op.collection]!;
  const fields = (op.fields ?? []).flatMap((f) => (c.schema.value[f] ? [[f, c.schema.value[f]!] as const] : []));
  const data = field({ type: "object", value: Object.fromEntries(fields.map(([f, spec]) => [f, op.kind === "update" ? { ...spec, optional: true } : spec])) }, "The fields it writes", op.kind === "update");
  const clears = op.kind === "update" && fields.some(([, spec]) => spec.optional);
  return { type: "object", value: {
    data,
    ...(clears ? { unset: field({ type: "array", value: { type: "string" } }, "Optional fields to clear", true) } : {}),
    ...(op.kind === "create" && c.setOf ? { parentKey: field({ type: "string" }, `The ${c.setOf.parent} doc it belongs to`) } : {}),
  } };
}

/** Whether a member can ever run it: one only Canon runs, or only as another move's effect, or only a visitor, is no method. */
const forMembers = (decl: { roles: readonly string[]; system?: true }) => !decl.system && decl.roles.some((r) => r !== "visitor");

/** The methods of one collection's records, in the manifest's order: its ops, then its machines' transitions. */
export function moduleMethods(m: ModuleManifest, collection: string): ModuleMethod[] {
  const ops = Object.entries(m.ops).filter(([, op]) => op.collection === collection && forMembers(op)).map(([op, decl]): ModuleMethod => ({
    name: `op:${op}`, ref: { kind: "op", op }, target: decl.kind === "create" ? "object" : "record", decl,
    agent: { mode: decl.agent, ...(decl.reason ? { reason: decl.reason } : {}) }, args: opArgs(m, decl),
  }));
  const moves = Object.entries(m.machines ?? {}).filter(([, mc]) => mc.collection === collection).flatMap(([machine, mc]) =>
    Object.entries(mc.transitions).filter(([, t]) => forMembers(t)).map(([name, decl]): ModuleMethod => {
      const { mode, reason } = agentModeOf(m, machine, name);
      return { name: `transition:${machine}.${name}`, ref: { kind: "transition", machine, name }, target: "record", decl, agent: { mode, ...(reason ? { reason } : {}) }, args: decl.args ?? NO_ARGS };
    }));
  return [...ops, ...moves];
}
