import assert from "node:assert/strict";
import test from "node:test";
import { getFunctionName, makeFunctionReference } from "convex/server";
import { z } from "zod/v4";
import { createCanonMcpHandler } from "../src/app/mcp/_handler.ts";
import { canonTools } from "../src/app/mcp/_canonTools.ts";
import { connectRequired } from "../convex/lib/connectRequired.ts";
import { loadConvex, memoryDb } from "./convexHandlers.ts";

const M = loadConvex(["mcpApprovals.ts"])["mcpApprovals.ts"];
const capabilities = { elicitation: { form: {}, url: {} } };
async function call(handler: ReturnType<typeof createCanonMcpHandler>, name: string, args: object, extra: object = {}, caps: object | undefined = capabilities, modern = true) {
  const response = await handler.fetch(new Request("http://localhost/mcp", { method: "POST", headers: {
    "content-type": "application/json", accept: "application/json, text/event-stream",
    ...(modern ? { "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": "tools/call", "Mcp-Name": name } : {}),
  }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args, ...extra,
    ...(modern ? { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" }, "io.modelcontextprotocol/clientCapabilities": caps } } : {}),
  } }) }));
  const text = await response.text();
  return JSON.parse(text.startsWith("event:") ? text.split("\n").find(line => line.startsWith("data: "))!.slice(6) : text);
}

test("connect-required errors give legacy URL errors, modern URL input and full-URL text fallback", async () => {
  const tool = canonTools.find(t => t.name === "canon_whoami")!;
  const original = tool.run, site = process.env.NEXT_PUBLIC_SITE_URL;
  process.env.NEXT_PUBLIC_SITE_URL = "https://canon.example";
  tool.run = async () => connectRequired("chatgpt", "/dashboard/integrations/chatgpt", "Connect ChatGPT");
  const handler = createCanonMcpHandler({ clientFor: () => ({} as never), budgetFor: () => ({ allowed: true, limit: 100, resetSeconds: 60 }) });
  try {
    const legacy = await call(handler, tool.name, {}, {}, undefined, false);
    assert.equal(legacy.error.code, -32042);
    assert.equal(legacy.error.data.elicitations[0].url, "https://canon.example/dashboard/integrations/chatgpt");
    assert.match(legacy.error.message, /https:\/\/canon.example/);
    const modern = await call(handler, tool.name, {});
    assert.equal(modern.result.inputRequests.connect.params.mode, "url");
    const fallback = await call(handler, tool.name, {}, {}, { elicitation: { form: {} } });
    assert.equal(fallback.result.isError, true);
    assert.match(fallback.result.content[0].text, /https:\/\/canon.example\/dashboard\/integrations\/chatgpt/);
    delete process.env.NEXT_PUBLIC_SITE_URL;
    const local = await call(handler, tool.name, {}, {}, { elicitation: { form: {} } });
    assert.match(local.result.content[0].text, /http:\/\/localhost\/dashboard\/integrations\/chatgpt/);
  } finally { tool.run = original; if (site === undefined) delete process.env.NEXT_PUBLIC_SITE_URL; else process.env.NEXT_PUBLIC_SITE_URL = site; await handler.close(); }
});

test("host confirmations execute stored arguments once, deny, reject foreign or forged state, and escalate without forms", async () => {
  const old = process.env.CANON_SERVICE_JWT_ISSUER;
  process.env.CANON_SERVICE_JWT_ISSUER = "https://service.test";
  const db = memoryDb({ mcpApprovalPolicy: [{ _id: "policy", orgId: "acme", mode: "elicitation", overrides: {} }], users: ["ada", "bob"].map(id => ({ _id: id, clerkUserId: `user_${id}`, orgId: "acme", role: "admin", isActive: true })), organizations: [{ _id: "acme", clerkOrgId: "org_acme" }], orgMemberships: ["ada", "bob"].map(id => ({ _id: `member_${id}`, userId: id, orgId: "acme", role: "admin", isActive: true })) });
  let subject = "user_ada", runs = 0;
  const ctx = { db, scheduler: { runAfter: async () => {} }, auth: { getUserIdentity: async () => ({ subject, issuer: "https://service.test", tokenIdentifier: `https://service.test|${subject}`, azp: "test-client", org_id: "org_acme" }) } };
  const client = { query: async (ref: never, args: unknown) => M[getFunctionName(ref).split(":")[1]].handler(ctx, args), mutation: async (ref: never, args: unknown) => M[getFunctionName(ref).split(":")[1]].handler(ctx, args), action: async () => null };
  canonTools.push({ name: "canon_form_probe", title: "Probe", description: "Test approval", inputSchema: { value: z.string(), action: z.string().optional() }, risk: "dangerous", refused: () => null, run: async (convex, args) => { await convex.action(makeFunctionReference<"action">("probe:run"), {}); runs++; return args.value === "void" ? null : args; } });
  const handler = createCanonMcpHandler({ clientFor: () => client as never, requestedMode: "elicitation", budgetFor: () => ({ allowed: true, limit: 100, resetSeconds: 60 }) });
  const hold = async () => (await call(handler, "canon_form_probe", { value: "original" })).result;
  const answer = (state: string, confirm: boolean) => call(handler, "canon_form_probe", { value: "replacement" }, { requestState: state, inputResponses: { confirm: { action: "accept", content: { confirm } } } });
  try {
    const held = await hold();
    assert.equal(held.inputRequests.confirm.params.mode, "form");
    assert.equal(runs, 0);
    const result = await answer(held.requestState, true);
    assert.deepEqual(result.result.structuredContent, { value: "original" }, JSON.stringify(result));
    assert.equal(runs, 1);
    assert.equal((await answer(held.requestState, true)).result.isError, true);
    const denied = await hold();
    assert.equal((await answer(denied.requestState, false)).result.structuredContent.status, "denied");
    assert.equal((await answer(denied.requestState, true)).result.isError, true);
    const foreign = await hold();
    subject = "user_bob";
    assert.equal((await answer(foreign.requestState, true)).result.isError, true);
    subject = "user_ada";
    assert.equal((await answer(foreign.requestState.slice(0, -64) + "0".repeat(64), true)).result.isError, true);
    const id = foreign.requestState.slice("canon-approval:".length, foreign.requestState.lastIndexOf(":"));
    await assert.rejects(() => M.claim.handler(ctx, { id }));
    await answer(foreign.requestState, true);
    const decided = await M.get.handler(ctx, { id });
    assert.equal(decided.decidedBy, "ada");
    assert.equal(decided.decisionSource, "elicitation");
    const fallback = await call(handler, "canon_form_probe", { value: "browser" }, {}, {});
    assert.equal(fallback.result.structuredContent.mode, "browser");
    const legacy = await call(handler, "canon_form_probe", { value: "legacy" }, {}, undefined, false);
    assert.equal(legacy.result.structuredContent.mode, "browser");
    assert.equal(runs, 2);
    const voidCall = await call(handler, "canon_form_probe", { value: "void", action: "delete" });
    const resumed = await call(handler, "canon_form_probe", { value: "replacement", action: "get" }, { requestState: voidCall.result.requestState, inputResponses: { confirm: { action: "accept", content: { confirm: true } } } });
    assert.deepEqual(resumed.result.structuredContent, { ok: true });
    assert.equal(runs, 3);
  } finally { canonTools.pop(); await handler.close(); if (old === undefined) delete process.env.CANON_SERVICE_JWT_ISSUER; else process.env.CANON_SERVICE_JWT_ISSUER = old; }
});
