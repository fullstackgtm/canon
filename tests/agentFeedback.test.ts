import assert from "node:assert/strict";
import test from "node:test";
import { loadConvex, memoryDb } from "./convexHandlers.ts";

const user = { _id: "ada", clerkUserId: "user_ada", orgId: "acme", role: "admin", isActive: true };
const M = loadConvex(["agentFeedback.ts"])["agentFeedback.ts"];
const DAY = 86_400_000;

test("feedback stores the caller's scope, caps daily reports across workspaces and defers escaped Slack delivery", async () => {
  const previous = process.env.CANON_SERVICE_JWT_ISSUER;
  process.env.CANON_SERVICE_JWT_ISSUER = "https://service.test";
  try {
    const today = Math.floor(Date.now() / DAY) * DAY;
    const db = memoryDb({
      users: [user], organizations: [{ _id: "acme", clerkOrgId: "org_acme" }, { _id: "beta", clerkOrgId: "org_beta" }],
      orgMemberships: [{ _id: "member", userId: "ada", orgId: "acme", role: "admin", isActive: true }],
      agentFeedback: [{ _id: "old", orgId: "acme", userId: "ada", createdAt: today - 1 }],
    });
    const queued: Array<{ ref: string; args: Record<string, unknown> }> = [];
    let role = "admin";
    let subject = "user_ada";
    const ctx = { db, auth: { getUserIdentity: async () => ({ subject, issuer: "https://service.test", tokenIdentifier: `https://service.test|${subject}`, azp: "test-client", org_id: "org_acme" }) },
      scheduler: { runAfter: async (_ms: number, ref: unknown, args: Record<string, unknown>) => { queued.push({ ref: String(ref), args }); } } };
    const args = { category: "bug", message: "Blocked <!channel> & <@U123>", toolName: "canon_admin", context: "Tried <args>" };
    const out = await M.submit.handler(ctx, args);
    assert.equal(out.ok, true);
    const row = (await db.get(out.id))!;
    assert.equal(row.orgId, "acme"); assert.equal(row.userId, "ada"); assert.equal(row.clientId, "test-client"); assert.equal(row.status, "new");
    assert.equal(row.message, args.message);
    assert.equal(queued[0].ref, "internal.agentFeedback.notify");
    const format = M.slackText as unknown as (args: Record<string, unknown>) => string;
    const text = format(queued[0].args);
    assert.ok(text.includes("&lt;!channel&gt; &amp; &lt;@U123&gt;"));
    assert.ok(!text.includes("<!channel>"));
    await db.insert("agentFeedback", { orgId: "beta", userId: "other", createdAt: today });
    assert.equal((await M.list.handler(ctx, {})).length, 2);
    role = "rep";
    await db.patch("member", { role });
    await assert.rejects(() => M.list.handler(ctx, {}));
    await M.submit.handler(ctx, args);
    await assert.rejects(() => M.submit.handler(ctx, { ...args, message: "x".repeat(4001) }));
    for (let i = 0; i < 47; i++) await db.insert("agentFeedback", { orgId: "beta", userId: "ada", createdAt: today });
    await M.submit.handler(ctx, args);
    await assert.rejects(() => M.submit.handler(ctx, args), /50/);
    assert.equal(queued.length, 3);
    subject = "unknown";
    await assert.rejects(() => M.submit.handler(ctx, args), /authenticated/);
  } finally {
    if (previous === undefined) delete process.env.CANON_SERVICE_JWT_ISSUER;
    else process.env.CANON_SERVICE_JWT_ISSUER = previous;
  }
});
