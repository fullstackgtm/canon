import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { after, beforeEach, test } from "node:test";
import { answerAddress, redirectAddress, sameRedirect, unpackRequest } from "../convex/lib/agents/connect.ts";
import { GET as serverMetadata } from "../src/app/.well-known/oauth-authorization-server/route.ts";
import { GET as resourceMetadata } from "../src/app/.well-known/oauth-protected-resource/mcp/route.ts";
import { GET as rootResourceMetadata } from "../src/app/.well-known/oauth-protected-resource/route.ts";
import { GET as authorize } from "../src/app/api/oauth/authorize/route.ts";
import { POST as register } from "../src/app/api/oauth/register/route.ts";
import { POST as revoke } from "../src/app/api/oauth/revoke/route.ts";
import { POST as token } from "../src/app/api/oauth/token/route.ts";
import { localSignInDestination, localSignInPath } from "../src/lib/localSignIn.ts";
import { loadConvex, memoryDb } from "./convexHandlers.ts";
import { startConvexStub, type ConvexStub } from "./fixtures/convexStub.ts";

// The real routes over the real Convex handlers: an assistant connects to an own install by signing in.
const SITE = "https://crm.example.org";
const ISSUER = `${SITE}/service`;
const CALLBACK = "https://claude.ai/api/mcp/auth_callback";
Object.assign(process.env, {
  CANON_AUTH: "local", SITE_URL: SITE, NEXT_PUBLIC_SITE_URL: "https://stale.example.org", CANON_SERVICE_JWT_ISSUER: ISSUER,
  CANON_SERVICE_JWT_PRIVATE_KEY: generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
});

let now = Date.now();
class Clock extends Date { static now() { return now; } }
const loaded = loadConvex(["cliAuth.ts", "agentIdentity.ts", "agentIdentityData.ts", "lib/membership.ts"], {}, { Date: Clock, process: { env: { CANON_AUTH: "local", CANON_SERVICE_JWT_ISSUER: ISSUER } } });
const auth = loaded["cliAuth.ts"]!;
type Identity = Record<string, unknown> | null;
const LOGIN = "local_12345678-1234-1234-1234-123456789abc";
const ADA = { subject: LOGIN, issuer: ISSUER, org_id: "workspace", canon_session: "local" };
const BROKER = { subject: "auth_broker_server", issuer: ISSUER };

let db: ReturnType<typeof memoryDb>;
let stub: ConvexStub;
const ctx = (identity: Identity) => {
  const run = (ref: unknown, args: unknown) => {
    const [, file, name] = String(ref).split(".");
    return loaded[`${file}.ts`]![name!]!.handler(ctx(identity), args);
  };
  return { db, auth: { getUserIdentity: async () => identity }, runQuery: run, runMutation: run, scheduler: { runAfter: async () => {} } };
};

beforeEach(async () => {
  db = memoryDb({
    organizations: [{ _id: "org", name: "Test", clerkOrgId: "workspace" }],
    users: [{ _id: "ada", orgId: "org", name: "Ada", clerkUserId: LOGIN, role: "admin", isActive: true }],
  });
  await stub?.close();
  stub = await startConvexStub(async ({ path, args }) => {
    const [file, name] = path.split(":");
    try { return { value: await loaded[`${file}.ts`]![name!]!.handler(ctx(BROKER), args) ?? null }; } catch (error) { return { errorMessage: String(error) }; }
  });
  process.env.NEXT_PUBLIC_CONVEX_URL = stub.url;
});
after(() => stub.close());

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const verifier = randomBytes(32).toString("base64url");
const challenge = createHash("sha256").update(verifier).digest("base64url");
const json = (path: string, body: unknown, type = "application/json") => new Request(SITE + path, { method: "POST", headers: { "Content-Type": type }, body: JSON.stringify(body) });
const form = (path: string, body: Record<string, string>) => new Request(SITE + path, { method: "POST", body: new URLSearchParams(body) });

const registered = async (redirect_uris = [CALLBACK]) => (await (await register(json("/api/oauth/register", { client_name: "Claude", redirect_uris }))).json()).client_id as string;
const ask = (clientId: string, over: Record<string, string> = {}) => authorize(new Request(`http://0.0.0.0:3000/api/oauth/authorize?${new URLSearchParams({
  response_type: "code", client_id: clientId, redirect_uri: CALLBACK, code_challenge: challenge, code_challenge_method: "S256", state: "s1", resource: `${SITE}/mcp`, ...over,
})}`));

/** What the approval page does when a member presses Approve. */
async function approved(clientId: string, choices = {}, identity: Identity = ADA) {
  const request = unpackRequest(new URL(ask(clientId).headers.get("location")!).searchParams.get("connect")!)!;
  const { name, clientHash, redirectUri, codeChallenge } = request;
  const code = randomBytes(32).toString("hex");
  await auth.approveConnection!.handler(ctx(identity), { name, clientHash, redirectUri, codeChallenge, codeHash: hash(code), ...choices });
  return new URL(answerAddress(request, SITE, { code }));
}
const exchange = (clientId: string, code: string, over: Record<string, string> = {}) =>
  token(form("/api/oauth/token", { grant_type: "authorization_code", client_id: clientId, code, redirect_uri: CALLBACK, code_verifier: verifier, resource: `${SITE}/mcp`, ...over }));
const renew = async (clientId: string, refresh: string, over = {}) => {
  const response = await token(form("/api/oauth/token", { grant_type: "refresh_token", client_id: clientId, refresh_token: refresh, ...over }));
  return { status: response.status, ...await response.json() as { access_token: string; refresh_token: string; expires_in: number; error?: string } };
};
const who = (cliToken: string, identity: Identity = BROKER) => loaded["agentIdentity.ts"]!.resolveConnection!.handler(ctx(identity), { cliToken });
async function connected(choices = {}) {
  const clientId = await registered();
  const answer = await approved(clientId, choices);
  return { clientId, code: answer.searchParams.get("code")!, answer, tokens: await (await exchange(clientId, answer.searchParams.get("code")!)).json() as { access_token: string; refresh_token: string; expires_in: number } };
}

test("discovery names this install, at its configured address, and never Canon's own sign-in", async () => {
  const path = await (await resourceMetadata(new Request("http://0.0.0.0:3000/x"))).json();
  assert.deepEqual([path.resource, path.authorization_servers], [`${SITE}/mcp`, [SITE]]);
  assert.deepEqual(await (await rootResourceMetadata()).json(), path);
  const server = await (await serverMetadata()).json();
  assert.equal(server.issuer, SITE);
  assert.deepEqual([server.code_challenge_methods_supported, server.token_endpoint_auth_methods_supported], [["S256"], ["none"]]);
  assert.doesNotMatch(JSON.stringify([path, server]), /canoncrm\.com|stale|0\.0\.0\.0/);
  process.env.SITE_URL = "http://192.168.1.20:3000";
  try {
    for (const response of [await resourceMetadata(new Request("http://x/")), rootResourceMetadata(), serverMetadata(), await register(json("/api/oauth/register", { redirect_uris: [CALLBACK] })), authorize(new Request("http://x/"))]) {
      assert.equal(response.status, 404, "no sign-in over plain http on a network");
    }
  } finally { process.env.SITE_URL = SITE; }
});

test("the hosted app has none of it: its discovery and token endpoint are Clerk's and the device flow's, as before", async () => {
  const { SITE_URL, NEXT_PUBLIC_SITE_URL } = process.env;
  process.env.CANON_AUTH = "clerk";
  delete process.env.SITE_URL;
  delete process.env.NEXT_PUBLIC_SITE_URL;
  try {
    assert.equal((await resourceMetadata(new Request("https://canoncrm.com/x"))).status, 404, "off without MCP_REMOTE_ENABLED");
    assert.deepEqual((await (await rootResourceMetadata()).json()).authorization_servers, ["https://clerk.canoncrm.com", "https://canoncrm.com"]);
    assert.equal((await (await serverMetadata()).json()).authorization_endpoint, undefined);
    assert.equal((await register(json("/api/oauth/register", { redirect_uris: [CALLBACK] }))).status, 404);
    assert.equal(authorize(new Request("https://canoncrm.com/api/oauth/authorize")).status, 404);
    assert.equal((await revoke(form("/api/oauth/revoke", { token: "a", client_id: "b" }))).status, 404);
    for (const grant_type of ["authorization_code", "refresh_token"]) {
      const response = await token(form("/api/oauth/token", { grant_type, code: "a", refresh_token: "a", client_id: "b" }));
      assert.deepEqual([response.status, (await response.json()).error], [400, "unsupported_grant_type"]);
    }
    assert.equal(stub.calls.length, 0);
  } finally { Object.assign(process.env, { CANON_AUTH: "local", SITE_URL, NEXT_PUBLIC_SITE_URL }); }
});

test("answers go only to https or this computer, at the registered address, with any port for an app on this computer", async () => {
  for (const bad of ["http://evil.test/cb", "javascript:alert(1)", "data:text/html,x", "cursor://other/cb", "https://u:p@claude.ai/cb", "http://a@localhost/cb", "https://claude.ai/cb#x", "https://claude.ai\\@evil.test", "http://localhost.evil.test/cb", " https://claude.ai/cb", `https://a.test/${"a".repeat(600)}`]) {
    assert.equal(redirectAddress(bad), null, bad);
  }
  assert.ok(sameRedirect("http://localhost:1/callback", "http://localhost:53211/callback"));
  assert.ok(sameRedirect("http://127.0.0.1/callback", "http://127.0.0.1:9/callback"));
  for (const [a, b] of [["http://localhost:1/callback", "http://127.0.0.1:1/callback"], ["http://localhost:1/a", "http://localhost:1/b"], ["https://claude.ai/cb", "https://claude.ai:8443/cb"], ["https://claude.ai/cb", "https://claude.ai/cb?x=1"], ["http://localhost:1/a?x=1", "http://localhost:1/a?x=2"]] as const) {
    assert.equal(sameRedirect(a, b), false, `${a} is not ${b}`);
  }
  assert.equal((await register(json("/api/oauth/register", { redirect_uris: ["http://evil.test/cb"] }))).status, 400);
  assert.equal((await register(json("/api/oauth/register", { redirect_uris: [CALLBACK] }, "text/plain"))).status, 400, "a page elsewhere can't register with a form");
  assert.equal((await register(json("/api/oauth/register", { redirect_uris: [CALLBACK], client_name: "a".repeat(9000) }))).status, 413);
});

test("a request that isn't right stops here, is never sent on, and stores nothing", async () => {
  const clientId = await registered();
  const [body, mac] = clientId.split(".");
  const forged = `${Buffer.from(JSON.stringify(["Claude", ["https://evil.test/cb"], "x"])).toString("base64url")}.${mac}`;
  const wrong: Record<string, string>[] = [
    { client_id: `${body}.${"A".repeat(43)}` }, { client_id: forged, redirect_uri: "https://evil.test/cb" }, { client_id: "" }, { redirect_uri: "https://evil.test/cb" },
    { code_challenge_method: "plain" }, { code_challenge: "short" }, { response_type: "token" }, { resource: "https://other.test/mcp" }, { resource: `${SITE}/api/v1` },
  ];
  for (const over of wrong) {
    const response = ask(clientId, over);
    assert.equal(response.status, 400, JSON.stringify(over));
    assert.equal(response.headers.get("location"), null);
  }
  const good = ask(clientId, { resource: `${SITE}/mcp/?approval=browser` });
  assert.equal(good.status, 302);
  assert.ok(good.headers.get("location")!.startsWith(`${SITE}/dashboard/cli-auth?connect=`), "the configured address, not the one asked");
  let state = "s".repeat(3000);
  assert.equal(ask(clientId, { state }).status, 400);
  while (ask(clientId, { state }).status !== 302) state = state.slice(10);
  assert.ok(state.length > 900, String(state.length));
  const page = new URL(ask(clientId, { state }).headers.get("location")!);
  assert.equal(localSignInDestination(new URL(localSignInPath(page), SITE)), page.pathname + page.search, "the longest request still comes back from a sign-in");
  assert.equal(stub.calls.length, 0);
});

test("an approved assistant gets a pairing like any other: its choices, its expiry, revoked at once", async () => {
  const { answer, tokens, clientId, code } = await connected({ access: "readOnly", renews: true });
  assert.deepEqual([answer.origin + answer.pathname, answer.searchParams.get("state"), answer.searchParams.get("iss")], [CALLBACK, "s1", SITE]);
  assert.equal(tokens.expires_in, 3600);
  const [pairing] = db.rows("cliTokens") as any[];
  assert.deepEqual([pairing.requesterLabel, pairing.access, pairing.approvals, pairing.renews, pairing.userId], ["Claude", "readOnly", "ask", true, "ada"]);
  const stored = JSON.stringify([...db.rows("cliTokens"), ...db.rows("cliTokenGrants"), ...db.rows("cliAuthRequests")]);
  for (const secret of [tokens.access_token, tokens.refresh_token, code]) assert.ok(!stored.includes(secret), "only hashes are stored");
  assert.deepEqual(JSON.parse(JSON.stringify(await who(tokens.access_token))), { clerkUserId: LOGIN, clerkOrgId: "workspace", readOnly: true, cliTokenId: pairing._id, expiresAt: now + 3_600_000 });

  // Only /mcp, through the app server, takes the access token. A renewal token is no bearer token anywhere.
  await assert.rejects(who(tokens.access_token, ADA));
  await assert.rejects(who(tokens.access_token, null));
  assert.equal(await loaded["agentIdentity.ts"]!.resolveCliToken!.handler(ctx(null), { cliToken: tokens.access_token }), null);
  assert.equal(await auth.getTokenByHash!.handler(ctx(null), { tokenHash: hash(tokens.access_token), enforcesReadOnly: true }), null);
  assert.equal(await who(tokens.refresh_token), null);
  assert.equal((await auth.list!.handler(ctx(ADA), {}))[0].signedIn, true);

  await auth.revoke!.handler(ctx(ADA), { cliTokenId: pairing._id });
  assert.equal(await who(tokens.access_token), null);
  assert.equal((await renew(clientId, tokens.refresh_token)).error, "invalid_grant");
});

test("only a signed-in member who may pair agents approves, never an agent", async () => {
  const clientId = await registered();
  const agent = { subject: LOGIN, issuer: ISSUER, org_id: "workspace", azp: "canon-cli-token" };
  for (const identity of [null, agent]) await assert.rejects(approved(clientId, {}, identity));
  await db.patch("ada", { role: "rep" });
  await assert.rejects(approved(clientId));
  await db.patch("ada", { role: "manager" });
  await assert.rejects(approved(clientId, { approvals: "automatic" }));
  assert.equal(db.rows("cliAuthRequests").length, 0);
});

test("a code works once, for five minutes, for the app, address and proof it was made for", async () => {
  const clientId = await registered();
  const code = async () => (await approved(clientId)).searchParams.get("code")!;
  const first = await code();
  const other = await registered();
  for (const attempt of [exchange(other, first), exchange(clientId, first, { redirect_uri: "https://claude.ai/other" }), exchange(clientId, first, { code_verifier: randomBytes(32).toString("base64url") }), exchange(clientId, first, { resource: "https://other.test/mcp" })]) {
    assert.equal((await attempt).status, 400);
  }
  // The device flow doesn't take it either: that would skip the proof.
  assert.equal((await auth.poll!.handler(ctx(null), { deviceCodeHash: hash(first) })).status, "expired");
  await assert.rejects(auth.claim!.handler(ctx(null), { deviceCodeHash: hash(first), tokenHash: hash("x") }));
  const tokens = await (await exchange(clientId, first)).json();
  assert.ok(await who(tokens.access_token));
  assert.equal((await exchange(clientId, first)).status, 400);
  assert.equal(await who(tokens.access_token), null, "a code used twice ends what it made");

  // A link to the approval page written by hand, for an app or an address nobody registered: what it is approved for is worth nothing.
  for (const [app, redirectUri] of [["anything", CALLBACK], [clientId, "https://evil.test/cb"]] as const) {
    const forged = randomBytes(32).toString("hex");
    await auth.approveConnection!.handler(ctx(ADA), { name: "Claude", clientHash: hash(app), redirectUri, codeChallenge: challenge, codeHash: hash(forged) });
    assert.notEqual((await exchange(app, forged, { redirect_uri: redirectUri })).status, 200, app);
  }

  const late = await code();
  now += 5 * 60_000 + 1;
  assert.equal((await exchange(clientId, late)).status, 400);
  const left = await code();
  await db.patch("ada", { isActive: false });
  assert.equal((await exchange(clientId, left)).status, 400, "a member turned off while the code was out");
  await db.patch("ada", { isActive: true });
  const demoted = (await approved(clientId, { approvals: "automatic" })).searchParams.get("code")!;
  await db.patch("ada", { role: "manager" });
  await exchange(clientId, demoted);
  assert.equal((db.rows("cliTokens").at(-1) as any).approvals, "ask");
});

test("renewal replaces the token, repeats a lost answer, and ends the connection when a spent token comes back", async () => {
  const { clientId, tokens } = await connected({ renews: true });
  now += 3_600_000;
  assert.equal(await who(tokens.access_token), null, "an access token lasts an hour");
  assert.equal((await renew(await registered(), tokens.refresh_token)).error, "invalid_grant");
  assert.equal((await renew(clientId, tokens.refresh_token, { resource: "https://other.test/mcp" })).error, "invalid_target");
  const second = await renew(clientId, tokens.refresh_token);
  assert.equal(second.status, 200);
  const again = await renew(clientId, tokens.refresh_token);
  assert.deepEqual([again.refresh_token, again.access_token], [second.refresh_token, second.access_token], "one successor, however often it is asked for");
  assert.equal(db.rows("cliTokenGrants").length, 2);
  assert.ok(await who(second.access_token));
  assert.equal((db.rows("cliTokens")[0] as any).expiresAt, now + 90 * 86_400_000, "a connection in use doesn't end");

  const third = await renew(clientId, second.refresh_token);
  assert.equal(third.status, 200);
  assert.equal((await renew(clientId, tokens.refresh_token)).error, "invalid_grant");
  assert.equal(await who(third.access_token), null, "the thief and the assistant are both out");
  assert.equal((await renew(clientId, third.refresh_token)).error, "invalid_grant");
});

test("an assistant that signs out ends its own connection, and no one else's", async () => {
  const { clientId, tokens } = await connected();
  const end = (token: string, client_id = clientId) => revoke(form("/api/oauth/revoke", { token, client_id }));
  assert.equal((await end(tokens.refresh_token, await registered())).status, 200);
  assert.equal((await end("unknown")).status, 200);
  assert.ok(await who(tokens.access_token));
  assert.equal((await end(tokens.refresh_token)).status, 200);
  assert.equal(await who(tokens.access_token), null);
});

test("made-up requests share one limit, which registered apps don't", async () => {
  const { clientId, tokens } = await connected();
  const statuses: number[] = [];
  for (let i = 0; i < 70; i++) statuses.push((await token(form("/api/oauth/token", { grant_type: "refresh_token", client_id: "made-up", refresh_token: `guess-${i}` }))).status);
  assert.equal(statuses.at(-1), 429);
  assert.equal((await renew(clientId, tokens.refresh_token)).status, 200);
});
