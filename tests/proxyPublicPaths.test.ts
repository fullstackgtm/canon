import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { NextRequest } from "next/server.js";
import { loadConvex } from "./convexHandlers.ts";
import { isClerkContextOnlyPath, isPublicPath } from "../src/publicPaths.ts";

/**
 * The public-path matcher is a security boundary: everything it lets through
 * skips the Clerk session gate. Assert its coverage exactly — the agent
 * endpoints it must include, and the near-misses it must not.
 */

test("agent endpoints that authenticate themselves are public", () => {
  for (const path of [
    "/api/agents/register",
    "/api/public/leaderboard",
    "/api/lead-magnet/start",
    "/api/oauth/device_authorization",
    "/api/oauth/token",
    "/api/v1/records/lead",
    "/cli/canon.mjs",
  ]) {
    assert.equal(isPublicPath(path), true, `${path} must be public`);
  }
});

test("/ and /mcp are clerk-context-only: middleware runs but never session-gates them", () => {
  // Regression for the two failure modes seen in prod:
  // - fully public -> clerkMiddleware skipped -> route auth() throws
  //   "can't detect clerkMiddleware" -> every OAuth token rejected;
  // - fully protected -> session 307/404 before the route's RFC 9728 401.
  for (const path of ["/", "/mcp", "/report-view"]) {
    assert.equal(isPublicPath(path), false, `${path} must NOT skip clerkMiddleware`);
    assert.equal(isClerkContextOnlyPath(path), true);
  }
  // Exact match only — no subtree, no near-misses.
  for (const path of ["/mcp/extra", "/mcpx", "/report-view/extra", "/dashboard"]) {
    assert.equal(isClerkContextOnlyPath(path), false, `${path} must be session-gated`);
  }
});

test("the matcher is exact — no accidental broadening", () => {
  for (const path of [
    "/cli",
    "/cli/canon.mjs/extra",
    "/api/agents",
    "/api/agents/",
    "/api/agents/list",
    "/api/agents/register/extra",
    "/api/agentsregister",
    // The auth.md claim ceremony is the "user authenticates" step: it must
    // stay behind the Clerk session gate, never public.
    "/api/agents/claim",
    "/api/public", // only the subtree, and every route in it gates itself
    "/api/oauth",
    // An own install's sign-in for assistants: public only there (isConnectPath), never on the hosted app.
    "/api/oauth/register",
    "/api/oauth/authorize",
    "/api/oauth/revoke",
    "/api/oauth/token/extra",
    "/api/v1",
    "/api/v10/records",
    "/", // clerk-context-only (see below), NOT public
    "/mcp", // clerk-context-only (see below), NOT public
    "/mcp/extra",
    "/mcpx",
    // The device-flow approval page requires a signed-in human.
    "/activate",
    // Retired consulting pages redirect in next.config.ts; never public.
    "/about",
    "/alternatives",
    "/diagnostic",
    "/resources/bi-tool-ratings",
    "/dashboard",
    "/dashboard/cli-auth",
    "/connect/extra",
    "/terms/extra",
    "/privacyx",
  ]) {
    assert.equal(isPublicPath(path), false, `${path} must NOT be public`);
  }
});

test("pre-existing public paths are unchanged", () => {
  for (const path of [
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-authorization-server",
    "/auth.md",
    "/llms.txt",
    "/connect",
    "/terms",
    "/privacy",
    "/sign-in",
    "/api/gtm/summary",
    "/api/cli/auth/start",
  ]) {
    assert.equal(isPublicPath(path), true, `${path} must stay public`);
  }
});

test("visitor public paths include only the interstitial, grant reader and named routes", () => {
  for (const path of ["/r", "/r/v/abcdefghijklmnopqrstuv", "/r/v/abcdefghijklmnopqrstuv/visit", "/api/visit/open", "/api/visit/page", "/api/visit/op", "/api/visit/transition", "/api/visit/upload", "/api/visit/file", "/api/visit/request-code", "/api/visit/verify-code"]) assert.equal(isPublicPath(path), true, path);
  for (const path of ["/api/visit/request-code/extra", "/api/visit/verify-code/extra"]) assert.equal(isPublicPath(path), false, path);
  for (const path of ["/r/secret", "/rx", "/r/v", "/r/v/short", "/r/dashboard", "/api/visit", "/api/visit/open/extra", "/api/visit/op/extra", "/api/visit/transition/extra", "/api/visit/upload/extra", "/api/visit/file/extra", "/api/visits/page", "/dashboard/r", "/dashboard"]) assert.equal(isPublicPath(path), false, path);
});

test("Salesforce services authenticate at their route boundary", () => {
  assert.equal(isPublicPath("/services/data/v66.0/query"), true);
  assert.equal(isPublicPath("/services/oauth2/userinfo"), true);
  assert.equal(isPublicPath("/services"), false);
  assert.equal(isPublicPath("/servicesx/data"), false);
});

test("HubSpot compatibility authenticates its subtree at the route", () => {
  assert.equal(isPublicPath("/hubspot/crm/v3/objects/contacts"), true);
  for (const path of ["/hubspot", "/hubspotx/crm", "/hubspots/"]) assert.equal(isPublicPath(path), false);
});

test("hosted form and booking public paths are bounded and do not expose sibling APIs", () => {
  assert.equal(isPublicPath("/f/abcdefghijklmnopqrstuv"), true);
  assert.equal(isPublicPath("/api/forms/submit"), true);
  for (const path of ["/f/", "/forms", "/f/abcdefghijklmnopqrstuv/edit", "/api/forms/submissions", "/api/forms/submit/other"]) assert.equal(isPublicPath(path), false);
  for (const path of ["/book/abcdefghijklmnopqrstuv", "/api/bookings", "/api/bookings/times"]) assert.equal(isPublicPath(path), true);
  for (const path of ["/book", "/book/abcdefghijklmnopqrstuv/edit", "/bookings", "/api/bookings/other"]) assert.equal(isPublicPath(path), false);
});

test("a password session renewed on the way keeps the proxy's redirect and 401", async (t) => {
  const jwt = (exp: number) => [{ alg: "RS256" }, { sub: "u", iat: exp - 3600, exp }, "x"].map((part) => Buffer.from(typeof part === "string" ? part : JSON.stringify(part)).toString("base64url")).join(".");
  const now = Math.floor(Date.now() / 1000), renewed = jwt(now + 3600);
  const env = { CANON_AUTH: "convex", NEXT_PUBLIC_CONVEX_URL: "http://127.0.0.1:1" };
  const before = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => { for (const [key, value] of Object.entries(before)) if (value === undefined) delete process.env[key]; else process.env[key] = value; });
  let renews = true;
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    const { path } = JSON.parse(String(init.body)) as { path: string };
    return Response.json({ status: "success", value: path === "auth:signIn" ? { tokens: renews ? { token: renewed, refreshToken: "next" } : null } : true, logLines: [] });
  });
  // Stands in for Next's bundler, and for the request Next makes current while the proxy runs.
  const current = globalThis as { proxied?: NextRequest };
  const files: Record<string, string> = {
    "next/server": "next/server.js", "server-only": "data:text/javascript,",
    "next/headers": "data:text/javascript,export const headers = async () => globalThis.proxied.headers, cookies = async () => globalThis.proxied.cookies;",
  };
  const hooks = registerHooks({ resolve: (id, context, next) => next(files[id] ?? id, context) });
  t.after(() => { hooks.deregister(); delete current.proxied; });
  const proxy = loadConvex(["../src/proxy.ts"], { "../src/lib/dashboardLanding.ts": () => ({ dashboardLanding: async () => "/dashboard/home" }) }, { Buffer, fetch: globalThis.fetch, URLSearchParams })["../src/proxy.ts"].proxy as unknown as (request: NextRequest) => Promise<Response>;
  const open = async (path = "/dashboard") => {
    const response = await proxy(current.proxied = new NextRequest(`http://localhost:3000${path}`, { headers: { host: "localhost:3000", accept: "text/html", cookie: `__convexAuthJWT=${jwt(now - 60)}; __convexAuthRefreshToken=last` } }));
    return { status: response.status, to: response.headers.get("location"), cookies: response.headers.getSetCookie().join("\n") };
  };
  const signedIn = await open();
  assert.deepEqual([signedIn.status, signedIn.to], [307, "http://localhost:3000/dashboard/home"]);
  assert.ok(signedIn.cookies.includes(renewed), "the renewed session is kept");
  renews = false;
  const signedOut = await open();
  assert.deepEqual([signedOut.status, signedOut.to], [307, "http://localhost:3000/sign-in"]);
  assert.equal((await open("/dashboard/deals?view=x")).to, "http://localhost:3000/sign-in?redirect_url=%2Fdashboard%2Fdeals%3Fview%3Dx");
  assert.equal((await open("/api/ask")).status, 401);
});
