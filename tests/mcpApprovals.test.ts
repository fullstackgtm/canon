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

test("a method's key and the key of the tool it replaces hold each other, the stricter override winning", async () => {
  const { workspaceMode } = await import("../convex/lib/mcpApproval.ts");
  const mode = (overrides: Record<string, "automatic" | "agent" | "elicitation" | "browser">, tool: string, action: string, workspace: "automatic" | "browser" = "automatic") =>
    workspaceMode({ mode: workspace, overrides }, tool, action);
  assert.equal(mode({ "canon_call.deal_remove_role": "browser" }, "canon_deal_roles", "remove"), "browser");
  assert.equal(mode({ canon_call: "browser" }, "canon_deal_roles", "remove"), "browser");
  assert.equal(mode({ "canon_deal_roles.remove": "agent", "canon_call.deal_remove_role": "browser" }, "canon_call", "deal_remove_role"), "browser");
  assert.equal(mode({ "canon_deal_roles.remove": "agent" }, "canon_call", "deal_remove_role", "browser"), "agent");
  assert.equal(mode({ "canon_call.deal_remove_role": "browser" }, "canon_deal_roles", "set_role"), "automatic");
  // Replacing a deal's lines archives the lines it leaves out, as canon_delete_record does: a hold on that tool holds it.
  assert.equal(mode({ canon_delete_record: "browser" }, "canon_call", "deal_replace_line_items"), "browser");
  assert.equal(mode({ "canon_call.deal_replace_line_items": "browser" }, "canon_delete_record", ""), "automatic");
  // Dismissing duplicates is a write under canon_duplicates too; only the dangerous merge and undo are held there.
  assert.equal(mode({ "canon_duplicates.merge": "browser" }, "canon_call", "account_dismiss_duplicates"), "automatic");
});

test("a workspace hold on canon_deal_roles.remove holds deal.removeRole through canon_call, and confirm replays it", async () => {
  const { createCanonMcpHandler } = await import("../src/app/mcp/_handler.ts");
  const { getFunctionName } = await import("convex/server");
  const old = process.env.CANON_SERVICE_JWT_ISSUER;
  process.env.CANON_SERVICE_JWT_ISSUER = "https://service.test";
  const interval = globalThis.setInterval;
  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => interval(...args).unref()) as typeof setInterval;
  try {
    const db = memoryDb({ users: [{ _id: "ada", clerkUserId: "user_ada", orgId: "acme", role: "admin", isActive: true }],
      organizations: [{ _id: "acme", clerkOrgId: "org_acme" }], orgMemberships: [{ _id: "member_ada", userId: "ada", orgId: "acme", role: "admin", isActive: true }],
      mcpApprovalPolicy: [{ _id: "policy", orgId: "acme", mode: "automatic", overrides: { "canon_deal_roles.remove": "agent", canon_delete_record: "agent" } }] });
    const ctx = { db, auth: { getUserIdentity: async () => ({ subject: "user_ada", issuer: "https://service.test", tokenIdentifier: "https://service.test|user_ada", azp: "test-client", org_id: "org_acme" }) } };
    const methodCalls: unknown[] = [];
    const approvals = (ref: never, args: Record<string, unknown>) => M[getFunctionName(ref).split(":")[1]!]!.handler(ctx, args);
    const client = {
      query: approvals, mutation: approvals,
      action: async (ref: never, args: { id: string }) => { assert.equal(getFunctionName(ref), "objects:callScoped"); methodCalls.push(args); return { status: "applied", id: args.id }; },
    };
    const handler = createCanonMcpHandler({ clientFor: () => client as never, budgetFor: () => ({ allowed: true, limit: 100, resetSeconds: 60 }) });
    let id = 0;
    const tool = async (name: string, args: object) => {
      const response = await handler.fetch(new Request("http://localhost/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } }) }));
      const text = await response.text();
      return JSON.parse(text.startsWith("event:") ? text.split("\n").find((line) => line.startsWith("data: "))!.slice(6) : text).result.structuredContent;
    };
    const remove = { object: "deal", id: "s1", method: "removeRole", args: { contactId: "con_1" } };
    const held = await tool("canon_call", remove);
    assert.equal(held.status, "pending");
    assert.equal((await tool("canon_call", { ...remove, method: "setRole", args: { contactId: "con_1", role: "champion" } })).status, "applied");
    assert.equal(methodCalls.length, 1);
    assert.deepEqual(await tool("canon_approvals", { action: "confirm", args: { id: held.pendingActionId } }), { status: "applied", id: "s1" });
    assert.deepEqual(methodCalls[1], remove);
    // A workspace that holds archiving records holds replacing a deal's line items, which archives the lines left out.
    const replace = { object: "deal", id: "s1", method: "replaceLineItems", args: { expected: [], lines: [] } };
    assert.equal((await tool("canon_call", replace)).status, "pending");
    // Reads run without a hold; the duplicates view's methods reach callScoped with their ids.
    assert.equal((await tool("canon_call", { object: "account", ids: ["acc_1", "acc_2"], method: "previewMerge" })).status, "applied");
    assert.deepEqual(methodCalls.slice(2), [{ object: "account", ids: ["acc_1", "acc_2"], method: "previewMerge" }]);
    await handler.close();
  } finally {
    globalThis.setInterval = interval;
    if (old === undefined) delete process.env.CANON_SERVICE_JWT_ISSUER; else process.env.CANON_SERVICE_JWT_ISSUER = old;
  }
});
