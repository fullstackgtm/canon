import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp, configFromEnv } from "../src/app.ts";
import { account, generate } from "../../../bench/crm-compare/generate.ts";
import { canon } from "../../../bench/crm-compare/canon.ts";

if (!process.env.RECORD_PERF_FILE) throw new Error("Set RECORD_PERF_FILE before starting the diagnostic load");
const token = "local-crm-compare-token-only";
const from = process.argv.indexOf("--from");
let baseline = from < 0 ? undefined : process.argv[from + 1];
if (!baseline) {
  baseline = mkdtempSync(join(tmpdir(), "record-perf-base-"));
  await generate(baseline, 1_000_000, 42);
  let close: (() => Promise<void>) | undefined;
  try {
    await canon(baseline, baseline, 1_000_000, 42, (fn) => { close = fn; });
  } finally {
    await close?.();
  }
}
console.error(`Retained pristine seed: ${baseline}`);
const replay = mkdtempSync(join(tmpdir(), "record-perf-replay-"));
mkdirSync(join(replay, "ws"));
copyFileSync(join(baseline, "canon/ws/compare.duckdb"), join(replay, "ws/compare.duckdb"));
const app = createApp({ ...configFromEnv({ NODE_ENV: "production", RECORD_SERVICE_TOKEN: token }),
  port: 0, host: "127.0.0.1", dataDir: replay, memoryLimit: "1GB", threads: 2 });
const port = await app.listen();
const call = async (path: string, body: unknown) => {
  const res = await fetch(`http://127.0.0.1:${port}/v1/workspaces/compare/${path}`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "x-workspace-id": "compare", "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const answer = await res.json();
  assert.equal(res.status, 200, JSON.stringify(answer));
  return answer;
};
try {
  for (let i = 0; i < 10; i++) {
    await call("accounts/list", { filter: { industry: ["Software"], country: ["US"], employeeMin: 200 }, sort: { field: "employees", dir: "desc" }, limit: 50 });
    await call("accounts/get", { id: account(0).id });
    await call("p/deal/list", { filter: [{ field: "companyId", op: "eq", value: account(0).id }], limit: 200 });
    await call("p/search", { q: "nova", objects: ["account", "contact"], limit: 25, perObject: 25 });
  }
  for (let b = 0; b < 4; b++) {
    await call("accounts/upsert", {
      records: Array.from({ length: 2500 }, (_, j) => {
        const i = b * 2500 + j;
        return { ...account(i < 5000 ? i : 1_000_000 + i - 5000), ownerId: `bulk-${i}` };
      }), source: "benchmark", idempotencyKey: `profile-w1-${b}`,
    });
  }
} finally {
  await app.shutdown();
  console.error(`Retained diagnostic replay: ${replay}`);
}
