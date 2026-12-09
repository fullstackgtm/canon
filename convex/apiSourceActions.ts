"use node";
/**
 * The network half of API sources (docs/api-sources.md, convex/apiSources.ts): the one place a source's credential is
 * opened and its API is called. Requests go through the engine's public HTTP client, which refuses private addresses
 * and pins the address it checked, and they follow no redirect, so the credential only ever reaches the host the admin
 * wrote.
 */
import { ConvexError, v } from "convex/values";
import { action, internalAction } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { publicHttpGet, publicHttpPost } from "../engine/src/publicHttp.ts";
import { decryptFromStorage } from "./lib/tokenHelpers";
import { callerClient, requireCaller } from "./records";
import type { SourceCall } from "./apiSources";
import {
  API_FIELD_TYPES, coerceValue, evidenceOf, readPath, recordVariables, redactSecret, renderRequest, requestProblem, requestVariables,
  type ApiFieldMap, type ApiRequestSpec,
} from "./lib/apiSources/request";
import { retryAfterMs } from "./lib/apiSources/pool";

const TIMEOUT_MS = 10_000;
const MAX_REPLY_BYTES = 2_000_000;
const REPLY_SHOWN = 6_000;

const specV = v.object({
  method: v.union(v.literal("GET"), v.literal("POST")),
  url: v.string(),
  body: v.optional(v.string()),
  headers: v.array(v.object({ name: v.string(), value: v.string() })),
  auth: v.optional(v.object({ in: v.union(v.literal("header"), v.literal("query")), name: v.string() })),
});
const fieldV = v.object({ slug: v.optional(v.string()), label: v.string(), path: v.string(), type: v.union(...API_FIELD_TYPES.map((t) => v.literal(t))) });

/** `retryAfterMs`: the API said it is busy (429) and how long to wait before trying again (lib/apiSources/pool.ts). */
type Reply = { ok: true; status: number; method: "GET" | "POST"; display: string; json: unknown } | { ok: false; display: string | null; error: string; retryAfterMs?: number };

async function send(spec: ApiRequestSpec, vars: Record<string, string>, secret: string | undefined): Promise<Reply> {
  const request = renderRequest(spec, vars, secret);
  if ("missing" in request) return { ok: false, display: null, error: `The record has no ${request.missing.join(", ")}, which the request needs` };
  const { display } = request;
  let res;
  try {
    const options = { headers: request.headers, timeoutMs: TIMEOUT_MS, maxBytes: MAX_REPLY_BYTES, maxRedirects: 0 };
    res = request.method === "POST" ? await publicHttpPost(request.url, { ...options, body: request.body ?? "" }) : await publicHttpGet(request.url, options);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    // The client's own messages never carry the credential, but a URL in one could carry the query parameter: drop it.
    return { ok: false, display, error: `The API could not be reached: ${redactSecret(message, secret)}` };
  }
  if (res.status >= 300 && res.status < 400) return { ok: false, display, error: `The API answered ${res.status}, a redirect. Use the URL it redirects to.` };
  if (res.status === 429) return { ok: false, display, error: "The API answered 429: too many requests", retryAfterMs: retryAfterMs(res.headers.get("retry-after"), Date.now()) };
  const text = redactSecret(new TextDecoder().decode(res.body), secret);
  if (res.status < 200 || res.status >= 300) return { ok: false, display, error: `The API answered ${res.status}${text.trim() ? `: ${text.trim().slice(0, 200)}` : ""}` };
  try {
    return { ok: true, status: res.status, method: request.method, display, json: JSON.parse(text) };
  } catch {
    return { ok: false, display, error: "The API's reply is not JSON" };
  }
}

function valuesOf(name: string, reply: Extract<Reply, { ok: true }>, fields: ReadonlyArray<Pick<ApiFieldMap, "label" | "path" | "type"> & { slug?: string }>) {
  return fields.map((f) => {
    const raw = readPath(reply.json, f.path);
    const coerced = coerceValue(raw, f.type);
    return {
      slug: f.slug ?? "", label: f.label, path: f.path,
      value: coerced.ok ? coerced.value : null, reason: coerced.ok ? null : coerced.reason,
      evidence: coerced.ok ? evidenceOf(name, reply, f.path, raw) : null,
    };
  });
}

/** Call a saved source for one record's values (apiSources.runApiMethod). */
export const callSource = internalAction({
  args: {
    name: v.string(), spec: specV, vars: v.record(v.string(), v.string()), sealed: v.optional(v.string()),
    fields: v.array(v.object({ slug: v.string(), label: v.string(), path: v.string(), type: v.union(...API_FIELD_TYPES.map((t) => v.literal(t))) })),
  },
  handler: async (_ctx, args): Promise<SourceCall> => {
    const secret = args.sealed ? await decryptFromStorage(args.sealed) : undefined;
    const reply = await send(args.spec, args.vars, secret);
    if (!reply.ok) return reply;
    return { ok: true, status: reply.status, method: reply.method, display: reply.display, values: valuesOf(args.name, reply, args.fields) };
  },
});

/**
 * Try a draft source on one record before saving it: the request as sent (without its credential), the reply, and the
 * value each mapping reads from it. Writes nothing. `recordId` picks the record; otherwise the first the admin sees that
 * has every field the request needs. `id`: the saved source a draft edits, whose credential it uses when none is typed.
 */
export const test = action({
  args: {
    object: v.union(v.literal("account"), v.literal("contact")),
    id: v.optional(v.id("apiSources")),
    spec: specV,
    secret: v.optional(v.string()),
    fields: v.array(fieldV),
    recordId: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const caller = await requireCaller(ctx, { read: true });
    const context: { variables: Array<{ apiName: string; fieldId: string; label: string }>; sealed: string | null } =
      await ctx.runQuery(internal.apiSources.testContext, { object: args.object, ...(args.id ? { id: args.id as Id<"apiSources"> } : {}) });
    const { body, ...rest } = args.spec;
    const spec: ApiRequestSpec = { ...rest, url: rest.url.trim(), ...(body?.trim() && rest.method === "POST" ? { body: body.trim() } : {}) };
    const problem = requestProblem(spec, new Set(["id", "title", ...context.variables.map((x) => x.apiName)]));
    if (problem) throw new ConvexError(problem);
    const needs = requestVariables(spec);
    const client = callerClient(ctx, caller);
    const page = await client.listRegister(caller.orgId, args.object, args.recordId?.trim()
      ? { filter: [{ field: "id", op: "eq", value: args.recordId.trim() }], limit: 1 }
      : { limit: 50 });
    const row = page.rows.map((r) => ({ row: r, vars: recordVariables(r, context.variables) })).find((r) => needs.every((n) => r.vars[n]?.trim()));
    if (!row) {
      throw new ConvexError(args.recordId?.trim()
        ? `That record has no ${needs.join(", ")}, or you can't see it`
        : `None of the first ${page.rows.length} records you see has ${needs.join(", ")}. Enter a record id to try one.`);
    }
    const typed = args.secret?.trim();
    const secret = typed || (context.sealed ? await decryptFromStorage(context.sealed) : undefined);
    if (spec.auth && !secret) throw new ConvexError("Enter the credential the API takes");
    const reply = await send(spec, row.vars, secret);
    const record = { id: row.row.id, title: row.row.title };
    if (!reply.ok) return { ok: false as const, record, request: reply.display, error: reply.error };
    const shown = JSON.stringify(reply.json, null, 2);
    return {
      ok: true as const, record, request: `${reply.method} ${reply.display}`, status: reply.status,
      reply: shown.length > REPLY_SHOWN ? `${shown.slice(0, REPLY_SHOWN)}\n…` : shown,
      values: valuesOf("test", reply, args.fields).map(({ label, path, value, reason }) => ({ label, path, value, reason })),
    };
  },
});
