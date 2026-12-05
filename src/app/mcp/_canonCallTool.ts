/**
 * canon_call: run one of a record's methods (convex/lib/objects/methods.ts) through objects.callScoped, which admits
 * the caller by role and by record before the method runs. The method's declared risk sets the call's risk, and its
 * approval key is `canon_call.<object>_<method in snake case>`. A method that replaces an older tool's action is
 * also held by that action's key (lib/mcpApproval.ts workspaceMode).
 */
import type { FunctionReference } from "convex/server";
import { z } from "zod/v4";
import { api } from "../../../convex/_generated/api.js";
import { CALL_TOOL } from "../../../convex/lib/mcpApproval.ts";
import { allMethods, CORE_METHODS, JOB_KINDS, methodAction, methodOf, type MethodKey } from "../../../convex/lib/objects/methods.ts";
import type { CanonTool } from "./_canonTools.ts";

/**
 * The dashboard function each method does the work of. The parity audit (scripts/fsgtm.ts interactionSurfaceAudit)
 * counts a dashboard write as reachable by an agent when a file here names it.
 */
export const METHOD_COVERS: Record<MethodKey, FunctionReference<"action">> = {
  "deal.setRole": api.dealCommittee.setRole,
  "deal.removeRole": api.dealCommittee.removeFromDeal,
  "account.logActivity": api.activityTargets.logScoped,
  "contact.logActivity": api.activityTargets.logScoped,
  "deal.logActivity": api.activityTargets.logScoped,
  "account.findPeople": api.companyPeople.start,
  "deal.regenerateState": api.dealStateActions.regenerate,
  "contact.findEmail": api.records.findEmail,
  "contact.findPhone": api.records.findPhone,
};

const methods = allMethods();
const OBJECTS = Object.keys(CORE_METHODS) as [string, ...string[]];
const NAMES = [...new Set(methods.map((m) => m.name))] as [string, ...string[]];
const methodIn = (args: Record<string, unknown>) => methodOf(String(args.object), String(args.method));

export const canonCallTool: CanonTool = {
  name: CALL_TOOL,
  title: "Call a record method",
  description: "Preview. Run a method on one record: what a record can do beyond a field update. Read canon_describe_object for the object first: its methods list each one's arguments, risk, and whether your role may run it (allowed). id is a deal's stream id, or a company's or person's record id (acc_…, con_…). A dangerous method may wait for approval; confirm it with canon_approvals. Pass an idempotencyKey to retry a method that creates a record. A job method answers started with a job to read with canon_job, or done with its result.\n"
    + `Methods:\n${methods.map((m) => `- ${m.object}.${m.name} [${m.decl.risk}${m.decl.latency === "job" ? ", job" : ""}]: ${m.decl.label}`).join("\n")}`,
  inputSchema: {
    object: z.enum(OBJECTS),
    id: z.string().min(1),
    method: z.enum(NAMES),
    args: z.record(z.string(), z.unknown()).optional().describe("The method's arguments, as canon_describe_object lists them"),
    idempotencyKey: z.string().min(1).max(200).optional(),
  },
  risk: methods.some((m) => m.decl.risk === "dangerous") ? "dangerous" : "write",
  // An object and a method that are no pair run nothing (`run` refuses them), so they are never held for approval.
  riskFor: (args) => methodIn(args)?.decl.risk ?? "write",
  actionRisks: Object.fromEntries(methods.map((m) => [methodAction(m), m.decl.risk])),
  actionFor: (args) => methodAction({ object: String(args.object), name: String(args.method) }),
  run: async (convex, args) => {
    if (!methodIn(args)) throw new Error(`${String(args.object)} has no method ${String(args.method)}; canon_describe_object lists its methods`);
    return convex.action(api.objects.callScoped, {
      object: String(args.object), id: String(args.id), method: String(args.method),
      ...(args.args ? { args: args.args as Record<string, unknown> } : {}),
      ...(typeof args.idempotencyKey === "string" ? { idempotencyKey: args.idempotencyKey } : {}),
    });
  },
};

export const canonJobTool: CanonTool = {
  name: "canon_job",
  title: "Read a method's job",
  description: "Preview. Read a job a canon_call method started: pass the job's kind and id from its started answer. state is running, done or failed; detail carries the run's notes or error, and result what it has kept so far. A find-people job lists the people it kept and the credits it charged; a deal-state job gives the state's summary (read the full state with canon_deal_play get).",
  inputSchema: { kind: z.enum(JOB_KINDS), id: z.string().min(1) },
  risk: "read",
  run: (convex, args) => convex.action(api.objects.job, { kind: args.kind as (typeof JOB_KINDS)[number], id: String(args.id) }),
};
