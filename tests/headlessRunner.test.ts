import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { parseEnv } from "node:util";
import { runExclusive, startChild } from "../e2e/headless/lifecycle.ts";
import { localCliEnv, withTwinSettings, type Cli } from "../e2e/headless/settings.ts";

const initial = {
  CANONCRM_LOCAL_STACK: "true", FSGTM_ENABLE_DEMO_DATA: "true",
  CANON_SERVICE_JWT_ISSUER: "http://localhost:4111/service",
  CANON_TWINS_URL: "http://127.0.0.1:4811", APP_URL: "fixture==", SLACK_WAITLIST_TOKEN: "", HUBSPOT_CLIENT_SECRET: "fixture-b",
};
const overrides = {
  CANON_TWINS_URL: initial.CANON_TWINS_URL, APP_URL: "http://localhost:4111", SLACK_WAITLIST_TOKEN: "dummy",
  HUBSPOT_CLIENT_SECRET: "dummy-b", CANON_TWINS_MODE: "e2e", TREG_TOKEN: "test",
};
const success = { status: 0, stdout: "", stderr: "" };
const failure = { status: 1, stdout: "private-fixture", stderr: "private-fixture" };

function fixture(t: TestContext) {
  const diagnostics = t.mock.method(console, "error", () => {});
  t.after(() => assert.doesNotMatch(
    JSON.stringify(diagnostics.mock.calls.map((call) => call.arguments)), /private-fixture|fixture==|fixture-b/,
  ));
  const state = mkdtempSync(join(tmpdir(), "headless-"));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const settings: Record<string, string> = { ...initial };
  const list = () => Object.entries(settings).map(([key, value]) => key + "=" + value + "\n").join("");
  const files: number[] = [];
  const execute: Cli = async (args) => {
    assert.doesNotMatch(args.join(" "), /fixture==|fixture-b|dummy-b/);
    if (args[1] === "list") return { ...success, stdout: list() };
    if (args[1] === "remove") delete settings[args[2]];
    else {
      files.push(statSync(args[3]).mode & 0o777);
      Object.assign(settings, parseEnv(readFileSync(args[3], "utf8")));
    }
    return success;
  };
  const run = (cli: Cli = execute, scenarios = async () => 0) =>
    runExclusive(state, (session) => withTwinSettings(session, "4111", overrides, cli, scenarios));
  return { state, settings, list, files, execute, run };
}

test("one owner swaps settings and restores empty, absent and padded base64 values", async (t) => {
  const f = fixture(t);
  let competing = -1;
  let during;
  const status = await f.run(f.execute, async () => {
    during = { ...f.settings };
    competing = await f.run();
    return 7;
  });
  assert.equal(status, 7);
  assert.equal(competing, 1);
  assert.deepEqual(during, { ...initial, ...overrides });
  assert.deepEqual(f.settings, initial);
  assert.deepEqual([...new Set(f.files)], [0o600]);
  assert.deepEqual(readdirSync(f.state), []);
});

test("a failed, ambiguous, foreign or unsafe snapshot never authorizes a write", async (t) => {
  const f = fixture(t);
  for (const result of [
    failure, success, { ...success, stdout: f.list(), stderr: "private-fixture" },
    ...[f.list().slice(0, -1), f.list() + "APP_URL=duplicate\n", f.list() + "CANON_AUTH=convex\n",
      f.list().replace("4111", "4222"), f.list() + "CANON_TWINS_MODE=e2e\n",
      f.list().replace("fixture==", " padded "),
      f.list().replace("fixture==", "'first\nOTHER=second'"),
      f.list() + "OTHER='first\nTREG_TOKEN=second'\n",
    ].map((stdout) => ({ ...success, stdout })),
  ]) {
    const status = await f.run((args) => args[1] === "list" ? Promise.resolve(result) : f.execute(args));
    assert.equal(status, 1);
  }
  const injected = { ...overrides, TREG_TOKEN: "private-fixture\nOTHER=value" };
  assert.equal(await runExclusive(f.state, (session) => withTwinSettings(
    session, "4111", injected, f.execute, async () => 0,
  )), 1);
  assert.deepEqual(f.settings, initial);
  assert.equal(f.files.length, 0);
  assert.deepEqual(readdirSync(f.state), []);
});

test("a failed apply still rolls back every changed key and suppresses CLI diagnostics", async (t) => {
  const f = fixture(t);
  let ran = false;
  const status = await f.run(async (args) => {
    if (args[1] === "set" && f.files.length === 0) {
      await f.execute(args);
      delete f.settings.TREG_TOKEN;
      return failure;
    }
    return f.execute(args);
  }, async () => { ran = true; return 0; });
  assert.equal(status, 1);
  assert.equal(ran, false);
  assert.deepEqual(f.settings, initial);
});

test("cleanup reports failed writes and removals, preserves outside edits and continues", async (t) => {
  const f = fixture(t);
  const status = await f.run(async (args) => {
    if (args[1] === "set" && f.files.length && readFileSync(args[3], "utf8").startsWith("APP_URL=")) throw Error("private-fixture");
    if (args[1] === "remove" && args[2] === "CANON_TWINS_MODE") return failure;
    return f.execute(args);
  }, async () => {
    f.settings.CANON_TWINS_URL = "changed-outside";
    f.settings.SLACK_WAITLIST_TOKEN = "new-owner";
    return 0;
  });
  assert.equal(status, 1);
  assert.deepEqual(f.settings, { ...initial, CANON_TWINS_URL: "changed-outside", SLACK_WAITLIST_TOKEN: "new-owner", APP_URL: overrides.APP_URL, CANON_TWINS_MODE: "e2e" });
  assert.equal(readdirSync(f.state).length, 1);
});

test("releasing an old run cannot remove another owner's lock", async (t) => {
  const f = fixture(t);
  const lock = join(f.state, "headless.lock");
  const status = await runExclusive(f.state, async () => {
    renameSync(lock, join(f.state, "retired"));
    mkdirSync(lock);
    return 0;
  });
  assert.equal(status, 1);
  assert.equal(existsSync(lock), true);
});

test("the first cancellation stops the owned child and a second signal cannot interrupt cleanup", async (t) => {
  const f = fixture(t);
  let closed = false;
  const status = await runExclusive(f.state, (session) => withTwinSettings(session, "4111", overrides, async (args) => {
    if (args[1] === "remove") process.emit("SIGTERM", "SIGTERM");
    return f.execute(args);
  }, async () => {
    const child = startChild(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], {
      cwd: f.state, env: { NODE_ENV: "test" }, signal: session.signal,
    });
    process.emit("SIGINT", "SIGINT");
    closed = (await child.done).status === null;
    return 0;
  }));
  assert.equal(status, 130);
  assert.equal(closed, true);
  assert.deepEqual(f.settings, initial);
  assert.deepEqual(readdirSync(f.state), []);
});

test("SIGTERM during a settings write lets it settle, skips scenarios and restores the originals", async (t) => {
  const f = fixture(t);
  let ran = false;
  const status = await f.run(async (args) => {
    if (args[1] === "set" && !f.files.length) process.emit("SIGTERM", "SIGTERM");
    return f.execute(args);
  }, async () => { ran = true; return 0; });
  assert.equal(status, 143);
  assert.equal(ran, false);
  assert.deepEqual(f.settings, initial);
  assert.deepEqual(readdirSync(f.state), []);
});

test("unreadable settings at cleanup leave concurrent edits untouched and block reuse", async (t) => {
  const f = fixture(t);
  let unreadable = false;
  const status = await f.run(async (args) => {
    if (unreadable && args[1] === "list") return failure;
    return f.execute(args);
  }, async () => {
    f.settings.APP_URL = "another-owner";
    unreadable = true;
    return 0;
  });
  assert.equal(status, 1);
  assert.equal(f.settings.APP_URL, "another-owner");
  assert.equal(readdirSync(f.state).length, 1);
});

test("a write with uncertain settlement blocks the next run even if the final list looks clean", async (t) => {
  for (const exit of [null, 1]) {
    const f = fixture(t);
    const status = await f.run(async (args) => args[1] === "set" ? { ...failure, status: exit } : f.execute(args));
    assert.equal(status, 1);
    assert.deepEqual(f.settings, initial);
    f.settings.APP_URL = overrides.APP_URL;
    assert.equal(await f.run(), 1);
    assert.equal(f.files.length, 0);
  }
});

test("the CLI accepts only the generated worktree target and excludes inherited selectors", (t) => {
  const { state } = fixture(t);
  const home = join(state, "sandbox");
  const anonymousState = join(home, ".convex/anonymous-convex-backend-state");
  mkdirSync(anonymousState, { recursive: true });
  writeFileSync(join(anonymousState, "config.json"), "{}");
  const file = join(state, ".env.local");
  const generated = [
    "# canoncrm-devstack: sandbox-only .env.local",
    "NEXT_PUBLIC_SITE_URL=http://localhost:4111", "NEXT_PUBLIC_CONVEX_SITE_URL=http://127.0.0.1:4334",
    "CONVEX_DEPLOYMENT=anonymous:anonymous-agent", "NEXT_PUBLIC_CONVEX_URL=http://127.0.0.1:4333", "",
  ].join("\n");
  const check = () => localCliEnv(state, home, "4333", {
    NODE_ENV: "test", HOME: state, CONVEX_DEPLOY_KEY: "inert", CONVEX_DEPLOYMENT: "inert",
  });
  writeFileSync(file, generated);
  assert.deepEqual(check(), { NODE_ENV: "test", HOME: home, CONVEX_AGENT_MODE: "anonymous" });
  for (const text of [
    generated.replace("4333", "4444"), generated.replace("anonymous:", "dev:"),
    generated + "CONVEX_DEPLOY_KEY=inert\n", generated + "# comment\rCONVEX_DEPLOY_KEY=inert\n",
  ]) {
    writeFileSync(file, text);
    assert.throws(check);
  }
  writeFileSync(file, generated);
  writeFileSync(join(state, ".env"), "CONVEX_SELF_HOSTED_URL=inert\n");
  assert.throws(check);
  rmSync(join(state, ".env"));
  mkdirSync(join(anonymousState, "anonymous-agent"));
  assert.throws(check);
});
