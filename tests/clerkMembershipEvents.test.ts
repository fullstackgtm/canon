/**
 * Clerk's membership and organization events, sent signed to the real `/clerk-webhook` handler (convex/http.ts) in
 * process. A member turned off in Canon stays off until a person in Canon turns them back on; Clerk turns back on only
 * a member Clerk turned off. Clerk deleting an organization turns its members off, revokes what Canon issued them
 * there, pauses its agents and rules, and removes temporary review keys.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { Webhook } from "svix";
import { loadConvex, memoryDb } from "./convexHandlers.ts";

const SECRET = `whsec_${Buffer.from("canon-clerk-webhook-test-secret").toString("base64")}`;
process.env.CLERK_WEBHOOK_SECRET = SECRET;

const ADA = { _id: "ada", orgId: "acme", clerkUserId: "user_ada", email: "ada@acme.test", name: "Ada", role: "admin", isActive: true };
const M = loadConvex(["http.ts", "approvalNotices.ts", "users.ts", "organizations.ts", "clerkOrgDeletion.ts", "orgKeys.ts", "researchSessions.ts", "lib.ts", "lib/membership.ts"], { "lib.ts": (real) => ({ ...real, requireUser: async () => ADA }) });

/** Enough reps that a deletion takes more than one page. */
const REPS = Array.from({ length: 30 }, (_, i) => `rep${i}`);

function workspace() {
  return memoryDb({
    organizations: [{ _id: "acme", name: "Acme", slug: "acme", clerkOrgId: "org_acme" }, { _id: "beta", name: "Beta", slug: "beta", clerkOrgId: "org_beta" }],
    users: [
      ADA,
      // Bo's home is Acme; Bo is also an admin of Beta.
      { _id: "bo", orgId: "acme", clerkUserId: "user_bo", email: "bo@acme.test", name: "Bo", role: "manager", isActive: true },
      { _id: "cy", orgId: "acme", clerkUserId: "user_cy", email: "cy@acme.test", name: "Cy", role: "rep", isActive: true },
      ...REPS.map((id) => ({ _id: id, orgId: "acme", clerkUserId: `user_${id}`, email: `${id}@acme.test`, name: id, role: "rep", isActive: true })),
    ],
    orgMemberships: [
      { _id: "m-ada", userId: "ada", orgId: "acme", role: "admin", isActive: true },
      { _id: "m-bo", userId: "bo", orgId: "acme", role: "manager", isActive: true },
      { _id: "m-bo-beta", userId: "bo", orgId: "beta", role: "admin", isActive: true },
      { _id: "m-cy", userId: "cy", orgId: "acme", role: "rep", isActive: true },
      ...REPS.map((id) => ({ _id: `m-${id}`, userId: id, orgId: "acme", role: "rep", isActive: true })),
    ],
    cliTokens: [
      { _id: "tok-bo-acme", orgId: "acme", userId: "bo", tokenHash: "a", createdAt: 0, expiresAt: Date.now() + 86_400_000 },
      { _id: "tok-bo-beta", orgId: "beta", userId: "bo", tokenHash: "b", createdAt: 0, expiresAt: Date.now() + 86_400_000 },
    ],
    agents: [{ _id: "agent-1", orgId: "acme", slug: "scout", label: "Scout", kind: "hosted", ownerUserId: "ada", ledgerKey: "agent:scout" }],
    automationRules: [{ _id: "rule-1", orgId: "acme", name: "Route", object: "deal", status: "active", createdBy: "ada" }],
    reportViews: [
      { _id: "rv-acme", orgId: "acme", reportId: "rep-1", createdBy: "ada", tokenHash: "h1", visibility: "public", version: 1 },
      { _id: "rv-beta", orgId: "beta", reportId: "rep-2", createdBy: "bo", tokenHash: "h2", visibility: "public", version: 1 },
    ],
    moduleShareGrants: [
      { _id: "sg-acme", orgId: "acme", moduleId: "@canon/deal-rooms", share: "room", policyHash: "p", collection: "rooms", key: "k1", rootCreatedAt: 0, tokenHash: "t1", publicId: "p1", issuedTo: {}, identity: "link", expiresAt: Date.now() + 86_400_000, issuedBy: "ada", issuedAt: 0, opens: 0, sessions: 0 },
      { _id: "sg-beta", orgId: "beta", moduleId: "@canon/deal-rooms", share: "room", policyHash: "p", collection: "rooms", key: "k2", rootCreatedAt: 0, tokenHash: "t2", publicId: "p2", issuedTo: {}, identity: "link", expiresAt: Date.now() + 86_400_000, issuedBy: "bo", issuedAt: 0, opens: 0, sessions: 0 },
    ],
    deals: [{ _id: "deal-1", orgId: "acme", name: "Kept" }],
  });
}

type Db = ReturnType<typeof workspace>;

/** POST one Clerk event to /clerk-webhook, signed as Clerk (svix) signs it, and run what it schedules. */
async function send(db: Db, type: string, data: Record<string, unknown>, signed = true): Promise<number> {
  const queue: Array<() => Promise<unknown>> = [];
  const mutationCtx = { db, scheduler: { runAfter: async (_ms: number, ref: unknown, args: unknown) => { queue.push(() => handlerOf(ref)(mutationCtx, args)); } } };
  const handlerOf = (ref: unknown) => {
    const [, file, name] = String(ref).split(".");
    return M[`${file}.ts` as "users.ts"]![name!]!.handler;
  };
  const ctx = { runMutation: (ref: unknown, args: unknown) => handlerOf(ref)(mutationCtx, args) };
  const body = JSON.stringify({ type, data });
  const id = `msg_${Math.random().toString(36).slice(2)}`;
  const now = new Date();
  const headers: Record<string, string> = { "content-type": "application/json", "svix-id": id, "svix-timestamp": String(Math.floor(now.getTime() / 1000)) };
  headers["svix-signature"] = signed ? new Webhook(SECRET).sign(id, now, body) : "v1,bm90IGEgc2lnbmF0dXJl";
  const [handler] = (M["http.ts"]!.default as unknown as { lookup: (path: string, method: string) => [(c: unknown, r: Request) => Promise<Response>] }).lookup("/clerk-webhook", "POST");
  const response = await handler(ctx, new Request("https://convex.test/clerk-webhook", { method: "POST", headers, body }));
  while (queue.length) await queue.shift()!();
  return response.status;
}

const membership = (userId: string, role = "rep") => ({
  role: `org:${role === "admin" ? "admin" : "member"}`, organization: { id: "org_acme", name: "Acme", slug: "acme" },
  public_user_data: { user_id: `user_${userId}`, identifier: `${userId}@acme.test`, first_name: userId },
});
const active = async (db: Db, id: string) => [(await db.get(id))!.isActive, (await db.get(`m-${id}`))!.isActive];

test("a workspace created for signup research is recorded from Clerk's events, in case Clerk's reply was lost", async () => {
  const db = workspace();
  const sessionId = await db.insert("researchSessions", { token: "t", domain: "acme.test", status: "ready" });
  const organization = { id: "org_made", name: "Made", slug: "made", public_metadata: { researchSession: sessionId } };
  assert.equal(await send(db, "organizationMembership.created", { ...membership("bo", "admin"), organization }), 200);
  assert.equal(await send(db, "organization.created", organization), 200);
  assert.deepEqual([...(await db.get(sessionId))!.createdWorkspaces as string[]], ["org_made"]);
});

test("a member turned off in Canon stays off through Clerk's events until a person in Canon turns them on", async () => {
  const db = workspace();
  const team = (isActive: boolean) => M["users.ts"]!.update!.handler({ db }, { userId: "cy", isActive });
  await team(false);
  assert.equal(await send(db, "organizationMembership.updated", membership("cy")), 200);
  assert.deepEqual(await active(db, "cy"), [false, false]);
  await team(true);
  assert.deepEqual(await active(db, "cy"), [true, true]);
});

test("a member Clerk turned off comes back on with Clerk's next membership event", async () => {
  const db = workspace();
  await send(db, "organizationMembership.deleted", membership("cy"));
  assert.deepEqual(await active(db, "cy"), [false, false]);
  await send(db, "organizationMembership.created", membership("cy"));
  assert.deepEqual(await active(db, "cy"), [true, true]);
});

test("a member from before membership rows who is removed does not get the workspace back by joining another", async () => {
  const db = workspace();
  await db.delete("m-cy");
  await send(db, "organizationMembership.deleted", membership("cy"));
  const beta = { ...membership("cy"), organization: { id: "org_beta", name: "Beta", slug: "beta" } };
  assert.equal(await send(db, "organizationMembership.created", beta), 200);
  const roleIn = (orgId: string) => (M["lib/membership.ts"]!.activeRoleIn as unknown as (ctx: unknown, user: unknown, orgId: string) => Promise<string | null>)({ db }, { _id: "cy" }, orgId);
  assert.deepEqual([await roleIn("acme"), await roleIn("beta")], [null, "rep"]);
  // Clerk inviting them back to Acme still works.
  await send(db, "organizationMembership.created", membership("cy"));
  assert.equal(await roleIn("acme"), "rep");
});

test("a member turned off in Canon at home keeps the other workspace when Clerk then removes them from home", async () => {
  const db = workspace();
  await M["users.ts"]!.update!.handler({ db, scheduler: { runAfter: async () => {} } }, { userId: "bo", isActive: false });
  await send(db, "organizationMembership.deleted", membership("bo"));
  const bo = (await db.get("bo"))!;
  assert.deepEqual([bo.orgId, bo.isActive, (await db.get("m-bo"))!.isActive, (await db.get("m-bo"))!.deactivatedBy], ["beta", true, false, "canon"]);
});

test("Clerk deleting an organization turns its members off, revokes their credentials there, pauses its agents and rules and keeps its data", async () => {
  const db = workspace();
  for (const orgId of ["acme", "beta"]) await db.insert("reviewedPeople", { orgId });
  assert.equal(await send(db, "organization.deleted", { id: "org_acme" }, false), 401);
  assert.equal((await db.get("m-ada"))!.isActive, true);
  assert.equal(await send(db, "organization.deleted", { id: "org_acme", deleted: true }), 200);
  for (const id of ["ada", "cy", ...REPS]) assert.deepEqual(await active(db, id), [false, false], id);
  assert.deepEqual(db.rows("reviewedPeople").map(r => r.orgId), ["beta"]);
  // Bo keeps Beta, which becomes Bo's home.
  assert.deepEqual([(await db.get("m-bo"))!.isActive, (await db.get("m-bo-beta"))!.isActive, (await db.get("bo"))!.orgId, (await db.get("bo"))!.isActive], [false, true, "beta", true]);
  assert.deepEqual([Boolean((await db.get("tok-bo-acme"))!.revokedAt), Boolean((await db.get("tok-bo-beta"))!.revokedAt)], [true, false]);
  assert.equal(((await db.get("agent-1"))!.pause as { reason?: string } | undefined)?.reason, "owner_not_member");
  assert.equal((await db.get("rule-1"))!.status, "paused");
  assert.deepEqual([Boolean((await db.get("rv-acme"))!.revokedAt), Boolean((await db.get("rv-beta"))!.revokedAt)], [true, false]);
  assert.deepEqual([Boolean((await db.get("sg-acme"))!.revokedAt), Boolean((await db.get("sg-beta"))!.revokedAt)], [true, false]);
  assert.equal((await db.get("deal-1"))!.name, "Kept");
  // A late membership event brings nobody back to a deleted workspace, and lets nobody new in.
  await send(db, "organizationMembership.updated", membership("cy"));
  await send(db, "organizationMembership.created", membership("dee"));
  assert.deepEqual(await active(db, "cy"), [false, false]);
  assert.equal(db.rows("users").some((u) => u.clerkUserId === "user_dee"), false);
});

/** Who a session is in each organization it could name, as `workspace:role`, and the tables answering took. */
async function sessions(db: Db, subject: string, orgs: string[]) {
  const read = new Set<string>();
  const byId = (id: string) => (db.rows("organizations").some((o) => o._id === id) && read.add("organizations"), db.get(id));
  const spy = new Proxy(db, { get: (t, k) => (k === "get" ? byId : k === "query" ? (table: string) => (read.add(table), t.query(table)) : Reflect.get(t, k)) });
  const seen: Record<string, string | null> = {};
  for (const org_id of orgs) {
    const ctx = { db: spy, auth: { getUserIdentity: async () => ({ subject, tokenIdentifier: `clerk|${subject}`, issuer: "clerk", org_id }) } };
    const me = await (M["lib.ts"]!.getCurrentUser as unknown as (c: unknown) => Promise<{ orgId: string; role: string } | null>)(ctx);
    seen[org_id] = me && `${me.orgId}:${me.role}`;
  }
  return { seen, read };
}

test("a session reaches only the workspace it names, with or without that workspace's key", async () => {
  const orgs = ["org_acme", "org_beta", "org_unknown"];
  const db = workspace();
  const fill = () => M["orgKeys.ts"]!.backfill!.handler({ db }, {});
  const keys = () => db.rows("orgKeys").map((k) => [k.clerkOrgId, k.orgId]);
  // Before the keys are filled in, then after: the same answers, the second time without reading the workspace's row.
  for (const filled of [false, true]) {
    if (filled) await fill();
    const bo = await sessions(db, "user_bo", orgs), cy = await sessions(db, "user_cy", orgs);
    assert.deepEqual(bo.seen, { org_acme: "acme:manager", org_beta: "beta:admin", org_unknown: null });
    assert.deepEqual(cy.seen, { org_acme: "acme:rep", org_beta: null, org_unknown: null });
    assert.equal((await sessions(db, "user_bo", ["org_acme", "org_beta"])).read.has("organizations"), !filled);
  }
  assert.deepEqual(keys(), [["org_acme", "acme"], ["org_beta", "beta"]]);

  // A new workspace has its key from the start, and a rename moves nothing.
  await send(db, "organizationMembership.created", { ...membership("bo", "admin"), organization: { id: "org_new", name: "New", slug: "new" } });
  await send(db, "organization.updated", { id: "org_new", name: "Renamed", slug: "renamed" });
  const created = db.rows("organizations").find((o) => o.clerkOrgId === "org_new")!;
  assert.deepEqual(keys().at(-1), ["org_new", created._id]);
  assert.deepEqual((await sessions(db, "user_bo", ["org_new"])).seen, { org_new: `${created._id}:admin` });

  // A key that names the wrong workspace lets in nobody who isn't a member there, though it takes Bo, a member of both,
  // to the wrong one. That is why only lib/orgKeys.ts writes keys (credentialResolution.test.ts). The fill puts it right.
  await db.patch(db.rows("orgKeys")[0]!._id, { orgId: "beta" });
  assert.deepEqual((await sessions(db, "user_cy", ["org_acme"])).seen, { org_acme: null });
  assert.deepEqual((await sessions(db, "user_bo", ["org_acme"])).seen, { org_acme: "beta:admin" });
  await fill();
  assert.deepEqual((await sessions(db, "user_cy", ["org_acme"])).seen, { org_acme: "acme:rep" });
  assert.deepEqual((await sessions(db, "user_bo", ["org_acme"])).seen, { org_acme: "acme:manager" });
  assert.deepEqual(keys(), [["org_acme", "acme"], ["org_beta", "beta"], ["org_new", created._id]]);

  // Clerk deletes Acme: nobody gets in, and Bo keeps the other two.
  await send(db, "organization.deleted", { id: "org_acme", deleted: true });
  assert.deepEqual((await sessions(db, "user_cy", orgs)).seen, { org_acme: null, org_beta: null, org_unknown: null });
  assert.deepEqual((await sessions(db, "user_bo", [...orgs, "org_new"])).seen, { org_acme: null, org_beta: "beta:admin", org_unknown: null, org_new: `${created._id}:admin` });
});
