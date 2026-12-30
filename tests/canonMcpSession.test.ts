import assert from "node:assert/strict";
import test from "node:test";
import { verifyClerkToken, withMcpAuth } from "../src/app/mcp/_auth.ts";
import { getFunctionName, makeFunctionReference } from "convex/server";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { createCanonMcpHandler } from "../src/app/mcp/_handler.ts";
import { RETIRED_TOOLS, retiredToolAnswer } from "../convex/lib/objects/retiredTools.ts";

test("OAuth cannot claim a Canon client id", () => {
  const auth = { isAuthenticated: true, tokenType: "oauth_token", userId: "user_1", scopes: ["canon"] };
  assert.ok(verifyClerkToken({ ...auth, clientId: "normal" }, "test"));
  for (const clientId of ["canon-cli:row", "canon-ask", "ask-canon", "routine-import", "canon-cli-token", "canon-record-api", "unknown"]) {
    assert.equal(verifyClerkToken({ ...auth, clientId }, "test"), undefined);
  }
});

for (const revision of ["2026-07-28", "2025-11-25", "2025-06-18"]) test(`streamable HTTP ${revision} advertises action risks and returns schema-valid structured results`, async () => {
  const interval = globalThis.setInterval;
  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => interval(...args).unref()) as typeof setInterval;
  try {
    const budgets: string[] = [];
    const me = { _id: "u1", _creationTime: 1, orgId: "o1", clerkUserId: "user_1", name: "Ada", email: "ada@example.test", role: "admin", isActive: true, createdAt: 1, title: "Engineer", workspaceName: "Acme", agentName: "nightly-sync", approvalMode: "browser" };
    const deals = [{ _id: "d1", name: "Renewal", amount: 12345, currency: "USD", closeDate: "2026-12-01", isClosed: false, isWon: false }];
    let missing = false;
    const convexCalls: string[] = [];
    const handler = withMcpAuth(createCanonMcpHandler({
      clientFor(caller) {
        assert.equal(caller?.extra?.clerkUserId, "user_1");
        return {
          query: async (ref: never) => (convexCalls.push(getFunctionName(ref)), getFunctionName(ref) === "agentIdentityData:whoami" ? (missing ? null : me) : deals),
          action: async (ref: never) => (convexCalls.push(getFunctionName(ref)), null),
          mutation: async (ref: never) => (convexCalls.push(getFunctionName(ref)), null),
        } as never;
      },
      budgetFor(_caller, kind) { budgets.push(kind); return { allowed: true, limit: 100, resetSeconds: 60 }; },
    }).fetch, async (_request, token) => token === "test-token" ? { token, clientId: "test", scopes: ["canon"], extra: { clerkUserId: "user_1" } } : undefined, { required: true });
    let id = 0;
    const request = async (method: string, params: object = {}) => {
      const response = await handler(new Request("http://localhost/mcp", {
        method: "POST",
        headers: { "MCP-Protocol-Version": revision, "Mcp-Method": method, ...(method === "tools/call" ? { "Mcp-Name": (params as { name: string }).name } : {}), authorization: "Bearer test-token", "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params: revision === "2026-07-28" ? { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": revision, "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" }, "io.modelcontextprotocol/clientCapabilities": {} } } : params }),
      }));
      const text = await response.text();
      assert.equal(response.status, 200, text);
      const message = JSON.parse(text.startsWith("event:") ? text.split("\n").find((line) => line.startsWith("data: "))!.slice(6) : text);
      assert.equal(message.error, undefined, text);
      return message.result;
    };
    const init = await request(revision === "2026-07-28" ? "server/discover" : "initialize", { ...(revision === "2026-07-28" ? {} : { protocolVersion: revision }), capabilities: {}, clientInfo: { name: "test", version: "1" } });
    assert.match(init.instructions, /canon_whoami/);
    assert.equal((init.serverInfo ?? init._meta["io.modelcontextprotocol/serverInfo"]).version, process.env.RELEASE_GIT_SHA ?? "local");
    const listed = (await request("tools/list")).tools;
    if (revision === "2026-07-28") {
      const { GET: list } = await import("../src/app/api/v1/tools/route.ts");
      const { GET: detail } = await import("../src/app/api/v1/tools/[name]/route.ts");
      const previous = process.env.NEXT_PUBLIC_CONVEX_URL;
      process.env.NEXT_PUBLIC_CONVEX_URL = "http://127.0.0.1:3210";
      try {
        const req = new Request("http://localhost/api/v1/tools");
        const catalog = await (await list(req, { params: Promise.resolve({}) })).json();
        assert.deepEqual(catalog.tools.map((t: { name: string }) => t.name).sort(), listed.map((t: { name: string }) => t.name).sort());
        for (const { name, inputSchema } of listed) {
          const tool = await (await detail(req, { params: Promise.resolve({ name }) })).json();
          assert.deepEqual(tool.inputSchema, inputSchema, name);
        }
      } finally {
        if (previous === undefined) delete process.env.NEXT_PUBLIC_CONVEX_URL;
        else process.env.NEXT_PUBLIC_CONVEX_URL = previous;
      }
    }
    const docs = await request("tools/call", { name: "get_docs", arguments: {} });
    assert.equal(docs.isError, undefined);
    assert.ok(docs.content[0].text.length > 0);
    const play = listed.find((t: { name: string }) => t.name === "canon_deal_play");
    assert.deepEqual(play.annotations, { readOnlyHint: false, destructiveHint: true, openWorldHint: false });
    for (const name of ["canon_website_facts", "canon_company_systems"]) {
      const lookup = listed.find((t: { name: string }) => t.name === name);
      assert.equal(lookup.annotations.openWorldHint, true);
      for (const action of ["get", "research"]) {
        await request("tools/call", { name, arguments: { action, args: { accountId: "acc_1", ...(action === "research" ? { expectedDomain: "works.example" } : {}) } } });
        assert.equal(budgets.at(-1), action === "get" ? "read" : "write");
        assert.ok(convexCalls.at(-1)!.endsWith(action === "get" ? ":cachedForAccount" : ":researchForAccount"));
      }
    }
    assert.match(play.description, /- get \[read\]:/);
    // The retired tools are not listed; a call to one answers with its methods, whatever it is passed, and runs nothing.
    for (const name of Object.keys(RETIRED_TOOLS)) {
      assert.equal(listed.some((t: { name: string }) => t.name === name), false, name);
      const before = convexCalls.length;
      const answers = [];
      for (const args of [{}, { action: "merge", args: { object: "account", survivorId: "acc_1", loserIds: ["acc_2"] } }, { action: "merge", args: { object: "account", survivorId: "acc_404", loserIds: ["acc_9"] } }, { kind: "email", accountId: "acc_1", contactId: "con_1" }]) {
        const result = await request("tools/call", { name, arguments: args });
        assert.equal(result.isError, true, name);
        answers.push(result.content[0].text);
      }
      assert.equal(new Set(answers).size, 1, name);
      assert.equal(answers[0], retiredToolAnswer(name));
      assert.equal(convexCalls.length, before, `${name} reached Convex`);
    }
    const signals = listed.find((t: { name: string }) => t.name === "canon_signals");
    assert.equal(signals.annotations.destructiveHint, false);
    for (const name of ["canon_whoami", "canon_list_deals"]) {
      const result = await request("tools/call", { name, arguments: {} });
      assert.ok(listed.find((t: { name: string }) => t.name === name).outputSchema);
      const validate = new AjvJsonSchemaValidator().getValidator(listed.find((t: { name: string }) => t.name === name).outputSchema);
      assert.equal(validate(result.structuredContent).valid, true);
      const expected = name === "canon_whoami" ? me : deals;
      assert.deepEqual(JSON.parse(result.content[0].text), expected);
      assert.deepEqual(result.structuredContent, name === "canon_whoami" ? me : { result: deals });
    }
    missing = true;
    const miss = await request("tools/call", { name: "canon_whoami", arguments: {} });
    assert.equal(miss.structuredContent.found, false);
    assert.deepEqual(miss.structuredContent, JSON.parse(miss.content[0].text));
    for (const action of ["list", "get", "set_brief", "remove_step"]) {
      const result = await request("tools/call", { name: "canon_deal_play", arguments: { action, args: {} } });
      assert.equal(budgets.at(-1), ["list", "get"].includes(action) ? "read" : "write");
      assert.deepEqual(result.structuredContent, JSON.parse(result.content[0].text));
      assert.equal(result.structuredContent[["list", "get"].includes(action) ? "found" : "ok"], ["list", "get"].includes(action) ? false : true);
    }
  } finally { globalThis.setInterval = interval; }
});

test("all registered calls pass the dangerous gate, and confirm executes only stored args once", async () => {
  const { canonTools } = await import("../src/app/mcp/_canonTools.ts");
  const { saved } = await import("../src/app/mcp/_outcome.ts");
  const { z } = await import("zod/v4");
  const { readFileSync } = await import("node:fs");
  // One place runs a tool for real; the other tries it with a client that keeps nothing (rehearseCall).
  assert.deepEqual(readFileSync("src/app/mcp/_execute.ts", "utf8").match(/tool\.run\(\w+/g), ["tool.run(trial", "tool.run(convex"]);
  let runs = 0, held: Record<string, unknown> | null = null, consumed = false;
  canonTools.push({ name: "canon_gate_probe", title: "Probe", description: "Test dangerous gate", inputSchema: { value: z.string() }, risk: "dangerous", refused: saved, run: async (convex, args) => { await convex.action(makeFunctionReference<"action">("probe:run"), {}); runs++; return args.value === "stale" ? { status: "conflict", version: 3 } : args; } });
  const interval = globalThis.setInterval;
  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => interval(...args).unref()) as typeof setInterval;
  try {
    const client = {
      mutation: async (ref: never, args: Record<string, unknown>) => {
        const name = getFunctionName(ref);
        if (name.endsWith(":hold")) {
          if (args.requested === "automatic") return null;
          held = { ...args, mode: "agent" }; consumed = false; return "pending1";
        }
        if (name.endsWith(":finish")) throw new Error("Revoked after execution");
        if (name.endsWith(":claim")) { if (consumed || !held) throw new Error("Already consumed"); consumed = true; return held; }
        return null;
      },
      query: async (ref: never) => getFunctionName(ref) === "mcpApprovals:restMode" ? "automatic" : held,
      action: async () => null,
    };
    const make = (requestedMode: "automatic" | "agent", dangerousTools = true) => createCanonMcpHandler({ clientFor: () => client as never, budgetFor: () => ({ allowed: true, limit: 100, resetSeconds: 60 }), requestedMode, dangerousTools });
    let id = 0;
    const call = async (handler: ReturnType<typeof make>, method: string, params: object) => {
      const response = await handler.fetch(new Request("http://localhost/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) }));
      const text = await response.text();
      return JSON.parse(text.startsWith("event:") ? text.split("\n").find(line => line.startsWith("data: "))!.slice(6) : text).result;
    };
    const auto = make("automatic");
    await call(auto, "tools/call", { name: "canon_gate_probe", arguments: { value: "auto" } });
    assert.equal(runs, 1);
    // A write refused by value is an error to the caller and still carries what it needs to retry.
    const stale = await call(auto, "tools/call", { name: "canon_gate_probe", arguments: { value: "stale" } });
    assert.equal(stale.isError, true);
    assert.deepEqual(stale.structuredContent, { status: "conflict", version: 3, refused: "conflict: the record is at version 3" });
    runs = 1;
    const agent = make("agent");
    const result = await call(agent, "tools/call", { name: "canon_gate_probe", arguments: { value: "original" } });
    assert.equal(result.structuredContent.pendingActionId, "pending1");
    assert.equal(runs, 1);
    const confirmed = await call(agent, "tools/call", { name: "canon_approvals", arguments: { action: "confirm", args: { id: "pending1" } } });
    assert.deepEqual(confirmed.structuredContent, { value: "original" });
    assert.equal(runs, 2);
    assert.equal((await call(agent, "tools/call", { name: "canon_approvals", arguments: { action: "confirm", args: { id: "pending1" } } })).isError, true);
    const filtered = make("agent", false);
    assert.ok(!(await call(filtered, "tools/list", {})).tools.some((t: { name: string }) => t.name === "canon_gate_probe"));
    assert.equal((await call(filtered, "tools/call", { name: "canon_deal_play", arguments: { action: "remove_step", args: {} } })).isError, true);
    assert.ok((await call(filtered, "tools/list", {})).tools.some((t: { name: string }) => t.name === "canon_call"));
    assert.match((await call(filtered, "tools/call", { name: "canon_call", arguments: { object: "deal", id: "s1", method: "removeRole", args: { contactId: "con_1" } } })).content[0].text, /dangerous_tools=false/);
    assert.equal(runs, 2);
  } finally { canonTools.pop(); globalThis.setInterval = interval; }
});


test("a refused write is an error with its own answer on every protocol revision, whatever its output schema says", async () => {
  const { canonTools } = await import("../src/app/mcp/_canonTools.ts");
  const { saved } = await import("../src/app/mcp/_outcome.ts");
  const { z } = await import("zod/v4");
  canonTools.push({ name: "canon_refusal_probe", title: "Probe", description: "Test refusals", inputSchema: {}, outputSchema: { value: z.string() }, risk: "write", refused: saved, run: async () => ({ status: "conflict", version: 3 }) });
  const handler = createCanonMcpHandler({ clientFor: () => ({}) as never, budgetFor: () => ({ allowed: true, limit: 100, resetSeconds: 60 }) });
  const interval = globalThis.setInterval;
  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => interval(...args).unref()) as typeof setInterval;
  try {
    for (const version of ["2025-03-26", "2025-06-18", "2025-11-25", "2026-07-28"]) {
      const modern = version === "2026-07-28";
      const response = await handler.fetch(new Request("http://localhost/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "MCP-Protocol-Version": version, ...(modern ? { "Mcp-Method": "tools/call", "Mcp-Name": "canon_refusal_probe" } : {}) },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {
          name: "canon_refusal_probe", arguments: {},
          ...(modern ? { _meta: { "io.modelcontextprotocol/protocolVersion": version, "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" }, "io.modelcontextprotocol/clientCapabilities": {} } } : {}),
        } }),
      }));
      const text = await response.text();
      const { result } = JSON.parse(text.includes("data: ") ? text.split("\n").find((line) => line.startsWith("data: "))!.slice(6) : text);
      assert.equal(result?.isError, true, `${version}: ${text}`);
      const body = { status: "conflict", version: 3, refused: "conflict: the record is at version 3" };
      assert.deepEqual(result.structuredContent, body, version);
      assert.deepEqual(JSON.parse(result.content[0].text), body, version);
    }
  } finally { canonTools.pop(); globalThis.setInterval = interval; }
});

test("modern tool context and input-required state survive the hosted boundary", async () => {
  const { inputRequired } = await import("@modelcontextprotocol/server");
  const { canonTools } = await import("../src/app/mcp/_canonTools.ts");
  const tool = canonTools.find((tool) => tool.name === "canon_whoami")!;
  const run = tool.run;
  tool.run = async (_client, _args, _request, ctx) => {
    const envelope: Record<string, unknown> = ctx?.mcpReq.envelope ?? {};
    assert.deepEqual(envelope["io.modelcontextprotocol/clientCapabilities"], { elicitation: { form: {}, url: {} } });
    assert.equal(ctx?.mcpReq.requestState(), "echoed-state");
    return inputRequired({ requestState: "server-state" });
  };
  const handler = createCanonMcpHandler({ clientFor: () => ({} as never), budgetFor: () => ({ allowed: true, limit: 100, resetSeconds: 60 }) });
  try {
    const response = await handler.fetch(new Request("http://localhost/mcp?approval=example", {
      method: "POST",
      headers: { "Content-Type": "application/json", "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": "tools/call", "Mcp-Name": "canon_whoami", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {
        name: "canon_whoami", arguments: {}, requestState: "echoed-state",
        _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" }, "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {}, url: {} } } },
      } }),
    }));
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.result.requestState, "server-state", JSON.stringify(body));
    assert.equal(body.result.structuredContent, undefined);
  } finally { tool.run = run; await handler.close(); }
});

test("self-host MCP omits get_leaderboard from tools/list and get_docs while hosted keeps it", async () => {
  const interval = globalThis.setInterval;
  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => interval(...args).unref()) as typeof setInterval;
  const call = async (handler: ReturnType<typeof createCanonMcpHandler>, id: number, method: string, params: object = {}) => {
    const response = await handler.fetch(new Request("http://localhost/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    }));
    const text = await response.text();
    assert.equal(response.status, 200, text);
    return JSON.parse(text.startsWith("event:") ? text.split("\n").find((line) => line.startsWith("data: "))!.slice(6) : text).result;
  };
  const selfHosted = createCanonMcpHandler({ clientFor: () => ({} as never), budgetFor: () => ({ allowed: true, limit: 100, resetSeconds: 60 }), selfHost: true });
  const hosted = createCanonMcpHandler({ clientFor: () => ({} as never), budgetFor: () => ({ allowed: true, limit: 100, resetSeconds: 60 }), selfHost: false });
  try {
    const selfHostTools = (await call(selfHosted, 1, "tools/list")).tools as Array<{ name: string }>;
    assert.equal(selfHostTools.some((t) => t.name === "get_leaderboard"), false);
    const selfHostDocs = await call(selfHosted, 2, "tools/call", { name: "get_docs", arguments: {} });
    assert.doesNotMatch(selfHostDocs.content[0].text, /get_leaderboard|CRM-Ops Bench/);
    const hostedTools = (await call(hosted, 3, "tools/list")).tools as Array<{ name: string }>;
    assert.equal(hostedTools.some((t) => t.name === "get_leaderboard"), true);
  } finally {
    globalThis.setInterval = interval;
    await selfHosted.close();
    await hosted.close();
  }
});

test("automation live changes require the dangerous-call gate while drafts remain writes", async () => {
  const { canonTools, toolRequiresApproval } = await import("../src/app/mcp/_canonTools.ts");
  const tool = canonTools.find(t => t.name === "canon_automations")!;
  for (const [action, args, dangerous] of [
    ["save", {}, false], ["save", { live: true }, true], ["propose", {}, false],
    ["publish", {}, true], ["resume", {}, true],
    ["revert", {}, true], ["remove", {}, true], ["discard", {}, false],
    ["pause", {}, false], ["retry_run", {}, false],
  ] as const) assert.equal(toolRequiresApproval(tool, { action, args }), dangerous, action);
});
