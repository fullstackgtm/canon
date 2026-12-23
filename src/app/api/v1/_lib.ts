/**
 * Record API plumbing: bearer auth and the JSON error envelope.
 *
 * Auth is the MCP route's, not a new scheme. A paired CLI token (`fsgtm_...`)
 * resolves to its user and runs through a short-lived service JWT; any other
 * bearer is handed to Convex as a Clerk JWT. Either way every Convex function
 * sees the caller's own user and org, so tenant isolation and role checks are
 * the ones the dashboard has. Self-registered agent tokens (`fsgtm_agent_`)
 * never reach org data.
 */
import { ConvexHttpClient } from "convex/browser";
import { api } from "../../../../convex/_generated/api.js";
import { explainConvexError } from "../../../lib/convexErrorText.ts";
import { PAIRING_UNAVAILABLE, serviceJwtConfig, signServiceJwt } from "../../../lib/canonServiceJwt.ts";
import { PAIRED_CLIENT_PREFIX } from "../../../../convex/lib/agents/attribution.ts";
import { AGENT_TOKEN_PREFIX } from "../agents/_lib.ts";
import { apiLimiter, limitsFrom, rateHeaders, tokenKey, type Decision, type RateKind } from "./_rateLimit.ts";

export const V1_ERROR_CODES = [
  "unauthorized", "forbidden", "unknown_object", "not_found", "invalid_request",
  "validation_failed", "tool_refused", "version_conflict", "idempotency_key_reused", "unsupported", "rate_limited", "payload_too_large", "not_configured", "internal",
] as const;
export type V1ErrorCode = (typeof V1_ERROR_CODES)[number];

export const V1_STATUS: Record<V1ErrorCode, number> = {
  unauthorized: 401, forbidden: 403, unknown_object: 404, not_found: 404, invalid_request: 400,
  validation_failed: 422, tool_refused: 422, version_conflict: 409, idempotency_key_reused: 422, unsupported: 405, rate_limited: 429, payload_too_large: 413, not_configured: 503, internal: 500,
};

export class V1Error extends Error {
  readonly code: V1ErrorCode;
  readonly details?: Record<string, unknown>;
  readonly headers?: Record<string, string>;
  constructor(code: V1ErrorCode, message: string, details?: Record<string, unknown>, headers?: Record<string, string>) {
    super(message);
    this.code = code;
    this.details = details;
    this.headers = headers;
  }
}

export function errorResponse(error: V1Error): Response {
  return Response.json({ error: { code: error.code, message: error.message, ...error.details } }, { status: V1_STATUS[error.code], ...(error.headers ? { headers: error.headers } : {}) });
}

/** The Convex functions the record API calls: a `ConvexHttpClient`, or a fake in tests. */
export type V1Client = Pick<ConvexHttpClient, "query" | "mutation" | "action">;

const bearer = (request: Request) => request.headers.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1] ?? null;

function requireAccess(readOnly: boolean | undefined, kind: RateKind) {
  if (readOnly && kind !== "read") throw new V1Error("forbidden", "This agent has read-only access.");
}

/**
 * A client acting as the token's user, and the keys the rate limits count it under, or a V1Error. A request
 * without a token is the demo user on a local stack only.
 */
async function authorize(request: Request, env: Record<string, string | undefined>, kind: RateKind | undefined): Promise<{ client: V1Client; credential: string; workspace: string; readOnly?: boolean }> {
  const url = env.NEXT_PUBLIC_CONVEX_URL;
  if (!url) throw new V1Error("not_configured", "NEXT_PUBLIC_CONVEX_URL is not configured");
  const client = new ConvexHttpClient(url);
  const token = bearer(request);
  let readOnly = false;
  if (!token) {
    if (env.NODE_ENV === "production") throw new V1Error("unauthorized", "Pass a Bearer token in the Authorization header");
    return { client, credential: "local", workspace: "local" };
  }
  if (token.startsWith(AGENT_TOKEN_PREFIX)) throw new V1Error("forbidden", "Self-registered agent tokens are read-only and never reach workspace records; pair a CLI token instead");
  if (token.startsWith("fsgtm_")) {
    const who = await client.action(api.agentIdentity.resolveCliToken, { cliToken: token });
    if (!who) throw new V1Error("unauthorized", "Unknown or revoked token");
    readOnly = who.readOnly === true;
    if (kind) requireAccess(readOnly, kind);
    if (!who.cliTokenId) throw new V1Error("not_configured", PAIRING_UNAVAILABLE.message, undefined, PAIRING_UNAVAILABLE.headers);
    const config = serviceJwtConfig(env);
    if (!config) throw new V1Error("not_configured", "CLI tokens are not enabled on this deployment");
    client.setAuth(signServiceJwt(config, { ...who, clientId: PAIRED_CLIENT_PREFIX + who.cliTokenId }));
  } else {
    client.setAuth(token);
  }
  // Convex answers an unverifiable or user-less token with null, not an error.
  const me = await client.query(api.users.me, {}).catch(() => null);
  if (!me) throw new V1Error("unauthorized", "The token does not identify a workspace user");
  // A session JWT is reissued every minute, so a session's budget is its user's; a paired token has its own.
  return { client, readOnly, credential: token.startsWith("fsgtm_") ? tokenKey(token) : `user:${me._id}`, workspace: `workspace:${me.orgId}` };
}

export async function authenticate(request: Request, env: Record<string, string | undefined> = process.env): Promise<V1Client> {
  return (await authorize(request, env, request.method === "GET" ? "read" : "write")).client;
}

/** Map what Convex throws to a stable code. Messages from `ConvexError`s are written for callers; internal ones are not echoed. */
export function toV1Error(error: unknown): V1Error {
  if (error instanceof V1Error) return error;
  const e = explainConvexError(error);
  const requestId = e.requestId ? { requestId: e.requestId } : undefined;
  if (e.kind === "rejected") {
    if (e.data?.code === "validation_failed" && Array.isArray(e.data.errors)) return new V1Error("validation_failed", e.message, { errors: e.data.errors as Array<{ field: string; message: string }>, ...requestId });
    if (/^Idempotency-Key .* was already used for a different request/.test(e.message)) return new V1Error("idempotency_key_reused", e.message, requestId);
    const code = /only admins|not allowed|permission|your role can(not|'t)/i.test(e.message) ? "forbidden" : /\bnot found\b/i.test(e.message) ? "not_found" : "invalid_request";
    return new V1Error(code, e.message, requestId);
  }
  if (e.kind === "invalid_argument") {
    return e.field
      ? new V1Error("validation_failed", "Some values were rejected", { errors: [{ field: e.field, message: e.message }], ...requestId })
      : new V1Error("invalid_request", e.message, requestId);
  }
  if (/Only admins and managers/i.test(e.message)) return new V1Error("forbidden", "Only admins and managers can do this");
  return new V1Error("internal", `Unexpected error${e.requestId ? ` (request ${e.requestId})` : ""}; retry once, then report the request id`, requestId);
}

/**
 * A route's answers for methods it does not take: the JSON envelope with an Allow header, not Next's empty 405,
 * and an OPTIONS that lists only the real methods (Next's own would count these fallbacks as supported).
 */
export function methodNotAllowed(allowed: string[]) {
  const allow = [...allowed, "OPTIONS"].join(", ");
  const deny = async (request: Request): Promise<Response> => {
    const response = errorResponse(new V1Error("unsupported", `${request.method} is not supported on ${new URL(request.url).pathname}; use ${allowed.join(", ")}`));
    response.headers.set("Allow", allow);
    return response;
  };
  const options = async (): Promise<Response> => new Response(null, { status: 204, headers: { Allow: allow } });
  return { deny, options };
}

export type V1Result = { status: number; body: unknown };

/** A create's `Idempotency-Key` header, if sent (convex/lib/idempotency.ts). */
export const idempotencyKeyOf = (request: Request): string | undefined => request.headers.get("idempotency-key")?.trim() || undefined;

/** The request's JSON body; anything unparseable is a 400, not a crash. */
export async function jsonBody(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw new V1Error("invalid_request", "The body is not valid JSON");
  }
}

/** Compatibility clients treat every 2xx as applied, so only they refuse instead of holding. */
export async function requireUnheld(client: V1Client, tool: string, action?: string): Promise<undefined> {
  const mode = await client.query(api.mcpApprovals.restMode, { tool, ...(action ? { action } : {}) });
  if (mode !== "agent" && mode !== "elicitation" && mode !== "browser") return;
  const name = action ? `${tool}.${action}` : tool;
  throw new V1Error("forbidden", `This workspace holds ${name} for ${mode} approval. Make this change through Canon's MCP server, which holds it for approval (see canon_approvals).`, { approval: mode, tool, ...(action ? { action } : {}) });
}

/**
 * Wrap a handler: authenticate, count the request against the caller's token and workspace (_rateLimit.ts), run,
 * and turn anything thrown into the error envelope. Every answer carries the RateLimit headers. A GET counts as a
 * read and anything else as a write, unless `rateKind` says otherwise.
 */
export function v1Route<P, C extends { kind: RateKind } = never>(
  handler: (client: V1Client, request: Request, params: P, call: C) => Promise<V1Result>,
  rateKind?: ((params: P, request: Request) => RateKind) | { kind: (params: P) => RateKind | undefined; prepare: (request: Request, params: P) => Promise<C> },
) {
  return async (request: Request, context: { params: Promise<P> }): Promise<Response> => {
    let headers: Record<string, string> = {};
    try {
      const params = await context.params;
      const fixed = typeof rateKind === "object" ? rateKind.kind(params) : rateKind?.(params, request) ?? (request.method === "GET" ? "read" : "write");
      const limits = limitsFrom(process.env);
      const now = Date.now();
      const token = bearer(request);
      const scopes = (credential: string, kind: RateKind, workspace?: string) => [
        { key: `${credential}:${kind}`, limit: limits.token[kind] },
        ...(workspace ? [{ key: `${workspace}:${kind}`, limit: limits.workspace[kind] }] : []),
      ];
      const kinds: RateKind[] = fixed ? [fixed] : ["write", "read"];
      const full = (credential: string, workspace?: string) => kinds.every(kind =>
        scopes(credential, kind, workspace).some(({ key, limit }) => apiLimiter.exhausted(key, limit, now)));
      if (token?.startsWith("fsgtm_") && full(tokenKey(token))) {
        throw rateLimited(apiLimiter.admit(scopes(tokenKey(token), kinds[0]!), now));
      }
      const { client, credential, workspace, readOnly } = await authorize(request, process.env, fixed);
      const admit = (decision: Decision) => {
        headers = rateHeaders(decision);
        if (!decision.allowed) throw rateLimited(decision);
      };
      if (fixed) admit(apiLimiter.admit(scopes(credential, fixed, workspace), Date.now()));
      else {
        // Mixed actions share a parsing ceiling, even if a caller keeps sending a spent kind.
        if (full(credential, workspace)) throw rateLimited(apiLimiter.admit(scopes(credential, "write", workspace), now));
        admit(apiLimiter.admit([
          { key: `${credential}:tool-body`, limit: limits.token.read + limits.token.write },
          { key: `${workspace}:tool-body`, limit: limits.workspace.read + limits.workspace.write },
        ], Date.now()));
      }
      const call = typeof rateKind === "object" ? await rateKind.prepare(request, params) : undefined;
      const kind = fixed ?? call!.kind;
      if (!fixed) {
        requireAccess(readOnly, kind);
        admit(apiLimiter.admit(scopes(credential, kind, workspace), Date.now()));
      }
      const result = await handler(client, request, params, call as C);
      return Response.json(result.body, { status: result.status, headers });
    } catch (error) {
      const response = errorResponse(toV1Error(error));
      for (const [name, value] of Object.entries(headers)) if (!response.headers.has(name)) response.headers.set(name, value);
      return response;
    }
  };
}

function rateLimited(decision: Decision): V1Error {
  return new V1Error("rate_limited", `Too many requests: ${decision.limit} a minute for this token or workspace. Retry after ${decision.resetSeconds} s.`, undefined, rateHeaders(decision));
}
