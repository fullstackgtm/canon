import { z } from "zod/v4";
import { api } from "../../../../convex/_generated/api.js";
import { readBoundedJson } from "../../../lib/readBoundedJson.ts";
import { targetObjectOf } from "../../../../convex/lib/activities.ts";
import { isGenericObject } from "../../../../convex/lib/objects/describe.ts";
import { MODULE_OBJECT, parseModuleMethod, parseModuleObject } from "../../../../modules/kernel/objects.ts";
import { callableMethodOf, listProblems, methodOfAction } from "../../../../convex/lib/objects/methods.ts";
import { jsonSchema, valueProblems } from "../../../../modules/kernel/schema.ts";
import { ToolArgumentError } from "../../mcp/_outcome.ts";
import { toolRequiresApproval, type CanonTool } from "../../mcp/_canonTools.ts";
import { callKind, executeCall, holdCall, hostedTools, inputOf, parseToolArgs, retiredToolAnswer, toolFailure, toolNamed, type Hold } from "../../mcp/_execute.ts";
import { toV1Error, V1Error, type V1Client, type V1Result } from "./_lib.ts";

function findTool(name: string) {
  const tool = toolNamed(name);
  if (!tool) throw new V1Error("not_found", retiredToolAnswer(name) ?? `Unknown tool ${name}. GET /api/v1/tools lists the available tools.`);
  return tool;
}

const toolSummary = ({ name, title, description, summary, risk, actionRisks }: CanonTool) => ({
  name, title, description: summary ?? description, risk, actionRisks,
});

export const listTools = () => ({ tools: hostedTools().map(toolSummary) });

export function describeTool(name: string) {
  const tool = findTool(name);
  const inputSchema = z.toJSONSchema(inputOf(tool), { io: "input", target: "draft-2020-12" });
  const actions = tool.actionRisks && Object.fromEntries(Object.entries(tool.actionRisks).map(([action, risk]) => {
    const method = name === "canon_call" ? methodOfAction(action) : null;
    const properties = { ...inputSchema.properties };
    const required = [...(inputSchema.required ?? [])];
    let description = tool.actionDescriptions?.[action] ?? method?.decl.description;
    if (method) {
      delete properties.expectedVersion;
      delete properties.reason;
      if (method.name !== "logActivity") delete properties.idempotencyKey;
      if (method.decl.target !== "record") delete properties.id;
      if (method.decl.target !== "records") delete properties.ids;
      if (method.of !== "custom") properties.object = { const: method.object };
      properties.method = { const: method.name };
      properties.args = jsonSchema(method.decl.args ?? { type: "object", value: {} });
      if (method.decl.target === "record") required.push("id");
      if (method.decl.target === "records") required.push("ids");
      if (method.decl.args && Object.values(method.decl.args.value).some(field => !field.optional)) required.push("args");
    } else if (name === "canon_call" && (action === "module_op" || action === "module_transition")) {
      const transition = action === "module_transition";
      properties.object = { type: "string", pattern: MODULE_OBJECT.source };
      properties.method = { type: "string", pattern: transition ? "^transition:[^.]+[.].+$" : "^op:.+$" };
      delete properties.ids;
      delete properties.idempotencyKey;
      if (transition) required.push("id", "expectedVersion");
      else delete properties.reason;
      description = transition
        ? "Run transition:<machine>.<name> on a module record. See canon_describe_object for its arguments."
        : "Run op:<name> on a module collection. Supply id and expectedVersion for an existing record. See canon_describe_object for arguments.";
    } else if (properties.action) {
      properties.action = { const: action };
      if (name === "canon_approvals" && action !== "list" && typeof properties.args === "object") properties.args = { ...properties.args, required: ["id"] };
    }
    return [action, { risk, inputSchema: { ...inputSchema, properties, required }, description }];
  }));
  return { ...toolSummary(tool), description: tool.description, inputSchema, actions };
}

function validation(field: string, message: string) {
  return new V1Error("validation_failed", message, { errors: [{ field, message }] });
}

function parseCall(name: string, raw: unknown) {
  const tool = findTool(name);
  let args: Record<string, unknown>;
  try { args = parseToolArgs(tool, raw); }
  catch (e) {
    if (!(e instanceof z.ZodError)) throw e;
    const issue = e.issues[0]!;
    throw validation([...issue.path, ...(issue.code === "unrecognized_keys" ? issue.keys : [])].join(".") || "arguments", issue.message);
  }
  if (name === "canon_approvals" && args.action !== "list" && !(args.args as { id?: string } | undefined)?.id) throw validation("args.id", "args.id is required.");
  if (name === "canon_delete_record" && args.object === "lineItem" && args.expectedVersion === undefined) throw validation("expectedVersion", "expectedVersion is required for a line item");
  if (name === "canon_call") {
    const method = callableMethodOf(String(args.object), String(args.method));
    if (parseModuleObject(String(args.object))) {
      if (!parseModuleMethod(String(args.method))) throw validation("method", "Use a module operation or transition.");
      if (args.ids !== undefined || args.idempotencyKey !== undefined) throw validation(args.ids ? "ids" : "idempotencyKey", "A module method takes a single id and no idempotencyKey.");
    } else if (!method) {
      throw validation("method", `${args.object} has no method ${args.method}. Call canon_describe_object for the list.`);
    } else {
      const target = "apiSourceId" in method && args.ids !== undefined ? "records" : method.decl.target;
      if (args.idempotencyKey !== undefined && method.name !== "logActivity") throw validation("idempotencyKey", `${method.key} takes no idempotencyKey`);
      if ((target === "record") !== (args.id !== undefined)) throw validation("id", `${method.key} ${target === "record" ? "requires" : "takes no"} id`);
      if ((target === "records") !== (args.ids !== undefined)) throw validation("ids", `${method.key} ${target === "records" ? "requires" : "takes no"} ids`);
      if (args.expectedVersion !== undefined || args.reason !== undefined) throw validation("args", "Pass a core method's expectedVersion or reason in args.");
      const [problem] = valueProblems(args.args ?? {}, method.decl.args ?? { type: "object", value: {} }, "args", () => true);
      if (problem) throw validation(problem.split(" ")[0]!, problem);
      const listed = listProblems(method, args);
      if (listed) {
        const { field, message } = listed.errors[0]!;
        throw validation(field === "loserIds" ? "args.loserIds" : "ids", message);
      }
    }
  }
  return { tool, args, kind: callKind(tool, args) };
}

/** Only mixed tools need a body to identify the rate bucket. Unknown calls count as writes. */
export function toolKind(name: string) {
  const tool = toolNamed(name);
  if (!tool) return "write" as const;
  if (tool.risk === "read") return "read" as const;
  return tool.riskFor && Object.values(tool.actionRisks ?? {}).includes("read") ? undefined : "write" as const;
}

export async function prepareCall(request: Request, name: string) {
  try {
    const raw = await readBoundedJson(request, 4 * 1024 * 1024);
    if (raw instanceof Response) {
      if (raw.status === 413) throw new V1Error("payload_too_large", "Tool arguments exceed 4 MiB");
      throw new V1Error("invalid_request", "The body must be a JSON object");
    }
    return parseCall(name, raw);
  } catch (error) { return { error, kind: toolKind(name) ?? "write" as const }; }
}

async function checkMethod(client: V1Client, args: Record<string, unknown>, undoResolved = false) {
  const object = String(args.object);
  if (parseModuleObject(object)) {
    // What callModuleMethod refuses for any record (convex/lib/objects/moduleObjects.ts), before a person is asked.
    const method = (await client.query(api.moduleObjects.describe, { object }))?.methods.find((m) => m.name === args.method);
    if (!method) throw new V1Error("not_found", `No method ${String(args.method)} on ${object}`);
    if (!method.allowed) throw new V1Error("forbidden", method.reason ? `This sign-in cannot run ${object}.${method.name}: ${method.reason}` : `Your role cannot run ${object}.${method.name}`);
    if (method.target === "object") {
      if (args.id !== undefined) throw validation("id", `${method.label} makes a record, so it takes no id.`);
    } else if (args.id === undefined) throw validation("id", `${method.label} runs on one record: pass its id.`);
    else if (args.expectedVersion === undefined) throw validation("expectedVersion", "Pass the version you read as expectedVersion.");
    return;
  }
  const def = await client.query(api.objects.describe, { object });
  if (!def) throw new V1Error("unknown_object", `No record object named ${object}`);
  const method = def.methods.find(m => m.name === args.method);
  if (!method) throw new V1Error("not_found", `No method ${String(args.method)} on ${object}`);
  if (!method.allowed) throw new V1Error("forbidden", `Your role cannot run ${object}.${method.name}`);
  if (method.name === "merge" && (object === "account" || object === "contact")) {
    const { loserIds, picks } = args.args as { loserIds: string[]; picks: Record<string, string> };
    const fromSurvivor = Object.entries(picks).filter(([, from]) => !loserIds.includes(from));
    if (!fromSurvivor.length) return;
    const id = String(args.id).trim();
    // callScoped accepts a stream id for the survivor, but picks name register rows.
    const survivor = targetObjectOf(id) === object ? id :
      (await client.action(api.canonEntities.findScoped, { entityType: object, entityId: id }) as { recordId: string | null } | null)?.recordId;
    for (const [field, from] of fromSurvivor) {
      if (from !== survivor) throw validation(`args.picks.${field}`, "Pick a record in this merge.");
    }
  }
  if (method.name === "undoMerge" && !undoResolved) {
    const mergeId = (args.args as { mergeId: string }).mergeId;
    const merge = await client.action(api.recordMerges.prepareUndo, { mergeId, id: String(args.id) });
    if (merge.object !== object) throw new V1Error("not_found", "Merge not found");
  }
}

export function checkArchive(def: { canDelete: boolean; register: boolean }, object: string) {
  if (def.canDelete) return;
  if (!def.register && object !== "deal" && !isGenericObject(object)) throw new V1Error("unsupported", `${object} records cannot be deleted or restored through the API`);
  throw new V1Error("forbidden", `Your role cannot delete ${object} records`);
}

function pending({ id, url, mode }: Hold): V1Result {
  const confirm = JSON.stringify({ action: "confirm", args: { id } });
  return { status: 202, body: { status: "pending", pendingActionId: id, mode, next: mode === "browser"
    ? `Ask the person to approve at ${url}. Canon runs it as soon as they do. Then POST /api/v1/tools/canon_approvals with ${confirm} for its answer; it never runs twice.`
    : `POST /api/v1/tools/canon_approvals with ${confirm} to run the stored call once.` } };
}

/** What a tool call that did not run answers: a sentence Canon wrote for the caller is a refusal, never a 500. */
function toolError(tool: CanonTool, args: Record<string, unknown>, kind: "read" | "write", error: unknown, requestUrl?: string): V1Error {
  if (error instanceof V1Error) return error;
  if (error instanceof ToolArgumentError) return validation(error.field, error.message);
  const { message, url, path } = toolFailure(tool, args, error, requestUrl);
  if (url || path) return new V1Error("tool_refused", message, { url: url ?? path });
  const mapped = toV1Error(error);
  if (mapped.code === "internal") {
    if (error instanceof Error && error.constructor === Error && !mapped.details?.requestId && error.message && !/^Server Error/.test(error.message)) {
      return new V1Error(kind === "write" ? "tool_refused" : "invalid_request", message);
    }
    if (kind === "write") return new V1Error("internal", "Unexpected error. Check the outcome before making another change.", mapped.details);
  }
  if (mapped.code === "invalid_request" && kind === "write") return new V1Error("tool_refused", message, mapped.details);
  if (mapped.code === "validation_failed") return new V1Error(mapped.code, message, mapped.details);
  return mapped;
}

export async function callTool(client: V1Client, request: Request, call: Awaited<ReturnType<typeof prepareCall>>): Promise<V1Result> {
  if ("error" in call) throw call.error;
  const { tool, args } = call;
  try {
    if (tool.name === "canon_call" && toolRequiresApproval(tool, args)) await checkMethod(client, args);
    if (tool.name === "canon_delete_record") {
      const object = String(args.object);
      const def = await client.query(api.objects.describe, { object });
      if (!def) throw new V1Error("unknown_object", `No record object named ${object}`);
      checkArchive(def, object);
    }
    const result = await executeCall(client, tool, args, { request });
    if ("pending" in result) return pending(result.pending);
    if (result.refused !== null) throw new V1Error("tool_refused", result.refused, { value: result.value });
    return { status: 200, body: { status: "ran", tool: tool.name, value: result.value } };
  } catch (error) {
    throw toolError(tool, args, call.kind, error, request.url);
  }
}

export async function holdChange(client: V1Client, name: string, input: Record<string, unknown>, undoResolved = false) {
  const { tool, args } = parseCall(name, input);
  if (!toolRequiresApproval(tool, args)) throw new V1Error("forbidden", "This change cannot be held for approval.");
  if (name === "canon_call") await checkMethod(client, args, undoResolved);
  const held = await holdCall(client, tool, args).catch((error: unknown) => { throw toolError(tool, args, "write", error); });
  return held ? pending(held) : undefined;
}
