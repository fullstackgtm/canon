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

const MODES = ["automatic", "agent", "elicitation", "browser"] as const;
type Mode = (typeof MODES)[number];
/** The approval keys M5b's methods are held under, each with its methods' canon_call keys. */
const HELD = [
  { tool: "canon_duplicates", action: "merge", methods: ["account_merge", "contact_merge"] },
  { tool: "canon_duplicates", action: "undo", methods: ["account_undo_merge", "contact_undo_merge"] },
  { tool: "canon_associations", action: "unlink", methods: ["contact_unlink_account"] },
] as const;

test("every stored setting holds the old tools' merge, undo and unlink as before, or stricter by a whole canon_call override, and their methods exactly as them", () => {
  for (const { tool, action, methods } of HELD) {
    /** Every shape a stored setting can take for this action: none, the action's, its tool's, another action's, another method's, canon_call's, and pairs of them. */
    const one = (mode: Mode): Array<Record<string, Mode>> => [
      {}, { [`${tool}.${action}`]: mode }, { [tool]: mode }, { [`${tool}.other`]: mode }, { canon_call: mode },
      { "canon_call.deal_remove_role": mode }, { canon_deal_roles: mode }, { canon_delete_record: mode },
    ];
    const shapes = MODES.flatMap((a) => one(a).flatMap((x) => [x, ...MODES.flatMap((b) => one(b).map((y) => ({ ...y, ...x })))]));
    for (const workspace of MODES) {
      for (const overrides of shapes) {
        const policy = { mode: workspace, overrides };
        // Before M5b no method was held as this action: an override on its key, else its tool's, else the default.
        const before = overrides[`${tool}.${action}`] ?? overrides[tool] ?? workspace;
        const now = workspaceMode(policy, tool, action);
        const label = `${tool}.${action} under ${workspace} ${JSON.stringify(overrides)}`;
        assert.equal(now, overrides.canon_call ? approvalMode(before, overrides.canon_call) : before, label);
        for (const method of methods) assert.equal(workspaceMode(policy, "canon_call", method), now, `canon_call.${method}: ${label}`);
      }
    }
    // An override on one method's key is the admin's word on the action: it holds the old key and the method's twin too.
    for (const method of methods) {
      for (const mode of MODES) {
        const policy = { mode: "browser" as const, overrides: { [`canon_call.${method}`]: mode } };
        assert.equal(workspaceMode(policy, tool, action), mode);
        for (const twin of methods) assert.equal(workspaceMode(policy, "canon_call", twin), mode, `${method} ${mode} holds ${twin}`);
      }
    }
  }
  // A whole canon_call override looser than the default no longer releases an old tool's action a method is held as:
  // canon_deal_roles.remove reads the default here, as it did before M1 added deal.removeRole.
  assert.equal(workspaceMode({ mode: "browser", overrides: { canon_call: "automatic" } }, "canon_deal_roles", "remove"), "browser");
  assert.equal(workspaceMode({ mode: "browser", overrides: { canon_call: "automatic" } }, "canon_call", "deal_remove_role"), "browser");
  // The link writes are no dangerous actions: nothing holds them, by either key.
  for (const [tool, action] of [["canon_associations", "link"], ["canon_call", "contact_link_account"], ["canon_call", "account_set_parent"]]) {
    assert.equal(workspaceMode({ mode: "automatic", overrides: { "canon_associations.unlink": "browser" } }, tool!, action), "automatic");
  }
});

/** /mcp over the real handler, its approvals in memory under `overrides`; objects.callScoped answers `answer`. */
async function mcpWorkspace(overrides: Record<string, Mode>, answer: (args: Record<string, unknown>) => unknown = (args) => ({ status: "applied", id: args.id })) {
  const { createCanonMcpHandler } = await import("../src/app/mcp/_handler.ts");
  const { getFunctionName } = await import("convex/server");
  const db = memoryDb({ users: [{ _id: "ada", clerkUserId: "user_ada", orgId: "acme", role: "admin", isActive: true }],
    organizations: [{ _id: "acme", clerkOrgId: "org_acme" }], orgMemberships: [{ _id: "member_ada", userId: "ada", orgId: "acme", role: "admin", isActive: true }],
    mcpApprovalPolicy: [{ _id: "policy", orgId: "acme", mode: "automatic", overrides }] });
  const ctx = { db, auth: { getUserIdentity: async () => ({ subject: "user_ada", issuer: "https://service.test", tokenIdentifier: "https://service.test|user_ada", azp: "test-client", org_id: "org_acme" }) } };
  const ran: Array<Record<string, unknown>> = [];
  const approvals = (ref: never, args: Record<string, unknown>) => M[getFunctionName(ref).split(":")[1]!]!.handler(ctx, args);
  const client = {
    query: approvals, mutation: approvals,
    action: async (ref: never, args: Record<string, unknown>) => { assert.equal(getFunctionName(ref), "objects:callScoped"); ran.push(args); return answer(args); },
  };
  const handler = createCanonMcpHandler({ clientFor: () => client as never, budgetFor: () => ({ allowed: true, limit: 100, resetSeconds: 60 }) });
  let id = 0;
  const tool = async (name: string, args: object) => {
    const response = await handler.fetch(new Request("http://localhost/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } }) }));
    const text = await response.text();
    const result = JSON.parse(text.startsWith("event:") ? text.split("\n").find((line) => line.startsWith("data: "))!.slice(6) : text).result;
    return result.isError ? { error: result.content?.[0]?.text as string } : result.structuredContent;
  };
  return { db, ctx, ran, tool, close: () => handler.close() };
}

async function withServiceIssuer(run: () => Promise<void>) {
  const old = process.env.CANON_SERVICE_JWT_ISSUER;
  process.env.CANON_SERVICE_JWT_ISSUER = "https://service.test";
  const interval = globalThis.setInterval;
  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => interval(...args).unref()) as typeof setInterval;
  try {
    await run();
  } finally {
    globalThis.setInterval = interval;
    if (old === undefined) delete process.env.CANON_SERVICE_JWT_ISSUER; else process.env.CANON_SERVICE_JWT_ISSUER = old;
  }
}

test("a workspace that holds canon_duplicates.merge holds merge through canon_call: pending, not run, and confirm runs only the stored call once", () => withServiceIssuer(async () => {
  const w = await mcpWorkspace({ "canon_duplicates.merge": "agent", "canon_duplicates.undo": "agent", "canon_associations.unlink": "agent" },
    (args) => ({ status: "applied", id: args.id, ...(args.method === "merge" ? { value: { mergeId: "m1", survivorId: args.id } } : {}) }));
  try {
    const merge = { object: "account", id: "acc_1", method: "merge", args: { loserIds: ["acc_3"], picks: {} } };
    const held = await w.tool("canon_call", merge);
    assert.deepEqual([held.status, held.mode], ["pending", "agent"]);
    assert.deepEqual(w.ran, []);
    assert.equal((await w.db.get(held.pendingActionId))!.action, "account_merge");
    for (const call of [
      { object: "contact", id: "con_1", method: "merge", args: { loserIds: ["con_2"], picks: {} } },
      { object: "account", id: "acc_1", method: "undoMerge", args: { mergeId: "m1" } },
      { object: "contact", id: "con_1", method: "unlinkAccount", args: { accountId: "acc_1" } },
    ]) assert.equal((await w.tool("canon_call", call)).status, "pending", call.method);
    assert.deepEqual(w.ran, []);
    // The link writes are no dangerous actions: they run.
    for (const call of [
      { object: "contact", id: "con_1", method: "linkAccount", args: { accountId: "acc_3" } },
      { object: "contact", id: "con_1", method: "makePrimaryAccount", args: { accountId: "acc_3" } },
      { object: "account", id: "acc_1", method: "setParent", args: { parentId: "acc_3" } },
    ]) assert.equal((await w.tool("canon_call", call)).status, "applied", call.method);
    w.ran.length = 0;
    // Confirm takes the id alone: arguments for another merge are refused, and the stored one runs once.
    assert.ok((await w.tool("canon_approvals", { action: "confirm", args: { id: held.pendingActionId, loserIds: ["acc_2"] } })).error);
    assert.deepEqual(w.ran, []);
    assert.deepEqual(await w.tool("canon_approvals", { action: "confirm", args: { id: held.pendingActionId } }), { status: "applied", id: "acc_1", value: { mergeId: "m1", survivorId: "acc_1" } });
    assert.deepEqual(w.ran, [merge]);
    assert.match((await w.tool("canon_approvals", { action: "confirm", args: { id: held.pendingActionId } })).error, /already been consumed|not ready/);
    // A stored call whose arguments changed after the hold fails its integrity check and runs nothing.
    const again = await w.tool("canon_call", merge);
    await w.db.patch(again.pendingActionId, { args: { ...merge, args: { loserIds: ["acc_2"], picks: {} } } });
    assert.match((await w.tool("canon_approvals", { action: "confirm", args: { id: again.pendingActionId } })).error, /integrity/);
    assert.deepEqual(w.ran, [merge]);
  } finally {
    await w.close();
  }
}));

test("a workspace with no hold runs merge and undoMerge through canon_call at once", () => withServiceIssuer(async () => {
  for (const overrides of [{}, { "canon_deal_roles.remove": "browser" }, { canon_call: "automatic" }] as Array<Record<string, Mode>>) {
    const w = await mcpWorkspace(overrides);
    try {
      assert.equal((await w.tool("canon_call", { object: "account", id: "acc_1", method: "merge", args: { loserIds: ["acc_3"], picks: {} } })).status, "applied");
      assert.equal((await w.tool("canon_call", { object: "contact", id: "con_1", method: "undoMerge", args: { mergeId: "m1" } })).status, "applied");
      assert.equal(w.ran.length, 2, JSON.stringify(overrides));
    } finally {
      await w.close();
    }
  }
}));

test("replaceLineItems held as canon_delete_record runs only its stored lines on confirm (#1569)", () => withServiceIssuer(async () => {
  const w = await mcpWorkspace({ canon_delete_record: "agent" });
  try {
    const replace = { object: "deal", id: "s1", method: "replaceLineItems", args: { expected: [{ id: "l1", version: 1 }], lines: [] } };
    const held = await w.tool("canon_call", replace);
    assert.equal(held.status, "pending");
    assert.ok((await w.tool("canon_approvals", { action: "confirm", args: { id: held.pendingActionId, lines: [{ productId: "p" }] } })).error);
    await w.tool("canon_approvals", { action: "confirm", args: { id: held.pendingActionId } });
    assert.deepEqual(w.ran, [replace]);
  } finally {
    await w.close();
  }
}));

test("Ask Canon holds merge as /mcp does: the workspace's hold on canon_duplicates.merge holds it, and no hold runs it", () => withServiceIssuer(async () => {
  const { canonBridge, argsHash } = await import("../src/lib/ask/canonBridge.ts");
  const { canonTools } = await import("../src/app/mcp/_canonTools.ts");
  for (const [overrides, held] of [[{ "canon_duplicates.merge": "browser" }, true], [{ "canon_duplicates.undo": "browser" }, false]] as const) {
    const db = memoryDb({ users: [{ _id: "ada", clerkUserId: "user_ada", orgId: "acme", role: "admin", isActive: true }],
      organizations: [{ _id: "acme", clerkOrgId: "org_acme" }], orgMemberships: [{ _id: "member_ada", userId: "ada", orgId: "acme", role: "admin", isActive: true }],
      mcpApprovalPolicy: [{ _id: "policy", orgId: "acme", mode: "automatic", overrides }] });
    const ctx = { db, auth: { getUserIdentity: async () => ({ subject: "user_ada", issuer: "https://service.test", tokenIdentifier: "https://service.test|user_ada", azp: "ask-canon", org_id: "org_acme" }) } };
    const ran: unknown[] = [];
    const bridge = canonBridge(canonTools, {
      run: async (_tool, args) => (ran.push(args), { status: "applied" }),
      hold: (call) => M.hold.handler(ctx, call),
    });
    const merge = { object: "account", id: "acc_1", method: "merge", args: { loserIds: ["acc_3"], picks: {} } };
    const out = await bridge.tools[1]!.run({ tool: "canon_call", args: merge }, new Map());
    assert.equal((out as { status: string }).status, held ? "awaiting_approval" : "applied", JSON.stringify(overrides));
    assert.equal(ran.length, held ? 0 : 1);
    if (held) assert.deepEqual([bridge.pending()?.action, (await db.get(bridge.pending()!.id))!.argsHash], ["account_merge", argsHash(merge)]);
  }
}));
