import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  chownRecursive,
  convexCliEnv,
  convexFunctionEnvChanges,
  finalizeStartup,
  nextEnv,
  openFormsBehindOwnCaddy,
  pushAlone,
  recordServiceEnv,
  resolveInternalUrl,
  workerdEnv,
} from "../scripts/selfhost/entrypoint.mjs";
import { startAuthDiscovery } from "../scripts/selfhost/convexAuth.mjs";
import { checkHealth } from "../scripts/selfhost/health.mjs";
import { backendEnv } from "../scripts/selfhost/platform.mjs";
import { requiresClerkPublishableKey } from "../scripts/start-standalone.mjs";

const FULL_ENV: Record<string, string> = {
  PATH: "/usr/bin:/bin",
  HOME: "/home/canon",
  NODE_ENV: "production",
  SITE_URL: "https://crm.example.com",
  APP_URL: "https://crm.example.com",
  NEXT_PUBLIC_SITE_URL: "https://crm.example.com",
  NEXT_PUBLIC_CONVEX_URL: "http://127.0.0.1:3210",
  CONVEX_CLOUD_ORIGIN: "https://crm.example.com/convex",
  CONVEX_SITE_ORIGIN: "https://crm.example.com/convex-site",
  CANON_AUTH: "local",
  JWT_PRIVATE_KEY: "convex-auth-key",
  JWKS: "convex-auth-jwks",
  CANON_SETUP_CODE: "ABCDE-FGHIJ-KLMNO",
  CANON_SERVICE_JWT_PRIVATE_KEY: `-----BEGIN ${"PRIVATE"} KEY-----\nsecret\n-----END ${"PRIVATE"} KEY-----`,
  CANON_SERVICE_JWT_ISSUER: "https://crm.example.com/service",
  CANON_SERVICE_JWT_KID: "canon-selfhost-1",
  CONVEX_SELF_HOSTED_URL: "http://127.0.0.1:3210",
  CONVEX_SELF_HOSTED_ADMIN_KEY: "admin-key-secret",
  INSTANCE_NAME: "canoncrm-selfhost",
  INSTANCE_SECRET: "instance-secret",
  TOKEN_ENCRYPTION_KEY: "token-encryption-key-secret",
  RECORD_SERVICE_TOKEN: "record-service-token-secret",
  RECIPE_RUNTIME_SECRET: "recipe-runtime-secret",
  CLERK_SECRET_KEY: "sk_test_clerk",
  BACKUP_S3_BUCKET: "canon-backups",
  BACKUP_S3_ENDPOINT: "https://r2.example.com",
  BACKUP_S3_ACCESS_KEY_ID: "r2-key",
  BACKUP_S3_SECRET_ACCESS_KEY: "r2-secret",
  DATA_DIR: "/data/convex",
  CREDENTIALS_DIR: "/data/credentials",
  OPENAI_API_KEY: "sk-openai-secret",
  FSGTM_SMOKE_BYPASS_TOKEN: "test-smoke",
  FSGTM_UI_SMOKE_BYPASS_TOKEN: "test-ui-smoke",
  NEXT_PUBLIC_FSGTM_UI_SMOKE_BYPASS: "true",
  NEXT_PUBLIC_AGENT_GATE: "true",
  NEXT_PUBLIC_SF_SYNC_FAKE: "true",
  RELEASE_GIT_SHA: "abcdef1234567890",
  APP_ENVIRONMENT: "selfhost",
};

test("per-process env allowlists isolate secrets across record-service, Next, workerd, Convex, and Convex CLI", () => {
  const records = recordServiceEnv(FULL_ENV);
  assert.equal(records.RECORD_SERVICE_TOKEN, FULL_ENV.RECORD_SERVICE_TOKEN);
  assert.equal(records.BACKUP_S3_BUCKET, "canon-backups");
  assert.equal(records.DATA_DIR, "/data/records");
  assert.equal(records.PORT, "8787");
  assert.equal(records.HOST, "127.0.0.1");
  assert.equal(records.GIT_SHA, FULL_ENV.RELEASE_GIT_SHA);
  assert.equal(records.APP_ENVIRONMENT, "selfhost");
  for (const forbidden of [
    "CONVEX_SELF_HOSTED_ADMIN_KEY",
    "INSTANCE_SECRET",
    "TOKEN_ENCRYPTION_KEY",
    "CANON_SERVICE_JWT_PRIVATE_KEY",
    "RECIPE_RUNTIME_SECRET",
    "CANON_SETUP_CODE",
    "CLERK_SECRET_KEY",
    "OPENAI_API_KEY",
  ]) {
    assert.equal(forbidden in records, false, `record-service must not receive ${forbidden}`);
  }

  const next = nextEnv(FULL_ENV, { port: "10000", setupCode: "SETUP-CODE1-TEST2" });
  assert.equal(next.PORT, "10000");
  assert.equal(next.CANON_INTERNAL_URL, "http://127.0.0.1:10000");
  assert.equal(next.CANON_SETUP_CODE, "SETUP-CODE1-TEST2");
  assert.equal(next.CANON_SERVICE_JWT_PRIVATE_KEY, FULL_ENV.CANON_SERVICE_JWT_PRIVATE_KEY);
  for (const forbidden of [
    "CONVEX_SELF_HOSTED_ADMIN_KEY",
    "INSTANCE_SECRET",
    "TOKEN_ENCRYPTION_KEY",
    "RECORD_SERVICE_TOKEN",
    "RECIPE_RUNTIME_SECRET",
    "BACKUP_S3_SECRET_ACCESS_KEY",
    "OPENAI_API_KEY",
    "FSGTM_SMOKE_BYPASS_TOKEN",
    "FSGTM_UI_SMOKE_BYPASS_TOKEN",
    "NEXT_PUBLIC_FSGTM_UI_SMOKE_BYPASS",
    "NEXT_PUBLIC_AGENT_GATE",
    "NEXT_PUBLIC_SF_SYNC_FAKE",
  ]) {
    assert.equal(forbidden in next, false, `Next must not receive ${forbidden}`);
  }

  assert.equal(resolveInternalUrl({}, "8080"), "http://127.0.0.1:8080");
  assert.equal(resolveInternalUrl({ CANON_INTERNAL_URL: "http://127.0.0.1:3000" }, "10000"), "http://127.0.0.1:10000");
  assert.equal(resolveInternalUrl({ CANON_INTERNAL_URL: "http://127.0.0.1:9999" }, "10000"), "http://127.0.0.1:9999");

  const workerd = workerdEnv(FULL_ENV);
  assert.deepEqual(Object.keys(workerd).sort(), ["PATH", "RECIPE_RUNTIME_SECRET"]);

  const convex = backendEnv(FULL_ENV, { backend: "http://127.0.0.1:3210", backendSite: "http://127.0.0.1:3211" });
  assert.equal(convex.INSTANCE_SECRET, FULL_ENV.INSTANCE_SECRET);
  assert.equal(convex.CANON_INTERNAL_CONVEX_URL, "http://127.0.0.1:3210");
  for (const forbidden of [
    "CONVEX_SELF_HOSTED_ADMIN_KEY",
    "TOKEN_ENCRYPTION_KEY",
    "CANON_SERVICE_JWT_PRIVATE_KEY",
    "RECORD_SERVICE_TOKEN",
    "RECIPE_RUNTIME_SECRET",
    "CANON_SETUP_CODE",
    "CLERK_SECRET_KEY",
    "OPENAI_API_KEY",
  ]) {
    assert.equal(forbidden in convex, false, `Convex backend process must not receive ${forbidden}`);
  }

  const cli = convexCliEnv(FULL_ENV);
  for (const child of [records, next, workerd, convex, cli]) {
    assert.equal("JWT_PRIVATE_KEY" in child || "JWKS" in child, false);
  }
  assert.equal(cli.CONVEX_SELF_HOSTED_URL, "http://127.0.0.1:3210");
  assert.equal(cli.CONVEX_SELF_HOSTED_ADMIN_KEY, FULL_ENV.CONVEX_SELF_HOSTED_ADMIN_KEY);
  for (const forbidden of [
    "INSTANCE_SECRET",
    "TOKEN_ENCRYPTION_KEY",
    "CANON_SERVICE_JWT_PRIVATE_KEY",
    "RECORD_SERVICE_TOKEN",
    "RECIPE_RUNTIME_SECRET",
  ]) {
    assert.equal(forbidden in cli, false, `Convex CLI must not receive ${forbidden}`);
  }

  const entrypointSource = readFileSync("scripts/selfhost/entrypoint.mjs", "utf8");
  assert.doesNotMatch(entrypointSource, /--env-file/, "Convex CLI receives credentials via env, not a temp file");
  const dockerfile = readFileSync("Dockerfile.selfhost", "utf8");
  assert.match(dockerfile, /^EXPOSE 3000$/m, "only the public app port is exposed");
  assert.match(dockerfile, /CANON_INTERNAL_URL=http:\/\/127\.0\.0\.1:3000/, "docker exec inherits a loopback CLI default");
});

test("website forms open by themselves only behind Canon's own Caddy, and never on a header the operator named", () => {
  const open = (env: Record<string, string>) => { openFormsBehindOwnCaddy(env); return [env.INBOUND_FORMS, env.CANON_CLIENT_IP_HEADER]; };
  assert.deepEqual(open({ CANON_OWN_CADDY: "yes" }), ["on", "x-forwarded-for"]);
  assert.deepEqual(open({}), [undefined, undefined]);
  assert.deepEqual(open({ CANON_OWN_CADDY: "yes", INBOUND_FORMS: "off" }), ["off", undefined]);
  assert.deepEqual(open({ CANON_OWN_CADDY: "yes", CANON_CLIENT_IP_HEADER: "cf-connecting-ip" }), [undefined, "cf-connecting-ip"]);
});

test("finalizeStartup runs migrations before writing the ready marker and fails startup if a migration throws", async () => {
  const dir = mkdtempSync(join(tmpdir(), "selfhost-entrypoint-epoch-"));
  try {
    const readyFile = join(dir, "ready");
    const contract = { epoch: 2, minEpoch: 1, migrations: [{ epoch: 2, run: "migrations:two" }] };
    writeFileSync(join(dir, "data-epoch"), "1\n");

    const order: string[] = [];
    await assert.rejects(
      finalizeStartup({
        dataDir: dir,
        contract,
        fromEpoch: 1,
        readyFile,
        runMigration: async (m: { run: string }) => {
          order.push(`migrate:${m.run}`);
          throw new Error("boom");
        },
        markReady: async () => {
          order.push("ready");
          writeFileSync(readyFile, "ready\n");
        },
      }),
      /Migration migrations:two failed/,
    );
    assert.deepEqual(order, ["migrate:migrations:two"]);
    assert.equal(existsSync(readyFile), false, "failed migration must not mark container ready");
    assert.equal(readFileSync(join(dir, "data-epoch"), "utf8"), "1\n");

    order.length = 0;
    const result = await finalizeStartup({
      dataDir: dir,
      contract,
      fromEpoch: 1,
      readyFile,
      runMigration: async (m: { run: string }) => {
        order.push(`migrate:${m.run}`);
        assert.equal(existsSync(readyFile), false, "ready marker must not exist while migration runs");
      },
      markReady: async () => {
        order.push("ready");
        writeFileSync(readyFile, "ready\n");
      },
    });
    assert.deepEqual(result, { epoch: 2 });
    assert.deepEqual(order, ["migrate:migrations:two", "ready"]);
    assert.equal(existsSync(readyFile), true);
    assert.equal(readFileSync(join(dir, "data-epoch"), "utf8"), "2\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a push neither pauses nor stops a backend that is running something, and never leaves one paused", async () => {
  const run = async (quiet: boolean[], fails = "") => {
    const did: string[] = [];
    let clock = 0;
    const step = (name: string) => async () => { did.push(name); if (name === fails) throw new Error(name); };
    const pushed = pushAlone({
      quiet: async () => quiet.shift() ?? false, limit: 2, now: () => clock, wait: async () => { clock++; }, log: () => {},
      pause: step("pause"), push: step("push"), restart: step("restart"), resume: step("resume"),
    });
    await (fails ? assert.rejects(pushed, { message: fails }) : pushed);
    return did;
  };
  assert.deepEqual(await run([false, true, true]), ["pause", "push", "restart", "resume"]);
  assert.deepEqual(await run([true, false, false]), ["pause", "push", "resume"]);
  assert.deepEqual(await run([false, false, true]), ["push", "resume"]);
  assert.deepEqual(await run([true], "push"), ["pause", "push", "resume"]);
  assert.deepEqual(await run([true, true], "restart"), ["pause", "push", "restart", "resume"]);
});

test("chownRecursive traverses nested files and directories and uses lchown on symlinks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "selfhost-chown-"));
  try {
    const nested = join(dir, "convex");
    mkdirSync(nested, { recursive: true });
    const file = join(nested, "db.sqlite3");
    writeFileSync(file, "data");
    const link = join(dir, "link");
    symlinkSync(file, link);

    const chowned: string[] = [];
    const lchowned: string[] = [];
    const { lstat, readdir } = await import("node:fs/promises");
    await chownRecursive(dir, 1001, 1001, {
      lstat,
      readdir,
      chown: async (target: string, uid: number, gid: number) => {
        assert.equal(uid, 1001);
        assert.equal(gid, 1001);
        chowned.push(target);
      },
      lchown: async (target: string, uid: number, gid: number) => {
        assert.equal(uid, 1001);
        assert.equal(gid, 1001);
        lchowned.push(target);
      },
    });
    assert.deepEqual(lchowned, [link]);
    assert.ok(chowned.includes(dir) && chowned.includes(nested) && chowned.includes(file));
    assert.equal(chowned.includes(link), false, "symlinks must never be followed by chown");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("health check probes built-in workerd when RECIPE_RUNTIME_URL is unset and skips it when external", async () => {
  const probed: string[] = [];
  const fakeFetch = (async (url: string) => {
    probed.push(url);
    return new Response("ok", { status: 200 });
  }) as typeof fetch;

  let runtimeCalls = 0;
  await checkHealth({
    env: { PORT: "8080", RECIPE_RUNTIME_URL: "" },
    fetchImpl: fakeFetch,
    checkReady: async () => {},
    checkRuntime: async (url: string) => {
      runtimeCalls += 1;
      assert.equal(url, "http://127.0.0.1:8790");
      return true;
    },
  });
  assert.equal(runtimeCalls, 1);
  assert.ok(probed.includes("http://127.0.0.1:8080/api/public/version"));

  await assert.rejects(
    checkHealth({
      env: {},
      fetchImpl: fakeFetch,
      checkReady: async () => {},
      checkRuntime: async () => false,
    }),
    /8790/,
  );

  runtimeCalls = 0;
  await checkHealth({
    env: { RECIPE_RUNTIME_URL: "https://runtime.example.com" },
    fetchImpl: fakeFetch,
    checkReady: async () => {},
    checkRuntime: async () => {
      runtimeCalls += 1;
      return false;
    },
  });
  assert.equal(runtimeCalls, 0);
});

test("start-standalone exempts CANON_AUTH=convex and CANON_AUTH=local from requiring Clerk publishable key", () => {
  assert.equal(requiresClerkPublishableKey({ CANON_AUTH: "convex" }), false);
  assert.equal(requiresClerkPublishableKey({ CANON_AUTH: "local" }), false);
  assert.equal(requiresClerkPublishableKey({ CANON_AUTH: "clerk" }), true);
  assert.equal(requiresClerkPublishableKey({}), true);
  assert.equal(requiresClerkPublishableKey({ NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "pk_test_123" }), false);

  const dir = mkdtempSync(join(tmpdir(), "start-standalone-test-"));
  try {
    mkdirSync(join(dir, ".next/standalone"), { recursive: true });
    writeFileSync(join(dir, ".next/standalone/server.js"), 'console.log("standalone-started:" + process.env.CANON_AUTH);\n');
    const script = resolve("scripts/start-standalone.mjs");
    const convexRun = spawnSync(process.execPath, [script], {
      cwd: dir,
      encoding: "utf8",
      env: { PATH: process.env.PATH, NODE_ENV: "production", CANON_AUTH: "convex" },
    });
    assert.equal(convexRun.status, 0, convexRun.stderr);
    assert.match(convexRun.stdout, /standalone-started:convex/);

    const missingClerk = spawnSync(process.execPath, [script], {
      cwd: dir,
      encoding: "utf8",
      env: { PATH: process.env.PATH, NODE_ENV: "production" },
    });
    assert.notEqual(missingClerk.status, 0);
    assert.match(missingClerk.stderr, /NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const operator = {
  JWT_PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "pem" }).toString().trim(),
  JWKS: JSON.stringify({ keys: [{ ...publicKey.export({ format: "jwk" }), use: "sig", alg: "RS256" }] }),
};

async function boot(input: Record<string, string>, saved: Record<string, string> = {}) {
  const changes = await convexFunctionEnvChanges(new Set(["CANON_AUTH"]), {
    CANON_AUTH: "convex", SITE_URL: FULL_ENV.SITE_URL, ...input,
  }, FULL_ENV.CANON_SETUP_CODE, async (url, init) => {
    assert.equal(url, "http://127.0.0.1:3210/api/query");
    const { args: { name } } = JSON.parse(String(init?.body));
    assert.ok(name === "JWT_PRIVATE_KEY" || name === "JWKS");
    return Response.json({ status: "success", value: name in saved ? { name, value: saved[name] } : null });
  });
  return Object.fromEntries(changes.map(({ name, value }) => [name, value]));
}

test("Convex Auth can sign with the operator's keys even when no function source names them", async () => {
  const values = await boot({ ...operator, JWT_PRIVATE_KEY: operator.JWT_PRIVATE_KEY.replace(/\n/g, "\\n") });
  assert.ok(values.JWT_PRIVATE_KEY && values.JWKS, "missing Convex Auth signing pair");
  const [published] = JSON.parse(values.JWKS).keys;
  assert.deepEqual(Object.keys(published).sort(), ["alg", "e", "kty", "n", "use"]);
  assert.ok(createPublicKey({ key: published, format: "jwk" }).equals(publicKey));
  const message = Buffer.from("owner session");
  assert.ok(verify("sha256", message, publicKey, sign("sha256", message, values.JWT_PRIVATE_KEY)));
  const adopted = await boot({}, {
    JWT_PRIVATE_KEY: operator.JWT_PRIVATE_KEY.replace(/\n/g, " "),
    JWKS: JSON.stringify({ keys: [{ ...publicKey.export({ format: "jwk" }), use: "sig" }] }),
  });
  assert.ok(adopted.JWT_PRIVATE_KEY === values.JWT_PRIVATE_KEY && adopted.JWKS === values.JWKS);
});

test("a fresh backend keeps its own Convex Auth key across restarts", async () => {
  const env = { CANON_SERVICE_JWT_PRIVATE_KEY: operator.JWT_PRIVATE_KEY };
  const first = await boot(env);
  assert.ok(first.JWT_PRIVATE_KEY && first.JWKS);
  assert.ok(!createPublicKey(first.JWT_PRIVATE_KEY).equals(publicKey));
  const signature = sign("sha256", Buffer.from("owner"), first.JWT_PRIVATE_KEY);
  const next = await boot(env, { JWT_PRIVATE_KEY: first.JWT_PRIVATE_KEY, JWKS: first.JWKS });
  assert.ok(next.JWT_PRIVATE_KEY === first.JWT_PRIVATE_KEY && next.JWKS === first.JWKS);
  const key = createPublicKey({ key: JSON.parse(next.JWKS).keys[0], format: "jwk" });
  assert.ok(verify("sha256", Buffer.from("owner"), key, signature));
});

test("invalid or unreadable Convex Auth keys stop startup without exposing or replacing credentials", async () => {
  const wrong = generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey.export({ format: "jwk" });
  const invalid: Record<string, string>[] = [
    { JWT_PRIVATE_KEY: operator.JWT_PRIVATE_KEY },
    { JWKS: operator.JWKS },
    { ...operator, JWT_PRIVATE_KEY: "sensitive-input" },
    { ...operator, JWT_PRIVATE_KEY: operator.JWT_PRIVATE_KEY.replace("\n-----END", "AAAA\n-----END") },
    { ...operator, JWKS: "sensitive-input" },
    { ...operator, JWKS: JSON.stringify({ keys: [wrong] }) },
    { ...operator, JWKS: JSON.stringify({ keys: [privateKey.export({ format: "jwk" })] }) },
    { ...operator, JWKS: JSON.stringify({ keys: [{ ...publicKey.export({ format: "jwk" }), alg: "RS512" }] }) },
    { ...operator, CANON_SERVICE_JWT_PRIVATE_KEY: operator.JWT_PRIVATE_KEY },
  ];
  const safe = (error: unknown) => error instanceof Error &&
    /JWT_PRIVATE_KEY|JWKS/.test(error.message) && !/sensitive-input|BEGIN PRIVATE/.test(error.message);
  for (const input of invalid) await assert.rejects(boot(input, operator), safe);
  await assert.rejects(boot({}, { JWKS: operator.JWKS }), safe);
  for (const response of [new Response("sensitive-input", { status: 500 }), new Response("sensitive-input"), Response.json({})]) {
    await assert.rejects(convexFunctionEnvChanges(new Set(), { CANON_AUTH: "convex" }, "", async () => response.clone()), safe);
  }
});

test("only Convex Auth discovery can reach HTTP actions through a loopback port mapped by Docker", async (t) => {
  const upstream = createServer((req, res) => {
    res.end(JSON.stringify({ path: req.url, auth: req.headers.authorization, cookie: req.headers.cookie }));
  });
  await once(upstream.listen(0, "127.0.0.1"), "listening");
  t.after(() => { upstream.close(); });
  const backend = "http://127.0.0.1:" + (upstream.address() as AddressInfo).port;
  const probe = createServer();
  await once(probe.listen(0, "127.0.0.1"), "listening");
  const port = (probe.address() as AddressInfo).port;
  await once(probe.close(), "close");
  const issuer = "http://127.0.0.1:" + port + "/convex-site";
  const env = { CANON_AUTH: "convex", CONVEX_SITE_ORIGIN: issuer, PORT: "3000" };
  const listener = await startAuthDiscovery(env, backend);
  assert.ok(listener);
  t.after(() => { listener.close(); });
  assert.equal((listener.address() as AddressInfo).address, "127.0.0.1");
  await assert.rejects(startAuthDiscovery(env, backend), /EADDRINUSE/);
  for (const path of ["/.well-known/openid-configuration", "/.well-known/jwks.json"]) {
    const response = await fetch(issuer + path, { headers: { authorization: "secret", cookie: "session=private" } });
    assert.deepEqual(await response.json(), { path });
  }
  assert.equal((await fetch(issuer + "/api/auth/signin")).status, 404);
  assert.equal((await fetch(issuer + "/.well-known/jwks.json?other")).status, 404);
  assert.equal((await fetch(issuer + "/.well-known/jwks.json", { method: "POST" })).status, 404);
  for (const other of [
    { CANON_AUTH: "local" }, { CANON_AUTH: "clerk" }, { PORT: String(port) },
    { CONVEX_SITE_ORIGIN: backend }, { CONVEX_SITE_ORIGIN: "https://crm.example.com/convex-site" },
  ]) {
    assert.equal(await startAuthDiscovery({ ...env, ...other }, backend), undefined);
  }
  await assert.rejects(startAuthDiscovery({ ...env, CONVEX_SITE_ORIGIN: "http://localhost:3211/convex-site" }, backend), /SITE_URL/);
});

test("function env sends setup code only to Convex Auth and clears stale values in local mode", async () => {
  for (const mode of ["local", "convex", "clerk"]) for (const code of [FULL_ENV.CANON_SETUP_CODE, "GENER-ATED2-CODE3"]) {
    const env = { ...operator, CANON_AUTH: mode, CANON_SETUP_CODE: FULL_ENV.CANON_SETUP_CODE };
    const changes = await convexFunctionEnvChanges(new Set(["CANON_AUTH", "CANON_SETUP_CODE", "JWT_PRIVATE_KEY", "JWKS"]), env, code);
    assert.equal(changes.filter(({ name }) => name === "JWT_PRIVATE_KEY" || name === "JWKS").length, mode === "convex" ? 2 : 0);
    assert.deepEqual(changes.find((c: { name: string }) => c.name === "CANON_SETUP_CODE"), mode === "convex" ? { name: "CANON_SETUP_CODE", value: code } : { name: "CANON_SETUP_CODE" });
    assert.equal(recordServiceEnv(env).CANON_SETUP_CODE, undefined);
    assert.equal(workerdEnv(env).CANON_SETUP_CODE, undefined);
    assert.equal(convexCliEnv(env).CANON_SETUP_CODE, undefined);
    assert.equal(nextEnv(env, { setupCode: code }).CANON_SETUP_CODE, code);
  }
});
