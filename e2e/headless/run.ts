import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { HeadlessError, runExclusive, startChild, type CommandResult } from "./lifecycle.ts";
import { localCliEnv, withTwinSettings } from "./settings.ts";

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

if (!sandboxHome || ![convexPort, convexSitePort, nextPort, recordPort + 300].every(
  (port) => /^\d{1,5}$/.test(String(port)) && Number(port) > 0 && Number(port) <= 65535,
)) {
  console.error("Incomplete .devstack/ports.env. Restart the stack: npm run dev:stop && npm run dev:isolated -- --background");
  process.exit(1);
}

const filter = process.argv.slice(2).filter((a) => !a.startsWith("-"));
const files = readdirSync(here)
  .filter((f) => f.endsWith(".e2e.ts") && (!filter.length || filter.some((p) => f.includes(p))))
  .sort();

if (!files.length) {
  console.error(`No scenarios match ${filter.join(", ")}`);
  process.exit(1);
}

function cvx(args: string[]) {
  const env = localCliEnv(root, sandboxHome, convexPort, process.env);
  return startChild(`${root}node_modules/.bin/convex`, args, { cwd: root, env, timeout: 15_000 }).done;
}

async function waitHealth(url: string, timeoutMs: number, signal: AbortSignal): Promise<boolean> {
  if (!/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d{1,5}\/?$/.test(url)) {
    throw new HeadlessError("Digital twins require a loopback HTTP URL and port.");
  }
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  while (!deadline.aborted) {
    const ok = await fetch(`${url}/healthz`, { signal: deadline, redirect: "error" }).then((r) => r.ok).catch(() => false);
    if (ok) return true;
    await delay(150, undefined, { signal: deadline }).catch(() => {});
  }
  signal.throwIfAborted();
  return false;
}

const STRIPE_BILLING_TWIN_KEY = ["sk", "test", "twinbill"].join("_");
const STRIPE_OAUTH_TWIN_KEY = ["rk", "test", "twinoauth"].join("_");
const SLACK_TWIN_TOKEN = ["xoxb", "twin", "waitlist"].join("-");
const EMAIL_LOG_SECRET = "email_log_twin_secret";

async function twinSettings(twinsUrl: string, signal: AbortSignal): Promise<Record<string, string>> {
  const response = await fetch(`${twinsUrl}/_twin/config`, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]), redirect: "error",
  });
  if (!response.ok) throw new HeadlessError("Could not load the digital twin configuration.");
  const twinConfig = await response.json();
  if (![twinConfig?.telnyxPublicKey, twinConfig?.stripeWebhookSecret, twinConfig?.clerkWebhookSecret]
    .every((value) => typeof value === "string" && value.length)) {
    throw new HeadlessError("The digital twin configuration is incomplete.");
  }
  return {
    CANON_TWINS_URL: twinsUrl,
    CANON_TWINS_MODE: "e2e",
    APP_URL: `http://localhost:${nextPort}`,
    NEXT_PUBLIC_SITE_URL: `http://localhost:${nextPort}`,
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
    UNIPILE_CALENDAR: "on",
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
}

process.exitCode = await runExclusive(`${root}.devstack`, async (session) => {
  const { signal } = session;
  localCliEnv(root, sandboxHome, convexPort, process.env);
  const out = `${root}.e2e/headless`;
  mkdirSync(out, { recursive: true });
  const runId = String(Date.now());
  const started = Date.now();
  let spawnedTwins: ReturnType<typeof startChild> | undefined;
  let r: CommandResult;
  let calls: unknown[] = [];
  try {
    let twinsUrl = process.env.E2E_TWINS_URL;
    if (!twinsUrl && existsSync(`${root}.devstack/twins.url`)) {
      twinsUrl = readFileSync(`${root}.devstack/twins.url`, "utf8").trim();
    }
    if (!twinsUrl || !(await waitHealth(twinsUrl, 1_500, signal))) {
      const twinsPort = recordPort + 300;
      twinsUrl = `http://127.0.0.1:${twinsPort}`;
      spawnedTwins = startChild(process.execPath,
        ["--experimental-strip-types", "--no-warnings", `${root}packages/twins/src/cli.ts`, "--port", String(twinsPort)],
        { cwd: root, env: { NODE_ENV: "test" }, silent: true },
      );
      if (!(await waitHealth(twinsUrl, 15_000, signal)) || spawnedTwins.exited) {
        throw new HeadlessError("Failed to start the digital twins server.");
      }
    }

    const overrides = await twinSettings(twinsUrl, signal);
    r = await withTwinSettings(session, nextPort, overrides, cvx, async () => {
      if (spawnedTwins?.exited) throw new HeadlessError("The digital twins server stopped.");
      return startChild(
        process.execPath,
        ["--experimental-strip-types", "--no-warnings", "--test", "--test-concurrency=1", "--test-reporter=tap", ...files.map((f) => `${here}${f}`)],
        {
          cwd: root,
          signal,
          maxBytes: 64 * 1024 * 1024,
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
      ).done;
    });
    if (!signal.aborted) {
      calls = await fetch(`${twinsUrl}/_twin/calls`, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]), redirect: "error",
      }).then((res) => res.ok ? res.json() : []).catch(() => []);
    }
  } catch (error) {
    writeFileSync(`${out}/report.md`, "# Headless e2e FAILED\n\nSetup, execution or cleanup did not complete.\n");
    throw error;
  } finally {
    await spawnedTwins?.stop();
  }

  const status = signal.aborted ? signal.reason : r.status ?? 1;
  writeFileSync(`${out}/results.tap`, `${r.stdout}\n${r.stderr}`);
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
  return status;
});
