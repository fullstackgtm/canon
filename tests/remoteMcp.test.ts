import { generateKeyPairSync } from "node:crypto";
import assert from "node:assert/strict";
import { test } from "node:test";
import { GET as mcpGet, POST as mcpPost } from "../src/app/mcp/route.ts";
import { GET as mcpResourceMetadata } from "../src/app/.well-known/oauth-protected-resource/mcp/route.ts";
import { v1Route } from "../src/app/api/v1/_lib.ts";
import { getLeaderboardText } from "../src/app/mcp/_tools.ts";

/**
 * The remote MCP endpoint ships FLAGGED OFF (MCP_REMOTE_ENABLED). Tool
 * handlers are unit-tested against fixtures; the Clerk OAuth wrapper itself
 * (auth({acceptsToken:"oauth_token"}) + verifyClerkToken) requires a live
 * Clerk middleware context and dashboard-enabled OAuth, so it is exercised
 * by the docs/remote-mcp.md rollout checklist rather than stubbed here —
 * stubbing Clerk's request context would test the stub, not the wiring.
 */

delete process.env.MCP_REMOTE_ENABLED;

function mcpRequest(method: "GET" | "POST") {
  return new Request("http://localhost/mcp?approval=agent", {
    method,
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    ...(method === "POST"
      ? { body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) }
      : {}),
  });
}

test("/mcp is a plain 404 while the feature flag is off", async () => {
  delete process.env.MCP_REMOTE_ENABLED;
  assert.equal((await mcpGet(mcpRequest("GET"))).status, 404);
  assert.equal((await mcpPost(mcpRequest("POST"))).status, 404);

  // "false" is not "true" — only the exact opt-in enables it.
  process.env.MCP_REMOTE_ENABLED = "false";
  try {
    assert.equal((await mcpPost(mcpRequest("POST"))).status, 404);
  } finally {
    delete process.env.MCP_REMOTE_ENABLED;
  }
});

test("the MCP protected-resource metadata is flagged off with the endpoint", async () => {
  delete process.env.MCP_REMOTE_ENABLED;
  const response = await mcpResourceMetadata(
    new Request("http://localhost/.well-known/oauth-protected-resource/mcp"),
  );
  assert.equal(response.status, 404, "metadata must never advertise a 404 endpoint");
});

test("MCP resource metadata serves the public origin, not the proxy bind address", async () => {
  // An internal reverse-proxy URL must not become the public resource identifier.
  process.env.MCP_REMOTE_ENABLED = "true";
  process.env.NEXT_PUBLIC_SITE_URL = "https://canoncrm.com";
  process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY =
    "pk_test_" + Buffer.from("example.clerk.accounts.dev$").toString("base64");
  try {
    const response = await mcpResourceMetadata(
      new Request("http://0.0.0.0:3000/.well-known/oauth-protected-resource/mcp"),
    );
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.resource, "https://canoncrm.com/mcp");
    assert.deepEqual(body.authorization_servers, ["https://example.clerk.accounts.dev"]);
    assert.ok(!JSON.stringify(body).includes("0.0.0.0"), "bind address must never leak");
  } finally {
    delete process.env.MCP_REMOTE_ENABLED;
    delete process.env.NEXT_PUBLIC_SITE_URL;
    delete process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY;
  }
});

test("get_leaderboard mirrors the committed Tier-1 artifact exactly", () => {
  const board = JSON.parse(getLeaderboardText());
  assert.equal(board.benchmark, "CRM-Ops Bench");
  assert.equal(board.models.length, 10);
  assert.match(board.generatedFrom.commit, /^[0-9a-f]{40}$/);
  const fable = board.models.find(
    (entry: { model: string }) => entry.model === "anthropic/claude-fable-5",
  );
  assert.equal(fable.arms.raw.cup, 95.6);
  assert.equal(fable.arms.fullstackgtm.violations, 0);
});

test("hosted MCP still challenges unauthenticated clients with OAuth discovery", async () => {
  process.env.MCP_REMOTE_ENABLED = "true";
  const interval = globalThis.setInterval;
  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => interval(...args).unref()) as typeof setInterval;
  try {
    const response = await mcpPost(mcpRequest("POST"));
    assert.equal(response.status, 401);
    assert.match(response.headers.get("www-authenticate") ?? "", /resource_metadata="http:\/\/localhost\/.well-known\/oauth-protected-resource\/mcp"/);
  } finally {
    globalThis.setInterval = interval;
    delete process.env.MCP_REMOTE_ENABLED;
  }
});

test("paired MCP and REST clients keep their credentials while the pairing resolver rolls out", async t => {
  const previous = process.env.NEXT_PUBLIC_CONVEX_URL;
  process.env.NEXT_PUBLIC_CONVEX_URL = "http://127.0.0.1:3210";
  process.env.MCP_REMOTE_ENABLED = "true";
  t.after(() => {
    delete process.env.MCP_REMOTE_ENABLED;
    if (previous === undefined) delete process.env.NEXT_PUBLIC_CONVEX_URL;
    else process.env.NEXT_PUBLIC_CONVEX_URL = previous;
  });
  let member: { clerkUserId: string; clerkOrgId: string } | null = { clerkUserId: "ada", clerkOrgId: "acme" };
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    assert.equal(JSON.parse(String(init.body)).path, "agentIdentity:resolveCliToken");
    return Response.json({ status: "success", value: member, logLines: [] });
  });
  const rest = v1Route(async () => assert.fail("A pairing without an id must never reach the handler"));
  const request = mcpRequest("POST");
  request.headers.set("Authorization", "Bearer fsgtm_rollout_fixture");
  const responses = () => Promise.all([mcpPost(request.clone()), rest(new Request("http://localhost/api/v1", { headers: request.headers }), { params: Promise.resolve({}) })]);
  for (const response of await responses()) {
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("Retry-After"), "5");
    assert.equal(response.headers.has("WWW-Authenticate"), false);
  }
  member = null;
  for (const response of await responses()) assert.equal(response.status, 401);
});

test("MCP and REST never give Convex a session longer than the pairing", async t => {
  const previous = process.env;
  process.env = {
    ...previous, MCP_REMOTE_ENABLED: "true", NEXT_PUBLIC_CONVEX_URL: "http://127.0.0.1:3210",
    CANON_SERVICE_JWT_ISSUER: "https://service.test",
    CANON_SERVICE_JWT_PRIVATE_KEY: generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
  t.after(() => { process.env = previous; });
  const expiresAt = Date.now() + 60_000;
  let readOnly = false;
  const expiries = new Map<string, number>();
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    const { path } = JSON.parse(String(init.body));
    const answer = (value: unknown) => Response.json({ status: "success", value, logLines: [] });
    if (path === "agentIdentity:resolveCliToken") return answer({ clerkUserId: "ada", clerkOrgId: "acme", cliTokenId: "paired", expiresAt, readOnly });
    const payload = new Headers(init.headers).get("authorization")?.split(".")[1];
    if (payload) expiries.set(path, JSON.parse(Buffer.from(payload, "base64url").toString()).exp);
    return answer(path === "users:me" ? { _id: "ada", orgId: "acme" } : null);
  });
  const headers = mcpRequest("POST").headers;
  headers.set("Authorization", "Bearer fsgtm_expiry_fixture");
  headers.set("MCP-Protocol-Version", "2025-11-25");
  const response = await mcpPost(new Request("http://localhost/mcp?approval=agent", {
    method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "canon_whoami", arguments: {} } }),
  }));
  await response.text();
  const rest = v1Route(async () => ({ status: 200, body: {} }));
  await rest(new Request("http://localhost/api/v1", { headers }), { params: Promise.resolve({}) });
  for (const path of ["agentConnections:record", "agentIdentityData:whoami", "users:me"]) {
    assert.equal(expiries.get(path), Math.floor(expiresAt / 1000), path);
  }

  const write = () => mcpPost(new Request("http://localhost/mcp?approval=agent", {
    method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: {
      name: "canon_feedback", arguments: { category: "other", message: "example" },
    } }),
  }));
  const record = (method: string) => rest(new Request("http://localhost/api/v1", { headers, method }), { params: Promise.resolve({}) });
  readOnly = true;
  assert.equal((await record("GET")).status, 200);
  assert.equal((await record("POST")).status, 403);
  const { POST: spotCheck } = await import("../src/app/api/v1/salesforce/spot-check/route.ts");
  const post = () => new Request("http://localhost/api/v1", { method: "POST", headers, body: "{}" });
  assert.equal((await spotCheck(post(), { params: Promise.resolve({}) })).status, 400, "a POST read reaches validation");
  const { POST: hubspot } = await import("../src/app/hubspot/[...path]/route.ts");
  for (const suffix of ["search", "batch/read", "batch/create", "batch/archive"]) {
    expiries.delete("users:me");
    await hubspot(post(), { params: Promise.resolve({ path: ("crm/v3/objects/contacts/" + suffix).split("/") }) });
    assert.equal(expiries.has("users:me"), suffix === "search" || suffix === "batch/read", suffix);
  }
  const { POST: runTool } = await import("../src/app/api/v1/tools/[name]/route.ts");
  const approvals = (action: string) => runTool(new Request("http://localhost/api/v1/tools/canon_approvals", {
    method: "POST", headers, body: JSON.stringify({ action, args: action === "list" ? {} : { id: "pending" } }),
  }), { params: Promise.resolve({ name: "canon_approvals" }) });
  for (const action of ["list", "get"]) {
    assert.equal((await approvals(action)).status, 200);
    assert.ok(expiries.has("mcpApprovals:" + action));
  }
  const blocked = await approvals("confirm");
  assert.equal(blocked.status, 403);
  assert.match(await blocked.text(), /read-only/i);
  assert.ok(!expiries.has("mcpApprovals:claim"));
  assert.match(await (await write()).text(), /read-only/i);
  assert.ok(!expiries.has("agentFeedback:submit"));
  readOnly = false;
  assert.equal((await record("POST")).status, 200);
  await (await write()).text();
  assert.ok(expiries.has("agentFeedback:submit"));
  for (const query of ["workspace=", "workspace=one&workspace=two"]) {
    assert.equal((await mcpPost(new Request("http://localhost/mcp?" + query, { method: "POST", headers }))).status, 400);
  }
});
