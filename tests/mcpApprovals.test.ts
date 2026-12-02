import assert from "node:assert/strict";
import test from "node:test";
import { loadConvex, memoryDb } from "./convexHandlers.ts";
import { approvalMode, workspaceMode } from "../convex/lib/mcpApproval.ts";

const M = loadConvex(["mcpApprovals.ts"])["mcpApprovals.ts"];
test("workspace mode and URL form an ordered floor with action-specific overrides", () => {
  for (const mode of ["automatic", "agent", "elicitation", "browser"] as const) assert.equal(approvalMode(mode, "automatic"), mode);
  assert.equal(approvalMode("automatic", "agent"), "agent");
  assert.equal(approvalMode("agent", "elicitation"), "elicitation");
  assert.equal(approvalMode("elicitation", "browser"), "browser");
  const policy = { mode: "browser" as const, overrides: { canon_test: "agent" as const, "canon_test.delete": "browser" as const } };
  assert.equal(workspaceMode(policy, "canon_test", "get"), "agent");
  assert.equal(workspaceMode(policy, "canon_test", "delete"), "browser");
});

test("pending calls bind user, workspace and stored args; human decisions, expiry and consumption are enforced", async () => {
  const old = process.env.CANON_SERVICE_JWT_ISSUER;
  process.env.CANON_SERVICE_JWT_ISSUER = "https://service.test";
  try {
    const db = memoryDb({ users: [{ _id: "ada", clerkUserId: "user_ada", orgId: "acme", role: "admin", isActive: true }, { _id: "bob", clerkUserId: "user_bob", orgId: "acme", role: "admin", isActive: true }],
      organizations: [{ _id: "acme", clerkOrgId: "org_acme" }], orgMemberships: ["ada", "bob"].map(id => ({ _id: `member_${id}`, userId: id, orgId: "acme", role: "admin", isActive: true })) });
    let subject = "user_ada", issuer = "https://service.test";
    const ctx = { db, auth: { getUserIdentity: async () => ({ subject, issuer, tokenIdentifier: `${issuer}|${subject}`, azp: "test-client", org_id: "org_acme" }) } };
    const input = { tool: "canon_delete_record", args: { id: "original" }, argsHash: "hash" };
    assert.equal(await M.hold.handler(ctx, input), null);
    const id = await M.hold.handler(ctx, { ...input, requested: "agent" });
    subject = "user_bob";
    await assert.rejects(() => M.claim.handler(ctx, { id }));
    subject = "user_ada";
    const stored = await M.claim.handler(ctx, { id });
    assert.deepEqual(stored.args, input.args);
    await assert.rejects(() => M.claim.handler(ctx, { id }));
    const expired = await M.hold.handler(ctx, { ...input, requested: "agent" });
    await db.patch(expired, { expiresAt: 0 });
    await assert.rejects(() => M.claim.handler(ctx, { id: expired }));
    const browser = await M.hold.handler(ctx, { ...input, requested: "browser" });
    await assert.rejects(() => M.claim.handler(ctx, { id: browser }));
    await assert.rejects(() => M.decide.handler(ctx, { id: browser, approve: true }));
    issuer = "https://clerk.test";
    await M.decide.handler(ctx, { id: browser, approve: true });
    issuer = "https://service.test";
    await M.claim.handler(ctx, { id: browser });
    await M.finish.handler(ctx, { id: browser, result: "done" });
    assert.equal((await M.get.handler(ctx, { id: browser })).result, "done");
    await assert.rejects(() => M.savePolicy.handler(ctx, { mode: "automatic", overrides: {} }));
    issuer = "https://clerk.test";
    await M.savePolicy.handler(ctx, { mode: "agent", overrides: { "canon_delete_record": "browser" } });
    issuer = "https://service.test";
    const enforced = await M.hold.handler(ctx, input);
    assert.equal((await M.get.handler(ctx, { id: enforced })).mode, "browser");
    assert.ok((await M.list.handler(ctx, {})).some((r: { _id: string }) => r._id === enforced));
    issuer = "https://clerk.test";
    await M.decide.handler(ctx, { id: enforced, approve: false });
    issuer = "https://service.test";
    await assert.rejects(() => M.claim.handler(ctx, { id: enforced }));
  } finally { if (old === undefined) delete process.env.CANON_SERVICE_JWT_ISSUER; else process.env.CANON_SERVICE_JWT_ISSUER = old; }
});

test("an agent's dangerous record-API change is refused where the workspace holds it; a person's session is not", async () => {
  const old = process.env.CANON_SERVICE_JWT_ISSUER;
  process.env.CANON_SERVICE_JWT_ISSUER = "https://service.test";
  try {
    const db = memoryDb({ users: [{ _id: "ada", clerkUserId: "user_ada", orgId: "acme", role: "admin", isActive: true }],
      organizations: [{ _id: "acme", clerkOrgId: "org_acme" }], orgMemberships: [{ _id: "member_ada", userId: "ada", orgId: "acme", role: "admin", isActive: true }],
      mcpApprovalPolicy: [{ _id: "policy", orgId: "acme", mode: "automatic", overrides: { "canon_duplicates.merge": "browser" } }] });
    let issuer = "https://service.test";
    const ctx = { db, auth: { getUserIdentity: async () => ({ subject: "user_ada", issuer, tokenIdentifier: `${issuer}|user_ada`, azp: "canon-record-api", org_id: "org_acme" }) } };
    assert.equal(await M.restMode.handler(ctx, { tool: "canon_duplicates", action: "merge" }), "browser");
    assert.equal(await M.restMode.handler(ctx, { tool: "canon_delete_record" }), "automatic");
    issuer = "https://clerk.test";
    assert.equal(await M.restMode.handler(ctx, { tool: "canon_duplicates", action: "merge" }), "automatic");
  } finally {
    if (old === undefined) delete process.env.CANON_SERVICE_JWT_ISSUER; else process.env.CANON_SERVICE_JWT_ISSUER = old;
  }
  const { mergeRecords } = await import("../src/app/api/v1/_relations.ts");
  const calls: string[] = [];
  const client = { query: async () => "browser", action: async () => { calls.push("merge"); return {}; } };
  await assert.rejects(() => mergeRecords(client as never, "account", { survivorId: "a", loserIds: ["b"] }), (e: { code?: string }) => e.code === "forbidden");
  assert.deepEqual(calls, []);
});
