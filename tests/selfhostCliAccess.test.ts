import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { bundleCli } from "../src/lib/cliBundle.ts";
import { POST as mcpPost } from "../src/app/mcp/route.ts";
import { GET as mcpResourceMetadata } from "../src/app/.well-known/oauth-protected-resource/mcp/route.ts";
import { createServer } from "node:http";
import { canonTools } from "../src/app/mcp/_canonTools.ts";
import { EXIT, main, pairDevice, requestBase } from "../cli/canon.ts";

const toolsList = (authorization?: string) => new Request("http://localhost/mcp", {
  method: "POST",
  headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(authorization ? { Authorization: authorization } : {}) },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
});

test("a self-hosted /mcp is served without the hosted flag, and on an address a sign-in would cross in the open it takes only paired CLI tokens and advertises no OAuth", async () => {
  process.env.CANON_AUTH = "local";
  process.env.SITE_URL = "http://192.168.1.20:3000";
  delete process.env.MCP_REMOTE_ENABLED;
  // mcp-handler starts a cleanup interval on its first request and never unrefs it, which would keep this file running.
  const setIntervalReal = globalThis.setInterval;
  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => setIntervalReal(...args).unref()) as typeof setInterval;
  try {
    for (const mode of ["local", "convex"]) {
      process.env.CANON_AUTH = mode;
      for (const token of [undefined, "Bearer oat_from_some_oauth_server"]) {
        const response = await mcpPost(toolsList(token));
        assert.equal(response.status, 401);
        assert.doesNotMatch(response.headers.get("www-authenticate") ?? "", /resource_metadata/);
        const body = await response.json();
        assert.match(body.error_description, /canon login/);
        assert.match(body.error_description, /Authorization: Bearer/);
      }
      // Strangers knocking without a token must not hide where to sign in.
      for (let knock = 0; knock < 40; knock++) assert.equal((await mcpPost(toolsList())).status, 401);
      process.env.MCP_REMOTE_ENABLED = "true";
      assert.equal((await mcpResourceMetadata(new Request("http://localhost/.well-known/oauth-protected-resource/mcp"))).status, 404);
      delete process.env.MCP_REMOTE_ENABLED;
    }
  } finally {
    globalThis.setInterval = setIntervalReal;
    delete process.env.CANON_AUTH;
    delete process.env.SITE_URL;
    delete process.env.MCP_REMOTE_ENABLED;
  }
});

test("canon login against a self-hosted Canon pairs through its device flow and keeps the token without printing it", async () => {
  const home = mkdtempSync(join(tmpdir(), "canon-cli-"));
  const saved = { ...process.env };
  delete process.env.CANON_TOKEN;
  delete process.env.CANON_URL;
  process.env.CANON_HOME = home;
  process.env.CANON_INTERNAL_URL = "http://127.0.0.1:3000";
  process.env.SITE_URL = "https://crm.example.com";
  const token = `fsgtm_${"a".repeat(64)}`;
  const polls = ["pending", "approved"];
  const requests: string[] = [];
  const lines: string[] = [];
  const opened: string[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    assert.equal(new URL(url).origin, "http://127.0.0.1:3000");
    requests.push(`${new URL(url).pathname} ${init?.body ?? ""}`);
    if (url.endsWith("/api/cli/auth/start")) {
      return Response.json({ deviceCode: "d".repeat(64), userCode: "ABCD-EFGH", verificationUrl: "http://127.0.0.1:3000/dashboard/cli-auth?code=ABCD-EFGH", expiresInSeconds: 900, intervalSeconds: 3 });
    }
    const status = polls.shift();
    return Response.json(status === "approved" ? { status, cliToken: token } : { status });
  }) as typeof fetch;
  try {
    await pairDevice("https://crm.example.com", { name: "Nightly  sync", fetchImpl, open: (url) => opened.push(url), wait: async () => {}, log: (line) => lines.push(line) });
    assert.deepEqual(JSON.parse(readFileSync(join(home, "credentials.json"), "utf8")), { "https://crm.example.com": { cliToken: token } });
    const output: string[] = [];
    const log = console.log;
    console.log = (line: string) => output.push(line);
    try {
      await main(["mcp-config"]);
      assert.ok(!output.join("\n").includes(token));
      assert.ok(output.join("\n").includes(join(home, "credentials.json")));
      assert.doesNotMatch(output.join("\n"), /--header/);
      output.length = 0;
      await main(["mcp-config", "--url", "https://crm.example.com", "--show-token"]);
      const config = output.join("\n");
      const jsonText = config.slice(config.indexOf("{"), config.lastIndexOf("}") + 1);
      const json = JSON.parse(jsonText);
      assert.deepEqual(json.mcpServers.canon, { url: "https://crm.example.com/mcp", headers: { Authorization: `Bearer ${token}` } });
      assert.ok(!config.replace(jsonText, "").includes(token), "the token belongs only in private client JSON");
      assert.doesNotMatch(config, /--header/);
      assert.match(config, /bearer_token_env_var = "CANON_TOKEN"/);
      output.length = 0;
      await assert.rejects(main(["mcp-config", "--show-token", "false"]));
      assert.equal(output.length, 0);
    } finally { console.log = log; }
    assert.deepEqual(opened, ["https://crm.example.com/dashboard/cli-auth?code=ABCD-EFGH"]);
    assert.equal(requests.filter((r) => r.startsWith("/api/cli/auth/poll")).length, 2, "it polls until the pairing is approved");
    assert.match(requests[0]!, /"requesterLabel":"Nightly sync, canon CLI on /);
    assert.ok(lines.join("\n").includes("ABCD-EFGH") && !lines.join("\n").includes(token), "it shows the code to approve, never the token");
    polls.push("approved");
    writeFileSync(join(home, "credentials.json"), JSON.stringify({ "https://crm.example.com": { cliToken: "working" } }));
    await assert.rejects(pairDevice("https://crm.example.com", { check: async () => { throw new Error("refused"); }, fetchImpl, open: () => {}, wait: async () => {}, log: () => {} }), /refused/);
    assert.deepEqual(JSON.parse(readFileSync(join(home, "credentials.json"), "utf8")), { "https://crm.example.com": { cliToken: "working" } }, "a token that fails its check never replaces a sign-in that works");
  } finally {
    process.env = saved;
    rmSync(home, { recursive: true, force: true });
  }
});

test("CLI discovery and MCP requests use the internal address while configuration and credential lookup use the public address", async () => {
  const home = mkdtempSync(join(tmpdir(), "canon-cli-routing-"));
  const requests: string[] = [];
  const toolCalls: unknown[] = [];
  const answers: object[] = [];
  const server = createServer(async (req, res) => {
    requests.push(req.url!);
    if (req.url === "/.well-known/oauth-protected-resource/mcp") { res.writeHead(200).end("{}"); return; }
    if (req.url !== "/mcp") { res.writeHead(404).end(); return; }
    assert.equal(req.headers.authorization, "Bearer routing-test-token");
    if (req.method !== "POST") { res.writeHead(405).end(); return; }
    let body = "";
    for await (const chunk of req) body += chunk;
    const message = JSON.parse(body);
    if (message.method === "tools/call") toolCalls.push(message.params);
    if (message.id === undefined) { res.writeHead(202).end(); return; }
    const result = message.method === "initialize"
      ? { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "routing-test", version: "1" } }
      : message.method === "tools/list" ? { tools: [{ name: "canon_probe", description: "Probe.\n- run [write]: {}\n- stop [write]: {}", inputSchema: { type: "object" } }] }
      : answers.shift() ?? { content: [{ type: "text", text: "member confirmed" }] };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  const saved = { ...process.env };
  const log = console.log;
  const output: string[] = [];
  console.log = (line: string) => output.push(line);
  try {
    process.env.CANON_HOME = home;
    process.env.CANON_INTERNAL_URL = `http://127.0.0.1:${address.port}`;
    process.env.SITE_URL = "https://public.example";
    delete process.env.CANON_URL;
    delete process.env.CANON_TOKEN;
    const credentials = join(home, "credentials.json");
    // The server accepts only the OAuth token: a browser sign-in is checked with it, then replaces an older paired token.
    writeFileSync(credentials, JSON.stringify({ "https://public.example": { cliToken: "revoked", tokens: { access_token: "routing-test-token", token_type: "Bearer" } } }));
    await main(["login", "--browser"]);
    await main(["whoami"]);
    assert.equal(JSON.parse(readFileSync(credentials, "utf8"))["https://public.example"].cliToken, undefined);
    writeFileSync(credentials, JSON.stringify({ "https://public.example": { cliToken: "routing-test-token" } }));
    await main(["whoami"]);
    const cases = [
      ["records", "create", "canon_records", { object: "custom_kit", rows: [{ "custom.name": "Kit" }] }],
      ["records", "archive", "canon_records", { object: "lead", streamIds: ["s1"] }],
      ["integrations", "stop_sync", "canon_integrations", { provider: "hubspot", expectedRunIds: ["run"] }],
      ["tam", "list_suggestions", "canon_tam", {}],
      ["tam", "accept_suggestion", "canon_tam", { runId: "run", index: 0 }],
      ["audiences", "export_view_csv", "canon_audiences", { filter: [] }],
      ["csv-upload", "generate_url", "canon_csv_upload", {}],
      ["csv-upload", "claim", "canon_csv_upload", { storageId: "file", sha256: "hash" }],
    ] as const;
    for (const [command, action, name, args] of cases) {
      await main([command, action, "--args", JSON.stringify(args)]);
      assert.deepEqual(toolCalls.at(-1), { name, arguments: { action, args } });
    }
    // A script reads the exit code: a refused write and one waiting for approval are never a success.
    const answer = (value: object, isError = false) => ({ content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value, ...(isError ? { isError } : {}) });
    const quiet = console.error;
    console.error = () => {};
    const exitOf = async (args: string[], ...replies: object[]) => {
      answers.push(...replies);
      process.exitCode = 0;
      await main(args);
      const code = process.exitCode;
      process.exitCode = 0;
      return code;
    };
    try {
      assert.equal(await exitOf(["call", "canon_probe"], answer({ status: "applied" })), EXIT.ok);
      assert.equal(await exitOf(["call", "canon_probe"], answer({ status: "conflict", version: 3 }, true)), EXIT.failed);
      assert.equal(await exitOf(["call", "canon_probe"], answer({ status: "pending", pendingActionId: "p1" })), EXIT.held);
      assert.equal(await exitOf(["approvals", "confirm", "p1", "--wait", "0.05"], answer({ status: "pending", mode: "browser" }), answer({ status: "approved", mode: "browser" }), answer({ status: "applied" })), EXIT.ok);
      for (const args of [["whoami", "--url"], ["approvals", "confirm", "p1", "--wait", "-1"], ["whoami", "--jsn"], ["logout", "--help=true"], ["whoami", "--url", "-h"], ["mcp-config", "--show-token", "-x"], ["logout", "--dry-run"], ["--dry-run", "logout"], ["approvals", "confirm", "p1", "--dry-run"], ["call", "canon_probe", "--dry-run"], ["workspace", "export", "--dry-run"], ["logout", "--", "--dry-run"], ["workspace", "import", "a.tar", "--", "--dry-run"], ["logout", "--url", "https://a.example", "--url", "https://b.example"], ["login", "--device", "--browser"], ["constructor"], ["--dry-run"], ["describe", "probe", "typo", "--json"], ["call", "canon_probe", "--url", "https://a.example", "--url", "https://b.example", "--help"]]) await assert.rejects(main(args), (error: { exit?: number }) => error.exit === EXIT.usage);
      answers.push(answer({ status: "denied", mode: "browser" }));
      await assert.rejects(main(["approvals", "confirm", "p1"]), (error: { exit?: number }) => error.exit === EXIT.failed);
      const before = toolCalls.length;
      assert.equal(await exitOf(["call", "canon_probe", "--help"]), EXIT.ok);
      assert.equal(await exitOf(["whoami", "-h"]), EXIT.ok);
      assert.equal(await exitOf(["mcp-config", "--show-token", "-h"]), EXIT.ok);
      assert.equal(await exitOf(["whoami", "--version"]), EXIT.ok);
      assert.equal(await exitOf(["-h"]), EXIT.ok);
      assert.equal(await exitOf(["logout", "--url", "https://a.example", "--url", "https://b.example", "--help"]), EXIT.ok);
      assert.equal(await exitOf(["describe", "probe", "stop"]), EXIT.ok);
      assert.equal(toolCalls.length, before, "help and the version never run the command");
      assert.ok(output.at(-1)!.includes("- stop [write]") && !output.at(-1)!.includes("- run [write]"));
    } finally { console.error = quiet; }
    await main(["mcp-config", "--show-token"]);
    assert.ok(requests.includes("/.well-known/oauth-protected-resource/mcp"));
    assert.ok(requests.filter((path) => path === "/mcp").length >= 4);
    assert.ok(output.join("\n").includes("https://public.example/mcp"));
    assert.ok(!output.join("\n").includes(process.env.CANON_INTERNAL_URL));
    output.length = 0;
    process.env.CANON_TOKEN = "routing-test-token";
    process.env.CANON_URL = "https://env.example";
    await main(["mcp-config"]);
    assert.ok(output.join("\n").includes("https://env.example/mcp"));
    output.length = 0;
    await main(["mcp-config", "--url", "https://flag.example/"]);
    assert.ok(output.join("\n").includes("https://flag.example/mcp"));
    output.length = 0;
    const errors: string[] = [], error = console.error;
    console.error = (text: string) => { errors.push(text); };
    try {
      await main(["mcp-config", "--json"]);
      await main(["logout", "--json"]);
    } finally { console.error = error; }
    assert.deepEqual(output.map((text) => JSON.parse(text)), [
      { mcpServers: { canon: { url: "https://env.example/mcp", headers: { Authorization: "Bearer <token>" } } } },
      { url: "https://env.example", signedIn: true, tokenStillWorks: true },
    ]);
    // What a person must know is not lost to --json: it goes to stderr, and logout does not claim CANON_TOKEN is gone.
    assert.match(errors.join("\n"), /Token hidden[\s\S]*CANON_TOKEN is still set/);
    delete process.env.CANON_INTERNAL_URL;
    assert.equal(requestBase("https://public.example"), "https://public.example");
  } finally {
    console.log = log;
    process.env = saved;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    rmSync(home, { recursive: true, force: true });
  }
});

test("canon_get_record accepts id as the streamId alias and preserves existing argument precedence", async () => {
  const tool = canonTools.find((tool) => tool.name === "canon_get_record")!;
  const ids: string[] = [];
  const client = { action: async (_fn: unknown, args: { id: string }) => { ids.push(args.id); return args; } };
  assert.ok(tool.inputSchema.id);
  for (const args of [{ id: "register" }, { streamId: "stream" }, { id: "alias", streamId: "preferred" }]) {
    await tool.run(client as never, args);
  }
  assert.deepEqual(ids, ["register", "stream", "preferred"]);
});

test("the CLI a site serves is one file that runs with Node alone, from a link and a folder with a space in its name", async () => {
  const dir = mkdtempSync(join(tmpdir(), "canon cli "));
  try {
    writeFileSync(join(dir, "canon.mjs"), await bundleCli());
    symlinkSync(join(dir, "canon.mjs"), join(dir, "canon-link.mjs"));
    const env = { PATH: process.env.PATH, HOME: dir, NODE_ENV: "test" as const };
    for (const file of ["canon.mjs", "canon-link.mjs"]) {
      assert.match(JSON.parse(execFileSync(process.execPath, [file, "version", "--json"], { cwd: dir, env, encoding: "utf8" })).version, /^\d/);
    }
    // The MCP client and its dependencies load too: with nothing listening, connecting answers "unreachable".
    assert.throws(
      () => execFileSync(process.execPath, ["canon.mjs", "whoami", "--url", "http://127.0.0.1:9"], { cwd: dir, env: { ...env, CANON_TOKEN: "none" }, stdio: "pipe" }),
      (error: { status?: number }) => error.status === EXIT.unreachable,
    );
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
