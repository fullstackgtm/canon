/**
 * The record API's method routes (docs/object-contract.md, M3): run one of a record's methods
 * (convex/lib/objects/methods.ts) through objects.callScoped, which admits the caller by role and by record before
 * it runs, and read the job a method started through objects.job. A dangerous method is held as canon_call holds it
 * over /mcp, under both its own approval key and the older tool's (lib/mcpApproval.ts workspaceMode).
 */
import { api } from "../../../../convex/_generated/api.js";
import { CALL_TOOL, MANUAL_RULE_ACTION } from "../../../../convex/lib/mcpApproval.ts";
import { JOB_KINDS, callableMethodOf, methodAction, type JobKind, type MethodResult } from "../../../../convex/lib/objects/methods.ts";
import { MethodCallBody, parseBody } from "./_contract.ts";
import { idempotencyKeyOf, jsonBody, requireUnheld, toV1Error, V1Error, type V1Client, type V1Result } from "./_lib.ts";
import type { RateKind } from "./_rateLimit.ts";

export type MethodParams = { object: string; method: string; id?: string };

type CallableMethod = NonNullable<ReturnType<typeof callableMethodOf>>;

export const methodRateKind = ({ object, method }: MethodParams): RateKind => (callableMethodOf(object, method)?.decl.kind === "read" ? "read" : "write");

function methodFor({ object, method: name, id }: MethodParams): CallableMethod {
  const method = callableMethodOf(object, name);
  if (!method) throw new V1Error("not_found", `${object} has no method ${name}; GET /api/v1/objects lists each object's methods`);
  const onRecord = method.decl.target === "record";
  if (onRecord && id === undefined) throw new V1Error("unsupported", `${object}.${name} runs on one record: POST /api/v1/records/${object}/<id>/methods/${name}`);
  if (!onRecord && id !== undefined) throw new V1Error("unsupported", `${object}.${name} does not run on one record: POST /api/v1/records/${object}/methods/${name}`);
  return method;
}

async function refusalOf(client: V1Client, method: CallableMethod, error: unknown): Promise<V1Error> {
  const mapped = toV1Error(error);
  if (mapped.code !== "invalid_request") return mapped;
  const described = await client.query(api.objects.describe, { object: method.object }).catch(() => null);
  const allowed = described?.methods.find((m) => m.name === method.name)?.allowed;
  return allowed === false ? new V1Error("forbidden", mapped.message, mapped.details) : mapped;
}

function answer(result: MethodResult): V1Result {
  switch (result.status) {
    case "invalid": throw new V1Error("validation_failed", "Some arguments were rejected", { errors: result.errors.map((e) => ({ field: e.field ?? "args", message: e.message })) });
    // Something the call said it read has changed: the record's version, or (a deal's lines) what is current in `current`.
    case "conflict": throw new V1Error("version_conflict", result.errors.map((e) => e.message).join("; "), {
      ...(result.version !== undefined ? { currentVersion: result.version } : {}), ...(result.value !== undefined ? { current: result.value } : {}),
    });
    case "started": return { status: 202, body: result };
    case "done": return { status: 200, body: result };
    case "applied": case "unchanged": return { status: result.created ? 201 : 200, body: result };
  }
}

/** `{ ids?, args?, idempotencyKey? }`, or the key as the Idempotency-Key header; both may be sent only with one value. */
export async function callMethod(client: V1Client, request: Request, params: MethodParams): Promise<V1Result> {
  const method = methodFor(params);
  const body = parseBody(MethodCallBody, await jsonBody(request));
  const header = idempotencyKeyOf(request);
  // Trimmed as the header is, so one key sent both ways is one key and a blank one is none.
  const inBody = body.idempotencyKey?.trim() || undefined;
  if (header !== undefined && inBody !== undefined && header !== inBody) {
    throw new V1Error("invalid_request", "The Idempotency-Key header and the body's idempotencyKey differ; send the key once, or the same key in both");
  }
  const idempotencyKey = inBody ?? header;
  if (method.decl.target === "records" && !body.ids?.length) throw new V1Error("invalid_request", `${method.key} runs on several records: send their ids`);
  if (method.decl.target !== "records" && body.ids !== undefined) throw new V1Error("invalid_request", `${method.key} takes no ids`);
  if ("ruleId" in method) await requireUnheld(client, CALL_TOOL, MANUAL_RULE_ACTION);
  else if (!("apiSourceId" in method) && method.decl.risk === "dangerous") await requireUnheld(client, CALL_TOOL, methodAction(method));
  let result: MethodResult;
  try {
    result = await client.action(api.objects.callScoped, {
      object: method.object, method: method.name, ...(params.id !== undefined ? { id: params.id } : {}), ...(body.ids ? { ids: body.ids } : {}),
      ...(body.args ? { args: body.args } : {}), ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
    });
  } catch (error) {
    throw await refusalOf(client, method, error);
  }
  return answer(result);
}

export async function readJob(client: V1Client, kind: string, id: string): Promise<V1Result> {
  if (!(JOB_KINDS as readonly string[]).includes(kind)) throw new V1Error("not_found", `No job kind ${kind}; a job is one of ${JOB_KINDS.join(", ")}`);
  return { status: 200, body: { data: await client.action(api.objects.job, { kind: kind as JobKind, id }) } };
}
