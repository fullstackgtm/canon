import { access, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runtimeAnswers, runtimeChoice } from "./recipeRuntime.mjs";

/** While a backup copies the data, the databases are stopped on purpose. This holds since when, and for how many seconds at most. */
export const PAUSED_FILE = "/tmp/canoncrm-backing-up";

/**
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   readyFile?: string,
 *   fetchImpl?: typeof fetch,
 *   checkRuntime?: typeof runtimeAnswers,
 *   checkReady?: () => Promise<void>,
 *   paused?: () => Promise<{ at: number, seconds: number } | null>,
 * }} [options]
 */
export async function checkHealth({
  env = /** @type {Record<string, string | undefined>} */ (process.env),
  readyFile = "/tmp/canoncrm-ready",
  fetchImpl = fetch,
  checkRuntime = runtimeAnswers,
  checkReady = () => access(readyFile),
  paused = () => readFile(PAUSED_FILE, "utf8").then(JSON.parse).catch(() => null),
} = {}) {
  await checkReady();
  const pause = await paused();
  if (pause && Math.abs(Date.now() - pause.at) < pause.seconds * 1000) return;
  for (const url of ["http://127.0.0.1:3210/version", "http://127.0.0.1:8787/healthz", `http://127.0.0.1:${env.PORT || "3000"}/api/public/version`]) {
    const response = await fetchImpl(url, { signal: AbortSignal.timeout(1500) });
    if (!response.ok) throw new Error(`Health check failed at ${url}`);
    await response.arrayBuffer();
  }
  const runtime = runtimeChoice(env);
  if (runtime.builtIn && !(await checkRuntime(runtime.url, 1500))) {
    throw new Error(`Health check failed at ${runtime.url}`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await checkHealth();
  } catch {
    process.exit(1);
  }
}
