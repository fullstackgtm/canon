import { spawn } from "node:child_process";
import { randomBytes, generateKeyPairSync, createPublicKey } from "node:crypto";
import { chown, lchown, lstat, mkdir, readFile, writeFile, rename, readdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { INTEGRATIONS_AVAILABLE, integrationEnabled, integrationNeeds } from "../../convex/lib/integrationsAvailable.ts";
import { convexAuthKeys, startAuthDiscovery } from "./convexAuth.mjs";
import { functionsDigest, mustPush } from "./functions.mjs";
import { advanceDataEpoch, checkDataEpoch, imageContract } from "./dataEpoch.mjs";
import { backendEnv, httpOrigin, newSetupCode, newTokenEncryptionKey, SETUP_CODE_FILE, siteOrigin } from "./platform.mjs";
import { keepAlive, runtimeAnswers, runtimeChoice } from "./recipeRuntime.mjs";

// How the processes in this container reach each other. SITE_URL and its port are the browser's
// address. Only OIDC discovery needs to reach the public issuer from inside the container.
const BACKEND = "http://127.0.0.1:3210";
const BACKEND_SITE = "http://127.0.0.1:3211";
const RECORDS = "http://127.0.0.1:8787";
const PUSHED = "/data/convex/pushed-functions.json";
const READY_FILE = "/tmp/canoncrm-ready";
const LEGACY_CLI_ENV_FILE = "/tmp/canoncrm-convex.env";

const BASE_ENV_KEYS = [
  "PATH", "HOME", "TMPDIR", "TZ", "LANG", "LC_ALL",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy",
];

const ADMIN_KEY_GEN_ENV_KEYS = [
  ...BASE_ENV_KEYS, "INSTANCE_NAME", "INSTANCE_SECRET", "DATA_DIR", "CREDENTIALS_DIR",
];

const CONVEX_CLI_ENV_KEYS = [
  ...BASE_ENV_KEYS, "NODE_ENV", "DISABLE_BEACON", "DO_NOT_TRACK",
  "CONVEX_SELF_HOSTED_URL", "CONVEX_SELF_HOSTED_ADMIN_KEY", "GOMEMLIMIT",
];

const RECORD_SERVICE_ENV_KEYS = [
  ...BASE_ENV_KEYS, "NODE_ENV", "DO_NOT_TRACK", "RECORD_SERVICE_TOKEN", "APP_ENVIRONMENT",
  "MAX_OPEN", "WS_MEMORY_LIMIT", "WS_THREADS", "READ_POOL", "MAX_GROUP",
  "CHECKPOINT_INTERVAL_MS", "PROJECTOR_POLL_MS", "GIT_SHA", "RELEASE_GIT_SHA",
  "BACKUP_S3_ENDPOINT", "BACKUP_S3_BUCKET", "BACKUP_S3_ACCESS_KEY_ID",
  "BACKUP_S3_SECRET_ACCESS_KEY", "BACKUP_S3_REGION", "BACKUP_PREFIX",
  "BACKUP_INTERVAL_HOURS", "BACKUP_FIRST_DELAY_MS",
  "PDL_INDEX_FROM_R2", "PDL_INDEX_MANIFEST",
];

const NEXT_ENV_KEYS = [
  ...BASE_ENV_KEYS, "NODE_ENV", "NODE_OPTIONS", "NEXT_TELEMETRY_DISABLED",
  "DISABLE_BEACON", "DO_NOT_TRACK",
  "SITE_URL", "APP_URL", "NEXT_PUBLIC_SITE_URL",
  "NEXT_PUBLIC_CONVEX_URL", "NEXT_PUBLIC_CONVEX_SITE_URL",
  "CONVEX_CLOUD_ORIGIN", "CONVEX_SITE_ORIGIN",
  "CANON_INTERNAL_CONVEX_URL", "CANON_INTERNAL_CONVEX_SITE_URL", "CANON_INTERNAL_URL",
  "CANON_HOME", "RELEASE_GIT_SHA", "APP_ENVIRONMENT",
  "CANON_AUTH", "NEXT_PUBLIC_CANON_AUTH", "NEXT_PUBLIC_CANON_SELFHOST",
  "CANON_SETUP_CODE",
  "CANON_SERVICE_JWT_PRIVATE_KEY", "CANON_SERVICE_JWT_ISSUER", "CANON_SERVICE_JWT_KID",
  "CLERK_SECRET_KEY", "CLERK_JWT_ISSUER_DOMAIN", "NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY",
  "NEXT_PUBLIC_CLERK_SIGN_IN_URL", "NEXT_PUBLIC_CLERK_SIGN_UP_URL",
  "NEXT_PUBLIC_CLERK_AFTER_SIGN_IN_URL", "NEXT_PUBLIC_CLERK_AFTER_SIGN_UP_URL",
  "AUTH_GOOGLE_ID", "AUTH_GOOGLE_SECRET", "AUTH_RESEND_KEY", "AUTH_EMAIL_FROM",
  "CUSTOM_AUTH_SITE_URL",
  "CANON_API_TOKEN_READS_PER_MINUTE", "CANON_API_TOKEN_WRITES_PER_MINUTE",
  "CANON_API_WORKSPACE_READS_PER_MINUTE", "CANON_API_WORKSPACE_WRITES_PER_MINUTE",
  "CANON_UPDATE_CHECK", "CANON_CLIENT_IP_HEADER", "CANON_WEBHOOK_SECRET", "MCP_REMOTE_ENABLED",
  "FSGTM_AGENT_IP_SALT", "RESEARCH_IP_SALT",
];

/**
 * @param {Record<string, string | undefined>} source
 * @param {string[]} keys
 * @returns {Record<string, string | undefined>}
 */
function pickEnv(source, keys) {
  /** @type {Record<string, string | undefined>} */
  const out = {};
  for (const key of keys) {
    if (source[key] !== undefined) out[key] = source[key];
  }
  return out;
}

/**
 * Resolve CANON_INTERNAL_URL dynamically from PORT when unset or left at the default 3000 address.
 * @param {Record<string, string | undefined>} env
 * @param {string | number} port
 */
export function resolveInternalUrl(env, port) {
  const value = env.CANON_INTERNAL_URL?.trim();
  if (!value || value === "http://127.0.0.1:3000") return `http://127.0.0.1:${port}`;
  return value;
}

/**
 * Minimal env allowlist for the built-in workerd recipe runtime.
 * @param {Record<string, string | undefined>} env
 * @returns {Record<string, string | undefined>}
 */
export function workerdEnv(env) {
  return pickEnv(env, ["PATH", "RECIPE_RUNTIME_SECRET"]);
}

/**
 * Minimal env allowlist for the in-container record service (DuckDB).
 * @param {Record<string, string | undefined>} env
 * @param {{ backendSite?: string }} [options]
 * @returns {Record<string, string | undefined>}
 */
export function recordServiceEnv(env, { backendSite = BACKEND_SITE } = {}) {
  const out = pickEnv(env, RECORD_SERVICE_ENV_KEYS);
  if (!out.GIT_SHA && env.RELEASE_GIT_SHA) out.GIT_SHA = env.RELEASE_GIT_SHA;
  return {
    ...out,
    DATA_DIR: "/data/records",
    PORT: "8787",
    HOST: "127.0.0.1",
    PROJECTOR_SOURCE_URL: backendSite,
  };
}

/**
 * Minimal env allowlist for the Next.js server (no admin key, instance secret, encryption key, or record/runtime secrets).
 * @param {Record<string, string | undefined>} env
 * @param {{ port?: string | number, setupCode?: string, backend?: string, backendSite?: string }} [options]
 * @returns {Record<string, string | undefined>}
 */
export function nextEnv(env, { port = env.PORT || "3000", setupCode, backend = BACKEND, backendSite = BACKEND_SITE } = {}) {
  return {
    ...pickEnv(env, NEXT_ENV_KEYS),
    HOSTNAME: "0.0.0.0",
    PORT: String(port),
    ...(setupCode !== undefined ? { CANON_SETUP_CODE: setupCode } : {}),
    CANON_INTERNAL_CONVEX_URL: backend,
    CANON_INTERNAL_CONVEX_SITE_URL: backendSite,
    CANON_INTERNAL_URL: resolveInternalUrl(env, port),
  };
}

/**
 * Minimal env allowlist for short-lived Convex CLI commands (passed directly to spawn, no temp file).
 * @param {Record<string, string | undefined>} env
 * @param {{ backend?: string }} [options]
 * @returns {Record<string, string | undefined>}
 */
export function convexCliEnv(env, { backend = BACKEND } = {}) {
  return {
    ...pickEnv(env, CONVEX_CLI_ENV_KEYS),
    CONVEX_SELF_HOSTED_URL: backend,
  };
}

/**
 * Recursively chown a directory tree without following symlinks.
 * @param {string} root
 * @param {number} uid
 * @param {number} gid
 * @param {{ lstat: typeof lstat, readdir: typeof readdir, chown: (path: string, uid: number, gid: number) => Promise<void>, lchown: (path: string, uid: number, gid: number) => Promise<void> }} [ops]
 */
export async function chownRecursive(root, uid, gid, ops = { lstat, readdir, chown, lchown }) {
  const info = await ops.lstat(root);
  if (info.isSymbolicLink()) {
    await ops.lchown(root, uid, gid);
    return;
  }
  if (info.isDirectory()) {
    for (const name of await ops.readdir(root)) {
      await chownRecursive(join(root, name), uid, gid, ops);
    }
  }
  await ops.chown(root, uid, gid);
}

/**
 * Website forms need the visitor's address from a header that a stranger can't write (src/lib/clientIp.ts). The Compose
 * file that puts Canon's own Caddy in front (install.sh --domain, address.sh) says so: Caddy replaces X-Forwarded-For,
 * and Canon's port is closed to other machines. Whoever set either value opens forms by their own settings.
 * @param {Record<string, string | undefined>} env
 */
export function openFormsBehindOwnCaddy(env) {
  if (env.CANON_OWN_CADDY !== "yes" || env.INBOUND_FORMS || (env.CANON_CLIENT_IP_HEADER && env.CANON_CLIENT_IP_HEADER !== "x-forwarded-for")) return;
  env.CANON_CLIENT_IP_HEADER = "x-forwarded-for";
  env.INBOUND_FORMS = "on";
}

/** Run pending data-epoch migrations before marking the container ready; fail startup if any migration fails. */
export async function finalizeStartup({
  dataDir = "/data",
  contract,
  fromEpoch,
  runMigration,
  readyFile = READY_FILE,
  markReady = () => writeFile(readyFile, "ready\n"),
}) {
  const advanced = await advanceDataEpoch(dataDir, contract, fromEpoch, runMigration);
  if (advanced.failed) {
    throw new Error(`Migration ${advanced.failed.run} failed (${advanced.failed.error}). The volume stays at data epoch ${fromEpoch}; restart this release to run it again (docs/updating.md).`);
  }
  await markReady();
  return advanced;
}

const children = new Set();
let stopping = false;

async function stop(code) {
  if (stopping) return;
  stopping = true;
  await rm(READY_FILE, { force: true });
  const deadline = setTimeout(() => {
    for (const child of children) child.kill("SIGKILL");
    process.exit(code || 1);
  }, 30_000);
  await Promise.all([...children].map((child) => new Promise((resolve) => {
    child.once("close", resolve);
    child.kill("SIGTERM");
  })));
  clearTimeout(deadline);
  process.exit(code);
}

function start(name, command, args, env, cwd = "/app", capture = false) {
  if (stopping) throw new Error("Container is stopping");
  const child = spawn(command, args, { cwd, env, stdio: ["ignore", capture ? "pipe" : "inherit", "inherit"] });
  children.add(child);
  let output = "";
  if (capture) child.stdout.on("data", (chunk) => { output += chunk; });
  const done = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => {
      children.delete(child);
      if (code === 0) resolve(output.trim());
      else reject(new Error(`${name} exited with code ${code}`));
    });
  });
  done.catch(() => {});
  return { child, done };
}

function daemon(name, command, args, env, cwd) {
  const running = start(name, command, args, env, cwd);
  running.done.then(() => {
    if (!stopping) { console.error(`${name} stopped`); void stop(1); }
  }, (error) => { console.error(error.message); void stop(1); });
}

async function persisted(file, generate) {
  try { return (await readFile(file, "utf8")).trim(); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  const value = await generate();
  await writeFile(`${file}.tmp`, value, { mode: 0o600 });
  await rename(`${file}.tmp`, file);
  return value;
}

async function waitFor(url) {
  for (let attempt = 0; attempt < 120; attempt++) {
    if (stopping) throw new Error("Container is stopping");
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1000) });
      await response.arrayBuffer();
      if (response.ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`Service did not become ready at ${url}`);
}

async function waitForRuntime(url) {
  for (let attempt = 0; attempt < 60; attempt++) {
    if (stopping) throw new Error("Container is stopping");
    if (await runtimeAnswers(url, 1000)) return;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`The recipe runtime did not answer at ${url}`);
}

/** Function secrets go through the admin API, separately from each process environment.
 * @param {Set<string>} names
 * @param {Record<string, string | undefined>} env
 * @param {string} setupCode
 * @param {typeof fetch} [fetchImpl]
 */
export async function convexFunctionEnvChanges(names, env, setupCode, fetchImpl = fetch) {
  const selected = new Set([...names, "CANON_SETUP_CODE"]);
  // An unset scanner match deletes the backend variable. Keep the pair when Convex Auth is off.
  for (const name of ["CONVEX_CLOUD_URL", "CONVEX_SITE_URL", "CANON_SERVICE_JWT_PRIVATE_KEY", "JWT_PRIVATE_KEY", "JWKS"]) selected.delete(name);
  const enabled = env.CANON_AUTH === "convex";
  if (enabled) selected.add("SITE_URL");
  const changes = [...selected].map((name) => {
    const value = name === "CANON_SETUP_CODE" ? (enabled ? setupCode : undefined) : env[name];
    return { name, ...(value === undefined ? {} : { value }) };
  });
  if (enabled) {
    const keys = await convexAuthKeys(env, BACKEND, fetchImpl);
    for (const [name, value] of Object.entries(keys)) changes.push({ name, value });
  }
  return changes;
}

async function convexEnvNames(dir) {
  const keys = new Set();
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name === "_generated") continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) for (const key of await convexEnvNames(path)) keys.add(key);
    else if (entry.name.endsWith(".ts")) {
      const source = await readFile(path, "utf8");
      for (const match of source.matchAll(/(?:process\.env\.|(?:setting|requiredEnv|requiredEnvironment)\(["'])([A-Z][A-Z0-9_]*)/g)) keys.add(match[1]);
    }
  }
  return keys;
}

async function main() {
  const bakedAuth = (await readFile("/app/.canon-baked-auth", "utf8")).trim();
  if (process.env.CANON_AUTH !== bakedAuth || !["local", "convex", "clerk"].includes(bakedAuth)) {
    throw new Error("CANON_AUTH must match the auth mode used to build the image.");
  }
  if (process.getuid() === 0) {
    await chownRecursive("/data", 1001, 1001);
    process.setgroups([]);
    process.setgid(1001);
    process.setuid(1001);
    process.env.HOME = "/home/canon";
  }
  await rm(READY_FILE, { force: true });
  await rm(LEGACY_CLI_ENV_FILE, { force: true });
  const port = process.env.PORT || "3000";
  if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535 || [3210, 3211, 8787, 8790].includes(Number(port))) {
    throw new Error("PORT must be an available TCP port other than 3210, 3211, 8787, or 8790");
  }
  const site = siteOrigin(process.env);
  const publicBackend = process.env.CONVEX_PUBLIC_URL ? httpOrigin(process.env.CONVEX_PUBLIC_URL, "CONVEX_PUBLIC_URL") : `${site}/convex`;
  const publicActions = process.env.CONVEX_PUBLIC_SITE_URL ? httpOrigin(process.env.CONVEX_PUBLIC_SITE_URL, "CONVEX_PUBLIC_SITE_URL") : `${site}/convex-site`;
  const contract = imageContract();
  const epoch = checkDataEpoch("/data", contract);
  if (!epoch.ok) throw new Error(epoch.reason);
  if (epoch.fresh) await advanceDataEpoch("/data", contract, contract.epoch, async () => {});
  const credentials = "/data/credentials";
  await mkdir(credentials, { recursive: true });
  await mkdir("/data/convex", { recursive: true });
  await mkdir("/data/records", { recursive: true });
  const env = { ...process.env };
  for (const key of ["CONVEX_DEPLOYMENT", "CONVEX_DEPLOY_KEY", "CONVEX_SELF_HOSTED_URL", "CONVEX_SELF_HOSTED_ADMIN_KEY"]) delete env[key];
  Object.assign(env, {
    SITE_URL: site, APP_URL: site, NEXT_PUBLIC_SITE_URL: site,
    CANON_INTERNAL_URL: resolveInternalUrl(process.env, port),
    NEXT_PUBLIC_CONVEX_URL: BACKEND, NEXT_PUBLIC_CONVEX_SITE_URL: publicActions,
    CONVEX_SELF_HOSTED_URL: BACKEND,
    DATA_DIR: "/data/convex", CREDENTIALS_DIR: credentials,
    CONVEX_CLOUD_ORIGIN: publicBackend, CONVEX_SITE_ORIGIN: publicActions,
    DISABLE_BEACON: "true", DISABLE_METRICS_ENDPOINT: "true",
    INSTANCE_NAME: "canoncrm-selfhost",
  });
  openFormsBehindOwnCaddy(env);
  // A push loads every module to analyze it (4 s by default) and evaluates the schema under the query and
  // mutation limit (1 s). On a slow host both ran out: at 0.2 CPU the push failed and the container restarted
  // 12 times in 17 minutes. With these it was healthy in 7 minutes. An operator's own values win.
  env.ISOLATE_ANALYZE_USER_TIMEOUT_SECONDS ||= "60";
  env.DATABASE_UDF_USER_TIMEOUT_SECONDS ||= "30";
  // A push has to fit a 2 GB machine. esbuild, which the CLI bundles with, kept 630 MB until the push ended; under this
  // Go memory limit it gives that back. The backend analyzed four modules at a time, each in its own V8 heap.
  env.GOMEMLIMIT ||= "100MiB";
  env.ANALYZE_CONCURRENCY ||= "1";
  env.INSTANCE_SECRET = await persisted(`${credentials}/instance_secret`, () => randomBytes(32).toString("hex"));
  env.CONVEX_SELF_HOSTED_ADMIN_KEY = await persisted(`${credentials}/admin_key`, () =>
    start("admin key generation", "/convex/generate_admin_key.sh", [], pickEnv(env, ADMIN_KEY_GEN_ENV_KEYS), "/convex", true).done);
  env.RECORD_SERVICE_TOKEN = await persisted(`${credentials}/record_service_token`, () => randomBytes(32).toString("hex"));
  env.TOKEN_ENCRYPTION_KEY = await persisted(`${credentials}/token_encryption_key`, newTokenEncryptionKey);
  env.CANON_SERVICE_JWT_PRIVATE_KEY = await persisted(`${credentials}/service_jwt_private.pem`, () =>
    generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } }).privateKey);
  env.CANON_SERVICE_JWT_ISSUER = `${site}/service`;
  env.CANON_SERVICE_JWT_KID = "canon-selfhost-1";
  const jwk = createPublicKey(env.CANON_SERVICE_JWT_PRIVATE_KEY).export({ format: "jwk" });
  env.CANON_SERVICE_JWKS = `data:application/json;base64,${Buffer.from(JSON.stringify({ keys: [{ ...jwk, kid: env.CANON_SERVICE_JWT_KID, alg: "RS256", use: "sig" }] })).toString("base64")}`;
  // Keep the setup code separate; only Next and Convex Auth functions need it.
  const setupCode = process.env.CANON_SETUP_CODE?.trim() || await persisted(SETUP_CODE_FILE, newSetupCode);
  delete env.CANON_SETUP_CODE;
  env.CLERK_JWT_ISSUER_DOMAIN ||= "https://unconfigured.invalid";
  env.RECORD_SERVICE_URL = RECORDS;
  // Module server code and recipe plays run in the recipe runtime. Without the operator's own, the image's workerd
  // runs it on loopback with a secret kept in the volume; workerd gets that secret and nothing else from this env.
  const runtime = runtimeChoice(process.env);
  if (runtime.builtIn) {
    env.RECIPE_RUNTIME_URL = runtime.url;
    env.RECIPE_RUNTIME_SECRET = await persisted(`${credentials}/recipe_runtime_secret`, () => randomBytes(32).toString("hex"));
    const workerd = workerdEnv(env);
    keepAlive({
      launch: () => {
        const { child, done } = start("Recipe runtime", "/app/.recipe-runtime/workerd", ["serve", "--experimental", "config.capnp"], workerd, "/app/.recipe-runtime");
        return { kill: (signal) => child.kill(signal), exited: done.then(() => {}, () => {}) };
      },
      answers: () => runtimeAnswers(runtime.url, 3000),
      log: (message) => console.error(message),
      giveUp: (reason) => { console.error(reason); void stop(1); },
      stopping: () => stopping,
    });
  }
  // The backend's scratch directory (run_backend.sh puts it in the volume) holds one unpacked
  // function runtime and socket per backend process, which it never removes. Nothing runs yet.
  await rm("/data/convex/tmp", { recursive: true, force: true });
  // Before Convex: its scheduler goes on with the steps queued before the last stop as soon as it is up, and they write here.
  // Convex names its public site URL as the ledger source in every nudge; this pins the address beside it.
  daemon("Record service", process.execPath, ["--experimental-strip-types", "--no-warnings", "src/main.ts"],
    recordServiceEnv(env, { backendSite: BACKEND_SITE }), "/app/services/record-service");
  await waitFor(`${RECORDS}/healthz`);
  daemon("Convex", "/convex/run_backend.sh", ["--interface", "127.0.0.1"],
    backendEnv(env, { backend: BACKEND, backendSite: BACKEND_SITE }), "/convex");
  const startedAt = Date.now();
  await waitFor(`${BACKEND}/version`);
  if (runtime.builtIn) await waitForRuntime(runtime.url);
  const names = await convexEnvNames("/app/convex");
  for (const [feature, definition] of Object.entries(INTEGRATIONS_AVAILABLE)) {
    for (const key of definition.keys) names.add(key);
    if ("flag" in definition) names.add(definition.flag);
    console.log(`${definition.label}: ${integrationEnabled(feature, env) ? "on" : `off (${integrationNeeds(feature)})`}`);
  }
  const changes = await convexFunctionEnvChanges(names, env, setupCode);
  await startAuthDiscovery(env, BACKEND_SITE);
  const updated = await fetch(`${BACKEND}/api/update_environment_variables`, {
    method: "POST", redirect: "error", headers: { Authorization: `Convex ${env.CONVEX_SELF_HOSTED_ADMIN_KEY}`, "Content-Type": "application/json" }, body: JSON.stringify({ changes }),
  });
  if (!updated.ok) throw new Error(`Setting backend environment failed (${updated.status})`);
  const cliEnv = convexCliEnv(env, { backend: BACKEND });
  const cli = async (args, capture = false) => start("Convex CLI", process.execPath, ["node_modules/convex/bin/main.js", ...args], cliEnv, "/app", capture).done;
  const digest = functionsDigest({
    source: await readFile("/app/.source-sha256", "utf8").catch(() => null),
    backend: await (await fetch(`${BACKEND}/version`)).text(),
    env: bakedAuth === "convex" ? [...changes, { name: "CONVEX_SITE_URL", value: publicActions }] : changes,
  });
  const recorded = await readFile(PUSHED, "utf8").then((text) => JSON.parse(text).digest, () => null);
  if (mustPush(digest, recorded)) {
    // Forget the last push first, so a push cut off part way is retried on the next boot.
    await rm(PUSHED, { force: true });
    console.log("Pushing functions to the in-container Convex backend");
    await cli(["deploy", "--yes", "--typecheck", "disable", "--codegen", "disable"]);
    if (digest) {
      await writeFile(`${PUSHED}.tmp`, JSON.stringify({ digest, at: new Date().toISOString() }));
      await rename(`${PUSHED}.tmp`, PUSHED);
    }
  } else console.log("Functions match the last push; not pushing them again");
  await finalizeStartup({
    dataDir: "/data",
    contract,
    fromEpoch: epoch.epoch,
    runMigration: async (m) => {
      console.log(`Running migration ${m.run}`);
      await cli(["run", m.run]);
    },
    markReady: async () => {
      if (env.FSGTM_ENABLE_DEMO_DATA === "true") {
        await cli(["run", "devSeed:ensureWorkspace"]);
        await cli(["run", "devSeed:provisionRecords"]);
      }
      daemon("Next", process.execPath, [".next/standalone/server.js"],
        nextEnv(env, { port, setupCode, backend: BACKEND, backendSite: BACKEND_SITE }));
      await waitFor(`http://127.0.0.1:${port}/api/public/version`);
      await writeFile(READY_FILE, "ready\n");
    },
  });
  console.log(`CanonCRM ready at ${site}. Recipe runtime: ${runtime.builtIn ? `built in, at ${runtime.url}` : "the one RECIPE_RUNTIME_URL names"}.`);
  if (!epoch.fresh) {
    await cli(["run", "integrations:restartCutOffSyncs", JSON.stringify({ before: startedAt })])
      .catch(() => console.error("Could not check for a CRM sync the last stop cut off. Integrations has Stop sync and Sync now."));
  }
  const pending = await cli(["run", "localAuth:setupPending"], true)
    .then((out) => out.trim() === "true", () => false);
  if (pending && ["local", "convex"].includes(env.CANON_AUTH)) {
    const code = process.env.CANON_SETUP_CODE?.trim() ? "the CANON_SETUP_CODE value in this install's settings" : setupCode;
    console.log(`\nNo owner yet. Open ${site}/sign-in and enter setup code: ${code}\nThe first person to enter it owns this install. Back up after setup: see docs/updating.md.\n`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => void stop(0));
  process.umask(0o077);
  main().catch((error) => { console.error(error.message); void stop(1); });
}
