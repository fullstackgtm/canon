import { spawn } from "node:child_process";
import { randomBytes, generateKeyPairSync, createPublicKey } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { createInterface } from "node:readline";
import { chown, lchown, lstat, mkdir, readFile, writeFile, rename, readdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { INTEGRATIONS_AVAILABLE, integrationEnabled, integrationNeeds } from "../../convex/lib/integrationsAvailable.ts";
import { convexAuthKeys, startAuthDiscovery } from "./convexAuth.mjs";
import { KEY_FILE, KEY_SAVED_FILE, STAGING } from "./backup.mjs";
import { bucketOf, FOLDER, mounted, newBackupKey } from "./backupJobs.mjs";
import { createBackups, dailyPrefix, quietWatch, SOCKET, STATUS_FILE } from "./dailyBackups.mjs";
import { functionsDigest, mustPush } from "./functions.mjs";
import { advanceDataEpoch, checkDataEpoch, imageContract } from "./dataEpoch.mjs";
import { backendEnv, httpOrigin, newSetupCode, newTokenEncryptionKey, SETUP_CODE_FILE, siteOrigin } from "./platform.mjs";
import { PAUSED_FILE } from "./health.mjs";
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

const BUCKET_ENV_KEYS = ["BACKUP_S3_ENDPOINT", "BACKUP_S3_BUCKET", "BACKUP_S3_ACCESS_KEY_ID", "BACKUP_S3_SECRET_ACCESS_KEY", "BACKUP_S3_REGION", "BACKUP_PREFIX"];
// What Compose, the image or this file sets. The rest of what an integration reads comes from .env.integrations.
const NOT_SETTINGS = new Set([
  ...BASE_ENV_KEYS, "NODE_ENV", "NODE_OPTIONS", "NEXT_TELEMETRY_DISABLED", "DISABLE_BEACON", "DO_NOT_TRACK",
  "RELEASE_GIT_SHA", "GIT_SHA", "APP_ENVIRONMENT", "CANON_HOME", "CANON_INTERNAL_URL", "CANON_INTERNAL_CONVEX_URL", "CANON_INTERNAL_CONVEX_SITE_URL",
  "CANON_AUTH", "NEXT_PUBLIC_CANON_AUTH", "NEXT_PUBLIC_CANON_SELFHOST", "SITE_URL", "APP_URL", "CANON_SETUP_CODE", "CANON_UPDATE_CHECK",
  "CLERK_SECRET_KEY", "CLERK_JWT_ISSUER_DOMAIN", "CANON_API_TOKEN_READS_PER_MINUTE", "CANON_API_TOKEN_WRITES_PER_MINUTE",
  "CANON_API_WORKSPACE_READS_PER_MINUTE", "CANON_API_WORKSPACE_WRITES_PER_MINUTE", "RECIPE_RUNTIME_URL", "RECIPE_RUNTIME_SECRET", "RECORD_SERVICE_TOKEN",
]);

/**
 * The integration settings this container was started with, as an env file. A backup then holds them, and restore.sh
 * gives them to a new machine: a connected account needs the app it was connected through.
 * @param {Iterable<string>} names
 * @param {Record<string, string | undefined>} source
 */
export function settingsFile(names, source) {
  const quoted = (value) => (/['\n\r]/.test(value)
    ? `"${value.replace(/[\\"$]/g, "\\$&").replace(/\n/g, "\\n").replace(/\r/g, "\\r")}"` : `'${value}'`);
  return [...new Set([...names, ...NEXT_ENV_KEYS, ...RECORD_SERVICE_ENV_KEYS])].filter((name) => source[name] && !NOT_SETTINGS.has(name))
    .sort().map((name) => `${name}=${quoted(source[name])}\n`).join("");
}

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
let ending = false;
let stopping = false; // nothing new may start
let unpause = null; // set while the backend is paused

async function stop(code) {
  if (ending) return;
  ending = true;
  stopping = !unpause;
  await rm(READY_FILE, { force: true });
  const deadline = setTimeout(() => {
    for (const child of children) child.kill("SIGKILL");
    process.exit(code || 1);
  }, 30_000);
  // The pause is kept on disk, where an older release would never lift it. Convex may be starting again just now: that goes on.
  for (const until = Date.now() + 5000; unpause && Date.now() < until;) {
    const lifted = unpause().then(() => true, () => false);
    if (await Promise.race([lifted, new Promise((done) => setTimeout(done, until - Date.now()))])) break;
    await new Promise((done) => setTimeout(done, 200));
  }
  stopping = true;
  await Promise.all([...children].map((child) => new Promise((resolve) => {
    child.once("close", resolve);
    child.kill("SIGTERM");
  })));
  clearTimeout(deadline);
  process.exit(code);
}

function start(name, command, args, env, cwd = "/app", capture = false, detached = false) {
  if (stopping) throw new Error("Container is stopping");
  const child = spawn(command, args, { cwd, env, detached, stdio: ["ignore", capture ? "pipe" : "inherit", "inherit"] });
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

const daemons = new Map();

function daemon(name, command, args, env, cwd) {
  const running = start(name, command, args, env, cwd, false, true); // a process group of its own, for `halt`
  const entry = { running, halted: false, again: () => daemon(name, command, args, env, cwd) };
  daemons.set(name, entry);
  running.done.then(() => {
    if (!stopping && !entry.halted) { console.error(`${name} stopped`); void stop(1); }
  }, (error) => { if (!entry.halted) { console.error(error.message); void stop(1); } });
}

/** Ends a daemon on purpose, until `again`. Fails when it did not close its files by itself. */
async function halt(name) {
  const entry = daemons.get(name);
  entry.halted = true;
  const { child, done } = entry.running;
  let late = false;
  const hurry = setTimeout(() => { late = true; child.kill("SIGKILL"); }, 30_000);
  child.kill("SIGTERM");
  await done.catch(() => {});
  clearTimeout(hurry);
  // The backend leaves its Node action runner behind, some 190 MB that nothing would use again.
  try { process.kill(-child.pid, "SIGKILL"); } catch { /* nothing was left */ }
  if (late) throw new Error(`${name} did not stop in time`);
}

// One line of JSON is one job, and so is its answer. Each job is a process of its own, so between two only this shell waits.
const JOB_LOOP = `while IFS= read -r job; do nice "$0" --no-warnings scripts/selfhost/backup.mjs --job "$job" ||
  echo '{"error":{"kind":"failed","detail":"The step ended early"}}'; done`;
const answerOf = (line) => {
  const { ok, error } = JSON.parse(line);
  if (error) throw Object.assign(new Error(error.detail), error);
  return ok;
};

/** Starts the shell that keeps root, for the backup folder, before everything else gives it up. */
function rootJobs(env) {
  const child = spawn("/bin/sh", ["-c", JOB_LOOP, process.execPath], { cwd: "/app", env, stdio: ["pipe", "pipe", "inherit"] });
  let answer = null, gone = false;
  child.on("error", () => { gone = true; });
  child.on("close", () => { gone = true; answer?.('{"error":{"kind":"failed","detail":"The backup process ended"}}'); });
  child.stdin.on("error", () => {});
  createInterface({ input: child.stdout }).on("line", (line) => { const to = answer; answer = null; to?.(line); });
  return (job, minutes) => new Promise((done, reject) => {
    if (gone) return reject(new Error("The backup process ended. Restart Canon"));
    // A folder on a network that stopped answering holds a job for good.
    if (answer) return reject(Object.assign(new Error("The backup folder does not answer"), { kind: "unwritable" }));
    const timer = setTimeout(() => reject(Object.assign(new Error("The backup folder does not answer"), { kind: "unwritable" })), minutes * 60_000);
    answer = (line) => { clearTimeout(timer); try { done(answerOf(line)); } catch (error) { reject(error); } };
    child.stdin.write(`${JSON.stringify(job)}\n`);
  });
}

/** Runs a job as Canon's own user. Nothing of it is left once this returns or fails. */
async function ownJob({ seconds, ...job }) {
  const { child, done } = start("Backup", process.execPath, ["--no-warnings", "scripts/selfhost/backup.mjs", "--job", JSON.stringify(job)], pickEnv(process.env, [...BASE_ENV_KEYS, "CANON_PROJECT", ...BUCKET_ENV_KEYS]), "/app", true);
  let late = false;
  const timer = setTimeout(() => { late = true; child.kill("SIGKILL"); }, seconds * 1000);
  try { return answerOf(await done); }
  catch (error) { throw late ? new Error(`This took longer than ${seconds} s`) : error; }
  finally { clearTimeout(timer); }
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

/** Whether a browser is connected to the Convex backend, through Next. */
function pagesOpen() {
  return ["/proc/net/tcp", "/proc/net/tcp6"].some((file) => {
    try { return readFileSync(file, "utf8").split("\n").some((line) => { const [, local, , state] = line.trim().split(/\s+/); return local?.endsWith(":0C8A") && state === "01"; }); } // port 3210, connected
    catch { return false; }
  });
}

/** The answer of a query that takes no arguments, or undefined. `convex run` would start a second Node for it, when memory is shortest. */
async function ask(env, path) {
  return fetch(`${BACKEND}/api/query`, {
    method: "POST", headers: { Authorization: `Convex ${env.CONVEX_SELF_HOSTED_ADMIN_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ path, args: {}, format: "json" }), signal: AbortSignal.timeout(10_000),
  }).then((response) => response.json()).then((answer) => answer.value, () => undefined);
}

/** Pauses or unpauses the backend's functions. Unpausing one that runs is fine. */
async function changeDeployment(env, change) {
  const answer = await fetch(`${BACKEND}/api/v1/${change}_deployment`, {
    method: "POST", headers: { Authorization: `Convex ${env.CONVEX_SELF_HOSTED_ADMIN_KEY}` }, signal: AbortSignal.timeout(30_000),
  });
  if (!answer.ok && !(await answer.text()).includes("is not currently paused")) throw new Error(`The backend did not ${change} (${answer.status})`);
}

/** Answers whether stopping the backend now would cut something off (dailyBackups.mjs). */
const backendQuiet = (pages) => quietWatch({
  pagesOpen: pages,
  metrics: async () => (await fetch(`${BACKEND}/metrics`, { signal: AbortSignal.timeout(10_000) })).text(),
});

/**
 * Pushes the functions while the backend runs nothing else, then starts the backend again. A push leaves it some 300 MB
 * larger, and its jobs need as much again: with both, a 2 GB machine ran out of memory. Pausing would fail a job that is
 * running, so a backend that stays busy is neither paused nor stopped, and takes the push as it is.
 * A start that ends before `resume` records no push, so the next one comes here again. `resume` must accept a running backend.
 */
export async function pushAlone({
  quiet, pause, push, restart, resume, limit = 120_000, now = Date.now, log = console.log,
  wait = () => new Promise((done) => setTimeout(done, 1000)),
}) {
  const calm = async () => {
    for (const until = now() + limit; now() < until; await wait()) {
      if (await quiet().catch(() => false)) return true;
    }
    return false;
  };
  const alone = await calm();
  if (!alone) log("Convex did not say that it runs nothing, so the functions are pushed beside whatever runs. That needs more memory.");
  try {
    if (alone) await pause();
    await push();
    if (alone && await calm()) await restart();
    else if (alone) log("Convex did not say that it runs nothing, so it is not started again after the push.");
  } catch (error) {
    await resume().catch(() => {});
    throw error;
  }
  await resume();
}

/** Keeps this install backed up every day (dailyBackups.mjs), once Canon is up. */
async function backUpDaily(env, asRoot) {
  let zone = { name: "UTC", until: 0 };
  const backups = createBackups({
    prefix: dailyPrefix(process.env.CANON_PROJECT, env.INSTANCE_SECRET),
    off: /^(off|no|false|0)$/i.test(process.env.CANON_BACKUPS?.trim() ?? ""),
    hour: /^([01]?\d|2[0-3])$/.test(process.env.CANON_BACKUP_HOUR ?? "") ? Number(process.env.CANON_BACKUP_HOUR) : 3,
    folder: await mounted(FOLDER) ? { path: process.env.CANON_BACKUP_DIR || "../canon-backups", chosen: Boolean(process.env.CANON_BACKUP_DIR) } : null,
    bucket: bucketOf(process.env)?.bucket ?? null,
    job: (job) => (job.op === "pack" ? ownJob(job) : job.op === "send" ? ownJob({ seconds: 12 * 3600, ...job }) : asRoot(job, job.op === "prepare" ? 30 : 360)),
    meta: async () => ({
      app: { commit: process.env.RELEASE_GIT_SHA || "unknown", auth: env.CANON_AUTH },
      dataEpoch: Number(await readFile("/data/data-epoch", "utf8")),
      recordServiceContract: /^export const CONTRACT_VERSION = "([0-9.]*)"/m.exec(await readFile("/app/services/record-service/src/contract.ts", "utf8"))?.[1] ?? "",
    }),
    // Convex first: everything the record service is asked for from then on was asked before.
    async pause(seconds) {
      await writeFile(PAUSED_FILE, JSON.stringify({ at: Date.now(), seconds: seconds + 120 }));
      await halt("Convex");
      await halt("Record service");
      await rm("/data/convex/tmp", { recursive: true, force: true });
    },
    async resume() {
      if (stopping) throw new Error("Canon stopped during the backup");
      try {
        for (const [name, url] of [["Record service", `${RECORDS}/healthz`], ["Convex", `${BACKEND}/version`]]) {
          if (daemons.get(name).halted) daemons.get(name).again();
          await waitFor(url);
        }
      } catch (error) {
        console.error(`Canon did not come back after its backup, so it starts again. ${error.message}`);
        void stop(1);
        throw error;
      } finally { await rm(PAUSED_FILE, { force: true }); }
    },
    quiet: backendQuiet(pagesOpen),
    async timeZone() {
      if (zone.until < Date.now()) {
        const value = await ask(env, "localAuth:installTimeZone");
        zone = { name: typeof value === "string" ? value : zone.name, until: Date.now() + 10 * 60_000 };
      }
      return zone.name;
    },
    keySaved: () => readFile(KEY_SAVED_FILE).then(() => true, () => false),
    load: () => readFile(STATUS_FILE, "utf8").then(JSON.parse).catch(() => null),
    async save(next) {
      await writeFile(`${STATUS_FILE}.tmp`, JSON.stringify(next));
      await rename(`${STATUS_FILE}.tmp`, STATUS_FILE);
    },
    log: (line) => console.log(line),
  });
  await backups.begin();
  const every = setInterval(() => { if (!stopping) backups.tick().catch((error) => console.error(`Backups: ${error.message}`)); }, 15_000);
  every.unref();
  await rm(SOCKET, { force: true });
  createServer((socket) => {
    const send = (message) => { if (socket.writable) socket.write(`${JSON.stringify(message)}\n`); };
    socket.on("error", () => {});
    backups.runNow((line) => send({ say: line })).then(() => send({ done: true }), (error) => send({ error: error.message })).finally(() => socket.end());
  }).on("error", (error) => console.error(`Backups on request: ${error.message}`)).listen(SOCKET);
}

async function main() {
  const bakedAuth = (await readFile("/app/.canon-baked-auth", "utf8")).trim();
  if (process.env.CANON_AUTH !== bakedAuth || !["local", "convex", "clerk"].includes(bakedAuth)) {
    throw new Error("CANON_AUTH must match the auth mode used to build the image.");
  }
  // Before the change of user: only root can write in the backup folder of whoever installed Canon.
  const asRoot = rootJobs(pickEnv(process.env, [...BASE_ENV_KEYS, "CANON_PROJECT"]));
  if (process.getuid() === 0) {
    await rm(join("/data", STAGING), { recursive: true, force: true });
    await chownRecursive("/data", 1001, 1001);
    process.setgroups([]);
    process.setgid(1001);
    process.setuid(1001);
    process.env.HOME = "/home/canon";
  }
  await rm(READY_FILE, { force: true });
  await rm(PAUSED_FILE, { force: true });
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
    DISABLE_BEACON: "true",
    // They say whether anything is running before a backup. Only processes in this container reach the port.
    DISABLE_METRICS_ENDPOINT: "false",
    INSTANCE_NAME: "canoncrm-selfhost",
  });
  openFormsBehindOwnCaddy(env);
  // The bucket is for this install's backups (backupJobs.mjs). An operator who also put a prospect index there says so with 1.
  env.PDL_INDEX_FROM_R2 ||= "0";
  // A push loads every module to analyze it (4 s by default) and evaluates the schema under the query and
  // mutation limit (1 s). On a slow host both ran out: at 0.2 CPU the push failed and the container restarted
  // 12 times in 17 minutes. With these it was healthy in 7 minutes. An operator's own values win.
  env.ISOLATE_ANALYZE_USER_TIMEOUT_SECONDS ||= "60";
  env.DATABASE_UDF_USER_TIMEOUT_SECONDS ||= "30";
  // A push has to fit a 2 GB machine. esbuild, which the CLI bundles with, kept 630 MB until the push ended; under this
  // Go memory limit it gives that back. The backend analyzed four modules at a time, each in its own V8 heap.
  env.GOMEMLIMIT ||= "100MiB";
  env.ANALYZE_CONCURRENCY ||= "1";
  // The backend refuses writes past 4 MiB a second, a size of Convex's hosted plans. A push alone stores 8 MB, so what wrote
  // next (background jobs, an update's migration) failed, and a failed migration stops the container.
  env.MAX_BYTES_WRITTEN_PER_SECOND ||= String(64 * 1024 * 1024);
  env.INSTANCE_SECRET = await persisted(`${credentials}/instance_secret`, () => randomBytes(32).toString("hex"));
  env.CONVEX_SELF_HOSTED_ADMIN_KEY = await persisted(`${credentials}/admin_key`, () =>
    start("admin key generation", "/convex/generate_admin_key.sh", [], pickEnv(env, ADMIN_KEY_GEN_ENV_KEYS), "/convex", true).done);
  env.RECORD_SERVICE_TOKEN = await persisted(`${credentials}/record_service_token`, () => randomBytes(32).toString("hex"));
  env.TOKEN_ENCRYPTION_KEY = await persisted(`${credentials}/token_encryption_key`, newTokenEncryptionKey);
  await persisted(KEY_FILE, newBackupKey);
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
  await writeFile("/data/credentials/integrations.env.tmp", settingsFile(names, process.env), { mode: 0o600 });
  await rename("/data/credentials/integrations.env.tmp", "/data/credentials/integrations.env");
  const changes = await convexFunctionEnvChanges(names, env, setupCode);
  await startAuthDiscovery(env, BACKEND_SITE);
  const updated = await fetch(`${BACKEND}/api/update_environment_variables`, {
    method: "POST", redirect: "error", headers: { Authorization: `Convex ${env.CONVEX_SELF_HOSTED_ADMIN_KEY}`, "Content-Type": "application/json" }, body: JSON.stringify({ changes }),
  });
  if (!updated.ok) throw new Error(`Setting backend environment failed (${updated.status})`);
  const cliEnv = convexCliEnv(env, { backend: BACKEND });
  const cli = async (args) => start("Convex CLI", process.execPath, ["node_modules/convex/bin/main.js", ...args], cliEnv, "/app").done;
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
    await pushAlone({
      quiet: backendQuiet(() => false), // Next, which pages connect through, is not up yet.
      pause() {
        if (stopping) throw new Error("Container is stopping");
        const paused = changeDeployment(env, "pause");
        unpause = () => paused.catch(() => {}).then(() => changeDeployment(env, "unpause"));
        return paused;
      },
      push: () => cli(["deploy", "--yes", "--typecheck", "disable", "--codegen", "disable"]),
      async restart() {
        await halt("Convex");
        await rm("/data/convex/tmp", { recursive: true, force: true });
        daemons.get("Convex").again();
        await waitFor(`${BACKEND}/version`);
      },
      async resume() {
        await changeDeployment(env, "unpause");
        unpause = null;
      },
    });
    if (digest) {
      await writeFile(`${PUSHED}.tmp`, JSON.stringify({ digest, at: new Date().toISOString() }));
      await rename(`${PUSHED}.tmp`, PUSHED);
    }
  } else {
    console.log("Functions match the last push; not pushing them again");
    await changeDeployment(env, "unpause"); // a volume can come from a start that was cut off while paused
  }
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
  const pending = await ask(env, "localAuth:setupPending") === true;
  if (pending && ["local", "convex"].includes(env.CANON_AUTH)) {
    const code = process.env.CANON_SETUP_CODE?.trim() ? "the CANON_SETUP_CODE value in this install's settings" : setupCode;
    console.log(`\nNo owner yet. Open ${site}/sign-in and enter setup code: ${code}\nThe first person to enter it owns this install. Canon backs itself up every night: see docs/updating.md.\n`);
  }
  await backUpDaily(env, asRoot).catch((error) => console.error(`Canon runs, but its daily backups could not start: ${error.message}`));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => void stop(0));
  process.umask(0o077);
  main().catch((error) => { console.error(error.message); void stop(1); });
}
