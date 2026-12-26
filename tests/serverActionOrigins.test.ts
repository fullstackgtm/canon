import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, get, type RequestListener } from "node:http";
import { createRequire } from "node:module";
import { test } from "node:test";
import { proxyRequest } from "next/dist/server/lib/router-utils/proxy-request.js";
import { parseUrl } from "next/dist/shared/lib/router/utils/parse-url.js";
import nextConfig from "../next.config.ts";
import { configureConvexProxyHeaders } from "../src/lib/convexProxyHeaders.ts";
import {
  APP_CSP_SOURCE,
  CONVEX_PROXY_CSP,
  STORAGE_SANDBOX_CSP,
  appContentSecurityPolicy,
  clerkFrontendOrigin,
  dashboardScriptTrial,
  nextSecurityHeaders,
  serverActionAllowedOrigins,
} from "../src/lib/nextSecurityConfig.ts";

const require = createRequire(import.meta.url);
const { isCsrfOriginAllowed } = require("next/dist/server/app-render/csrf-protection.js");
const { getPathMatch } = require("next/dist/shared/lib/router/utils/path-match.js");

test("server action allowedOrigins derives only from configured site URLs with no hardcoded dev origins", () => {
  const unset = serverActionAllowedOrigins({});
  assert.deepEqual(unset, []);
  for (const origin of ["dev.crm.example", "dev.example.com", "attacker.example", ""]) {
    assert.equal(isCsrfOriginAllowed(origin, unset), false, origin);
  }

  const configured = serverActionAllowedOrigins({
    SITE_URL: "https://crm.example.com",
    NEXT_PUBLIC_SITE_URL: "https://app.example.com:8443",
  });
  for (const origin of ["crm.example.com", "app.example.com:8443"]) {
    assert.equal(isCsrfOriginAllowed(origin, configured), true, origin);
  }
  for (const origin of [
    "dev.crm.example",
    "dev.example.com",
    "attacker.example",
    "crm.example.com.attacker.example",
    "attacker.crm.example.com",
    "",
  ]) {
    assert.equal(isCsrfOriginAllowed(origin, configured), false, origin);
  }
});

test("next.config.ts security headers enforce app-wide CSP, preserve visitor CSP, and sandbox Convex storage", async () => {
  const clerkKey = `pk_live_${Buffer.from("clerk.canoncrm.com$").toString("base64")}`;
  assert.equal(clerkFrontendOrigin(clerkKey), "https://clerk.canoncrm.com");

  const hostedCsp = appContentSecurityPolicy({
    NODE_ENV: "production",
    CANON_AUTH: "clerk",
    NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: clerkKey,
    NEXT_PUBLIC_CONVEX_URL: "https://happy-otter-123.convex.cloud",
    NEXT_PUBLIC_CONVEX_SITE_URL: "https://happy-otter-123.convex.site",
  });
  assert.match(hostedCsp, /default-src 'self'/);
  assert.match(hostedCsp, /script-src [^;]*'self'[^;]*'unsafe-inline'[^;]*https:\/\/clerk\.canoncrm\.com/);
  assert.match(hostedCsp, /script-src [^;]*https:\/\/happy-otter-123\.convex\.site/);
  assert.doesNotMatch(hostedCsp, /script-src [^;]*\*\.convex\.site/);
  assert.doesNotMatch(hostedCsp, /'unsafe-eval'/);
  assert.match(hostedCsp, /connect-src [^;]*wss:\/\/happy-otter-123\.convex\.cloud/);
  assert.match(hostedCsp, /connect-src [^;]*wss:\/\/rtc\.telnyx\.com/);
  assert.match(hostedCsp, /object-src 'none'/);
  assert.match(hostedCsp, /frame-ancestors 'none'/);

  const selfHostCsp = appContentSecurityPolicy({
    NODE_ENV: "production",
    CANON_AUTH: "local",
    NEXT_PUBLIC_CANON_SELFHOST: "true",
  });
  assert.match(selfHostCsp, /connect-src [^;]*'self'[^;]*wss:/);
  assert.doesNotMatch(selfHostCsp, /clerk\.accounts\.dev/);

  const matchAppCsp = getPathMatch(APP_CSP_SOURCE);
  for (const path of ["/", "/dashboard", "/sign-in", "/recipes", "/reports", "/api/local-auth"]) {
    assert.ok(matchAppCsp(path), `${path} should receive app-wide CSP`);
  }
  for (const path of ["/r", "/r/v/abcdefghijklmnopqrstuv", "/api/visit/file", "/convex/api/storage/abc", "/convex-site/modules/file"]) {
    assert.equal(matchAppCsp(path), false, `${path} must keep its dedicated stricter CSP`);
  }

  const rules = await nextConfig.headers!();
  assert.equal(rules.length, nextSecurityHeaders(process.env).length);
  const bySource = new Map(rules.map((r) => [r.source, Object.fromEntries(r.headers.map((h) => [h.key, h.value]))]));
  assert.ok(bySource.get(APP_CSP_SOURCE)?.["Content-Security-Policy"]);
  assert.equal(bySource.get("/convex/:path*")?.["Content-Security-Policy"], CONVEX_PROXY_CSP);
  assert.equal(bySource.get("/convex/api/storage/:path*")?.["Content-Security-Policy"], STORAGE_SANDBOX_CSP);
  assert.equal(bySource.get("/convex/api/storage/:path*")?.["X-Content-Type-Options"], "nosniff");
  assert.equal(bySource.get("/convex-site/modules/file")?.["Content-Security-Policy"], STORAGE_SANDBOX_CSP);
});

test("self-hosted Convex responses keep their security policy through Next's HTTP proxy", async (t) => {
  const serve = async (handler: RequestListener) => {
    const server = createServer(handler).listen(0, "127.0.0.1");
    t.after(() => { server.close(); });
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    return `http://127.0.0.1:${address.port}`;
  };
  const api = await serve((request, response) => {
    response.setHeader("Content-Type", "application/json");
    if (request.method === "POST") request.pipe(response);
    else response.end("body");
  });
  const site = await serve((_, response) => {
    response.setHeader("Content-Security-Policy", "form-action 'self'");
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader("Set-Cookie", ["first=1; HttpOnly", "second=2; SameSite=Lax"]);
    response.setHeader("X-Frame-Options", "SAMEORIGIN");
    response.end("body");
  });
  const app = await serve((request, response) => {
    const [, prefix, ...path] = (request.url ?? "").split("/");
    return proxyRequest(request, response, parseUrl(`${prefix === "convex" ? api : site}/${path.join("/")}`));
  });
  t.after(() => configureConvexProxyHeaders(null));
  configureConvexProxyHeaders({ api, site });
  configureConvexProxyHeaders({ api, site });

  const query = await fetch(app + "/convex/api/query", { method: "POST", body: "{}" });
  assert.equal(await query.text(), "{}");
  assert.equal(query.headers.get("content-security-policy"), "default-src 'none'; frame-ancestors 'none'; base-uri 'none'");
  assert.equal(query.headers.get("x-content-type-options"), "nosniff");
  assert.equal(query.headers.get("x-frame-options"), "DENY");

  const csv = { method: "POST", headers: { "Content-Type": "text/csv" }, body: "name\nExample\n" };
  for (const [path, upload] of [
    ["/convex/api/storage/upload?ticket=one", csv],
    ["/convex/api/storage/example", undefined],
    ["/convex-site/modules/file?token=example", undefined],
  ] as const) {
    const file = await fetch(app + path, upload);
    assert.equal(await file.text(), upload?.body ?? "body");
    assert.match(file.headers.get("content-security-policy") ?? "", /default-src 'none'; sandbox; frame-ancestors 'none'; base-uri 'none'/);
    assert.equal(file.headers.get("referrer-policy"), "no-referrer");
    assert.equal(file.headers.get("x-content-type-options"), "nosniff");
    assert.equal(file.headers.get("x-frame-options"), "DENY");
  }

  const form = await fetch(app + "/convex-site/outbound/unsubscribe");
  assert.equal(await form.text(), "body");
  assert.match(form.headers.get("content-security-policy") ?? "", /form-action 'self'/);
  assert.match(form.headers.get("content-security-policy") ?? "", /default-src 'none'/);
  assert.equal(form.headers.get("referrer-policy"), "no-referrer");
  assert.deepEqual(form.headers.getSetCookie(), ["first=1; HttpOnly", "second=2; SameSite=Lax"]);

  const [direct] = await once(get(api + "/api/query"), "response");
  direct.resume();
  assert.equal(direct.headers["content-security-policy"], undefined);
  configureConvexProxyHeaders(null);
  const disabled = await fetch(app + "/convex/api/query");
  assert.equal(await disabled.text(), "body");
  assert.equal(disabled.headers.get("content-security-policy"), null);
});

test("dashboard trial rotates Next's nonce and never configures a report destination", async () => {
  const { loadConvex } = await import("./convexHandlers.ts");
  const { getScriptNonceFromHeader } = require("next/dist/server/app-render/get-script-nonce-from-header.js");
  const env = { NODE_ENV: "development", NEXT_PUBLIC_CANON_SELFHOST: "false" };
  const loaded = loadConvex(["../src/proxy.ts"], {}, { process: { env } })["../src/proxy.ts"];
  const proxy = loaded.proxy as unknown as (request: { nextUrl: URL; method: string; headers: Headers }) => Promise<Response>;
  const request = {
    nextUrl: new URL("https://canon.test/dashboard/accounts/private?token=private"),
    method: "GET",
    headers: new Headers({
      "sec-fetch-dest": "document", "x-canon-csp-trial": "1",
      "content-security-policy": "script-src 'nonce-client'",
      "content-security-policy-report-only": "script-src 'nonce-client'",
      cookie: "session=private",
    }),
  };
  const header = "content-security-policy-report-only";
  const first = await proxy(request);
  const trial = first.headers.get(header);
  assert.ok(trial);
  assert.equal(first.headers.get("x-middleware-request-" + header), trial);
  assert.equal(first.headers.get("x-middleware-request-content-security-policy"), null);
  assert.equal(first.headers.get("x-middleware-request-cookie"), "session=private");
  assert.equal(first.headers.get("content-security-policy"), null);
  assert.equal(first.headers.get("reporting-endpoints"), null);
  assert.equal(first.headers.get("report-to"), null);
  assert.doesNotMatch(trial, /private|client|report-uri|unsafe-inline/);
  assert.match(getScriptNonceFromHeader(trial), /^[A-Za-z0-9+/]{22}==$/);
  assert.notEqual((await proxy(request)).headers.get(header), trial);

  env.NEXT_PUBLIC_CANON_SELFHOST = "true";
  assert.equal((await proxy(request)).headers.get(header), null);
  env.NEXT_PUBLIC_CANON_SELFHOST = "false";
  request.headers.delete("x-canon-csp-trial");
  assert.equal((await proxy(request)).headers.get(header), null);
  const production = { NODE_ENV: "production" };
  assert.match(dashboardScriptTrial(request, production)!, /^script-src 'nonce-[^']+' 'strict-dynamic'; worker-src 'self' blob:; report-to canon-local-only$/);
  for (const path of ["/dashboard-extra", "/sign-in", "/api/visit/file", "/f/id", "/book/id", "/r/id", "/convex", "/convex-site/modules/file"]) {
    assert.equal(dashboardScriptTrial({ ...request, nextUrl: { pathname: path } }, production), null);
  }
  request.headers.set("sec-fetch-dest", "empty");
  assert.equal(dashboardScriptTrial(request, production), null);
});
