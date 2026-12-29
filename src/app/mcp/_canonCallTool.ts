/**
 * canon_call: run one of a record's methods (convex/lib/objects/methods.ts) through objects.callScoped, which admits
 * the caller by role and by record before the method runs. The method's declared risk sets the call's risk, and its
 * approval key is `canon_call.<object>_<method in snake case>`. A dangerous method that does a retired tool's action
 * is also held by that action's old key while a workspace still stores one (lib/mcpApproval.ts workspaceMode).
 */
import { getFunctionName, type FunctionReference } from "convex/server";
import { z } from "zod/v4";
import { api } from "../../../convex/_generated/api.js";
import { API_SOURCE_ACTION, CALL_TOOL, MANUAL_RULE_ACTION, MODULE_ACTIONS } from "../../../convex/lib/mcpApproval.ts";
import { ACTIVITY_TARGET_OBJECTS } from "../../../convex/lib/activities.ts";
import { allMethods, CORE_METHODS, CUSTOM, JOB_KINDS, callableMethodOf, methodAction, type MethodKey } from "../../../convex/lib/objects/methods.ts";
import { AUTOMATION_OBJECTS } from "../../../modules/kernel/automation.ts";
import { parseModuleMethod, parseModuleObject } from "../../../modules/kernel/objects.ts";
import type { CanonTool } from "./_canonTools.ts";
import { method } from "./_outcome.ts";

/**
 * The dashboard function each method does the work of. The parity audit (scripts/interaction-audit.ts)
 * counts a dashboard write as reachable by an agent when canon_call dispatches to objects.callScoped, and methodCoverGaps holds that count
 * honest for a function that acts on several objects.
 */
export const METHOD_COVERS: Record<MethodKey, FunctionReference<"action" | "mutation">> = {
  "deal.setRole": api.dealCommittee.setRole,
  "deal.removeRole": api.dealCommittee.removeFromDeal,
  "deal.roles": api.dealCommittee.forDeal,
  "account.dealRoles": api.dealCommittee.forCompany,
  "deal.replaceLineItems": api.dealLineItems.replace,
  "deal.applyLineItemsAmount": api.dealLineItems.useAsAmount,
  "account.logActivity": api.activityTargets.logScoped,
  "contact.logActivity": api.activityTargets.logScoped,
  "deal.logActivity": api.activityTargets.logScoped,
  "lead.logActivity": api.activityTargets.logScoped,
  "custom.logActivity": api.activityTargets.logScoped,
  "account.related": api.associations.related,
  "contact.related": api.associations.related,
  "account.duplicates": api.duplicates.list,
  "contact.duplicates": api.duplicates.list,
  "contact.setAutomaticMerges": api.nightlyMerges.setEnabled,
  "account.previewMerge": api.recordMerges.preview,
  "contact.previewMerge": api.recordMerges.preview,
  "account.dismissDuplicates": api.duplicates.dismiss,
  "contact.dismissDuplicates": api.duplicates.dismiss,
  "account.findPeople": api.companyPeople.start,
  "account.findPeopleStatus": api.companyPeople.read,
  "account.findBuyersCheck": api.addRecords.chosenAccounts,
  "account.findBuyers": api.addRecords.startBuyers,
  "deal.regenerateState": api.dealStateActions.regenerate,
  "contact.findEmail": api.records.findEmail,
  "contact.findPhone": api.records.findPhone,
  "contact.reach": api.reach.forPerson,
  "contact.findWays": api.reach.look,
  "contact.linkAccount": api.associations.link,
  "contact.unlinkAccount": api.associations.unlink,
  "contact.makePrimaryAccount": api.associations.makePrimary,
  "account.setParent": api.associations.setParent,
  "account.merge": api.recordMerges.merge,
  "contact.merge": api.recordMerges.merge,
  "account.undoMerge": api.recordMerges.undo,
  "contact.undoMerge": api.recordMerges.undo,
  "deal.duplicates": api.dealTwins.list,
  "deal.dismissDuplicates": api.dealTwins.dismiss,
  "deal.merge": api.dealTwins.join,
  "deal.undoMerge": api.recordMerges.undo,
  "account.activities": api.activityTargets.forRecord,
  "contact.activities": api.activityTargets.forRecord,
  "deal.activities": api.activityTargets.forRecord,
  "lead.activities": api.activityTargets.forRecord,
  "custom.activities": api.activityTargets.forRecord,
  "offering.fillFromResearch": api.offerings.fromResearch,
  "offering.refreshFromWebsite": api.objects.callScoped,
};

/**
 * Every object a covered function acts on, for each one that takes the object as an argument: a method must reach the
 * function on each of them, or an agent cannot do all the function does. CUSTOM stands for every custom object.
 */
export const COVERED_OBJECTS: Readonly<Record<string, readonly string[]>> = {
  "activityTargets:logScoped": [...ACTIVITY_TARGET_OBJECTS, CUSTOM],
  "associations:related": ["account", "contact"],
  "duplicates:list": ["account", "contact"],
  "duplicates:dismiss": ["account", "contact"],
  "recordMerges:preview": ["account", "contact"],
  "recordMerges:merge": ["account", "contact"],
  "recordMerges:undo": ["account", "contact", "deal"],
  "activityTargets:forRecord": [...ACTIVITY_TARGET_OBJECTS, CUSTOM],
};

/**
 * Each `<function> on <object>` that COVERED_OBJECTS says a function acts on and no method reaches. The parity audit
 * fails while any is left, so naming a function in METHOD_COVERS does not count it covered for objects no method reaches.
 */
export function methodCoverGaps(covers: Readonly<Record<string, FunctionReference<"action" | "mutation">>> = METHOD_COVERS, objects = COVERED_OBJECTS): string[] {
  const reached = new Map<string, Set<string>>();
  for (const [key, fn] of Object.entries(covers)) {
    const name = getFunctionName(fn);
    reached.set(name, (reached.get(name) ?? new Set()).add(key.slice(0, key.indexOf("."))));
  }
  return Object.entries(objects).flatMap(([fn, on]) => on.filter((object) => !reached.get(fn)?.has(object)).map((object) => `${fn} on ${object}`));
}

const methods = allMethods();
const OBJECTS = [...new Set([...Object.keys(CORE_METHODS).filter((o) => o !== CUSTOM), ...AUTOMATION_OBJECTS])];
const methodIn = (args: Record<string, unknown>) => callableMethodOf(String(args.object), String(args.method));
/** The approval action of a method on a module's record; null for any other object. */
const moduleActionIn = (args: Record<string, unknown>): keyof typeof MODULE_ACTIONS | null => {
  const method = parseModuleObject(String(args.object)) && parseModuleMethod(String(args.method));
  return method && (method.kind === "op" ? "module_op" : "module_transition");
};

export const canonCallTool: CanonTool = {
  name: CALL_TOOL,
  title: "Call a record method",
  description: "Preview. Run a method on a record, on several records or on an object: what records can do beyond a field update. Read canon_describe_object for the object first: its methods list each one's target, arguments, risk, and whether your role may run it (allowed). A record method takes id: a deal's, lead's or custom record's stream id, or a company's or person's record id (acc_…, con_…). A method on several records takes ids; a method on the object takes neither. A custom object's methods (under custom below) run on any custom object: pass its name, such as custom_projects, as object. Dangerous methods and workspace manual rules may wait for approval. Confirm with canon_approvals. Pass an idempotencyKey to retry a core method that creates a record; a module object's methods take none. A read method answers done with what it read. A write answers conflict, changing nothing, when what you read has changed (the current versions come back). A job method answers started with a job to read with canon_job, or done with its result.\n"
    + `Methods by object:\n${Object.entries(Object.groupBy(methods, (m) => m.object)).map(([object, own]) => `${object}:\n${own!.map((m) => `- ${m.name} [${m.decl.risk}${m.decl.latency === "job" ? ", job" : ""}]: ${m.decl.label}`).join("\n")}`).join("\n")}`,
  inputSchema: {
    object: z.string().min(1).describe(`One of ${OBJECTS.join(", ")}, a custom object's name (custom_…), or a module's object (module.<slug>.<collection>)`),
    id: z.string().min(1).optional().describe("The record a record method runs on"),
    ids: z.array(z.string().min(1)).min(1).max(100).optional().describe("The records a method on several records runs on"),
    method: z.string().min(1).describe("A core method, a workspace manual rule an API source (api_…) or a module's op:… or transition:… listed by canon_describe_object"),
    args: z.record(z.string(), z.unknown()).optional().describe("The method's arguments, as canon_describe_object lists them"),
    idempotencyKey: z.string().min(1).max(200).optional(),
    expectedVersion: z.number().int().nonnegative().optional().describe("The version you read of a module's record: every method on one needs it. Core methods that need a version take it in args"),
    reason: z.string().max(500).optional().describe("Why, kept in the history of a module record's transition"),
  },
  risk: methods.some((m) => m.decl.risk === "dangerous") ? "dangerous" : "write",
  // A core object and a method that are no pair run nothing (`run` refuses them), so they are never held for approval.
  // Which methods a module has is known only to its workspace, so any well-formed name of one is held.
  riskFor: (args) => (moduleActionIn(args) ? "dangerous" : methodIn(args)?.decl.risk ?? "write"),
  actionRisks: { ...Object.fromEntries(methods.map((m) => [methodAction(m), m.decl.risk])), ...Object.fromEntries(Object.keys(MODULE_ACTIONS).map((action) => [action, "dangerous" as const])) },
  // The method's own key (custom_log_activity for every custom object), as actionRisks and heldAs name it.
  actionFor: (args) => {
    const ofModule = moduleActionIn(args);
    if (ofModule) return ofModule;
    const method = methodIn(args);
    if (method && "ruleId" in method) return MANUAL_RULE_ACTION;
    if (method && "apiSourceId" in method) return API_SOURCE_ACTION;
    return methodAction(method ?? { of: String(args.object), name: String(args.method) });
  },
  refused: method,
  requiresApproval: (args) => {
    const found = methodIn(args);
    return found !== null && "ruleId" in found;
  },
  run: async (convex, args) => {
    if (parseModuleObject(String(args.object))) {
      if (!moduleActionIn(args)) throw new Error(`${String(args.object)} has no method ${String(args.method)}; canon_describe_object lists its methods`);
      if (args.ids !== undefined || args.idempotencyKey !== undefined) throw new Error("A module record's method runs on one id and takes no idempotencyKey. expectedVersion keeps a retry on a record from running twice; before retrying a create, list the object to see whether it was made");
      return convex.action(api.moduleObjects.call, {
        object: String(args.object), method: String(args.method),
        ...(typeof args.id === "string" ? { id: args.id } : {}), ...(args.args ? { args: args.args as Record<string, unknown> } : {}),
        ...(typeof args.expectedVersion === "number" ? { expectedVersion: args.expectedVersion } : {}), ...(typeof args.reason === "string" ? { reason: args.reason } : {}),
      });
    }
    if (args.expectedVersion !== undefined || args.reason !== undefined) throw new Error("expectedVersion and reason are for a module record's method; pass a core method's in args");
    if (!methodIn(args)) throw new Error(`${String(args.object)} has no method ${String(args.method)}; canon_describe_object lists its methods`);
    return convex.action(api.objects.callScoped, {
      object: String(args.object), method: String(args.method),
      ...(typeof args.id === "string" ? { id: args.id } : {}), ...(Array.isArray(args.ids) ? { ids: args.ids.map(String) } : {}),
      ...(args.args ? { args: args.args as Record<string, unknown> } : {}),
      ...(typeof args.idempotencyKey === "string" ? { idempotencyKey: args.idempotencyKey } : {}),
    });
  },
};

export const canonJobTool: CanonTool = {
  name: "canon_job",
  title: "Read a method's job",
  description: "Preview. Read a job a canon_call method started: pass the job's kind and id from its started answer. state is running, done or failed; detail carries the run's notes or error, and result what it has kept so far. A find-people job lists the people it kept and the credits it charged; a deal-state job gives the state's summary (read the full state with canon_deal_play get). An automation run reports its rule id and each step's status.",
  inputSchema: { kind: z.enum(JOB_KINDS), id: z.string().min(1) },
  risk: "read",
  run: (convex, args) => convex.action(api.objects.job, { kind: args.kind as (typeof JOB_KINDS)[number], id: String(args.id) }),
};
