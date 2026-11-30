import assert from "node:assert/strict";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { after, before } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { builtinAuditRules } from "../engine/src/index.ts";

const repoRoot = resolve(import.meta.dirname, "..");

// One stdio server for the whole file: every test is a read-only tool call, so
// sharing it costs nothing in isolation and saves a node spawn per test.
let shared: Client;
before(async () => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--experimental-strip-types", "engine/src/mcp-bin.ts"],
    cwd: repoRoot,
  });
  shared = new Client({ name: "fullstackgtm-test", version: "0.0.0" });
  await shared.connect(transport);
});
after(() => shared?.close());

function withMcpClient<T>(run: (client: Client) => Promise<T>): Promise<T> {
  return run(shared);
}

function textPayload(result: unknown): string {
  const content = (result as { content: Array<{ type: string; text: string }> }).content;
  assert.equal(content[0]?.type, "text");
  return content[0].text;
}

test("mcp server exposes the audit, rules, and apply tools over stdio", () =>
  withMcpClient(async (client) => {
    const tools = await client.listTools();
    assert.deepEqual(
      tools.tools.map((tool) => tool.name).sort(),
      ["fullstackgtm_apply", "fullstackgtm_audit", "fullstackgtm_call_parse", "fullstackgtm_capabilities", "fullstackgtm_fact_batch_status", "fullstackgtm_market_observe", "fullstackgtm_market_worksheet", "fullstackgtm_propose_facts", "fullstackgtm_resolve", "fullstackgtm_rules", "fullstackgtm_suggest"],
    );
  }));

test("mcp capabilities tool reports the full derived tool inventory", () =>
  withMcpClient(async (client) => {
    const tools = await client.listTools();
    const registered = tools.tools.map((tool) => tool.name).sort();
    const result = await client.callTool({ name: "fullstackgtm_capabilities", arguments: {} });
    const payload = JSON.parse(textPayload(result));
    assert.equal(payload.ok, true);
    // Derived from the registration table, so it must match what the server
    // actually registered — every tool, not a hand-picked subset.
    assert.deepEqual(
      payload.mcpTools.map((tool: { name: string }) => tool.name).sort(),
      registered,
    );
    // apply is the only tool that can reach a CRM.
    const writers = payload.mcpTools.filter((tool: { writesCrm: boolean }) => tool.writesCrm);
    assert.deepEqual(writers.map((tool: { name: string }) => tool.name), ["fullstackgtm_apply"]);
    // Published-package phrasing, not monorepo-dev phrasing.
    assert.ok(payload.examples.every((example: string) => example.startsWith("npx")));
  }));

test("mcp audit over the demo dataset returns a valid dry-run patch plan", () =>
  withMcpClient(async (client) => {
    const result = await client.callTool({
      name: "fullstackgtm_audit",
      arguments: { provider: "demo", today: "2026-06-09" },
    });
    const plan = JSON.parse(textPayload(result));
    assert.equal(plan.dryRun, true);
    assert.equal(plan.findings.length, 73);
    assert.equal(plan.operations.length, 73);
  }));

test("mcp audit rejects unknown input keys instead of falling back to the sample audit", () =>
  withMcpClient(async (client) => {
    const result = await client.callTool({
      name: "fullstackgtm_audit",
      arguments: { source: "demo" },
    });
    assert.equal((result as { isError?: boolean }).isError, true);
    assert.match(textPayload(result), /source|Unrecognized|unknown/i);
  }));

test("mcp audit supports rule scoping for agents", () =>
  withMcpClient(async (client) => {
    const result = await client.callTool({
      name: "fullstackgtm_audit",
      arguments: { provider: "demo", today: "2026-06-09", rules: ["orphan-account"] },
    });
    const plan = JSON.parse(textPayload(result));
    assert.equal(plan.findings.length, 7);
    assert.ok(
      plan.findings.every((finding: { ruleId: string }) => finding.ruleId === "orphan-account"),
    );
  }));

test("mcp audit honors a config file that disables a rule via configPath", () => {
  const dir = mkdtempSync(join(repoRoot, ".fsgtm-mcp-config-"));
  const configPath = join(dir, "fullstackgtm.config.json");
  writeFileSync(configPath, JSON.stringify({ rules: { disabled: ["stale-deal"] } }));
  return withMcpClient(async (client) => {
    try {
      const baseline = await client.callTool({
        name: "fullstackgtm_audit",
        arguments: { provider: "demo", today: "2026-06-09" },
      });
      const basePlan = JSON.parse(textPayload(baseline));
      assert.ok(
        basePlan.findings.some((finding: { ruleId: string }) => finding.ruleId === "stale-deal"),
        "baseline audit should produce stale-deal findings",
      );

      const result = await client.callTool({
        name: "fullstackgtm_audit",
        arguments: { provider: "demo", today: "2026-06-09", configPath },
      });
      const plan = JSON.parse(textPayload(result));
      assert.ok(
        plan.findings.every(
          (finding: { ruleId: string }) => finding.ruleId !== "stale-deal",
        ),
        "config should disable stale-deal over MCP",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("mcp audit refuses rule packages supplied through tool-call configPath", () => {
  const dir = mkdtempSync(join(repoRoot, ".fsgtm-mcp-plugin-config-"));
  const pluginPath = join(dir, "plugin.mjs");
  const configPath = join(dir, "fullstackgtm.config.json");
  writeFileSync(pluginPath, "export const rules = [];");
  writeFileSync(configPath, JSON.stringify({ rulePackages: ["./plugin.mjs"] }));
  return withMcpClient(async (client) => {
    try {
      const result = await client.callTool({
        name: "fullstackgtm_audit",
        arguments: { provider: "sample", configPath },
      });
      assert.equal((result as { isError?: boolean }).isError, true);
      assert.match(textPayload(result), /MCP refuses executable rulePackages/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// The exact rule list is pinned once, in fullstackgtmDemoValidation (cli rules --json).
test("mcp rules tool lists the built-in rules for discovery", () =>
  withMcpClient(async (client) => {
    const result = await client.callTool({ name: "fullstackgtm_rules", arguments: {} });
    const rules = JSON.parse(textPayload(result));
    assert.deepEqual(
      rules.map((rule: { id: string }) => rule.id).sort(),
      builtinAuditRules.map((rule) => rule.id).sort(),
    );
  }));

test("MCP transcript file inputs reject external, symlinked and credential files", async () => {
  const outside = mkdtempSync(join(tmpdir(), "fsgtm-mcp-outside-"));
  const inside = mkdtempSync(join(repoRoot, ".fsgtm-mcp-input-"));
  try {
    const transcript = "Buyer: We agreed to review the renewal next Friday.";
    const external = join(outside, "call.txt");
    writeFileSync(external, transcript);
    const local = join(inside, "call.txt");
    const env = join(inside, ".env.test");
    const link = join(inside, "outside.txt");
    writeFileSync(local, transcript);
    writeFileSync(env, transcript);
    symlinkSync(external, link);
    const parse = (transcriptPath: string) => shared.callTool({ name: "fullstackgtm_call_parse", arguments: { transcriptPath } });
    assert.notEqual((await parse(local)).isError, true);
    for (const blocked of [external, env, link]) assert.equal((await parse(blocked)).isError, true);
  } finally {
    rmSync(outside, { recursive: true, force: true });
    rmSync(inside, { recursive: true, force: true });
  }
});
