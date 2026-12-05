/**
 * What a record can do beyond a field patch (docs/object-contract.md, D1): each object's methods, declared as data
 * beside its fields, and the two checks every way of running one passes (D4). `admitMethod` decides by the caller's
 * role on the object, and `objects.describe` shows its answer as `allowed`. `admitRecord` then decides by the record.
 * The handlers live in convex/objects.ts, apart from the declarations, so a declaration stays data.
 *
 * Pure: no database access, no Node-only imports.
 */
import { can, refusal } from "../capabilities.ts";
import { isRestricted, lockedFields, may, narrowsReads, type Access, type RecordOp } from "../access.ts";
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
    /** "reads" refuses a role that sees only some records; "rules" refuses a role with any record rule at all. */
    unrestricted?: "reads" | "rules";
    /** Another object whose records the method writes: the operations the role needs on it, and its fields that must not be locked. */
    writes?: { object: string; may: readonly RecordOp[]; unlocked?: readonly string[] };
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

/** The kinds of job a `job` method starts, each read by objects.job from the store it already writes. */
export const JOB_KINDS = ["companyPeople", "dealState"] as const;
export type JobKind = (typeof JOB_KINDS)[number];

const job = { target: "record", kind: "write", latency: "job", risk: "write", agent: "allowed", stability: "preview", since: "2026-12-05" } as const;
const contactFind = (kind: "email" | "phone", noun: string, unlocked: readonly string[], cost: string) => ({
  ...job, access: { may: "edit", row: "visible", unlocked }, cost,
  label: `Find ${noun}`,
  description: `Look up the person's ${noun} and write what is found onto them. Answers done with the lookup's result: found, not_found, already_has_${kind} or limit_reached.`,
  args: { type: "object", value: { accountId: field({ type: "ref", to: "companies" }, "The person's company") } },
}) satisfies MethodDecl;

const findPeople = {
  ...job, capability: "imports.run",
  access: { may: "read", row: "visible", unrestricted: "reads", writes: { object: "contact", may: ["create", "edit"], unlocked: ["fullName", "title", "email", "emailStatus", "linkedinUrl"] } },
  label: "Find people",
  description: "Find up to five buyers at the company from its website and public sources, and add them as people. Starts a background run, or answers the run already going; read it with objects.job. The company needs a public website domain.",
  cost: "Reserves up to five people's worth of credits (one per newly kept person, five more per valid work email) and returns what it does not spend. Pass maxCredits only after the person agrees to that reservation; a lower maxCredits answers invalid with the amount.",
  args: { type: "object", value: { maxCredits: field({ type: "number" }, "Credits the person agreed to reserve"), icpId: field({ type: "string" }, "ICP to judge buyers by (default: the company's first)", true) } },
} satisfies MethodDecl;

const regenerateState = {
  ...job, access: { may: "edit", row: "owner", unrestricted: "rules" }, capability: "deals.write",
  label: "Regenerate deal state",
  description: "Read the deal's calls, emails and facts again and rewrite its evidence-backed state. Starts a background run, or answers the run already going; read it with objects.job. Answers done with connected false when the caller has no ChatGPT plan connected.",
  cost: "Runs on the caller's connected ChatGPT plan; spends no workspace credits.",
} satisfies MethodDecl;

/** The core registry: each object's methods by name. */
export const CORE_METHODS = {
  account: { logActivity, findPeople },
  contact: {
    logActivity,
    findEmail: contactFind("email", "work email", ["email", "emailStatus"], "Billed only on a hit, within the workspace's daily and monthly lookup limits. A workspace that connected its own Deepline account is billed by Deepline first. A person who already has an email answers it without a lookup."),
    findPhone: contactFind("phone", "phone number", ["phone"], "Billed only on a hit, within the workspace's daily and monthly phone lookup limits. A person who already has a phone answers it without a lookup."),
  },
  deal: { setRole, removeRole, logActivity, regenerateState },
} as const satisfies Readonly<Record<string, Readonly<Record<string, MethodDecl>>>>;

export type MethodObject = keyof typeof CORE_METHODS;
export type MethodKey = { [O in MethodObject]: `${O}.${keyof (typeof CORE_METHODS)[O] & string}` }[MethodObject];
type JobsOf<O extends MethodObject> = { [N in keyof (typeof CORE_METHODS)[O]]: (typeof CORE_METHODS)[O][N] extends { latency: "job" } ? `${O}.${N & string}` : never }[keyof (typeof CORE_METHODS)[O]];
export type JobMethodKey = { [O in MethodObject]: JobsOf<O> }[MethodObject];
export type SyncMethodKey = Exclude<MethodKey, JobMethodKey>;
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
  const { unlocked = [], unrestricted, writes } = decl.access;
  const barred = writes?.may.find((op) => !may(access, writes.object, op));
  if (writes && barred) return `Your role cannot ${barred} ${writes.object} records`;
  const locked = unlocked.find((f) => lockedFields(access, object).includes(f)) ?? writes?.unlocked?.find((f) => lockedFields(access, writes.object).includes(f));
  if (locked) return `${locked} is hidden or read-only for your role`;
  if (unrestricted === "reads" && narrowsReads(access)) return "Your role sees only some records, so this is not available to it; ask an admin";
  if (unrestricted === "rules" && isRestricted(access)) return "Your role sees only part of some records, so this is not available to it; ask an admin";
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
 * A method's answer. `id` is the target record. A sync method that makes a record names it in `created`. None of
 * today's methods appends to its target's own stream (a deal's roles are edges), so none answers a version. A job
 * method answers `started` with the job objects.job reads, or `done` with its action's result when it finished inside
 * the call.
 */
export type MethodResult =
  | { status: "applied" | "unchanged"; id: string; created?: { object: string; id: string } }
  | { status: "invalid"; id: string; errors: Array<{ field?: string; message: string }> }
  | { status: "started"; id: string; job: { id: string; kind: JobKind } }
  | { status: "done"; id: string; value: unknown };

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
