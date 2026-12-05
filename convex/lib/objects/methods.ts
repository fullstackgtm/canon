/**
 * What a record can do beyond a field patch (docs/object-contract.md, D1): each object's methods, declared as data
 * beside its fields, and the two checks every way of running one passes (D4). `admitMethod` decides by the caller's
 * role on the object, and `objects.describe` shows its answer as `allowed`. `admitRecord` then decides by the record.
 * The handlers live in convex/objects.ts, apart from the declarations, so a declaration stays data.
 *
 * Pure: no database access, no Node-only imports.
 */
import { can, refusal } from "../capabilities.ts";
import { lockedFields, may, narrowsReads, type Access } from "../access.ts";
import { ACTIVITY_OBJECTS } from "../activities.ts";
import { DEAL_ROLES } from "./registry.ts";
import { jsonSchema, type FieldSpec, type ObjectValidator, type ValidatorJSON } from "../../../modules/kernel/schema.ts";
import type { Capability } from "../../../modules/kernel/capabilities.ts";

export type MethodDecl = {
  label: string;
  description: string;
  target: "record" | "records" | "object";
  kind: "read" | "write";
  latency: "sync" | "job";
  access: {
    may: "read" | "edit" | "create" | "delete";
    row: "visible" | "owner";
    unlocked?: readonly string[];
    unrestricted?: true;
  };
  capability?: Capability;
  args?: ObjectValidator;
  returns?: ValidatorJSON;
  risk: "read" | "write" | "dangerous";
  heldAs?: string;
  agent: "allowed" | "human";
  reason?: string;
  cost?: string;
  stability: "preview" | "stable";
  since: string;
};

const field = (fieldType: ValidatorJSON, label: string, optional = false): FieldSpec => ({ fieldType, label, optional });
const choice = (values: readonly string[]): ValidatorJSON => ({ type: "union", value: values.map((value) => ({ type: "literal", value })) });
const people: ValidatorJSON = { type: "ref", to: "people" };
const preview = { target: "record", kind: "write", latency: "sync", agent: "allowed", stability: "preview", since: "2026-12-05" } as const;
const dealPeople = { access: { may: "edit", row: "owner" }, capability: "deals.write" } as const;

const setRole: MethodDecl = {
  ...preview, ...dealPeople, risk: "write",
  label: "Set a person's role",
  description: "Put a person on the deal in a role, or change their role. Executive, N-1, Champion and Signer hold one person: whoever held it stays on the deal as Involved.",
  args: { type: "object", value: { contactId: field(people, "Person"), role: field(choice(DEAL_ROLES), "Role"), reason: field({ type: "string" }, "Reason", true) } },
};

const removeRole: MethodDecl = {
  ...preview, ...dealPeople, risk: "dangerous", heldAs: "canon_deal_roles.remove",
  label: "Take a person off the deal",
  description: "Remove a person and their role from the deal.",
  args: { type: "object", value: { contactId: field({ type: "string" }, "Person") } },
};

const logActivity: MethodDecl = {
  ...preview, access: { may: "read", row: "visible" }, risk: "write",
  label: "Log an activity",
  description: "Save a note, task, call or meeting about this record, and about any other companies, people and deals named. It shows on each one's timeline.",
  args: {
    type: "object", value: {
      kind: field(choice(ACTIVITY_OBJECTS), "Kind"),
      values: field({ type: "record", keys: { type: "string" }, values: field({ type: "any" }, "Value") }, "Field values by apiName"),
      accounts: field({ type: "array", value: { type: "ref", to: "companies" } }, "Also about these companies", true),
      contacts: field({ type: "array", value: people }, "Also about these people", true),
      deals: field({ type: "array", value: { type: "ref", to: "deals" } }, "Also about these deals, by stream id", true),
    },
  },
};

/** The core registry: each object's methods by name. */
export const CORE_METHODS = {
  account: { logActivity },
  contact: { logActivity },
  deal: { setRole, removeRole, logActivity },
} as const satisfies Readonly<Record<string, Readonly<Record<string, MethodDecl>>>>;

export type MethodObject = keyof typeof CORE_METHODS;
export type MethodKey = { [O in MethodObject]: `${O}.${keyof (typeof CORE_METHODS)[O] & string}` }[MethodObject];
export type Method = { object: MethodObject; name: string; key: MethodKey; decl: MethodDecl };

const isMethodObject = (object: string): object is MethodObject => Object.hasOwn(CORE_METHODS, object);

export function methodsOf(object: string): Method[] {
  if (!isMethodObject(object)) return [];
  return Object.entries(CORE_METHODS[object]).map(([name, decl]) => ({ object, name, key: `${object}.${name}` as MethodKey, decl }));
}

export const methodOf = (object: string, name: string): Method | null => methodsOf(object).find((m) => m.name === name) ?? null;

export const allMethods = (): Method[] => Object.keys(CORE_METHODS).flatMap(methodsOf);

/** A method's action in an MCP approval key, `canon_call.<action>`: `<object>_<method in snake case>`, as deal_remove_role. */
export const methodAction = ({ object, name }: { object: string; name: string }) => `${object}_${name.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)}`;

export const methodOfAction = (action: string): Method | null => allMethods().find((m) => methodAction(m) === action) ?? null;

/**
 * Who runs a method: their access (role, rules and field locks), the member as lib.ts withRole loads them (a workspace
 * role's capabilities with it), and the agent client a service token names (lib.ts agentClientOf), null for a person.
 */
export type MethodCaller = { access: Access; member: { role: string; capabilities?: readonly string[] }; agent: string | null };
/** The record a call targets, as its object's resolver read it: whether the caller sees it, and its owner. */
export type MethodRecord = { seen: boolean; ownerId: string | null };

const holds = (caller: MethodCaller, cap: Capability) => can(caller.member, cap);

/** Whether the caller's role may run the method on its object at all, or why not. */
export function admitMethod(caller: MethodCaller, { object, decl }: Method): string | null {
  const { access } = caller;
  if (decl.kind === "write" && access.preview) return `You are viewing as ${access.preview.asName}: changes are off until you exit the preview`;
  if (!may(access, object, decl.access.may)) return `Your role cannot ${decl.access.may} ${object} records`;
  const locked = decl.access.unlocked?.find((f) => lockedFields(access, object).includes(f));
  if (locked) return `${locked} is hidden or read-only for your role`;
  if (decl.access.unrestricted && narrowsReads(access)) return "Your role sees only some records, so this is not available to it; ask an admin";
  if (decl.capability && decl.access.row !== "owner" && !holds(caller, decl.capability)) return refusal(decl.capability);
  if (caller.agent && decl.agent === "human") return `An agent can't ${decl.label.toLowerCase()}: ${decl.reason}`;
  return null;
}

/** Whether the caller may run the method on this record, or why not. A record they do not see reads as missing. */
export function admitRecord(caller: MethodCaller, { decl }: Method, record: MethodRecord | null): string | null {
  if (!record?.seen) return "Record not found";
  if (decl.access.row === "owner" && record.ownerId !== caller.access.userId && !(decl.capability && holds(caller, decl.capability))) {
    return decl.capability ? `${refusal(decl.capability)}, and you don't own this record` : "Only the record's owner can do this";
  }
  return null;
}

/**
 * A sync method's answer. `id` is the target record. A method that makes a record names it in `created`. None of
 * today's methods appends to its target's own stream (a deal's roles are edges), so none answers a version.
 */
export type MethodResult =
  | { status: "applied" | "unchanged"; id: string; created?: { object: string; id: string } }
  | { status: "invalid"; id: string; errors: Array<{ field?: string; message: string }> };

export type DescribedMethod = Pick<MethodDecl, "label" | "description" | "target" | "kind" | "latency" | "risk" | "heldAs" | "agent" | "reason" | "cost" | "stability" | "since"> & {
  name: string;
  allowed: boolean;
  args: Record<string, unknown>;
};

/** An object's methods as `objects.describe` lists them, each `allowed` by admitMethod. */
export function describeMethods(caller: MethodCaller | null, object: string): DescribedMethod[] {
  return methodsOf(object).map((m) => {
    const { label, description, target, kind, latency, risk, heldAs, agent, reason, cost, stability, since, args } = m.decl;
    return {
      name: m.name, label, description, target, kind, latency, risk, agent, stability, since,
      ...(heldAs ? { heldAs } : {}), ...(reason ? { reason } : {}), ...(cost ? { cost } : {}),
      allowed: caller !== null && admitMethod(caller, m) === null,
      args: jsonSchema(args ?? { type: "object", value: {} }),
    };
  });
}
