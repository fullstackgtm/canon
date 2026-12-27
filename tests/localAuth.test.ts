import assert from "node:assert/strict";
import test from "node:test";
import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { jwksFor, signServiceJwt } from "../src/lib/canonServiceJwt.ts";
import { hashPassword, verifyPassword, signLocalSessionToken } from "../src/lib/localAuthCrypto.ts";
import { localAuthGate } from "../src/lib/localAuthGate.ts";
import { localSignInDestination, localSignInPath } from "../src/lib/localSignIn.ts";
import { isLocalAuthOriginAllowed, localAuthCookieSecure } from "../src/lib/localAuthOrigin.ts";
import { setupCodeMatches } from "../src/lib/setupCode.ts";
import { newSetupCode } from "../scripts/selfhost/platform.mjs";
import { loadConvex, memoryDb } from "./convexHandlers.ts";

test("local passwords and session identities use scrypt and the existing RS256 provider", async () => {
  const password = "a long local password";
  const hash = await hashPassword(password);
  assert.notEqual(hash, await hashPassword(password));
  assert.equal(await verifyPassword(password, hash), true);
  assert.equal(await verifyPassword("wrong", hash), false);
  const privateKeyPem = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const config = { privateKeyPem, issuer: "https://crm.example.com/service", kid: "local-test" };
  const subject = "local_12345678-1234-1234-1234-123456789abc";
  const token = signLocalSessionToken(config, subject, "local", 1000);
  const [header, payload, signature] = token.split(".");
  const key = createPublicKey({ key: jwksFor(privateKeyPem, config.kid).keys[0], format: "jwk" });
  assert.equal(verify("RSA-SHA256", Buffer.from(`${header}.${payload}`), key, Buffer.from(signature, "base64url")), true);
  assert.equal(verify("RSA-SHA256", Buffer.from(`${header}.${payload}x`), key, Buffer.from(signature, "base64url")), false);
  const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
  assert.deepEqual(claims, { iss: config.issuer, aud: "canon-service", sub: subject, org_id: "local", iat: 1000, exp: 1300, canon_session: "local" });
  const { agentClientOf } = loadConvex(["lib.ts"])["lib.ts"] as unknown as { agentClientOf: (ctx: unknown) => Promise<string | null> };
  const before = { CANON_AUTH: process.env.CANON_AUTH, CANON_SERVICE_JWT_ISSUER: process.env.CANON_SERVICE_JWT_ISSUER };
  try {
    process.env.CANON_AUTH = "local";
    process.env.CANON_SERVICE_JWT_ISSUER = config.issuer;
    const classify = (payload: Record<string, unknown>) => agentClientOf({ auth: { getUserIdentity: async () => ({ ...payload, issuer: payload.iss, subject: payload.sub }) } });
    assert.equal(await classify(claims), null, "a signed local session can use human-only operations");
    const agent = signServiceJwt(config, { clerkUserId: subject, clerkOrgId: "local", clientId: "local" }, 1000);
    const agentClaims = JSON.parse(Buffer.from(agent.split(".")[1], "base64url").toString());
    assert.equal(await classify(agentClaims), "local", "an agent for the same member remains an agent");
    assert.equal(await classify({ ...agentClaims, azp: undefined }), "unknown");
    process.env.CANON_AUTH = "clerk";
    assert.equal(await classify(claims), "unknown", "the hosted mode retains its service-token rules");
  } finally {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
  assert.throws(() => signLocalSessionToken(config, "local_auth_server", "local"));
});

test("local auth gates pages and APIs using a live session, while sign-in and invites stay reachable", async () => {
  const sessions = new Set(["valid"]);
  const resolve = async (token: string | undefined) => token && sessions.has(token);
  const request = (path: string, cookie?: string) => new Request(`http://localhost:3000${path}`, { headers: cookie ? { cookie } : {} });
  assert.equal((await localAuthGate(request("/dashboard"), resolve))?.status, 307);
  assert.equal((await localAuthGate(request("/dashboard", "canon_session=forged"), resolve))?.status, 307);
  assert.equal(await localAuthGate(request("/dashboard", "canon_session=valid"), resolve), null);
  sessions.clear();
  assert.equal((await localAuthGate(request("/dashboard", "canon_session=valid"), resolve))?.status, 307);
  assert.equal((await localAuthGate(request("/api/modules/transition"), resolve))?.status, 401);
  for (const path of ["/sign-in", "/sign-up?invite=test", "/api/local-auth", "/api/public/version", "/api/oauth/authorize", "/api/oauth/register", "/api/oauth/revoke"]) assert.equal(await localAuthGate(request(path), resolve), null);
});

test("an own install's sign-in returns to the page asked for, and never to another site", async () => {
  const gate = async (path: string, method = "GET") => {
    const response = await localAuthGate(new Request(`https://crm.test${path}`, { method }), async () => null);
    assert.equal(response?.status, 307);
    return new URL(response.headers.get("location")!);
  };
  const review = "/dashboard/cli-auth?code=ABCD-2345";
  for (const page of [review, "/dashboard/records/deal/k57abc", "/dashboard/accounts?filter=%5B%7B%22a%22%3A%22b+%26+c%22%7D%5D&view=x", "/activate?code=ABCD-2345"]) {
    const signIn = await gate(page);
    assert.equal(signIn.pathname, "/sign-in");
    assert.equal(localSignInDestination(signIn), page);
    // Google and an emailed link come back through this address with a code of their own, which the proxy takes off.
    assert.equal(localSignInPath(new URL(page, signIn)), signIn.pathname + signIn.search);
  }
  const today = new URL("#today", await gate("/dashboard/tasks"));
  assert.equal(localSignInDestination(today), "/dashboard/tasks#today", "the browser carries what follows a #");
  assert.equal(localSignInDestination(new URL(localSignInPath(new URL("/dashboard/tasks#today", today)), today)), "/dashboard/tasks#today");
  assert.equal(localSignInDestination(await gate("/dashboard/deals?view=x&_rsc=1abc")), "/dashboard/deals?view=x");
  const env = process.env;
  try {
    process.env = { ...env, SITE_URL: "https://install.test", NEXT_PUBLIC_SITE_URL: "https://build.test" };
    assert.equal((await gate(review)).origin, "https://install.test");
  } finally {
    process.env = env;
  }
  for (const [path, method] of [["/dashboard"], [review, "POST"], [`/dashboard/deals?filter=${"x".repeat(2_000)}`]] as const) {
    assert.equal((await gate(path, method)).search, "", path.slice(0, 40));
  }
  for (const to of ["", "dashboard/deals", "https://other.test", "https://crm.test/dashboard/deals", "javascript:alert(1)", "//other.test", "///other.test", "/\\other.test", "\\\\other.test",
    "/\t/other.test", " //other.test", "/..//other.test", "/dashboard/..//other.test", "/%2e%2e//other.test", "/.//other.test", "/sign-in", "/dashboard/../sign-in", "/api/local-auth"]) {
    assert.equal(localSignInDestination(new URL(`/sign-in?${new URLSearchParams({ redirect_url: to })}`, today)), "/dashboard", JSON.stringify(to));
  }
  // Encoded once more, an address is only an odd page name here.
  for (const to of ["/%2F%2Fother.test", "/%5Cother.test", "/dashboard/deals?next=//other.test"]) {
    const url = new URL(localSignInDestination(new URL(`/sign-in?${new URLSearchParams({ redirect_url: to })}`, today)), "https://crm.test");
    assert.equal(url.origin, "https://crm.test", to);
  }
});

test("credential lookup and registration admit only the local auth broker", async () => {
  const env = { CANON_AUTH: "local", CANON_SERVICE_JWT_ISSUER: "https://canon.test/service" };
  const handlers = loadConvex(["localAuth.ts"], {}, { process: { env } })["localAuth.ts"];
  const credential = { _id: "credential", email: "ada@example.com", userId: "user", passwordHash: "test-hash" };
  const db = memoryDb({ localCredentials: [credential], organizations: [{ _id: "org", clerkOrgId: "local" }] });
  const broker = { issuer: env.CANON_SERVICE_JWT_ISSUER, subject: "local_auth_server" };
  let identity: typeof broker | null = null;
  const ctx = { db, auth: { getUserIdentity: async () => identity } };
  const registration = { email: "new@example.com", name: "New member", passwordHash: "test-hash", subject: "local_12345678-1234-1234-1234-123456789abc", tokenHash: "test-session", expiresAt: Date.now() + 1000 };
  for (const denied of [null, { ...broker, issuer: "https://foreign.test" }, { ...broker, subject: "local_member" }]) {
    identity = denied;
    await assert.rejects(handlers.credential.handler(ctx, { email: credential.email }), /Local auth server required/);
    await assert.rejects(handlers.register.handler(ctx, registration), /Local auth server required/);
  }
  identity = broker;
  env.CANON_AUTH = "clerk";
  await assert.rejects(handlers.credential.handler(ctx, { email: credential.email }), /Local auth server required/);
  await assert.rejects(handlers.register.handler(ctx, registration), /Local auth server required/);
  env.CANON_AUTH = "local";
  assert.equal((await handlers.credential.handler(ctx, { email: credential.email }))._id, credential._id);
  await assert.rejects(handlers.register.handler(ctx, registration), /Setup is complete/);
  assert.equal(db.rows("localCredentials").length, 1);
  assert.equal(db.rows("localSessions").length, 0);
});

test("the first owner registers only with the install's setup code", () => {
  const code = newSetupCode();
  assert.match(code, /^[2-9A-HJKMNP-TV-Z]{5}-[2-9A-HJKMNP-TV-Z]{5}-[2-9A-HJKMNP-TV-Z]{5}$/);
  assert.notEqual(code, newSetupCode());
  assert.equal(setupCodeMatches(code, code), true);
  assert.equal(setupCodeMatches(` ${code.toLowerCase().replaceAll("-", " ")} `, code), true, "typed from a log, in any case and spacing");
  for (const given of [undefined, "", code.slice(0, -1), `${code}2`, newSetupCode()]) assert.equal(setupCodeMatches(given, code), false);
  for (const expected of [undefined, "", "short"]) assert.equal(setupCodeMatches(expected, expected), false, "no configured code admits nobody");
});

test("paired CLI tokens resolve active members and remain agents in convex auth mode", async () => {
  const env = { CANON_AUTH: "convex", CANON_SERVICE_JWT_ISSUER: "https://crm.test/service" };
  const loaded = loadConvex(["agentIdentity.ts", "agentIdentityData.ts", "cliAuth.ts", "lib.ts", "apiIdempotency.ts", "cliRunsActions.ts"], {}, { process: { env } });
  const user = { _id: "user", clerkUserId: "member-key", orgId: "org", role: "admin", isActive: true };
  const db = memoryDb({ users: [user], organizations: [{ _id: "org", clerkOrgId: "workspace-key" }] });
  const token = `fsgtm_${"b".repeat(64)}`;
  const tokenRow = { _id: "token", userId: "user", orgId: "org", lastUsedAt: Date.now(), expiresAt: Date.now() + 60_000 };
  const resolve = (workspace?: string) => loaded["agentIdentity.ts"].resolveCliToken.handler({
    runQuery: async (ref: unknown, args: Record<string, unknown>) => {
      if (String(ref) === "internal.cliAuth.getTokenByHash") {
        assert.equal(args.tokenHash, Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))).toString("hex"));
        return tokenRow;
      }
      return loaded["agentIdentityData.ts"].clerkIdentity.handler({ db }, args);
    },
  }, { cliToken: token, workspace });
  assert.equal(await resolve("elsewhere"), null);
  const resolved = await resolve("org");
  assert.deepEqual(JSON.parse(JSON.stringify(resolved)), { clerkUserId: "member-key", clerkOrgId: "workspace-key", cliTokenId: "token", expiresAt: tokenRow.expiresAt });
  tokenRow.expiresAt = 1;
  assert.equal(await resolve(), null, "the action refuses a cached lookup after expiry");
  await assert.rejects(loaded["cliRunsActions.ts"].recordRun.handler({ runQuery: async () => tokenRow }, { cliToken: token }), /Invalid or revoked CLI token/);
  tokenRow.expiresAt = resolved.expiresAt;
  const lib = loaded["lib.ts"] as unknown as { getCurrentUser: (ctx: unknown) => Promise<typeof user | null>; agentClientOf: (ctx: unknown) => Promise<string | null> };
  const ctx = { db, auth: { getUserIdentity: async () => ({ issuer: env.CANON_SERVICE_JWT_ISSUER, subject: resolved.clerkUserId, org_id: resolved.clerkOrgId, azp: "canon-cli-token" }) } };
  assert.equal((await lib.getCurrentUser(ctx))?._id, "user");
  assert.equal(await lib.agentClientOf(ctx), "canon-cli-token");
  const privateKeyPem = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const signed = signServiceJwt({ issuer: env.CANON_SERVICE_JWT_ISSUER, kid: "test", privateKeyPem }, { ...resolved, clientId: `canon-cli:${resolved.cliTokenId}` });
  const claims = JSON.parse(Buffer.from(signed.split(".")[1], "base64url").toString());
  assert.equal(claims.exp, Math.floor(tokenRow.expiresAt / 1000));
  const call = (overrides = {}) => lib.getCurrentUser({ db, auth: { getUserIdentity: async () => ({ ...claims, issuer: claims.iss, subject: claims.sub, ...overrides }) } });
  await db.insert("cliTokens", tokenRow);
  await db.insert("cliTokens", { ...tokenRow, _id: "other" });
  assert.equal(await call({ canon_cli_token: undefined }), null);
  assert.equal(await call({ canon_cli_token: "other" }), null);
  assert.equal((await call())?._id, user._id);
  const keys = loaded["apiIdempotency.ts"];
  const transaction = () => ({ db, auth: { getUserIdentity: async () => ({ ...claims, issuer: claims.iss, subject: claims.sub }) } });
  const binding = await keys.claim.handler(transaction(), { key: "upsert", request: { object: "account" }, attempt: "first" });
  const human = { db, auth: { getUserIdentity: async () => ({ subject: "user|session", issuer: "https://convex.test" }) } };
  await loaded["cliAuth.ts"].changeAccess.handler(human, { cliTokenId: "token", access: "readOnly" });
  assert.equal(db.rows("operationAuditLog").at(-1)?.operation, "pairing.changed");
  await assert.rejects(keys.claim.handler(transaction(), { key: "again", request: {}, attempt: "second" }), /read-only/);
  const reader = { ...transaction(), db: { ...db, insert: undefined } };
  const identity = loaded["agentIdentityData.ts"];
  assert.equal((await identity.whoami.handler(reader, {})).access, "readOnly");
  assert.equal(await identity.workspace.handler(reader, { workspaceId: "org" }), null);
  await db.insert("organizations", { _id: "second", clerkOrgId: "team" });
  const membership = await db.insert("orgMemberships", { userId: user._id, orgId: "second", isActive: true, role: "rep" });
  const oauth = { ...reader, auth: { getUserIdentity: async () => ({ issuer: claims.iss, subject: claims.sub, azp: "client" }) } };
  assert.equal((await identity.whoami.handler(reader, {})).workspaces.length, 1);
  const select = () => identity.workspace.handler(oauth, { workspaceId: "second" });
  assert.equal((await select())?.clerkOrgId, "team");
  assert.equal((await identity.whoami.handler(oauth, {})).workspaces.length, 2);
  await db.patch("user", { isActive: false });
  assert.equal((await select())?.clerkOrgId, "team");
  // Out of the home workspace, an OAuth caller still learns which ids it may name. A paired token doesn't.
  assert.equal((await identity.whoami.handler(oauth, {})).workspaces.map((org: { id: string }) => org.id).join(), "second");
  assert.equal(await identity.whoami.handler(reader, {}), null);
  await db.patch("user", { isActive: true });
  await db.patch(membership, { isActive: false });
  assert.equal(await select(), null);
  assert.equal((await identity.whoami.handler(oauth, {})).workspaces.length, 1);
  await db.patch("token", { revokedAt: Date.now() });
  assert.equal(await call(), null);
  await keys.settle.handler(transaction(), { ...binding, committed: true });
  assert.equal(db.rows("apiIdempotencyKeys")[0].result, null, "revocation cannot undo the register's commit");
  // A scheduled action has nobody signed in: it adds for the member it names. A revoked token never passes for one.
  const member = { orgId: "org", userId: user._id };
  const nobody = { db, auth: { getUserIdentity: async () => null } };
  assert.equal((await keys.claim.handler(nobody, { key: "sync", request: {}, attempt: "a", member }))?.userId, user._id);
  assert.equal(await keys.started.handler(nobody, { key: "sync", member }), true);
  await assert.rejects(keys.claim.handler(nobody, { key: "sync", request: {}, attempt: "b" }), /Not authenticated/);
  await assert.rejects(keys.claim.handler(nobody, { key: "sync", request: {}, attempt: "b", member: { ...member, orgId: "elsewhere" } }), /no longer a member/);
  await assert.rejects(keys.claim.handler(transaction(), { key: "sync", request: {}, attempt: "b", member }), /Not authenticated/);
  await db.patch("token", { revokedAt: undefined, access: "readWrite" });
  await db.patch("user", { orgId: "home" });
  await db.insert("orgMemberships", { userId: user._id, orgId: "org", role: "admin", isActive: true });
  assert.equal((await call())?.orgId, "org", "compare with the active membership, not home");
  for (const change of [{ userId: "another" }, { orgId: "home" }, { expiresAt: 1 }, { revokedAt: Date.now() }]) {
    await db.patch("token", { userId: user._id, orgId: "org", expiresAt: undefined, ...change });
    assert.equal(await call(), null);
  }
  await db.patch("user", { orgId: "org", isActive: false });
  assert.equal(await lib.getCurrentUser(ctx), null);
  assert.equal(await loaded["agentIdentityData.ts"].clerkIdentity.handler({ db }, { userId: "user", orgId: "org" }), null);
});

test("local auth origin check and Secure cookie flag honor SITE_URL, APP_URL, and NEXT_PUBLIC_SITE_URL behind reverse proxies", () => {
  const proxied = (origin?: string) => new Request("http://127.0.0.1:3000/api/local-auth", {
    method: "POST",
    headers: origin ? { origin, "content-type": "application/json" } : { "content-type": "application/json" },
  });
  assert.equal(isLocalAuthOriginAllowed(proxied("https://crm.example.com"), { SITE_URL: "https://crm.example.com" }), true);
  assert.equal(isLocalAuthOriginAllowed(proxied("https://crm.example.com"), { SITE_URL: "https://crm.example.com/" }), true);
  assert.equal(isLocalAuthOriginAllowed(proxied("https://app.example.com"), { APP_URL: "https://app.example.com" }), true);
  assert.equal(isLocalAuthOriginAllowed(proxied("https://pub.example.com"), { NEXT_PUBLIC_SITE_URL: "https://pub.example.com" }), true);
  assert.equal(isLocalAuthOriginAllowed(proxied("http://127.0.0.1:3000"), {}), true);
  assert.equal(isLocalAuthOriginAllowed(proxied("https://evil.example.com"), { SITE_URL: "https://crm.example.com" }), false);
  assert.equal(isLocalAuthOriginAllowed(proxied(), { SITE_URL: "https://crm.example.com" }), false);

  assert.equal(localAuthCookieSecure(proxied("https://crm.example.com"), { SITE_URL: "https://crm.example.com" }), true);
  assert.equal(localAuthCookieSecure(proxied("https://app.example.com"), { APP_URL: "https://app.example.com" }), true);
  assert.equal(localAuthCookieSecure(proxied("https://pub.example.com"), { NEXT_PUBLIC_SITE_URL: "https://pub.example.com" }), true);
  assert.equal(localAuthCookieSecure(proxied("http://localhost:3000"), { SITE_URL: "http://localhost:3000" }), false);
  assert.equal(localAuthCookieSecure(proxied("http://127.0.0.1:3000"), {}), false);
  assert.equal(localAuthCookieSecure(new Request("https://crm.example.com/api/local-auth"), {}), true);
});

test("setup banner pending check follows the active first-owner store", async () => {
  for (const mode of ["local", "convex", "clerk"]) {
    const handlers = loadConvex(["localAuth.ts"], {}, { process: { env: { CANON_AUTH: mode } } })["localAuth.ts"];
    const db = memoryDb({});
    assert.equal(await handlers.setupPending.handler({ db }, {}), mode !== "clerk");
    await db.insert(mode === "convex" ? "organizations" : "users", mode === "convex" ? { clerkOrgId: "local" } : { email: "owner@example.test" });
    assert.equal(await handlers.setupPending.handler({ db }, {}), mode !== "clerk");
    await db.insert(mode === "convex" ? "users" : "organizations", mode === "convex" ? { email: "owner@example.test" } : { clerkOrgId: "local" });
    assert.equal(await handlers.setupPending.handler({ db }, {}), false);
  }
});
