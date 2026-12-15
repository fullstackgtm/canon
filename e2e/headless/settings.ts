import { randomUUID } from "node:crypto";
import { closeSync, existsSync, lstatSync, openSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { isTwinBypassAllowed } from "../../convex/lib/twins.ts";
import { HeadlessError, type CommandResult, type Session } from "./lifecycle.ts";

export type Cli = (args: string[]) => Promise<CommandResult>;

export function localCliEnv(root: string, sandbox: string, port: string, parent: NodeJS.ProcessEnv) {
  const unsafe = new HeadlessError("Cannot verify this worktree's anonymous local stack. Check the isolated stack setup.");
  const file = join(root, ".env.local");
  if (!isAbsolute(sandbox) || !parent.HOME || realpathSync(sandbox) === realpathSync(parent.HOME) ||
      existsSync(join(sandbox, ".convex/config.json")) || existsSync(join(root, ".env")) || !lstatSync(file).isFile()) throw unsafe;

  const lines = readFileSync(file, "utf8").split(/[\r\n]/).map((line) => line.trim()).filter((line) => line && !line.startsWith("#"));
  const selectors = lines.filter((line) => !/^NEXT_PUBLIC_(CONVEX_)?SITE_URL=http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(line));
  const deployment = selectors.find((line) => line.startsWith("CONVEX_DEPLOYMENT="))
    ?.match(/^CONVEX_DEPLOYMENT=anonymous:(anonymous-[\w-]+)(?:\s+#.*)?$/);
  if (selectors.length !== 2 || !selectors.includes("NEXT_PUBLIC_CONVEX_URL=http://127.0.0.1:" + port) || !deployment ||
      existsSync(join(sandbox, ".convex/anonymous-convex-backend-state", deployment[1]))) throw unsafe;

  const env: NodeJS.ProcessEnv = { ...parent, HOME: sandbox, CONVEX_AGENT_MODE: "anonymous" };
  for (const key of ["CONVEX_DEPLOYMENT", "CONVEX_DEPLOY_KEY", "CONVEX_SELF_HOSTED_URL", "CONVEX_SELF_HOSTED_ADMIN_KEY",
    "CONVEX_OVERRIDE_ACCESS_TOKEN", "CONVEX_PROVISION_HOST"]) delete env[key];
  return env;
}

function scalar(value: unknown): value is string {
  return typeof value === "string" && value.trim() === value && !/[\p{Cc}\p{Cs}'"\x60#\\\u2028\u2029\ufffd]/u.test(value);
}

async function snapshot(cli: Cli, nextPort: string) {
  const { status, stdout, stderr } = await cli(["env", "list"]);
  const unsafe = new HeadlessError("Cannot read an exact local settings snapshot. Check for warnings or multiline values.");
  if (status !== 0 || stderr || !stdout.endsWith("\n") || stdout.includes("\ufffd")) throw unsafe;
  const values = new Map<string, string>();
  for (const line of stdout.slice(0, -1).split("\n")) {
    const row = /^([a-zA-Z_]\w*)=(.*)$/u.exec(line);
    // Convex 1.34 quotes multiline values. A continuation can look like another assignment.
    if (!row || values.has(row[1]) || /^['"\x60]/.test(row[2])) throw unsafe;
    values.set(row[1], row[2]);
  }
  if (values.get("CANONCRM_LOCAL_STACK") !== "true" || values.get("CANON_SERVICE_JWT_ISSUER") !== "http://localhost:" + nextPort + "/service") {
    throw new HeadlessError("Local settings do not match this worktree.");
  }
  return values;
}

function requireDemo(values: Map<string, string>) {
  if (!isTwinBypassAllowed({ CANON_AUTH: values.get("CANON_AUTH"), FSGTM_ENABLE_DEMO_DATA: values.get("FSGTM_ENABLE_DEMO_DATA") })) {
    throw new HeadlessError("Headless scenarios require a local demo stack with twin routing enabled.");
  }
}

export async function withTwinSettings<T>(
  session: Session, nextPort: string, overrides: Record<string, string>, cli: Cli, scenarios: () => Promise<T>,
): Promise<T> {
  session.signal.throwIfAborted();
  const original = await snapshot(cli, nextPort);
  requireDemo(original);
  if (original.get("CANON_TWINS_MODE") === "e2e") throw new HeadlessError("An earlier run left twin mode active. Check local settings.");
  const changed = Object.entries(overrides).flatMap(([key, twin]) => {
    const before = original.get(key);
    if (before === twin) return [];
    if (!scalar(twin) || (before !== undefined && !scalar(before))) {
      throw new HeadlessError("Cannot safely round-trip local setting " + key + ".");
    }
    return [{ key, before, twin }];
  });

  let uncertain = false;
  async function mutate(args: string[]) {
    const result = await cli(args).catch(() => null);
    if (result?.status === 0) return;
    uncertain = true;
    throw new HeadlessError("Local settings write failed.");
  }

  async function set(entries: [string, string][]) {
    const path = join(session.directory, randomUUID() + ".env");
    const fd = openSync(path, "wx", 0o600);
    try {
      writeFileSync(fd, entries.map(([key, value]) => key + "=" + value + "\n").join(""));
      await mutate(["env", "set", "--from-file", path, "--force"]);
    } finally {
      try { closeSync(fd); } finally { unlinkSync(path); }
    }
  }

  async function restore() {
    const current = await snapshot(cli, nextPort);
    let failed = false;
    for (const { key, before, twin } of changed) {
      if (current.get(key) === before) continue;
      if (current.get(key) !== twin) {
        console.error("Left a concurrent change to " + key + " untouched.");
        failed = true;
        continue;
      }
      try {
        if (before === undefined) await mutate(["env", "remove", key]);
        else await set([[key, before]]);
      } catch {
        console.error("Failed to restore " + key + ".");
        failed = true;
      }
    }
    const final = await snapshot(cli, nextPort);
    const pending = changed.filter(({ key, before }) => final.get(key) !== before);
    if (pending.length) {
      throw new HeadlessError("Local settings still differ for " + pending.map(({ key }) => key).join(", ") + ".");
    }
    if (uncertain || failed) throw new HeadlessError("Local settings restoration is unconfirmed.");
    session.unverified = false;
  }

  session.signal.throwIfAborted();
  if (!changed.length) return scenarios();
  session.unverified = true;
  try {
    await set(changed.map(({ key, twin }) => [key, twin]));
    session.signal.throwIfAborted();
    const applied = await snapshot(cli, nextPort);
    requireDemo(applied);
    if (Object.entries(overrides).some(([key, value]) => applied.get(key) !== value)) {
      throw new HeadlessError("Some twin settings did not take effect.");
    }
    session.signal.throwIfAborted();
    return await scenarios();
  } finally {
    await restore();
  }
}
