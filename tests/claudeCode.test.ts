import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { access } from "node:fs/promises";
import { PassThrough } from "node:stream";
import test from "node:test";
import type { Id } from "../convex/_generated/dataModel";
import type { ActionCtx } from "../convex/_generated/server";
import type { resolveClaudeLlm as ResolveClaudeLlm } from "../convex/lib/llmResolver.ts";
import { createClaudeCodeRunner } from "../services/record-service/src/claudeCode.ts";
import { loadConvex, memoryDb } from "./convexHandlers.ts";

const token = "sk-ant-oat01-" + "aB_23-".repeat(12);
const userId = "a".repeat(32) as Id<"users">;
const otherId = "b".repeat(32) as Id<"users">;

test("only the signed-in token owner can resolve a saved Claude credential after a click", async () => {
  const fakeEnv = {
    TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 2).toString("base64"),
    RECORD_SERVICE_URL: "https://records.example.test",
    RECORD_SERVICE_TOKEN: "test-service-secret",
    CANON_SERVICE_JWT_ISSUER: "https://cli.example.test",
  };
  const modules = loadConvex(["claudeAuth.ts", "lib/llmResolver.ts"], {
    "lib.ts": (real) => ({
      ...real,
      getCurrentUser: (ctx: { member: unknown }) => ctx.member,
      requireUser: (ctx: { member: unknown }) => {
        if (!ctx.member) throw new Error("Not authenticated");
        return ctx.member;
      },
    }),
  }, { process: { env: fakeEnv } });
  const auth = modules["claudeAuth.ts"];
  const resolve = modules["lib/llmResolver.ts"].resolveClaudeLlm as unknown as typeof ResolveClaudeLlm;
  const db = memoryDb({});
  const context = (owner: Id<"users"> | null, issuer?: string) => ({
    db,
    member: owner ? { _id: owner } : null,
    auth: { getUserIdentity: async () => issuer ? { issuer } : null },
    runQuery: async (_ref: unknown, args: unknown) => auth.getOwnConnection.handler(context(owner, issuer), args),
  });
  const click = { trigger: "user-click" as const, actingUserId: userId };
  const human = context(userId, "https://clerk.example.test");
  const owner = human as unknown as ActionCtx;

  for (const invalid of ["sk-ant-api03-" + "A".repeat(72), "sk-ant-oat01-short", token + " junk"]) {
    await assert.rejects(auth.save.handler(human, { token: invalid }), /claude setup-token/);
  }
  await assert.rejects(auth.save.handler(context(null), { token }), /Not authenticated/);
  assert.equal(db.rows("claudeAuth").length, 0);
  await auth.save.handler(human, { token: ` ${token}\n` });
  const status = await auth.status.handler(human, {});
  assert.equal(status.last4, token.slice(-4));
  assert.equal("token" in status, false);
  assert.notEqual(db.rows("claudeAuth")[0]?.token, token);

  assert.equal((await resolve(owner, userId, click))?.apiKey, token);
  assert.equal(await resolve(owner, userId), null);
  assert.equal(await resolve(owner, otherId, click), null);
  assert.equal(await resolve(context(otherId, "https://clerk.example.test") as unknown as ActionCtx, userId, click), null);
  assert.equal(await resolve(context(userId) as unknown as ActionCtx, userId, click), null);
  const machine = context(userId, fakeEnv.CANON_SERVICE_JWT_ISSUER);
  assert.equal(await resolve(machine as unknown as ActionCtx, userId, click), null);
  await assert.rejects(auth.save.handler(machine, { token }), /signed-in browser session/);
  await auth.disconnect.handler(human, {});
  assert.equal(await resolve(owner, userId, click), null);
});

test("the runner isolates the CLI process and suppresses credentials even when it echoes them", async () => {
  const body = { userId, token, prompt: "test CRM prompt", model: "sonnet" };
  let home = "";
  let cliResult: (text: string, code: number) => void = () => {};
  const ready = new EventEmitter();
  const start: NonNullable<Parameters<typeof createClaudeCodeRunner>[0]> = (_bin, argv, options) => {
    assert.equal(argv.some((arg) => arg.includes(token) || arg.includes(body.prompt)), false);
    assert.deepEqual(Object.keys(options.env).sort(), [
      "CLAUDE_CODE_OAUTH_TOKEN", "DISABLE_AUTOUPDATER", "DISABLE_TELEMETRY", "HOME", "PATH",
    ]);
    assert.equal(options.env.CLAUDE_CODE_OAUTH_TOKEN, token);
    assert.equal(options.stdio[2], "ignore");
    assert.equal(options.cwd, options.env.HOME);
    home = options.cwd;
    const child = Object.assign(new ChildProcess(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: null });
    child.stdin.once("data", (input: Buffer) => assert.equal(input.toString(), body.prompt));
    cliResult = (text, code) => {
      child.stdout.write(text);
      child.emit("close", code);
    };
    ready.emit("spawn");
    return child;
  };
  const run = createClaudeCodeRunner(start);
  const signal = new AbortController().signal;

  for (const [text, code, error] of [
    ["answer", 0, false],
    [token, 0, true],
    [token, 1, true],
  ] as const) {
    const spawned = once(ready, "spawn");
    const result = run(body, signal);
    await spawned;
    await assert.rejects(run(body, signal), { status: 429 });
    cliResult(JSON.stringify({
      type: "result", subtype: "success", is_error: false, result: text,
      usage: { input_tokens: 7, output_tokens: 2, secret: token },
      session_id: token,
    }), code);
    if (error) {
      await assert.rejects(result, (cause: Error & { status: number }) =>
        cause.status === 502 && !cause.message.includes(token));
    } else {
      assert.deepEqual(await result, { text: "answer", usage: { input_tokens: 7, output_tokens: 2 } });
    }
    await assert.rejects(access(home), { code: "ENOENT" });
  }
});
