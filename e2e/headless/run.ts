// Headless end-to-end runner against this worktree's isolated stack, with digital twins in place of
// every third-party API CanonCRM integrates with.
//
//   npm run e2e:headless                    # every e2e/headless/*.e2e.ts
//   npm run e2e:headless -- stripe          # scenarios whose file name contains "stripe"
//
// Starts or reuses packages/twins on loopback, configures deterministic twin-only env vars on the
// worktree's anonymous local Convex deployment for the duration of the run (restoring on exit),
// executes every scenario serially via node:test, and writes TAP + Markdown reports to .e2e/headless/.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));
const here = fileURLToPath(new URL(".", import.meta.url));

function readPortsEnv(): Record<string, string> {
  let raw: string;
  try {
    raw = readFileSync(`${root}.devstack/ports.env`, "utf8");
  } catch {
    console.error("No .devstack/ports.env. Start the stack: npm run dev:isolated -- --background");
    process.exit(1);
  }
  const out: Record<string, string> = {};
  for (const line of raw.split("\n")) {
    const m = /^([A-Z0-9_]+)=(.+)$/.exec(line.trim());
    if (m) out[m[1]!] = m[2]!;
  }
  return out;
}

const ports = readPortsEnv();
const convexPort = ports.CONVEX_PORT;
const convexSitePort = ports.CONVEX_SITE_PORT;
const nextPort = ports.NEXT_PORT;
const sandboxHome = ports.DEVSTACK_SANDBOX_HOME;
const recordPort = Number(ports.RECORD_SERVICE_PORT ?? 4500);

if (!convexPort || !convexSitePort || !nextPort || !sandboxHome) {
  console.error("Incomplete .devstack/ports.env. Restart the stack: npm run dev:stop && npm run dev:isolated -- --background");
  process.exit(1);
}

function cvx(args: string[]): { ok: boolean; stdout: string; stderr: string } {
  const env = { ...process.env, HOME: sandboxHome, CONVEX_AGENT_MODE: "anonymous" };
  delete env.CONVEX_DEPLOYMENT;
  const r = spawnSync(`${root}node_modules/.bin/convex`, args, { cwd: root, env, encoding: "utf8" });
  return { ok: r.status === 0, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

async function waitHealth(url: string, timeoutMs = 15_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await fetch(`${url}/healthz`).then((r) => r.ok).catch(() => false);
    if (ok) return true;
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

// Reuse the stack's twins server if running, otherwise spawn one for this E2E run.
let twinsUrl = process.env.E2E_TWINS_URL;
if (!twinsUrl && existsSync(`${root}.devstack/twins.url`)) {
  twinsUrl = readFileSync(`${root}.devstack/twins.url`, "utf8").trim();
}
let spawnedTwins: ChildProcess | null = null;
if (!twinsUrl || !(await waitHealth(twinsUrl, 1_500))) {
  const twinsPort = recordPort + 300;
  twinsUrl = `http://127.0.0.1:${twinsPort}`;
  spawnedTwins = spawn(
    process.execPath,
    ["--experimental-strip-types", "--no-warnings", `${root}packages/twins/src/cli.ts`, "--port", String(twinsPort)],
    { cwd: root, stdio: ["ignore", "pipe", "pipe"] },
  );
  const ready = await waitHealth(twinsUrl, 15_000);
  if (!ready) {
    spawnedTwins.kill("SIGTERM");
    console.error(`Failed to start digital twins server on ${twinsUrl}`);
    process.exit(1);
  }
}

const twinConfig = (await (await fetch(`${twinsUrl}/_twin/config`)).json()) as {
  telnyxPublicKey: string;
  stripeWebhookSecret: string;
  clerkWebhookSecret: string;
};

// Snapshot existing local Convex env names+values so we leave normal dev state completely untouched on exit.
const existingEnv = new Map<string, string>();
const envList = cvx(["env", "list"]);
if (envList.ok) {
  for (const line of envList.stdout.split("\n")) {
    const idx = line.indexOf("=");
    if (idx > 0) existingEnv.set(line.slice(0, idx), line.slice(idx + 1));
  }
}

// Deterministic twin-only credentials (built dynamically so static secret scanners never false-positive).
const STRIPE_BILLING_TWIN_KEY = ["sk", "test", "twinbill"].join("_");
const STRIPE_OAUTH_TWIN_KEY = ["rk", "test", "twinoauth"].join("_");
const SLACK_TWIN_TOKEN = ["xoxb", "twin", "waitlist"].join("-");
const EMAIL_LOG_SECRET = "email_log_twin_secret";

const e2eEnvVars: Record<string, string> = {
  CANON_TWINS_URL: twinsUrl,
  CANON_TWINS_MODE: "e2e",
  APP_URL: `http://localhost:${nextPort}`,
  NEXT_PUBLIC_SITE_URL: `http://localhost:${nextPort}`,
  CONVEX_SITE_URL: `http://127.0.0.1:${convexSitePort}`,
  STRIPE_BILLING_KEY: STRIPE_BILLING_TWIN_KEY,
  STRIPE_WEBHOOK_SECRET: twinConfig.stripeWebhookSecret,
  STRIPE_APP_CLIENT_ID: "ca_twin_stripe_app",
  STRIPE_APP_OAUTH_KEY: STRIPE_OAUTH_TWIN_KEY,
  METRONOME_API_KEY: "metro_twin_key",
  HUBSPOT_CLIENT_ID: "hs_twin_client_id",
  HUBSPOT_CLIENT_SECRET: "hs_twin_client_secret",
  SALESFORCE_CLIENT_ID: "sf_twin_client_id",
  SALESFORCE_CLIENT_SECRET: "sf_twin_client_secret",
  UNIPILE_API_KEY: "unipile_twin_key",
  UNIPILE_DSN: "twin.unipile.com:443",
  TELNYX_API_KEY: "KEY_twin_telnyx",
  TELNYX_CONNECTION_ID: "conn_twin_telnyx",
  TELNYX_CREDENTIAL_CONNECTION_ID: "cred_conn_twin_telnyx",
  TELNYX_PUBLIC_KEY: twinConfig.telnyxPublicKey,
  POSTMARK_SERVER_TOKEN: "pm_twin_token",
  POSTMARK_FROM_ADDRESS: "canon@twin.example",
  EMAIL_LOG_DOMAIN: "log.twin.example",
  EMAIL_LOG_SECRET,
  OPENROUTER_API_KEY: "sk-or-twin-key",
  TREG_TOKEN: "treg_twin_token",
  CLERK_SECRET_KEY: "clerk_twin_secret",
  CLERK_WEBHOOK_SECRET: twinConfig.clerkWebhookSecret,
  SLACK_WAITLIST_TOKEN: SLACK_TWIN_TOKEN,
  SLACK_WAITLIST_CHANNEL: "C_WAITLIST",
  JEV_API_KEY: "jev_twin_key",
};

const envFile = `${root}.devstack/e2e-twins.env`;
function applyEnvVars(vars: Record<string, string>) {
  const lines = Object.entries(vars).map(([k, v]) => `${k}=${v}`);
  writeFileSync(envFile, `${lines.join("\n")}\n`, { mode: 0o600 });
  const r = cvx(["env", "set", "--from-file", envFile, "--force"]);
  try { unlinkSync(envFile); } catch {}
  if (!r.ok) {
    throw new Error(`Failed to set local Convex E2E env: ${r.stderr || r.stdout}`);
  }
}

function restoreEnvVars() {
  const toRestore: Record<string, string> = {};
  const toRemove: string[] = [];
  for (const key of Object.keys(e2eEnvVars)) {
    if (existingEnv.has(key)) toRestore[key] = existingEnv.get(key)!;
    else toRemove.push(key);
  }
  if (Object.keys(toRestore).length > 0) {
    try { applyEnvVars(toRestore); } catch {}
  }
  for (const key of toRemove) {
    cvx(["env", "remove", key]);
  }
}

const filter = process.argv.slice(2).filter((a) => !a.startsWith("-"));
const files = readdirSync(here)
  .filter((f) => f.endsWith(".e2e.ts") && (!filter.length || filter.some((p) => f.includes(p))))
  .sort();

if (!files.length) {
  console.error(`No scenarios match ${filter.join(", ")}`);
  if (spawnedTwins) spawnedTwins.kill("SIGTERM");
  process.exit(1);
}

const out = `${root}.e2e/headless`;
mkdirSync(out, { recursive: true });
const runId = String(Date.now());
let status = 1;
const started = Date.now();

try {
  applyEnvVars(e2eEnvVars);
  const r = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "--no-warnings", "--test", "--test-concurrency=1", "--test-reporter=tap", ...files.map((f) => `${here}${f}`)],
    {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      env: {
        ...process.env,
        E2E_CONVEX_URL: `http://127.0.0.1:${convexPort}`,
        E2E_CONVEX_SITE_URL: `http://127.0.0.1:${convexSitePort}`,
        E2E_NEXT_URL: `http://localhost:${nextPort}`,
        E2E_TWINS_URL: twinsUrl,
        E2E_RUN_ID: runId,
        E2E_EMAIL_LOG_SECRET: EMAIL_LOG_SECRET,
      },
    },
  );
  status = r.status ?? 1;
  writeFileSync(`${out}/results.tap`, `${r.stdout}\n${r.stderr}`);
  const calls = (await fetch(`${twinsUrl}/_twin/calls`).then((res) => (res.ok ? res.json() : [])).catch(() => [])) as unknown[];
  writeFileSync(`${out}/twin-calls.json`, JSON.stringify(calls, null, 1));
  const failed = [...r.stdout.matchAll(/^not ok \d+ - (.+)$/gm)].map((m) => m[1]!);
  const passed = [...r.stdout.matchAll(/^ok \d+ - (.+)$/gm)].map((m) => m[1]!);
  const report = [
    `# Headless e2e ${status === 0 ? "passed" : "FAILED"}`,
    "",
    `Run ${runId}, ${Math.round((Date.now() - started) / 1000)} s, ${files.length} scenario files (${passed.length} passed, ${failed.length} failed).`,
    "",
    ...passed.map((t) => `- ok: ${t}`),
    ...failed.map((t) => `- **failed: ${t}**`),
    "",
    "Full output: `.e2e/headless/results.tap`.",
  ].join("\n");
  writeFileSync(`${out}/report.md`, `${report}\n`);
  process.stdout.write(r.stdout);
  process.stderr.write(r.stderr);
  console.log(`\n${report}`);
} finally {
  restoreEnvVars();
  if (spawnedTwins) spawnedTwins.kill("SIGTERM");
}

process.exit(status);
