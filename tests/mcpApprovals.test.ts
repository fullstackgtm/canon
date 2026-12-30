import assert from "node:assert/strict";
import test from "node:test";
import { loadConvex, memoryDb } from "./convexHandlers.ts";
import { approvalMode, retireOverrides, workspaceMode } from "../convex/lib/mcpApproval.ts";

let inboxTime: number | undefined;
const modules = loadConvex(["mcpApprovals.ts", "approvalNotices.ts", "outbound.ts", "outboundDispatch.ts", "notifications.ts", "cliAuth.ts"], {
  "lib/runtimeConfig.ts": real => ({ ...real, appUrl: () => "https://canon.example" }),
  "lib/outbound/adapters.ts": real => ({ ...real, sendPostmark: async ({ to }: { to: string }) => ({ ok: true, providerId: "sink:" + to }) }),
}, {
  Date: class extends Date { static now() { return inboxTime ?? Date.now(); } },
});
const M = modules["mcpApprovals.ts"];
test("workspace mode and URL form an ordered floor with action-specific overrides", () => {
  for (const mode of ["automatic", "agent", "elicitation", "browser"] as const) assert.equal(approvalMode(mode, "automatic"), mode);
  assert.equal(approvalMode("automatic", "agent"), "agent");
  assert.equal(approvalMode("agent", "elicitation"), "elicitation");
  assert.equal(approvalMode("elicitation", "browser"), "browser");
  const policy = { mode: "browser" as const, overrides: { canon_test: "agent" as const, "canon_test.delete": "browser" as const } };
  assert.equal(workspaceMode(policy, "canon_test", "get"), "agent");
  assert.equal(workspaceMode(policy, "canon_test", "delete"), "browser");
  // An invitation is an email sent: a rule on sending email holds it.
  assert.equal(workspaceMode({ mode: "agent", overrides: { "canon_email.send": "browser" } }, "canon_email", "send_invitation"), "browser");
  const keys = ["canon_delete_record", "canon_records.archive", "canon_call.deal_replace_line_items", "canon_records", "canon_call"];
  const strictest = (...rules: (Mode | undefined)[]) => MODES.findLast(m => rules.includes(m))!;
  for (const mode of MODES) for (const overrides of settings(keys)) {
    const policy = { mode, overrides };
    const { canon_delete_record: remove, "canon_records.archive": archive, "canon_call.deal_replace_line_items": replace,
      canon_records: records, canon_call: call } = overrides;
    const shared = remove || archive ? strictest(remove, archive ?? records) : undefined;
    const deletion = shared ?? strictest(mode, records);
    for (const action of ["archive", "restore"]) assert.equal(workspaceMode(policy, "canon_records", action), shared ?? records ?? mode);
    assert.equal(workspaceMode(policy, "canon_delete_record"), deletion);
    assert.equal(workspaceMode(policy, "canon_call", "deal_replace_line_items"),
      replace ? strictest(replace, remove, archive ?? records) : strictest(deletion, call));
  }
});

test("pending calls bind user, workspace and stored args; human decisions, expiry and consumption are enforced", async () => {
  const old = process.env.CANON_SERVICE_JWT_ISSUER;
  process.env.CANON_SERVICE_JWT_ISSUER = "https://service.test";
  try {
    const db = memoryDb({ users: [{ _id: "ada", clerkUserId: "user_ada", orgId: "acme", role: "admin", isActive: true }, { _id: "bob", clerkUserId: "user_bob", orgId: "acme", role: "admin", isActive: true }],
      organizations: [{ _id: "acme", clerkOrgId: "org_acme" }], orgMemberships: ["ada", "bob"].map(id => ({ _id: `member_${id}`, userId: id, orgId: "acme", role: "admin", isActive: true })) });
    let subject = "user_ada", issuer = "https://service.test", azp = "test-client";
    const ctx = { db, scheduler: { runAfter: async () => {} }, auth: { getUserIdentity: async () => ({ subject, issuer, tokenIdentifier: `${issuer}|${subject}`, azp, org_id: "org_acme" }) } };
    const input = { tool: "canon_delete_record", args: { id: "original" }, argsHash: "hash" };
    const held = await M.hold.handler(ctx, { ...input, requested: "automatic" });
    assert.equal((await M.policy.handler(ctx, {})).archive, "browser");
    const { deleteRecord } = await import("../src/app/api/v1/_records.ts");
    const { errorResponse, V1Error } = await import("../src/app/api/v1/_lib.ts");
    const client = { query: (_ref: unknown, args: Record<string, unknown>) => M.restMode.handler(ctx, args) };
    await assert.rejects(deleteRecord(client as never, "account", "acc_1", new URLSearchParams()),
      error => error instanceof V1Error && errorResponse(error).status === 403 && error.details?.approval === "browser");
    await assert.rejects(() => M.claim.handler(ctx, { id: held }));
    issuer = "https://clerk.test";
    assert.equal(await M.hold.handler(ctx, input), null);
    await M.decide.handler(ctx, { id: held, approve: true });
    issuer = "https://service.test";
    azp = "another-client";
    await assert.rejects(() => M.claim.handler(ctx, { id: held }), /original MCP client/);
    const other = await M.hold.handler(ctx, input);
    const pending = async () => new Set((await M.list.handler(ctx, { browserOnly: true })).map((row: { _id: string }) => row._id));
    assert.deepEqual(await pending(), new Set([other]));
    await assert.rejects(() => M.get.handler(ctx, { id: held }), /not found/);
    azp = "test-client";
    issuer = "https://clerk.test";
    assert.deepEqual(await pending(), new Set([held, other]));
    assert.equal((await M.get.handler(ctx, { id: other }))._id, other);
    await assert.rejects(() => M.decide.handler(ctx, { id: held, approve: true }));
    await M.decide.handler(ctx, { id: held, approve: false });
    await M.savePolicy.handler(ctx, { mode: "automatic", overrides: {} });
    issuer = "https://service.test";
    await assert.rejects(() => M.claim.handler(ctx, { id: held }));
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
    azp = "another-client";
    await assert.rejects(() => M.finish.handler(ctx, { id: browser, result: "done" }));
    azp = "test-client";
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
    for (let i = 0; i < 100; i++) await db.insert("pendingActions", { userId: "ada", orgId: "acme", clientId: "sibling",
      mode: "browser", status: "pending", createdAt: i, expiresAt: Date.now() + 60_000 });
    const mine = await M.hold.handler(ctx, input);
    assert.deepEqual(await pending(), new Set([mine]), "sibling calls cannot exhaust this client's page");
  } finally { if (old === undefined) delete process.env.CANON_SERVICE_JWT_ISSUER; else process.env.CANON_SERVICE_JWT_ISSUER = old; }
});

test("a person sees who asked even after revocation, without leaking another member's or workspace's pairing name", async () => {
  const db = memoryDb({
    users: [{ _id: "ada", clerkUserId: "user_ada", orgId: "acme", role: "admin", isActive: true }],
    cliTokens: [
      { _id: "named", userId: "ada", orgId: "acme", name: "nightly-sync", requesterLabel: "worker", revokedAt: 1 },
      { _id: "device", userId: "ada", orgId: "acme", requesterLabel: "laptop" },
      { _id: "foreign", userId: "ada", orgId: "elsewhere", requesterLabel: "private" },
      { _id: "other", userId: "bob", orgId: "acme", requesterLabel: "private" },
    ],
  });
  const ctx = { db, auth: { getUserIdentity: async () => ({ subject: "user_ada", issuer: "https://clerk.test" }) } };
  for (const id of ["named", "device", "foreign", "other"]) {
    await db.insert("pendingActions", { _id: `call-${id}`, clientId: `canon-cli:${id}`, userId: "ada", orgId: "acme",
      mode: "browser", status: "pending", createdAt: 1, expiresAt: Date.now() + 60_000 });
  }
  const rows = await M.list.handler(ctx, { browserOnly: true });
  assert.deepEqual(Object.fromEntries(rows.map((r: { _id: string; agentName: string }) => [r._id, r.agentName])), {
    "call-named": "worker", "call-device": "laptop", "call-foreign": "an agent", "call-other": "an agent",
  });
  assert.equal((await M.get.handler(ctx, { id: "call-named" })).agentName, "worker");
});

test("an agent's dangerous record-API change follows the workspace policy, by an old key not yet moved too; a person's session is not", async () => {
  const old = process.env.CANON_SERVICE_JWT_ISSUER;
  process.env.CANON_SERVICE_JWT_ISSUER = "https://service.test";
  try {
    const db = memoryDb({ users: [{ _id: "ada", clerkUserId: "user_ada", orgId: "acme", role: "admin", isActive: true }],
      organizations: [{ _id: "acme", clerkOrgId: "org_acme" }], orgMemberships: [{ _id: "member_ada", userId: "ada", orgId: "acme", role: "admin", isActive: true }],
      mcpApprovalPolicy: [{ _id: "policy", orgId: "acme", mode: "automatic", overrides: { "canon_duplicates.merge": "browser" } }] });
    let issuer = "https://service.test";
    const ctx = { db, auth: { getUserIdentity: async () => ({ subject: "user_ada", issuer, tokenIdentifier: `${issuer}|user_ada`, azp: "canon-record-api", org_id: "org_acme" }) } };
    // The merge route asks by the method's key; the workspace's setting is still stored under the retired tool's.
    for (const action of ["account_merge", "contact_merge"]) assert.equal(await M.restMode.handler(ctx, { tool: "canon_call", action }), "browser");
    assert.equal(await M.restMode.handler(ctx, { tool: "canon_call", action: "account_undo_merge" }), "automatic");
    assert.equal(await M.restMode.handler(ctx, { tool: "canon_delete_record" }), "automatic");
    issuer = "https://clerk.test";
    assert.equal(await M.restMode.handler(ctx, { tool: "canon_call", action: "account_merge" }), "automatic");
  } finally {
    if (old === undefined) delete process.env.CANON_SERVICE_JWT_ISSUER; else process.env.CANON_SERVICE_JWT_ISSUER = old;
  }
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
      mcpApprovalPolicy: [{ _id: "policy", orgId: "acme", mode: "automatic", overrides: { "canon_deal_roles.remove": "agent", canon_delete_record: "agent", "canon_automations.run_on_record": "agent" } }] });
    const ctx = { db, auth: { getUserIdentity: async () => ({ subject: "user_ada", issuer: "https://service.test", tokenIdentifier: "https://service.test|user_ada", azp: "test-client", org_id: "org_acme" }) } };
    const methodCalls: unknown[] = [];
    const approvals = (ref: never, args: Record<string, unknown>) => M[getFunctionName(ref).split(":")[1]!]!.handler(ctx, args);
    const client = {
      query: approvals, mutation: approvals,
      action: async (ref: never, args: { id: string }) => { assert.equal(getFunctionName(ref), "objects:callScoped"); if (!("rehearse" in args)) methodCalls.push(args); return { status: "applied", id: args.id }; },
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
    const rule = { object: "deal", id: "s1", method: "rule_manualrule1" };
    const heldRule = await tool("canon_call", rule);
    assert.equal(heldRule.status, "pending");
    assert.equal(methodCalls.length, 2);
    assert.equal((await tool("canon_approvals", { action: "confirm", args: { id: heldRule.pendingActionId } })).status, "applied");
    assert.deepEqual(methodCalls[2], rule);
    // Reads run without a hold; the duplicates view's methods reach callScoped with their ids.
    assert.equal((await tool("canon_call", { object: "account", ids: ["acc_1", "acc_2"], method: "previewMerge" })).status, "applied");
    assert.deepEqual(methodCalls.slice(3), [{ object: "account", ids: ["acc_1", "acc_2"], method: "previewMerge" }]);
    await handler.close();
  } finally {
    globalThis.setInterval = interval;
    if (old === undefined) delete process.env.CANON_SERVICE_JWT_ISSUER; else process.env.CANON_SERVICE_JWT_ISSUER = old;
  }
});

const MODES = ["automatic", "agent", "elicitation", "browser"] as const;
type Mode = (typeof MODES)[number];
test("a whole canon_call override does not release an action an older key holds, and the link writes are held by no key", () => {
  // A whole canon_call override looser than the default no longer releases an old tool's action a method is held as:
  // canon_deal_roles.remove reads the default here, as it did before M1 added deal.removeRole.
  assert.equal(workspaceMode({ mode: "browser", overrides: { canon_call: "automatic" } }, "canon_deal_roles", "remove"), "browser");
  assert.equal(workspaceMode({ mode: "browser", overrides: { canon_call: "automatic" } }, "canon_call", "deal_remove_role"), "browser");
  // The link writes are no dangerous actions: nothing holds them, by either key.
  for (const [tool, action] of [["canon_associations", "link"], ["canon_call", "contact_link_account"], ["canon_call", "account_set_parent"]]) {
    assert.equal(workspaceMode({ mode: "automatic", overrides: { "canon_associations.unlink": "browser" } }, tool!, action), "automatic");
  }
});

test("a module write is held the same by canon_module and by canon_call, whatever keys a policy sets", () => {
  const strictness = (m: Mode) => MODES.indexOf(m);
  for (const [own, called] of [["op", "module_op"], ["transition", "module_transition"]]) {
    const keys = ["canon_module", `canon_module.${own}`, "canon_call", `canon_call.${called}`];
    const choices = [undefined, ...MODES];
    for (let i = 0; i < choices.length ** keys.length; i++) {
      const overrides = Object.fromEntries(keys.flatMap((key, j) => { const mode = choices[Math.floor(i / choices.length ** j) % choices.length]; return mode ? [[key, mode]] : []; }));
      for (const mode of MODES) {
        const policy = { mode, overrides }, held = workspaceMode(policy, "canon_module", own);
        assert.equal(workspaceMode(policy, "canon_call", called), held);
        if (overrides[keys[1]!]) assert.ok(strictness(held) >= strictness(overrides[keys[1]!]!), JSON.stringify(policy));
        if (overrides[keys[3]!]) assert.ok(strictness(held) >= strictness(overrides[keys[3]!]!), JSON.stringify(policy));
      }
    }
  }
});

/** /mcp over the real handler, its approvals in memory under `overrides`; objects.callScoped answers `answer`. */
async function mcpWorkspace(overrides: Record<string, Mode>, answer: (args: Record<string, unknown>) => unknown = (args) => ({ status: "applied", id: args.id }), workspace: Mode = "automatic", rehearsal = (args: Record<string, unknown>): unknown => ({ status: "applied", id: args.id })) {
  const { createCanonMcpHandler } = await import("../src/app/mcp/_handler.ts");
  const { getFunctionName } = await import("convex/server");
  const db = memoryDb({ users: [{ _id: "ada", clerkUserId: "user_ada", orgId: "acme", role: "admin", isActive: true }],
    organizations: [{ _id: "acme", clerkOrgId: "org_acme" }], orgMemberships: [{ _id: "member_ada", userId: "ada", orgId: "acme", role: "admin", isActive: true }],
    mcpApprovalPolicy: [{ _id: "policy", orgId: "acme", mode: workspace, overrides }] });
  const ctx = { db, scheduler: { runAfter: async () => {} }, auth: { getUserIdentity: async () => ({ subject: "user_ada", issuer: "https://service.test", tokenIdentifier: "https://service.test|user_ada", azp: "test-client", org_id: "org_acme" }) } };
  const ran: Array<Record<string, unknown>> = [];
  const approvals = (ref: never, args: Record<string, unknown>) => M[getFunctionName(ref).split(":")[1]!]!.handler(ctx, args);
  const client = {
    query: (ref: never, args: Record<string, unknown>) => getFunctionName(ref) === "objects:describe" ? { methods: [{ name: "merge", allowed: true }] } : approvals(ref, args), mutation: approvals,
    action: async (ref: never, args: Record<string, unknown>) => { if (args.rehearse) return rehearsal(args); assert.equal(getFunctionName(ref), "objects:callScoped"); ran.push(args); return answer(args); },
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
  return { db, ctx, ran, tool, client, close: () => handler.close() };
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

test("REST and MCP can confirm each other's held calls once, only as the same agent", () => withServiceIssuer(async () => {
  const { mergeRecords } = await import("../src/app/api/v1/_relations.ts");
  const { callTool, prepareCall } = await import("../src/app/api/v1/_tools.ts");
  const w = await mcpWorkspace({}, undefined, "agent");
  try {
    const identity = await w.ctx.auth.getUserIdentity();
    for (const _id of ["first", "second"]) await w.db.insert("cliTokens", { _id, orgId: "acme", userId: "ada" });
    const as = (agent: string) => { w.ctx.auth.getUserIdentity = async () => ({ ...identity, azp: "canon-cli:" + agent, canon_cli_token: agent }); };
    as("first");
    const merge = { object: "contact", method: "merge", id: "con_a", args: { loserIds: ["con_b"], picks: { email: "con_b" } } };
    const held = await mergeRecords(w.client as never, "contact", { survivorId: merge.id, ...merge.args });
    assert.equal(held.status, 202);
    const confirm = { action: "confirm", args: { id: (held.body as { pendingActionId: string }).pendingActionId } };
    as("second");
    assert.ok((await w.tool("canon_approvals", confirm)).error);
    assert.deepEqual(w.ran, []);
    as("first");
    const ran = await w.tool("canon_approvals", confirm);
    assert.equal(ran.status, "applied");
    // Sent again, it runs nothing and answers what it answered; another agent is still refused.
    assert.deepEqual(await w.tool("canon_approvals", confirm), { alreadyRan: true, result: ran });
    as("second");
    assert.ok((await w.tool("canon_approvals", confirm)).error);
    as("first");
    const { pendingActionId } = await w.tool("canon_call", merge);
    const rest = async () => {
      const request = new Request("http://localhost/api/v1/tools/canon_approvals", { method: "POST", body: JSON.stringify({ action: "confirm", args: { id: pendingActionId } }) });
      return callTool(w.client as never, request, await prepareCall(request, "canon_approvals"));
    };
    as("second");
    await assert.rejects(rest);
    as("first");
    assert.equal((await rest()).status, 200);
    assert.deepEqual((await rest()).body, { status: "ran", tool: "canon_approvals", value: { alreadyRan: true, result: { status: "applied", id: "con_a" } } });
    assert.deepEqual(w.ran, [merge, merge]);
  } finally { await w.close(); }
}));

test("workspace approval holds outbound actions and paid runs before execution", () => withServiceIssuer(async () => {
  const w = await mcpWorkspace({}, undefined, "agent");
  try {
    for (const [tool, actions] of Object.entries({
      canon_email: ["send", "send_invitation"],
      canon_linkedin_cadences: ["activate", "enroll", "update"],
      canon_tam: ["start_paid", "start_accounts", "start_market", "preview_market", "start_suggestions"],
      canon_market_investigations: ["capture", "classify"],
    })) {
      for (const action of actions) {
        const held = await w.tool(tool, { action, args: action === "start_paid" ? { capCredits: 100, confirmedCreditsPerRecord: 1 } : {} });
        assert.equal(held.status, "pending", tool + "." + action);
        assert.equal((await w.db.get(held.pendingActionId))!.action, action);
      }
    }
  } finally {
    await w.close();
  }
}));

test("a workspace that holds canon_duplicates.merge holds merge through canon_call: pending, not run, and confirm runs only the stored call once", () => withServiceIssuer(async () => {
  const w = await mcpWorkspace({ "canon_duplicates.merge": "agent", "canon_duplicates.undo": "agent", "canon_associations.unlink": "agent" },
    (args) => (args.id === "acc_9" ? { status: "conflict", id: args.id, errors: [{ message: "Changed since" }] }
      : { status: "applied", id: args.id, ...(args.method === "merge" ? { value: { mergeId: "m1", survivorId: args.id } } : {}) }));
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
    // Still true past the deadline: "submit a new call" would repeat a merge that ran.
    await w.db.patch(held.pendingActionId, { expiresAt: 0 });
    assert.equal((await w.tool("canon_approvals", { action: "confirm", args: { id: held.pendingActionId } })).alreadyRan, true);
    // Its answer was lost with the request that ran it: still refused, as it may or may not have applied.
    await w.db.patch(held.pendingActionId, { result: "Execution claimed; result not yet available." });
    assert.match((await w.tool("canon_approvals", { action: "confirm", args: { id: held.pendingActionId } })).error, /already used[\s\S]*not yet available/);
    // An answer an older version saved indented, and cut before its `refused` field, cannot say it was a refusal.
    await w.db.patch(held.pendingActionId, { result: '{\n  "status": "invalid",\n  "errors": [' });
    assert.match((await w.tool("canon_approvals", { action: "confirm", args: { id: held.pendingActionId } })).error, /already used/);
    // A confirm sent again never turns a refusal into a success.
    const refused = await w.tool("canon_call", { ...merge, id: "acc_9" });
    for (let i = 0; i < 2; i++) assert.match((await w.tool("canon_approvals", { action: "confirm", args: { id: refused.pendingActionId } })).error, /Changed since/);
    assert.deepEqual(w.ran, [merge, { ...merge, id: "acc_9" }]);
    w.ran.length = 1;
    // A stored call whose arguments changed after the hold fails its integrity check and runs nothing.
    const again = await w.tool("canon_call", merge);
    await w.db.patch(again.pendingActionId, { args: { ...merge, args: { loserIds: ["acc_2"], picks: {} } } });
    assert.match((await w.tool("canon_approvals", { action: "confirm", args: { id: again.pendingActionId } })).error, /integrity/);
    assert.deepEqual(w.ran, [merge]);
  } finally {
    await w.close();
  }
}));

test("a call Canon can see would be refused is never put to the person, and only their own session may have an approved one run", () => withServiceIssuer(async () => {
  const refuse = () => ({ status: "invalid", id: "acc_1", errors: [{ message: "acc_3 is archived" }] });
  const w = await mcpWorkspace({}, undefined, "browser", (args) => (args.id === "acc_1" ? refuse() : { status: "applied", id: args.id }));
  try {
    const merge = (id: string) => w.tool("canon_call", { object: "account", id, method: "merge", args: { loserIds: ["acc_3"], picks: {} } });
    assert.match((await merge("acc_1")).error, /Nobody was asked to approve this[\s\S]*acc_3 is archived/);
    assert.deepEqual([w.db.rows("pendingActions").length, w.ran.length], [0, 0]);
    const { pendingActionId: id } = await merge("acc_2");
    assert.deepEqual([w.db.rows("pendingActions").length, w.ran.length], [1, 0]);

    // The agent can't ask Canon to run it, nor rehearse a function that is no held call.
    const agent = await w.ctx.auth.getUserIdentity();
    await assert.rejects(M.connectionOf.handler(w.ctx, { id }), /human dashboard session/);
    await assert.rejects(M.rehearse.handler(w.ctx, { fn: "mcpApprovals:decide", args: { id, approve: true } }), /can't be rehearsed/);
    const person = (subject: string) => { w.ctx.auth.getUserIdentity = async () => ({ subject, issuer: "https://clerk.test", tokenIdentifier: `https://clerk.test|${subject}`, org_id: "org_acme" }) as never; };
    await w.db.insert("users", { _id: "bob", clerkUserId: "user_bob", orgId: "acme", role: "admin", isActive: true });
    await w.db.insert("orgMemberships", { _id: "member_bob", userId: "bob", orgId: "acme", role: "admin", isActive: true });
    person("user_bob");
    await assert.rejects(M.connectionOf.handler(w.ctx, { id }), /not found/);
    person("user_ada");
    // An agent disconnected since is said in words before anything is decided.
    await w.db.patch(id, { clientId: "canon-cli:gone" });
    await assert.rejects(M.connectionOf.handler(w.ctx, { id }), /no longer connected/);
    await w.db.patch(id, { clientId: "test-client" });
    assert.deepEqual({ ...(await M.connectionOf.handler(w.ctx, { id })) }, { status: "pending", clerkUserId: "user_ada", clerkOrgId: "org_acme", clientId: "test-client" });
    await M.decide.handler(w.ctx, { id, approve: true });
    w.ctx.auth.getUserIdentity = async () => agent;
    // Canon runs it with the agent's own confirm, so the agent's later one runs nothing.
    const confirm = () => w.tool("canon_approvals", { action: "confirm", args: { id } });
    assert.equal((await confirm()).status, "applied");
    assert.equal((await confirm()).alreadyRan, true);
    assert.equal(w.ran.length, 1);
  } finally {
    await w.close();
  }
}));

/** Dangerous actions held without trying them first, and why. */
const READS_OUTSIDE = "calls an outside service before it changes anything", ANSWERS_DATA = "changes nothing: its answer is what is approved",
  AI_SIGN_IN = "may renew the person's AI sign-in, which can't be rolled back";
const UNTRIED: Record<string, string> = {
  "addRecords:previewMarket": READS_OUTSIDE, "dealGapActions:search": READS_OUTSIDE,
  "enrichFreeFill:coverage": READS_OUTSIDE, "enrichFreeFill:createPlan": READS_OUTSIDE,
  "fieldConsolidationActions:suggest": AI_SIGN_IN, "marketActions:runClassify": AI_SIGN_IN, "modules:call": "runs a module's own code",
  "modules:exportCsv": ANSWERS_DATA, "modules:exportFile": ANSWERS_DATA,
  "salesforceMetadata:importMetadata": READS_OUTSIDE, "stripeActions:importRevenue": READS_OUTSIDE,
};

test("every dangerous tool action is tried before a person is asked, or named here with the reason it can't be", async () => {
  const { getFunctionName } = await import("convex/server");
  const { actionOf, canonTools, toolRequiresApproval } = await import("../src/app/mcp/_canonTools.ts");
  const { REHEARSED_ACTIONS, REHEARSED_MUTATIONS } = await import("../convex/lib/rehearsal.ts");
  const mutations = new Map<string, string>(), actions = new Map<string, string>();
  for (const tool of canonTools) {
    for (const action of Object.keys(tool.actionRisks ?? { "": "" })) {
      // Saving an automation is dangerous only when it goes live.
      for (const inner of [{}, { live: true }]) {
        const args = action ? { action, args: inner } : {};
        if (!toolRequiresApproval(tool, args)) continue;
        const into = (found: Map<string, string>) => async (ref: never) => { found.set(getFunctionName(ref), `${tool.name}.${actionOf(tool, args) ?? ""}`); return null; };
        await Promise.resolve(tool.run({ query: async () => null, action: into(actions), mutation: into(mutations) } as never, args)).catch(() => null);
      }
    }
  }
  assert.ok(mutations.size > 40 && actions.size > 20, `${mutations.size} ${actions.size}`);
  assert.deepEqual([...mutations].filter(([fn]) => !REHEARSED_MUTATIONS.has(fn)), []);
  assert.deepEqual([...actions.keys()].filter((fn) => !REHEARSED_ACTIONS.has(fn)).sort(), Object.keys(UNTRIED).sort());
});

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

test("Ask Canon holds every dangerous method for the person's approval, as production asks (requested browser), whatever the workspace allows (#1569)", () => withServiceIssuer(async () => {
  const { canonBridge, argsHash } = await import("../src/lib/ask/canonBridge.ts");
  const { canonTools } = await import("../src/app/mcp/_canonTools.ts");
  for (const overrides of [{ "canon_duplicates.merge": "automatic" }, { "canon_call.account_merge": "automatic", "canon_call.contact_merge": "automatic" }, {}] as Array<Record<string, Mode>>) {
    const db = memoryDb({ users: [{ _id: "ada", clerkUserId: "user_ada", orgId: "acme", role: "admin", isActive: true }],
      organizations: [{ _id: "acme", clerkOrgId: "org_acme" }], orgMemberships: [{ _id: "member_ada", userId: "ada", orgId: "acme", role: "admin", isActive: true }],
      mcpApprovalPolicy: [{ _id: "policy", orgId: "acme", mode: "automatic", overrides }] });
    const ctx = { db, scheduler: { runAfter: async () => {} }, auth: { getUserIdentity: async () => ({ subject: "user_ada", issuer: "https://service.test", tokenIdentifier: "https://service.test|user_ada", azp: "ask-canon", org_id: "org_acme" }) } };
    const ran: unknown[] = [];
    const bridge = canonBridge(canonTools, {
      run: async (_tool, args) => (ran.push(args), { status: "applied" }),
      // As src/app/api/ask/route.ts holds a call.
      hold: (call) => M.hold.handler(ctx, { ...call, requested: "browser", canElicit: false }),
    });
    const merge = { object: "account", id: "acc_1", method: "merge", args: { loserIds: ["acc_3"], picks: {} } };
    const out = await bridge.tools[1]!.run({ tool: "canon_call", args: merge }, new Map());
    assert.equal((out as { status: string }).status, "awaiting_approval", JSON.stringify(overrides));
    assert.equal(ran.length, 0);
    const row = (await db.get(bridge.pending()!.id))!;
    assert.deepEqual([bridge.pending()?.action, row.argsHash, row.mode], ["account_merge", argsHash(merge), "browser"]);
    // A retired tool, named by the model, answers with its methods and runs nothing.
    await assert.rejects(bridge.tools[1]!.run({ tool: "canon_duplicates", args: { action: "merge", args: {} } }, new Map()), /canon_duplicates was retired[\s\S]*"method":"merge"/);
    assert.equal(ran.length, 0);
  }
}));

/** The pre-M6 rule for one dangerous retired action (#1569, M5b): what a stored policy held, by any key the action had. */
function heldBeforeM6(policy: { mode: Mode; overrides: Record<string, Mode> }, tool: string, action: string, methods: readonly string[]): Mode {
  const o = policy.overrides;
  const keys: Array<[specific: Mode | undefined, fallback: Mode | undefined]> = [[o[`${tool}.${action}`], o[tool]], ...methods.map((m): [Mode | undefined, Mode | undefined] => [o[`canon_call.${m}`], o.canon_call])];
  if (keys.some(([specific]) => specific !== undefined)) return keys.flatMap(([specific, fallback]) => specific ?? fallback ?? []).reduce((a, m) => approvalMode(a, m));
  const old = o[`${tool}.${action}`] ?? o[tool] ?? policy.mode;
  return o.canon_call ? approvalMode(old, o.canon_call) : old;
}

/** Every dangerous action a retired tool had, with its methods' canon_call keys (twins for merge and undo). */
const RETIRED_HELD = [
  { tool: "canon_duplicates", action: "merge", methods: ["account_merge", "contact_merge"] },
  { tool: "canon_duplicates", action: "undo", methods: ["account_undo_merge", "contact_undo_merge"] },
  { tool: "canon_associations", action: "unlink", methods: ["contact_unlink_account"] },
  { tool: "canon_deal_roles", action: "remove", methods: ["deal_remove_role"] },
] as const;
const OPTIONAL = [undefined, ...MODES] as const;
/** Every value of `keys`, each unset or one of the modes. */
function* settings(keys: readonly string[]): Generator<Record<string, Mode>> {
  if (!keys.length) { yield {}; return; }
  for (const rest of settings(keys.slice(1))) for (const mode of OPTIONAL) yield mode ? { ...rest, [keys[0]!]: mode } : rest;
}

test("M6 moves every stored shape of a retired action's settings to its methods' keys, and every surface holds it exactly as before", () => {
  // Settings on kept tools and other keys ride along, and come out untouched.
  const kept = { canon_delete_record: "agent", "canon_activities.log": "browser", "canon_call.deal_replace_line_items": "elicitation" } as const;
  let shapes = 0;
  for (const { tool, action, methods } of RETIRED_HELD) {
    const keys = [tool, `${tool}.${action}`, "canon_call", ...methods.map((m) => `canon_call.${m}`)];
    for (const workspace of MODES) {
      for (const stored of settings(keys)) {
        for (const extra of [{}, kept]) {
          shapes++;
          const policy = { mode: workspace, overrides: { ...extra, ...stored } };
          const label = `${tool}.${action} under ${workspace} ${JSON.stringify(policy.overrides)}`;
          const before = heldBeforeM6(policy, tool, action, methods);
          const moved = { mode: workspace, overrides: retireOverrides(policy).overrides };
          // Between the deploy and the migration, and after it: the old key (a call held before M6, the HTTP routes as they
          // were), canon_call by each twin's key (MCP, HTTP methods), and Ask Canon, which asks for browser approval.
          for (const p of [policy, moved]) {
            assert.equal(workspaceMode(p, tool, action), before, `${label}: old key`);
            for (const m of methods) {
              assert.equal(workspaceMode(p, "canon_call", m), before, `${label}: canon_call.${m}`);
              assert.equal(approvalMode(workspaceMode(p, "canon_call", m), "browser"), "browser");
            }
          }
          assert.ok(Object.keys(moved.overrides).every((k) => !k.startsWith(`${tool}.`) && k !== tool), `${label}: moved`);
          for (const [key, mode] of Object.entries(extra)) assert.equal(moved.overrides[key], mode, `${label}: ${key} untouched`);
          assert.equal(workspaceMode(moved, "canon_call", "deal_replace_line_items"), workspaceMode(policy, "canon_call", "deal_replace_line_items"), `${label}: replaceLineItems`);
          // Idempotent: a second run changes nothing.
          assert.deepEqual(retireOverrides(moved), { overrides: moved.overrides, moved: 0, written: 0 });
          // With no old key stored, nothing is moved.
          if (stored[tool] === undefined && stored[`${tool}.${action}`] === undefined) assert.deepEqual(moved.overrides, policy.overrides, label);
        }
      }
    }
  }
  assert.ok(shapes > 20000, String(shapes));
});

test("M6's move keeps every other action of a retired tool on its methods, where no setting of their own is", () => {
  const policy = { mode: "automatic" as const, overrides: { canon_duplicates: "agent", "canon_duplicates.dismiss": "browser", canon_find_contact_info: "elicitation", "canon_company_people.start": "agent", "canon_call.account_related": "browser", "canon_associations.related": "automatic", canon_reports: "agent" } as Record<string, Mode> };
  const { overrides, moved, written } = retireOverrides(policy);
  assert.deepEqual(overrides, {
    canon_reports: "agent",
    "canon_call.account_related": "browser", "canon_call.contact_related": "automatic",
    "canon_call.account_duplicates": "agent", "canon_call.contact_duplicates": "agent",
    "canon_call.account_preview_merge": "agent", "canon_call.contact_preview_merge": "agent",
    "canon_call.account_dismiss_duplicates": "browser", "canon_call.contact_dismiss_duplicates": "browser",
    "canon_call.account_merge": "agent", "canon_call.contact_merge": "agent",
    "canon_call.account_undo_merge": "agent", "canon_call.contact_undo_merge": "agent",
    "canon_call.contact_find_email": "elicitation", "canon_call.contact_find_phone": "elicitation",
    "canon_call.account_find_people": "agent",
  });
  assert.deepEqual([moved, written], [5, 14]);
});

test("a twin's override alone holds both twins: the stricter of the two keys applies, and the twin left unset falls back to canon_call (#1569)", () => {
  const mode = (overrides: Record<string, Mode>, action: string, workspace: Mode = "automatic") => workspaceMode({ mode: workspace, overrides }, "canon_call", action);
  // Under canon_call=browser, releasing one twin releases neither: the other falls back to canon_call.
  for (const twin of ["account_merge", "contact_merge"]) assert.equal(mode({ canon_call: "browser", "canon_call.account_merge": "automatic" }, twin), "browser");
  for (const twin of ["account_merge", "contact_merge"]) assert.equal(mode({ canon_call: "browser", "canon_call.account_merge": "automatic", "canon_call.contact_merge": "automatic" }, twin), "automatic");
  // Without one, an override on either twin is the admin's word on both, and may be looser than the default.
  for (const twin of ["account_merge", "contact_merge"]) assert.equal(mode({ "canon_call.contact_merge": "automatic" }, twin, "browser"), "automatic");
  for (const twin of ["account_undo_merge", "contact_undo_merge"]) assert.equal(mode({ "canon_call.account_undo_merge": "agent", "canon_call.contact_undo_merge": "browser" }, twin), "browser");
  // A twin's override reaches no other action.
  assert.equal(mode({ "canon_call.account_merge": "browser" }, "account_undo_merge"), "automatic");
});

test("deal.replaceLineItems stays held under default=browser and canon_call=automatic, as canon_delete_record holds it (#1569)", () => withServiceIssuer(async () => {
  assert.equal(workspaceMode({ mode: "browser", overrides: { canon_call: "automatic" } }, "canon_call", "deal_replace_line_items"), "browser");
  const w = await mcpWorkspace({ canon_call: "automatic" }, undefined, "browser");
  try {
    const held = await w.tool("canon_call", { object: "deal", id: "s1", method: "replaceLineItems", args: { expected: [], lines: [] } });
    assert.deepEqual([held.status, held.mode], ["pending", "browser"]);
    // A whole canon_call override releases no dangerous method below the default: each has an older key that falls back
    // to it. A method's own key does; writes are never held.
    assert.equal((await w.tool("canon_call", { object: "deal", id: "s1", method: "removeRole", args: { contactId: "con_1" } })).status, "pending");
    assert.equal((await w.tool("canon_call", { object: "deal", id: "s1", method: "setRole", args: { contactId: "con_1", role: "champion" } })).status, "applied");
    assert.equal(w.ran.length, 1);
  } finally {
    await w.close();
  }
}));

test("a call held as a retired tool before M6 is refused on confirm, never run as a method, and a held method runs only itself", () => withServiceIssuer(async () => {
  const { approvalArgsJson } = await import("../convex/lib/mcpApproval.ts");
  const { createHash } = await import("node:crypto");
  const { runHeld } = await import("../src/lib/ask/canonBridge.ts");
  const { canonTools } = await import("../src/app/mcp/_canonTools.ts");
  const w = await mcpWorkspace({ "canon_duplicates.merge": "agent" });
  try {
    const old = { action: "merge", args: { object: "account", survivorId: "acc_1", loserIds: ["acc_3"], picks: {} } };
    const hash = createHash("sha256").update(approvalArgsJson(old)).digest("hex");
    const stored = { orgId: "acme", userId: "ada", clientId: "test-client", tool: "canon_duplicates", action: "merge", args: old, argsHash: hash, mode: "agent", status: "pending", createdAt: Date.now(), expiresAt: Date.now() + 600000 };
    const id = await w.db.insert("pendingActions", stored);
    const refused = await w.tool("canon_approvals", { action: "confirm", args: { id } });
    assert.match(refused.error, /canon_duplicates, which was retired before it ran[\s\S]*Nothing ran[\s\S]*"method":"merge"/);
    assert.deepEqual(w.ran, []);
    const row = (await w.db.get(id))!;
    assert.equal(row.status, "executed");
    assert.match(String(row.result), /^Not run: /);
    // The same stored call, approved in Ask Canon's panel: refused before anything runs.
    const ask = await w.db.insert("pendingActions", { ...stored, mode: "browser", status: "approved" });
    const ran: unknown[] = [];
    const outcome = await runHeld(canonTools, { ready: () => {}, claim: async () => (await w.db.get(ask)) as never, finish: async () => null, run: async (_t, args) => (ran.push(args), {}) });
    assert.equal(outcome.status, "failed");
    assert.match((outcome as { error: string }).error, /canon_duplicates was retired/);
    assert.deepEqual(ran, []);
    // A merge held through canon_call (the old key still holds it here) confirms only that merge.
    const merge = { object: "account", id: "acc_1", method: "merge", args: { loserIds: ["acc_3"], picks: {} } };
    const held = await w.tool("canon_call", merge);
    assert.equal(held.status, "pending");
    await w.tool("canon_approvals", { action: "confirm", args: { id: held.pendingActionId } });
    assert.deepEqual(w.ran, [merge]);
  } finally {
    await w.close();
  }
}));

test("retireApprovalKeys moves every workspace's settings once, resumes from its cursor, and logs its counts", async () => {
  const policies = [
    { _id: "p1", orgId: "o1", mode: "automatic", overrides: { "canon_duplicates.merge": "browser" } },
    { _id: "p2", orgId: "o2", mode: "browser", overrides: { canon_delete_record: "agent" } },
    { _id: "p3", orgId: "o3", mode: "automatic", overrides: { canon_deal_roles: "agent", "canon_associations.unlink": "elicitation", canon_call: "agent" } },
  ];
  const db = memoryDb({ mcpApprovalPolicy: policies.map((p) => ({ ...p, overrides: { ...p.overrides } })) });
  const scheduled: Array<Record<string, unknown>> = [];
  const ctx = { db, scheduler: { runAfter: async (_ms: number, _fn: unknown, args: Record<string, unknown>) => { scheduled.push(args); } } };
  const logs: string[] = [];
  const log = console.log;
  console.log = (line: string) => { logs.push(line); };
  try {
    let page = await M.retireApprovalKeys.handler(ctx, { batchSize: 2 });
    while (!page.done) page = await M.retireApprovalKeys.handler(ctx, scheduled.at(-1)!);
    assert.deepEqual({ ...page }, { policies: 3, changed: 2, keysMoved: 3, keysWritten: 7, done: true });
    assert.equal(scheduled.length, 1);
    assert.deepEqual(logs, [`retireApprovalKeys done ${JSON.stringify({ policies: 3, changed: 2, keysMoved: 3, keysWritten: 7 })}`]);
    const after = JSON.parse(JSON.stringify(Object.fromEntries(db.rows("mcpApprovalPolicy").map((p) => [p._id, p.overrides]))));
    assert.deepEqual(after.p1, { "canon_call.account_merge": "browser", "canon_call.contact_merge": "browser" });
    assert.deepEqual(after.p2, { canon_delete_record: "agent" });
    assert.equal(after.p3["canon_call.deal_remove_role"], "agent");
    assert.equal(after.p3["canon_call.contact_unlink_account"], "elicitation");
    assert.equal(after.p3.canon_call, "agent");
    for (const p of policies) {
      for (const { tool, action, methods } of RETIRED_HELD) {
        for (const m of methods) assert.equal(workspaceMode(db.rows("mcpApprovalPolicy").find((r) => r._id === p._id) as never, "canon_call", m), workspaceMode(p as never, tool, action), `${p._id} ${m}`);
      }
    }
    // A second run, or one resumed after a crash, changes nothing.
    const again = await M.retireApprovalKeys.handler(ctx, {});
    assert.deepEqual({ ...again }, { policies: 3, changed: 0, keysMoved: 0, keysWritten: 0, done: true });
    assert.deepEqual(JSON.parse(JSON.stringify(Object.fromEntries(db.rows("mcpApprovalPolicy").map((p) => [p._id, p.overrides])))), after);
  } finally {
    console.log = log;
  }
});

test("saving the policy with a retired tool's name stores it under the methods", async () => {
  const old = process.env.CANON_SERVICE_JWT_ISSUER;
  process.env.CANON_SERVICE_JWT_ISSUER = "https://service.test";
  try {
    const db = memoryDb({ users: [{ _id: "ada", clerkUserId: "user_ada", orgId: "acme", role: "admin", isActive: true }],
      organizations: [{ _id: "acme", clerkOrgId: "org_acme" }], orgMemberships: [{ _id: "member_ada", userId: "ada", orgId: "acme", role: "admin", isActive: true }] });
    const ctx = { db, auth: { getUserIdentity: async () => ({ subject: "user_ada", issuer: "https://clerk.test", tokenIdentifier: "https://clerk.test|user_ada", org_id: "org_acme" }) } };
    await M.savePolicy.handler(ctx, { mode: "automatic", overrides: { "canon_duplicates.undo": "browser", canon_reports: "agent" } });
    assert.deepEqual({ ...(await M.policy.handler(ctx, {})).overrides }, { canon_reports: "agent", "canon_call.account_undo_merge": "browser", "canon_call.contact_undo_merge": "browser" });
  } finally {
    if (old === undefined) delete process.env.CANON_SERVICE_JWT_ISSUER; else process.env.CANON_SERVICE_JWT_ISSUER = old;
  }
});

test("a paired merge runs only while its approver is an admin and no stricter setting holds it", () => withServiceIssuer(async () => {
  const w = await mcpWorkspace({ "canon_call.account_undo_merge": "browser" });
  try {
    const { db, ctx } = w;
    await db.insert("cliTokens", { _id: "agent", orgId: "acme", userId: "ada", approvals: "automatic" });
    const identity = await ctx.auth.getUserIdentity();
    ctx.auth.getUserIdentity = async () => ({ ...identity, azp: "canon-cli:agent", canon_cli_token: "agent" });
    const merge = () => w.tool("canon_call", { object: "account", id: "acc_1", method: "merge", args: { loserIds: ["acc_3"], picks: {} } });
    const call = { tool: "canon_call", action: "account_merge" };
    assert.equal((await merge()).status, "applied");
    assert.equal(await M.restMode.handler(ctx, call), "automatic");

    assert.equal(await M.restMode.handler(ctx, { ...call, action: "account_undo_merge" }), "browser");
    const id = await M.hold.handler(ctx, { ...call, args: {}, argsHash: "hash", requested: "agent" });
    assert.equal((await db.get(id))?.mode, "agent");
    await db.patch("member_ada", { role: "manager" });
    assert.equal(await M.restMode.handler(ctx, call), "browser");
    await assert.rejects(M.claim.handler(ctx, { id }));
    assert.equal((await merge()).mode, "browser");
    assert.equal(w.ran.length, 1);
    await db.patch("agent", { approvals: undefined });
    assert.equal(await M.restMode.handler({ ...ctx }, call), "automatic");
    await db.patch("agent", { approvals: "ask" });
    for (const mode of ["automatic", "agent", "elicitation"]) {
      await db.patch("policy", { mode });
      assert.equal(await M.restMode.handler({ ...ctx }, call), "browser");
    }
    await db.patch("policy", { overrides: { "canon_call.account_merge": "automatic" } });
    for (const approvals of ["ask", "automatic"]) {
      await db.patch("agent", { approvals });
      assert.equal(await M.restMode.handler({ ...ctx }, call), "automatic", "an action keeps its own rule after demotion");
    }
  } finally {
    await w.close();
  }
}));

function approvalInbox(t: import("node:test").TestContext) {
  let now = Date.UTC(2026, 11, 22, 7);
  inboxTime = now;
  t.after(() => { inboxTime = undefined; });
  const db = memoryDb({
    users: [...Array.from({ length: 500 }, (_, i) => "member" + i), "ada", "bob"].map(id => ({ _id: id, name: id, email: id + "@example.test", clerkUserId: "user_" + id, orgId: "acme", role: "admin", isActive: true })),
    organizations: [{ _id: "acme", name: "Acme West", clerkOrgId: "org_acme" }],
    mcpApprovalPolicy: [{ _id: "policy", orgId: "acme", mode: "automatic", overrides: {} }],
  });
  const jobs: { at: number; ref: unknown; args: object }[] = [];
  const context = (azp?: string) => ({
    db, runMutation: run,
    auth: { getUserIdentity: async () => ({
      subject: "user_ada", issuer: azp ? "https://service.test" : "https://clerk.test", azp, org_id: "org_acme",
      canon_cli_token: azp?.startsWith("canon-cli:") ? azp.slice("canon-cli:".length) : undefined,
    }) },
    scheduler: {
      runAt: async (at: number, ref: unknown, args: object) => { jobs.push({ at, ref, args }); },
      runAfter: async (delay: number, ref: unknown, args: object) => {
        if (String(ref) !== "internal.outboundDispatch.dispatch") jobs.push({ at: now + delay, ref, args });
      },
    },
  });
  async function run(ref: unknown, args: object) {
    const [, file, fn] = String(ref).split(".");
    return modules[file + ".ts"]![fn!]!.handler(context(), args);
  }
  const m = modules["mcpApprovals.ts"]!;
  const out = modules["outbound.ts"]!;
  const input = { tool: "canon_delete_record", args: { name: "Private customer" }, argsHash: "secret hash", requested: "browser" };
  return {
    db,
    mark: (args: object, agent?: string) => modules["notifications.ts"]!.markRead.handler(context(agent), args),
    revoke: (cliTokenId: string) => modules["cliAuth.ts"]!.revoke.handler(context(), { cliTokenId }),
    async dispatchAfterFirstSend(change: () => Promise<unknown>) {
      let first = true;
      await modules["outboundDispatch.ts"]!.dispatch.handler({
        runMutation: async (ref: unknown, args: object) => {
          const result = await run(ref, args);
          if (first && String(ref) === "internal.outboundDispatch.settle") {
            first = false;
            await change();
          }
          return result;
        },
      }, {});
    },
    queueFirst: () => out.sendWorkspaceEmail.handler(context(), { orgId: "acme", to: { member: "bob" }, subject: "Earlier notice", body: "Test", cause: "fixture" }),
    claim: () => modules["outboundDispatch.ts"]!.claim.handler(context(), {}),
    retry: (ids: string[]) => modules["outboundDispatch.ts"]!.settle.handler(context(), { ids, result: { ok: false, retry: true, error: "429" } }),
    hold: (agent = "Riley", tool = input.tool, requested = "browser") =>
      m.hold.handler(context(agent), { ...input, tool, requested, canElicit: true, continuationHash: "proof" }),
    decide: (id: string) => m.decide.handler(context(), { id, approve: true }),
    choose: (mode: string, agent?: string) => out.setEmailChoice.handler(context(agent), { mode, moduleId: "core:agent-approvals" }),
    async advance(minutes: number) {
      now += minutes * 60_000;
      inboxTime = now;
      while (jobs.some(job => job.at <= now)) {
        const [job] = jobs.splice(jobs.findIndex(job => job.at <= now), 1);
        await run(job!.ref, job!.args);
      }
    },
    notices: () => db.rows("notifications").filter(n => !n.readAt),
    emails: () => db.rows("outboundMessages"),
  };
}

test("browser holds share one generic bell notice and one email window per member and workspace", t => withServiceIssuer(async () => {
  const w = approvalInbox(t);
  for (const mode of ["agent", "elicitation"]) await w.hold("Quiet", "canon_call", mode);
  await w.advance(0);
  assert.deepEqual([w.notices().length, w.emails().length], [0, 0]);
  await w.db.insert("cliTokens", { _id: "nightly", userId: "ada", orgId: "acme", requesterLabel: "Riley", approvals: "ask" });
  await w.db.insert("cliTokens", { _id: "daily", userId: "ada", orgId: "acme", requesterLabel: "Other" });
  const first = await w.hold("canon-cli:nightly", "canon_delete_record", "automatic");
  assert.deepEqual([w.notices().length, w.db.rows("approvalEmails").length], [0, 0]);
  await w.advance(0);
  assert.deepEqual(w.notices().map(n => [n.userId, n.orgId, n.link]), [["ada", "acme", "/dashboard/settings/approvals"]]);
  assert.deepEqual(w.emails().map(e => [e.target, e.orgId, e.state]), [["member:ada", "acme", "queued"]]);
  const mail = JSON.stringify(w.emails()[0]!.rendered);
  assert.match(mail, /Acme West/);
  assert.ok(mail.includes("https://canon.example/dashboard/settings/approvals"));
  assert.doesNotMatch(mail, /Riley|evil|canon_delete_record|1 call|UTC|expires/i);
  const other = await w.hold("canon-cli:daily", "canon_call");
  await w.advance(0);
  const rows = w.db.rows("notifications");
  assert.equal(rows.length, 1);
  const { source, subject, message, link } = structuredClone(rows[0]!);
  assert.deepEqual({ source, subject, message, link }, {
    source: { kind: "module", moduleId: "core:agent-approvals" },
    subject: "Your agents need a decision",
    message: "One or more calls from your agents wait for your approval.",
    link: "/dashboard/settings/approvals",
  });
  assert.ok(!("approvalCheckAt" in rows[0]!));
  assert.doesNotMatch(JSON.stringify(rows), /Riley|nightly|daily|canon-cli|canon_delete_record|UTC|\d+ calls?/);
  await w.decide(first);
  await w.advance(29);
  assert.equal(w.notices().length, 1);
  assert.equal(w.emails().length, 1);
  await w.advance(1);
  assert.equal(w.emails().length, 2);
  assert.equal(JSON.stringify(w.emails()[1]!.rendered), mail);
  assert.doesNotMatch(JSON.stringify([w.emails(), w.notices()]), /Private customer|secret hash/);
  await w.decide(other);
  await w.advance(0);
  assert.equal(w.notices().length, 0);
  await w.advance(1);
  for (let i = 0; i < 100; i++) await w.hold("canon-cli:daily");
  await w.advance(29);
  assert.equal(w.notices().length, 1);
  assert.equal(w.db.rows("notifications").length, 1);
  assert.equal(JSON.stringify(w.emails()[2]!.rendered), mail);
  await w.advance(24 * 60);
  assert.equal(w.notices().length, 0);
}));

test("only people can dismiss approval notices or turn email off, and re-enabling covers pending calls", t => withServiceIssuer(async () => {
  const w = approvalInbox(t);
  await w.choose("off");
  await w.hold("untrusted.oauth.example");
  await w.advance(0);
  assert.doesNotMatch(String(w.notices()[0]!.message), /untrusted/);
  const ids = w.notices().map(n => n._id);
  assert.equal(ids.length, 1);
  await w.db.insert("notifications", { orgId: "acme", userId: "ada", source: { kind: "module", moduleId: "other" } });
  await assert.rejects(w.mark({ ids }, "Riley"));
  assert.equal(await w.mark({ all: true }, "Riley"), 1);
  assert.deepEqual(w.notices().map(n => n._id), ids);
  assert.equal(await w.mark({ ids }), 1);
  await assert.rejects(w.choose("instant", "Riley"));
  await w.advance(5);
  assert.equal(w.emails().length, 0);
  await w.choose("digest");
  await w.advance(54);
  assert.equal(w.emails().length, 0);
  await w.advance(1);
  assert.equal(w.emails().length, 1);
  assert.doesNotMatch(JSON.stringify(w.emails()[0]!.rendered), /untrusted/);
  await w.hold("Second");
  await w.advance(0);
  await w.choose("instant");
  await w.advance(30);
  assert.equal(w.emails().length, 2);
}));

test("a delayed digest skips decisions and natural expiry, then clears the last bell", t => withServiceIssuer(async () => {
  const w = approvalInbox(t);
  await w.choose("digest");
  await w.hold();
  await w.advance(30);
  const second = await w.hold();
  await w.advance(0);
  await w.advance(24 * 60 - 30);
  assert.equal(w.emails().length, 1);
  assert.equal(w.notices().length, 1);
  await w.decide(second);
  await w.advance(0);
  assert.equal(w.notices().length, 0);
  await w.hold();
  await w.advance(0);
  await w.advance(24 * 60);
  assert.equal(w.emails().length, 1);
  assert.equal(w.notices().length, 0);
}));

test("the outbox drops an approval retry when the email choice changes or the last call leaves", t => withServiceIssuer(async () => {
  for (const reason of ["off", "digest", "approved", "expired"]) {
    const w = approvalInbox(t);
    const id = await w.hold();
    await w.advance(0);
    const [job] = await w.claim();
    await w.retry([job.id]);
    if (reason === "approved") await w.decide(id);
    if (reason === "off" || reason === "digest") await w.choose(reason);
    await w.advance(reason === "expired" ? 24 * 60 : 1);
    assert.equal((await w.claim()).length, 0, reason);
    assert.equal(w.emails()[0]!.state, "refused", reason);
  }
}));

test("a revoked or expired pairing cannot crowd out a live agent or keep the bell open", t => withServiceIssuer(async () => {
  for (const end of ["revoked", "expired"]) {
    const w = approvalInbox(t);
    await w.choose("digest");
    await w.db.insert("cliTokens", { _id: "nightly", userId: "ada", orgId: "acme", requesterLabel: "Nightly",
      expiresAt: inboxTime! + (end === "expired" ? 30 : 120) * 60_000 });
    for (let i = 0; i < 12; i++) await w.hold("canon-cli:nightly");
    const live = await w.hold("ask-canon");
    await w.advance(0);
    assert.equal(w.notices().length, 1);
    if (end === "revoked") await w.revoke("nightly");
    await w.advance(30);
    assert.equal(w.notices().length, 1);
    assert.deepEqual(w.db.rows("pendingActions").filter(r => r.status === "pending").map(r => r._id), [live]);
    await w.advance(30);
    assert.equal(w.emails().length, 1);
    await w.decide(live);
    await w.advance(0);
    assert.equal(w.notices().length, 0);
    assert.equal((await w.claim()).length, 0);
  }
}));

test("a stalled earlier send cannot freeze an approval email's address, membership, preference or decision", t => withServiceIssuer(async () => {
  for (const change of ["address", "inactive", "hidden", "off", "digest", "approved"]) {
    const w = approvalInbox(t);
    await w.queueFirst();
    const id = await w.hold();
    await w.advance(0);
    await w.dispatchAfterFirstSend(async () => {
      if (change === "address") return w.db.patch("ada", { email: "new@example.test" });
      if (change === "inactive" || change === "hidden") {
        await w.hold();
        await w.db.patch("ada", change === "inactive" ? { isActive: false } : { isHidden: true });
        await w.advance(0);
        assert.equal(w.notices().length, 0);
        return;
      }
      if (change === "approved") return w.decide(id);
      return w.choose(change);
    });
    const [first, second] = w.emails();
    assert.equal(first!.providerId, "sink:bob@example.test");
    assert.deepEqual([second!.state, second!.providerId], change === "address" ? ["sent", "sink:new@example.test"] : ["refused", undefined], change);
  }
}));
