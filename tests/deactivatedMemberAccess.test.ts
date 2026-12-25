/**
 * A member turned off in a workspace can't act in it by any credential: a session (Clerk or self-hosted), a paired CLI
 * token on every path that takes one, an export key or a logging address. Turning them off revokes what Canon issued
 * them there, so turning them back on doesn't bring those back: they sign in and pair again. A member of two
 * workspaces turned off in one keeps the other.
 */
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import test from "node:test";
import { loadConvex, memoryDb } from "./convexHandlers.ts";
import { POST as revokeToken } from "../src/app/api/cli/token/revoke/route.ts";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const FILES = [
  // First, so the import cycle canonGateActions reaches it through loads in an order Convex's bundler would.
  "researchAgents.ts",
  "users.ts", "cliAuth.ts", "cliAuthActions.ts", "cliIntegrationActions.ts", "canonGateActions.ts", "cliRunsActions.ts",
  "cliPatchPlanActions.ts", "cliArtifactActions.ts", "acquisitionCheckpointActions.ts", "agentIdentity.ts",
  "agentIdentityData.ts", "permissions.ts", "hubspot.ts", "localAuth.ts", "emailLog.ts", "lib.ts",
] as const;
/** Calls a fake reaches only after the token authenticated. */
class Reached extends Error {}
const M = loadConvex(FILES, {}, {
  // The key check on connect treats a fetch that fails as HubSpot not answering, so there HubSpot answers.
  fetch: async (url: unknown) => { if (String(url).startsWith("https://api.hubapi.com/")) return Response.json({}); throw new Reached("fetch"); },
});

const T = { boAcme: "fsgtm_bo_acme", boBeta: "fsgtm_bo_beta", ada: "fsgtm_ada_acme" };

function workspace() {
  return memoryDb({
    organizations: [{ _id: "acme", name: "Acme", clerkOrgId: "org_acme" }, { _id: "beta", name: "Beta", clerkOrgId: "org_beta" }],
    users: [
      { _id: "ada", orgId: "acme", clerkUserId: "user_ada", email: "ada@acme.test", name: "Ada", role: "admin", isActive: true },
      // Bo's home is Acme; Bo is also an admin of Beta.
      { _id: "bo", orgId: "acme", clerkUserId: "user_bo", email: "bo@acme.test", name: "Bo", role: "manager", isActive: true },
      { _id: "cy", orgId: "acme", clerkUserId: "user_cy", email: "cy@acme.test", name: "Cy", role: "rep", isActive: true },
    ],
    orgMemberships: [
      { _id: "m-ada", userId: "ada", orgId: "acme", role: "admin", isActive: true },
      { _id: "m-bo", userId: "bo", orgId: "acme", role: "manager", isActive: true },
      { _id: "m-bo-beta", userId: "bo", orgId: "beta", role: "admin", isActive: true },
      { _id: "m-cy", userId: "cy", orgId: "acme", role: "rep", isActive: true },
    ],
    cliTokens: [
      { _id: "tok-bo-acme", orgId: "acme", userId: "bo", tokenHash: sha(T.boAcme), createdAt: 0, expiresAt: Date.now() + 86_400_000 },
      { _id: "tok-bo-beta", orgId: "beta", userId: "bo", tokenHash: sha(T.boBeta), createdAt: 0, expiresAt: Date.now() + 86_400_000 },
      { _id: "tok-ada", orgId: "acme", userId: "ada", tokenHash: sha(T.ada), createdAt: 0, expiresAt: Date.now() + 86_400_000 },
    ],
    emailLogAddresses: [{ _id: "log-bo", orgId: "acme", userId: "bo", token: "bologtoken", createdAt: 0 }],
  });
}

type Db = ReturnType<typeof workspace>;
/** A Convex ctx signed in as `who` (a Clerk user id and optional active org), or signed out. */
function ctxOf(db: Db, who?: { subject: string; org?: string; issuer?: string; canon_session?: string; azp?: string }) {
  const identity = who ? { subject: who.subject, tokenIdentifier: `${who.issuer ?? "clerk"}|${who.subject}`, issuer: who.issuer ?? "clerk", ...(who.org ? { org_id: who.org } : {}), ...(who.canon_session ? { canon_session: who.canon_session } : {}), ...(who.azp ? { azp: who.azp } : {}) } : null;
  const ctx: any = { db, scheduler: { runAfter: async () => {} }, auth: { getUserIdentity: async () => identity } };
  const real = new Set(["cliAuth", "agentIdentityData", "permissions"]);
  const dispatch = (kind: string) => async (ref: unknown, args: unknown) => {
    const [, file, name] = String(ref).split(".");
    if (real.has(file!)) return M[`${file}.ts` as (typeof FILES)[number]]![name!]!.handler(ctx, args);
    // The provider token mint: a fake, never a real provider.
    if (kind === "action" && /getOrgAccessToken$/.test(String(ref))) return { accessToken: `fake-${file}-token`, instanceUrl: "https://fake.test", fieldMappings: null };
    throw new Reached(String(ref));
  };
  ctx.runQuery = dispatch("query");
  ctx.runMutation = dispatch("mutation");
  ctx.runAction = dispatch("action");
  return ctx;
}
const call = (db: Db, who: Parameters<typeof ctxOf>[1], ref: string, args: Record<string, unknown> = {}) => {
  const [file, name] = ref.split(".");
  return M[`${file}.ts` as (typeof FILES)[number]]![name!]!.handler(ctxOf(db, who), args);
};
const ADA = { subject: "user_ada" };
const setActive = (db: Db, userId: string, isActive: boolean) => call(db, ADA, "users.update", { userId, isActive });

/** Every action that takes a paired CLI token, with arguments that get it past validation. */
const CLI_PATHS: Array<[string, (token: string) => Record<string, unknown>]> = [
  ["cliAuthActions.mintProviderToken", (t) => ({ cliToken: t, provider: "hubspot" })],
  ["cliIntegrationActions.connectFromCli", (t) => ({ cliToken: t, provider: "hubspot", token: "pat-fake" })],
  ["canonGateActions.status", (t) => ({ cliToken: t, patchPlanId: "plan" })],
  ["cliRunsActions.recordRun", (t) => ({ cliToken: t, command: "audit", startedAt: 0, finishedAt: 1, durationMs: 1 })],
  ["cliPatchPlanActions.get", (t) => ({ cliToken: t, externalPlanId: "plan" })],
  ["cliArtifactActions.get", (t) => ({ cliToken: t, kind: "icp", key: "k" })],
  ["acquisitionCheckpointActions.get", (t) => ({ cliToken: t, key: "k" })],
];
/** "authenticated" when the token got the caller past its check (to the workspace's data or the provider), else the refusal. */
async function outcome(db: Db, ref: string, args: Record<string, unknown>): Promise<string> {
  try {
    const out = await call(db, undefined, ref, args);
    if (ref === "agentIdentity.resolveCliToken") return out ? "authenticated" : "refused";
    return "authenticated";
  } catch (e) {
    return e instanceof Reached ? "authenticated" : "refused";
  }
}

test("a member turned off on the Team page can't use their paired token on any path", async () => {
  const db = workspace();
  await db.patch("tok-bo-acme", { approvals: "automatic" });
  await db.patch("tok-ada", { approvals: "ask" });
  await db.patch("tok-bo-beta", { approvals: "automatic" });
  for (const cliToken of [T.boAcme, T.ada]) {
    for (const ref of ["cliAuthActions.mintProviderToken", "cliPatchPlanActions.reportLifecycle", "cliPatchPlanActions.claimApply"]) {
      await assert.rejects(call(db, undefined, ref, { cliToken, provider: "hubspot", status: "approved" }), /Run without asking/);
    }
  }
  await db.patch("tok-ada", { approvals: undefined });
  await db.patch("tok-bo-acme", { approvals: undefined });
  // Before: every path accepts Bo's token, and the provider mint hands over the workspace's CRM token.
  assert.equal((await call(db, undefined, "cliAuthActions.mintProviderToken", { cliToken: T.boAcme, provider: "hubspot" })).accessToken, "fake-hubspotActions-token");
  await setActive(db, "bo", false);
  for (const [ref, args] of [...CLI_PATHS, ["agentIdentity.resolveCliToken", (t: string) => ({ cliToken: t })] as const]) {
    assert.equal(await outcome(db, ref, args(T.boAcme)), "refused", ref);
    // Ada, still active, keeps working on the same path.
    assert.equal(await outcome(db, ref, args(T.ada)), "authenticated", `${ref} (active member)`);
  }
  // Bo's token paired in Beta, where Bo is still an admin, keeps working.
  assert.equal(await outcome(db, "cliAuthActions.mintProviderToken", { cliToken: T.boBeta, provider: "salesforce" }), "authenticated");
  assert.equal(await outcome(db, "agentIdentity.resolveCliToken", { cliToken: T.boBeta }), "authenticated");
});

test("a paired bearer can revoke only itself and revoked tokens count as failed auth", async (t) => {
  const db = workspace();
  const env = process.env;
  const issuer = "https://test.example/service";
  process.env = {
    ...env,
    CANON_CLIENT_IP_HEADER: "x-forwarded-for",
    CANON_SERVICE_JWT_ISSUER: issuer,
    CANON_SERVICE_JWT_PRIVATE_KEY: generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    NEXT_PUBLIC_CONVEX_URL: "https://convex.example",
  };
  t.after(() => { process.env = env; });
  let attempts = 0;
  t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
    attempts++;
    assert.equal(input, "https://convex.example/api/mutation");
    const { path, args: [args] } = JSON.parse(String(init.body));
    assert.equal(path, "cliAuth:revokeFromServer");
    const authorization = new Headers(init.headers).get("Authorization");
    assert.ok(authorization);
    const { sub: subject, iss } = JSON.parse(Buffer.from(authorization.split(".")[1]!, "base64url").toString());
    const value = await call(db, { subject, issuer: iss }, "cliAuth.revokeFromServer", args);
    return Response.json({ status: "success", value, logLines: [] });
  });

  const revoke = (token?: string) => revokeToken(new Request("https://canon.example/api/cli/token/revoke", {
    method: "POST",
    headers: { "x-forwarded-for": "192.0.2.73", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ cliTokenId: "tok-bo-beta", tokenHash: sha(T.boBeta) }),
  }));
  const auth = (cliToken: string) => call(db, undefined, "agentIdentity.resolveCliToken", { cliToken });

  await assert.rejects(call(db, ADA, "cliAuth.revokeFromServer", { tokenHash: sha(T.boAcme) }));
  assert.ok(await auth(T.boAcme));
  assert.equal((await revoke()).status, 401);
  assert.equal((await revoke("fsgtm_unknown")).status, 401);
  await db.patch("tok-bo-acme", { access: "readOnly" });
  const response = await revoke(T.boAcme);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), { ok: true });
  assert.equal(await auth(T.boAcme), null);
  assert.equal(typeof (await db.get("tok-bo-acme"))!.revokedAt, "number");
  assert.ok(await auth(T.boBeta));
  for (let i = 0; i < 28; i++) assert.equal((await revoke(T.boAcme)).status, 401);
  assert.equal(attempts, 30);
  assert.equal((await revoke(T.boAcme)).status, 429);
  assert.equal(attempts, 30);
});

test("turning a member off revokes what Canon issued them there, and turning them back on doesn't restore it", async () => {
  const db = workspace();
  await setActive(db, "bo", false);
  assert.ok((await db.get("tok-bo-acme"))!.revokedAt, "the Acme token is revoked, so Settings lists it as revoked");
  assert.equal((await db.get("tok-bo-beta"))!.revokedAt, undefined, "the Beta token is untouched");
  assert.ok((await db.get("log-bo"))!.revokedAt, "the Acme logging address is revoked");
  assert.equal((await db.get("m-bo"))!.isActive, false, "the home membership row agrees with the member row");
  await setActive(db, "bo", true);
  assert.equal(await outcome(db, "cliAuthActions.mintProviderToken", { cliToken: T.boAcme, provider: "hubspot" }), "refused");
  // A token Bo pairs after coming back works.
  await db.insert("cliTokens", { orgId: "acme", userId: "bo", tokenHash: sha("fsgtm_bo_new"), createdAt: 1, expiresAt: Date.now() + 86_400_000 });
  assert.equal(await outcome(db, "cliAuthActions.mintProviderToken", { cliToken: "fsgtm_bo_new", provider: "hubspot" }), "authenticated");
});

test("a hosted session of a member turned off in a workspace can't act in it, and keeps their other workspace", async () => {
  const db = workspace();
  const me = (who: Parameters<typeof ctxOf>[1]) => call(db, who, "users.me");
  const viaAction = (who: { subject: string; org?: string }) => call(db, ADA, "hubspot.getUserByClerkId", { clerkUserId: who.subject, activeClerkOrgId: who.org });
  assert.equal((await me({ subject: "user_bo" }))?._id, "bo");
  await setActive(db, "bo", false);
  assert.equal(await me({ subject: "user_bo" }), null, "home workspace, no active-org claim");
  assert.equal(await me({ subject: "user_bo", org: "org_acme" }), null, "home workspace, claimed");
  assert.equal(await viaAction({ subject: "user_bo" }), null, "actions resolve the session the same way");
  const beta = await me({ subject: "user_bo", org: "org_beta" });
  assert.equal(beta?.orgId, "beta");
  assert.equal(beta?.role, "admin");
  // What reads the signed-in member's role there (sequences, mailboxes) still finds it.
  const { roleIn } = M["permissions.ts"] as unknown as { roleIn: (ctx: unknown, user: unknown, orgId: string) => Promise<string | null> };
  assert.equal(await roleIn(ctxOf(db), beta, "beta"), "admin");
  assert.equal((await me(ADA))?._id, "ada", "an active member keeps their session");
});

test("a member removed from their only workspace in Clerk can't act in it from a session that names no workspace", async () => {
  const db = workspace();
  await call(db, undefined, "users.removeMembershipFromClerk", { clerkUserId: "user_cy", clerkOrgId: "org_acme" });
  assert.equal(await call(db, { subject: "user_cy" }, "users.me"), null);
  // Removed from Acme in Clerk, Bo's home moves to Beta and Bo keeps it.
  await call(db, undefined, "users.removeMembershipFromClerk", { clerkUserId: "user_bo", clerkOrgId: "org_acme" });
  assert.equal((await call(db, { subject: "user_bo" }, "users.me"))?.orgId, "beta");
  assert.equal(await call(db, { subject: "user_bo", org: "org_acme" }, "users.me"), null);
  assert.equal(await outcome(db, "cliAuthActions.mintProviderToken", { cliToken: T.boAcme, provider: "hubspot" }), "refused");
  assert.equal(await outcome(db, "cliAuthActions.mintProviderToken", { cliToken: T.boBeta, provider: "hubspot" }), "authenticated");
});

test("an agent or rule acting as a member turned off on the Team page no longer resolves to them", async () => {
  const db = workspace();
  const principal = () => call(db, undefined, "permissions.requireUnrestrictedPrincipal", { orgId: "acme", userId: "bo", what: "this" });
  assert.equal(await principal(), null);
  await setActive(db, "bo", false);
  await assert.rejects(principal(), /no longer a member/);
});

test("a paired token works while its member could still pair one: a member moved to a role without it can't mint", async () => {
  const db = workspace();
  await call(db, ADA, "users.update", { userId: "bo", role: "rep" });
  assert.equal(await outcome(db, "cliAuthActions.mintProviderToken", { cliToken: T.boAcme, provider: "hubspot" }), "refused");
  assert.equal(await outcome(db, "cliAuthActions.mintProviderToken", { cliToken: T.boBeta, provider: "hubspot" }), "authenticated");
});

test("self-hosted: turning a member off ends their sessions, and turning them back on doesn't revive the cookies", async () => {
  const prior = { auth: process.env.CANON_AUTH, issuer: process.env.CANON_SERVICE_JWT_ISSUER };
  process.env.CANON_AUTH = "local";
  process.env.CANON_SERVICE_JWT_ISSUER = "canon-local";
  try {
    const db = memoryDb({
      organizations: [{ _id: "home", name: "Home", clerkOrgId: "local" }],
      users: [
        { _id: "ada", orgId: "home", clerkUserId: "local_00000000-0000-0000-0000-00000000000a", email: "ada@home.test", name: "Ada", role: "admin", isActive: true },
        { _id: "bo", orgId: "home", clerkUserId: "local_00000000-0000-0000-0000-00000000000b", email: "bo@home.test", name: "Bo", role: "rep", isActive: true },
        // Added on the Team page; never signed in.
        { _id: "di", orgId: "home", clerkUserId: "member:home:di@home.test", email: "di@home.test", name: "Di", role: "rep", isActive: true },
      ],
      orgMemberships: [
        { _id: "m-ada", userId: "ada", orgId: "home", role: "admin", isActive: true },
        { _id: "m-bo", userId: "bo", orgId: "home", role: "rep", isActive: true },
      ],
      localSessions: [{ _id: "s-bo", tokenHash: "bo-cookie", userId: "bo", expiresAt: Date.now() + 86_400_000 }],
    });
    const broker = { subject: "local_auth_server", issuer: "canon-local" };
    const session = (tokenHash: string) => call(db, broker, "localAuth.session", { tokenHash });
    const admin = { subject: "local_00000000-0000-0000-0000-00000000000a", issuer: "canon-local", canon_session: "local" };
    assert.equal((await session("bo-cookie"))?.user._id, "bo");
    await call(db, admin, "users.update", { userId: "bo", isActive: false });
    assert.equal(await session("bo-cookie"), null);
    await call(db, admin, "users.update", { userId: "bo", isActive: true });
    assert.equal(await session("bo-cookie"), null, "the old cookie stays dead; Bo signs in again");
    // A member who never signed in still takes their invitation.
    await call(db, admin, "localAuth.invite", { userId: "di", tokenHash: "di-invite" });
    await call(db, broker, "localAuth.register", { email: "di@home.test", name: "Di", passwordHash: "x", subject: "local_00000000-0000-0000-0000-00000000000d", tokenHash: "di-cookie", expiresAt: Date.now() + 86_400_000, inviteHash: "di-invite" });
    assert.equal((await session("di-cookie"))?.user._id, "di");
  } finally {
    process.env.CANON_AUTH = prior.auth;
    process.env.CANON_SERVICE_JWT_ISSUER = prior.issuer;
    if (prior.auth === undefined) delete process.env.CANON_AUTH;
    if (prior.issuer === undefined) delete process.env.CANON_SERVICE_JWT_ISSUER;
  }
});

test("self-hosted: a new password keeps the member, ends their other sessions, and takes one live link or the current password", async () => {
  const prior = { auth: process.env.CANON_AUTH, issuer: process.env.CANON_SERVICE_JWT_ISSUER };
  process.env.CANON_AUTH = "local";
  process.env.CANON_SERVICE_JWT_ISSUER = "canon-local";
  try {
    const subject = (n: string) => `local_00000000-0000-0000-0000-00000000000${n}`;
    const later = Date.now() + 86_400_000;
    const db = memoryDb({
      organizations: [{ _id: "home", name: "Home", clerkOrgId: "local" }, { _id: "demo", name: "Demo", clerkOrgId: "demo" }],
      users: [
        { _id: "ada", orgId: "home", clerkUserId: subject("a"), email: "ada@home.test", name: "Ada", role: "admin", isActive: true },
        { _id: "bo", orgId: "home", clerkUserId: subject("b"), email: "bo@home.test", name: "Bo", role: "rep", isActive: true },
        { _id: "di", orgId: "home", clerkUserId: "member:home:di@home.test", email: "di@home.test", name: "Di", role: "admin", isActive: true },
        { _id: "demo-admin", orgId: "demo", clerkUserId: "demo-admin", email: "demo@demo.test", name: "Demo", role: "admin", isActive: true },
      ],
      localCredentials: [{ _id: "c-ada", email: "ada@home.test", userId: "ada", passwordHash: "ada-old" }, { _id: "c-bo", email: "bo@home.test", userId: "bo", passwordHash: "bo-old" }],
      localSessions: [{ _id: "s-ada", tokenHash: "ada-cookie", userId: "ada", expiresAt: later }, { _id: "s-bo", tokenHash: "bo-cookie", userId: "bo", expiresAt: later }],
      cliTokens: [{ _id: "t-bo", orgId: "home", userId: "bo", tokenHash: "bo-cli" }],
    });
    const broker = { subject: "local_auth_server", issuer: "canon-local" };
    const as = (n: string) => ({ subject: subject(n), issuer: "canon-local", canon_session: "local" });
    const session = async (tokenHash: string) => (await call(db, broker, "localAuth.session", { tokenHash }))?.user._id ?? null;
    const link = (who: { subject: string; issuer: string; canon_session?: string; azp?: string }, userId: string, tokenHash: string) => call(db, who, "localAuth.passwordLink", { userId, tokenHash });
    const redeem = (linkHash: string, tokenHash: string, disconnect = false) => call(db, broker, "localAuth.resetPassword", { linkHash, passwordHash: `${tokenHash}-pw`, tokenHash, expiresAt: later, disconnect });
    const hashOf = (id: string) => db.rows("localCredentials").find((row) => row._id === id)!.passwordHash;

    await assert.rejects(link(as("b"), "ada", "x"), /Your role can't/);
    await assert.rejects(link({ subject: subject("a"), issuer: "canon-local", azp: "agent" }, "bo", "x"), /Only a person/);
    await assert.rejects(link(as("a"), "ada", "x"), /Change your own password/);
    for (const other of ["di", "demo-admin"]) await assert.rejects(link(as("a"), other, "x"), /no active login/);
    await assert.rejects(call(db, as("b"), "localAuth.resetPassword", { linkHash: "x", passwordHash: "x", tokenHash: "x", expiresAt: later, disconnect: false }), /Local auth server required/);

    const before = { ...db.rows("users").find((row) => row._id === "bo")! };
    await link(as("a"), "bo", "first");
    await link(as("a"), "bo", "second");
    assert.equal(await session("bo-cookie"), "bo", "making a link changes nothing");
    await assert.rejects(redeem("first", "n0"), /no longer works/, "replaced");
    assert.equal((await call(db, broker, "localAuth.linkedMember", { linkHash: "second" })).email, "bo@home.test");
    await redeem("second", "n1");
    await assert.rejects(redeem("second", "n2"), /no longer works/, "used");
    assert.deepEqual([await session("bo-cookie"), await session("n1"), await session("ada-cookie"), hashOf("c-bo"), hashOf("c-ada")], [null, "bo", "ada", "n1-pw", "ada-old"]);
    const after = db.rows("users").find((row) => row._id === "bo")!;
    assert.deepEqual({ ...after, lastLoginAt: undefined }, { ...before, lastLoginAt: undefined });
    assert.equal(db.rows("cliTokens")[0].revokedAt, undefined, "pairings stay unless they ask");

    await link(as("a"), "bo", "expired");
    await db.patch(db.rows("localInvites")[0]._id, { expiresAt: 1 });
    await assert.rejects(redeem("expired", "n3"), /no longer works/);
    await link(as("a"), "bo", "off");
    await db.patch("bo", { isActive: false });
    await assert.rejects(redeem("off", "n3"), /no longer works/, "a member turned off since");
    await db.patch("bo", { isActive: true });

    // An invitation and a new password link share a table; neither opens the other's door.
    await call(db, as("a"), "localAuth.invite", { userId: "di", tokenHash: "di-invite" });
    await assert.rejects(redeem("di-invite", "n3"), /no longer works/);

    const change = (sessionHash: string, currentHash: string, tokenHash: string) => call(db, broker, "localAuth.changePassword", { sessionHash, currentHash, passwordHash: `${tokenHash}-pw`, tokenHash, expiresAt: later, disconnect: true });
    await assert.rejects(change("n1", "bo-old", "n4"), /Sign in again/, "checked against a password since replaced");
    await assert.rejects(change("bo-cookie", "n1-pw", "n4"), /Sign in again/, "an ended session");
    await change("n1", "n1-pw", "n4");
    assert.deepEqual([await session("n1"), await session("n4"), hashOf("c-bo")], [null, "bo", "n4-pw"]);
    assert.ok(db.rows("cliTokens")[0].revokedAt);
    await assert.rejects(redeem("off", "n5"), /no longer works/, "a changed password ends an unused link");

    // Whoever runs the install: the one admin who signs in here, never the demo workspace's.
    assert.equal((await call(db, undefined, "localAuth.recover", { tokenHash: "r1" })).email, "ada@home.test");
    await redeem("r1", "n6");
    assert.equal(await session("ada-cookie"), null);
    assert.equal((await call(db, undefined, "localAuth.recover", { email: "nobody@home.test", tokenHash: "r2" })).admins.map((admin: { email: string }) => admin.email).join(), "ada@home.test,di@home.test");
    assert.equal((await call(db, undefined, "localAuth.recover", { email: "DI@home.test", tokenHash: "r3" })).link, "invitation", "the only admin left may never have signed in");
  } finally {
    for (const [name, value] of [["CANON_AUTH", prior.auth], ["CANON_SERVICE_JWT_ISSUER", prior.issuer]] as const) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
});

test("provider actions refuse tokens.manage alone while general CLI resolution still works", async () => {
  const db = workspace();
  await db.patch("m-bo", { role: "broker" });
  await db.insert("orgRoles", { orgId: "acme", key: "broker", capabilities: ["tokens.manage"] });
  assert.ok(await call(db, undefined, "cliAuth.getTokenByHash", { tokenHash: sha(T.boAcme) }));
  for (const [ref, args] of CLI_PATHS.slice(0, 2)) {
    assert.equal(await outcome(db, ref, args(T.boAcme)), "refused", ref);
  }
});

test("provider actions refuse an integration manager with narrowed record visibility", async () => {
  const db = workspace();
  await db.insert("rolePermissions", { orgId: "acme", role: "manager", rules: [{ object: "account", visibility: "own", unowned: false }] });
  for (const [ref, args] of CLI_PATHS.slice(0, 2)) assert.equal(await outcome(db, ref, args(T.boAcme)), "refused", ref);
});
