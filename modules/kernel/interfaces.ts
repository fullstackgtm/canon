/**
 * Canon's shared interfaces (docs/module-objects.md, D8): the names several modules may provide, each with one contract.
 * A module that asks for one in `needs` gets a provider without naming it, so a provider can be replaced. An interface
 * outside this list means nothing without its module: `uses` names those by module id.
 *
 * A contract is frozen once a release carries it. A change ships as the next version beside it.
 *
 * Pure: no database access, no Node-only imports.
 */
import type { ArgType, ModuleManifest } from "./manifest.ts";
import type { FieldSpec } from "./schema.ts";

type InterfaceField = { type: "string" | "number" | "boolean"; required: boolean; label: string };
export type SharedInterface = {
  /** What it lists, as an admin chooses a source of it. */
  label: string;
  kind: "list";
  args: Readonly<Record<string, ArgType>>;
  fields: Readonly<Record<string, InterfaceField>>;
};

export const INTERFACES = {
  "callTasks.v1": {
    label: "Call tasks",
    kind: "list",
    args: {},
    fields: {
      contact: { type: "string", required: true, label: "Canon's id of the person to call" },
      contactName: { type: "string", required: false, label: "Their name, for display" },
      dueDay: { type: "string", required: true, label: "The day it is due, YYYY-MM-DD" },
      sequence: { type: "string", required: true, label: "The provider's own reference to the plan the task belongs to" },
    },
  },
  /** Read by Canon itself: what marking a deal lost offers (convex/dealClosing.ts). */
  "dealReasons.v1": {
    label: "Reasons a deal was won or lost",
    kind: "list",
    args: {},
    fields: {
      label: { type: "string", required: true, label: "The reason, as a person picks it" },
      applies: { type: "string", required: true, label: "What it explains: win, loss or both" },
    },
  },
  /**
   * The follow-ups still planned to these people, and on each of their docs how they ended. Read by Canon itself, so nobody is told to follow up with someone
   * whose follow-ups are planned, and someone whose follow-ups ended unanswered comes back (convex/lib/unanswered.ts).
   */
  "followUps.v1": {
    label: "Planned follow-ups",
    kind: "list",
    args: { contacts: "string[]" },
    fields: {
      contact: { type: "string", required: true, label: "Canon's id of the person" },
      rep: { type: "string", required: false, label: "The member who follows up" },
      finishReason: { type: "string", required: false, label: "Why they ended: \"completed\" means every step was done and nobody answered, \"replied\" that they did" },
      startedAt: { type: "number", required: false, label: "When they started (ms): an answer since then is an answer to them" },
    },
  },
  /**
   * What the caller has to do in a module, each about one person and due on a day of `from` to `to`, the longest overdue
   * first. Read by Canon itself, from every module that is on, for Home and My work (convex/moduleTasks.ts),
   * which list only docs the caller owns. A transition named `done` on the docs' machine, one that asks for and sends
   * nothing, is what ticks one off there.
   */
  "dueTasks.v1": {
    label: "Tasks that are due",
    kind: "list",
    args: { from: "string", to: "string" },
    fields: {
      contact: { type: "string", required: true, label: "Canon's id of the person it is about" },
      dueDay: { type: "string", required: true, label: "The day it is due, YYYY-MM-DD" },
      kind: { type: "string", required: true, label: "manual_email, linkedin_task or call for a message or a call. Anything else shows its note" },
      note: { type: "string", required: false, label: "What to do, in a person's words" },
      sequence: { type: "string", required: false, label: "The provider's own reference to the plan the task belongs to" },
    },
  },
} as const satisfies Record<string, SharedInterface>;
export type InterfaceName = keyof typeof INTERFACES;
export const isInterface = (name: string): name is InterfaceName => Object.hasOwn(INTERFACES, name);
export const interfaceOf = (name: InterfaceName): SharedInterface => INTERFACES[name];

/** The scalar a doc's field holds, or null for one no contract can name. A ref reads as the id it holds, a choice as its value. */
function scalarOf(spec: FieldSpec): InterfaceField["type"] | null {
  const t = spec.fieldType;
  if (t.type === "string" || t.type === "ref" || (t.type === "union" && t.value.every((v) => v.type === "literal" && typeof v.value === "string"))) return "string";
  return t.type === "number" || t.type === "boolean" ? t.type : null;
}

/** Why what `m` provides under a shared interface's name is not that interface; empty when it is, or when `m` provides none. */
export function interfaceProblems(m: Pick<ModuleManifest, "provides" | "views" | "collections">, name: InterfaceName): string[] {
  const p = m.provides?.[name], contract = interfaceOf(name);
  if (!p) return [];
  const v = m.views[p.view], c = v && m.collections[v.collection];
  if (!v || !c) return [`provides.${name} has no view to read`];
  const out: string[] = [];
  if (v.kind !== contract.kind) out.push(`provides.${name} must be a ${contract.kind} view`);
  const args = v.args ?? {}, names = new Set([...Object.keys(args), ...Object.keys(contract.args)]);
  for (const k of names) if (args[k] !== contract.args[k]) out.push(contract.args[k] ? `provides.${name} must take ${k} as a ${contract.args[k]}` : `provides.${name} takes ${k}, which the interface has no argument for`);
  for (const [f, want] of Object.entries(contract.fields)) {
    const spec = p.fields.includes(f) ? c.schema.value[f] : undefined;
    if (!spec) { if (want.required) out.push(`provides.${name} needs the field ${f}: ${want.label}`); continue; }
    if (scalarOf(spec) !== want.type) out.push(`provides.${name}.${f} must be a ${want.type}`);
    if (want.required && spec.optional) out.push(`provides.${name}.${f} must be required`);
  }
  return out;
}

/** Whether `m` provides a shared interface as its contract says. */
export const conforms = (m: Pick<ModuleManifest, "provides" | "views" | "collections">, name: InterfaceName) => m.provides?.[name] !== undefined && interfaceProblems(m, name).length === 0;

/** `since`: when the module first came to the workspace. An upgrade doesn't move it, so it can't change who serves. */
export type Provider = { moduleId: string; on: boolean; conforms: boolean; since: number };
export type Resolved = { moduleId: string } | { missing: "not_installed" | "off" | "not_provided" };
/**
 * The module that serves an interface (D10). An admin's choice and only it: a chosen module that is gone, off or no
 * longer provides it answers why, never another in its place. With no choice, the first installed that is on.
 */
export function resolveProvider(providers: readonly Provider[], chosen: string | null): Resolved {
  if (chosen !== null) {
    const p = providers.find((x) => x.moduleId === chosen);
    return !p ? { missing: "not_installed" } : !p.on ? { missing: "off" } : !p.conforms ? { missing: "not_provided" } : { moduleId: p.moduleId };
  }
  const order = (a: Provider, b: Provider) => a.since - b.since || (a.moduleId < b.moduleId ? -1 : 1);
  const able = providers.filter((p) => p.conforms).sort(order);
  const on = able.find((p) => p.on);
  return on ? { moduleId: on.moduleId } : { missing: able.length ? "off" : "not_installed" };
}
