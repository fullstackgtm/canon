import assert from "node:assert/strict";
import test from "node:test";
import { withMcpAuth } from "../src/app/mcp/_auth.ts";
import { getFunctionName } from "convex/server";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { createCanonMcpHandler } from "../src/app/mcp/_handler.ts";

for (const revision of ["2026-07-28", "2025-11-25", "2025-06-18"]) test(`streamable HTTP ${revision} advertises action risks and returns schema-valid structured results`, async () => {
  const interval = globalThis.setInterval;
  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => interval(...args).unref()) as typeof setInterval;
  try {
    const budgets: string[] = [];
    const me = { _id: "u1", _creationTime: 1, orgId: "o1", clerkUserId: "user_1", name: "Ada", email: "ada@example.test", role: "admin", isActive: true, createdAt: 1, title: "Engineer" };
    const deals = [{ _id: "d1", name: "Renewal", amount: 12345, currency: "USD", closeDate: "2026-12-01", isClosed: false, isWon: false }];
    let missing = false;
    const handler = withMcpAuth(createCanonMcpHandler({
      clientFor(caller) {
        assert.equal(caller?.extra?.clerkUserId, "user_1");
        return {
          query: async (ref: never) => getFunctionName(ref) === "users:me" ? (missing ? null : me) : deals,
          action: async (_ref: never) => null,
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
    const docs = await request("tools/call", { name: "get_docs", arguments: {} });
    assert.equal(docs.isError, undefined);
    assert.ok(docs.content[0].text.length > 0);
    const duplicates = listed.find((t: { name: string }) => t.name === "canon_duplicates");
    assert.deepEqual(duplicates.annotations, { readOnlyHint: false, destructiveHint: true, openWorldHint: false });
    assert.match(duplicates.description, /- preview_merge \[read\]:/);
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
    for (const action of ["list", "preview_merge", "dismiss", "merge"]) {
      const result = await request("tools/call", { name: "canon_duplicates", arguments: { action, args: {} } });
      assert.equal(budgets.at(-1), ["list", "preview_merge"].includes(action) ? "read" : "write");
      assert.deepEqual(result.structuredContent, JSON.parse(result.content[0].text));
      assert.equal(result.structuredContent[["list", "preview_merge"].includes(action) ? "found" : "ok"], ["list", "preview_merge"].includes(action) ? false : true);
    }
  } finally { globalThis.setInterval = interval; }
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
