import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
} from "node:fs";
import {
  tmpdir,
  cpus,
  totalmem,
  platform,
  release,
  arch,
  loadavg,
} from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import assert from "node:assert/strict";
import { account, contacts, generate, reference } from "./generate.ts";
import { canon } from "./canon.ts";
import { pgStart } from "./postgres.ts";
import { command, here, type System } from "./runtime.ts";

const args = process.argv.slice(2);
const option = (name: string, fallback: string) => {
  const i = args.indexOf("--" + name);
  return i < 0 ? fallback : args[i + 1];
};
const scale = option("scale", "100k"),
  n =
    (
      { "100k": 100000, "1M": 1000000, "10M": 10000000 } as Record<
        string,
        number
      >
    )[scale] ?? Number(scale);
const samples = Number(option("samples", "200")),
  seconds = Number(option("write-seconds", "60")),
  seed = Number(option("seed", "42"));
if (
  !Number.isInteger(n) ||
  n < 32 ||
  !Number.isInteger(samples) ||
  samples < 1 ||
  !(seconds > 0)
)
  throw Error("invalid scale/samples/write-seconds");
const requested = option("systems", "canon,postgres,postgrest").split(",");
if (requested.some((s) => !["canon", "postgres", "postgrest"].includes(s)))
  throw Error("unknown system");
const out = join(
  here,
  "results",
  option("output", new Date().toISOString().slice(0, 10) + "-" + scale),
);
mkdirSync(out, { recursive: true });
const temp = mkdtempSync(join(tmpdir(), "crm-compare-"));
const cleanups: (() => Promise<void>)[] = [];
let cleanupPromise: Promise<void> | undefined;
function cleanup() {
  cleanupPromise ??= (async () => {
    const failures: unknown[] = [];
    for (const close of [...cleanups].reverse()) {
      try {
        await close();
      } catch (error) {
        failures.push(error);
      }
    }
    rmSync(temp, { recursive: true, force: true });
    if (failures.length)
      throw new AggregateError(failures, "benchmark cleanup failed");
  })();
  return cleanupPromise;
}
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, () => {
    void cleanup().finally(() => process.exit(130));
  });

const metadata = {
  scale,
  n,
  seed,
  samples,
  writeSeconds: seconds,
  node: process.version,
  os: `${platform()} ${release()} ${arch()}`,
  cpu: cpus()[0].model,
  cores: cpus().length,
  memoryBytes: totalmem(),
  loadAverage: loadavg(),
  commit: command("git", ["rev-parse", "HEAD"]),
  recordServiceMemory: "1GB",
  recordServiceThreads: 2,
  postgresSettings: readFileSync(join(here, "postgresql.conf"), "utf8"),
  firstRun:
    "First query after loading, verification and initial rescore. Not OS-cache cold.",
  activities:
    "Only generated at 10M, following the dataset table (A only at 10M).",
  limits:
    "DuckDB workspace budget is 1GB and 2 threads. Postgres shared_buffers=256MB, work_mem=16MB, effective_cache_size=1GB, 2 parallel workers. These are tuning budgets, not equal process RSS or hard CPU quotas.",
  versions: {} as Record<string, string>,
  skipped: {} as Record<string, string>,
};
type Result = {
  query: string;
  system: string;
  correct: boolean | string;
  error?: string;
  first?: { clientMs: number; serverMs: number | null };
  samples: { clientMs: number; serverMs: number | null }[];
  writesPerSec?: number;
};
const results: Result[] = [];
const pct = (xs: number[], p: number) => {
  const a = xs.filter(Number.isFinite).sort((a, b) => a - b);
  return a.length
    ? Number(a[Math.min(a.length - 1, Math.ceil(a.length * p) - 1)].toFixed(3))
    : null;
};
function report() {
  const raw = JSON.stringify({ metadata, results }, (_key, value) =>
    typeof value === "number" ? Number(value.toFixed(3)) : value,
  );
  writeFileSync(join(out, "samples.json.gz"), gzipSync(raw));
  const lines = [
    "# CRM query benchmark, tier A",
    "",
    `Scale ${scale}. ${n.toLocaleString()} accounts, ${Math.ceil(n / 5) * 3} contacts, ${Math.floor(n / 4)} deals. Seed ${seed}. ${samples} warm samples per query.`,
    "",
    `Machine ${metadata.cpu}, ${metadata.cores} cores, ${(metadata.memoryBytes / 2 ** 30).toFixed(0)} GiB, ${metadata.os}. Node ${metadata.node}. Load average at start ${metadata.loadAverage.map((n) => n.toFixed(2)).join(", ")}. Commit ${metadata.commit}.`,
    "",
    ...Object.entries(metadata.versions).map(([s, v]) => `${s}: ${v}`),
    "",
    metadata.firstRun,
    metadata.limits,
    metadata.activities,
    "",
    "Client time includes request, response and JSON parsing. Server time is the sum of Canon Server-Timing durations, or clock_timestamp around SQL in a shared RPC function. SQL server time excludes transaction commit and HTTP overhead. Multi-call Canon queries include all calls. PostgREST uses the same functions and database as direct SQL. Q3 and Q3b accept any 25 unique matching hits and check each against the generator, because search ranking is not specified. Q9 returns an exact count. W1 is one 10k-row bulk operation, half changed and half new. W2 uses 32 clients, retains all raw timings and verifies every final edited record.",
    "",
    "| Query | System | Client p50 ms | Client p95 ms | Server p50 ms | Server p95 ms | First client / server ms | Correct? | Writes/s |",
    "|---|---|---:|---:|---:|---:|---|---|---:|",
  ];
  for (const r of results)
    lines.push(
      `| ${r.query} | ${r.system} | ${
        pct(
          r.samples.map((s) => s.clientMs),
          0.5,
        ) ?? "-"
      } | ${
        pct(
          r.samples.map((s) => s.clientMs),
          0.95,
        ) ?? "-"
      } | ${
        pct(
          r.samples.flatMap((s) => (s.serverMs === null ? [] : [s.serverMs])),
          0.5,
        ) ?? "-"
      } | ${
        pct(
          r.samples.flatMap((s) => (s.serverMs === null ? [] : [s.serverMs])),
          0.95,
        ) ?? "-"
      } | ${r.first ? `${r.first.clientMs.toFixed(3)} / ${r.first.serverMs?.toFixed(3) ?? "-"}` : "-"} | ${r.correct}${r.error ? " " + r.error.replaceAll("|", "/").replaceAll("\n", " ") : ""} | ${r.writesPerSec?.toFixed(1) ?? "-"} |`,
    );
  const losses: string[] = [];
  for (const c of results.filter(
    (r) => r.system === "canon" && r.correct === true,
  )) {
    for (const p of results.filter(
      (r) =>
        r.system === "postgres" && r.query === c.query && r.correct === true,
    )) {
      const cm = pct(
          c.samples.map((s) => s.clientMs),
          0.5,
        ),
        pm = pct(
          p.samples.map((s) => s.clientMs),
          0.5,
        );
      if (cm && pm && pm < cm)
        losses.push(
          `${c.query} (${(cm / pm).toFixed(2)}x lower Postgres client p50)`,
        );
    }
  }
  lines.push(
    "",
    `Where Canon loses in this run: ${losses.join(", ") || "no comparable correct measurements yet"}.`,
    "",
    "One run per scale. No repeated-run variance or profiling evidence; architecture-wide winner claims are inconclusive. The host is shared and OS caches were not flushed. Postgres and PostgREST share storage and the OS cache. Query order rotates systems between samples. W2 counts only successful writes, and a correctness failure removes the entire operation from the timing table.",
    "",
    ...Object.entries(metadata.skipped).map(
      ([s, reason]) => `**SKIPPED ${s}: ${reason}**`,
    ),
  );
  writeFileSync(join(out, "summary.md"), lines.join("\n").trimEnd() + "\n");
}
try {
  console.error(`generating ${n} accounts in ${temp}`);
  await generate(temp, n, seed);
  console.error("computing reference");
  const expected = reference(n, seed);
  const validate = (q: string, answer: any) => {
    if (q !== "Q3" && q !== "Q3b") {
      assert.deepEqual(answer, expected[q as keyof typeof expected]);
      return;
    }
    const term = q === "Q3b" ? "ova" : "nova";
    assert.equal(answer.length, q === "Q3b" ? expected.Q3b : expected.Q3);
    const ids = new Set<string>();
    for (const hit of answer) {
      assert.ok(!ids.has(hit.id));
      ids.add(hit.id);
      const title = hit.title;
      assert.ok(title.toLowerCase().includes(term));
      if (q === "Q3b") assert.ok(!title.toLowerCase().split(/[^a-z]+/).some((word: string) => word.startsWith(term)));
      const i = Number(/(\d{9})/.exec(title)?.[1]);
      assert.ok(i >= 0 && i < n);
      if (hit.object === "account") {
        const a = account(i, seed);
        assert.equal(hit.id, a.id);
        assert.equal(title, a.name);
      } else {
        const c = contacts(i, seed).find((c) => c.fullName === title);
        assert.ok(c);
        assert.equal(hit.id, c.id);
      }
    }
  };
  const systems: System[] = [];
  if (requested.includes("canon")) {
    console.error("starting Canon");
    const s = await canon(temp, temp, n, seed, (close) => cleanups.push(close));
    systems.push(s);
  }
  if (requested.some((s) => s === "postgres" || s === "postgrest")) {
    console.error("starting Postgres");
    const pg = await pgStart(
      temp,
      temp,
      requested.includes("postgrest"),
      n,
      (close) => cleanups.push(close),
    );
    systems.push(...pg.systems.filter((s) => requested.includes(s.name)));
    if (pg.restSkip) metadata.skipped.postgrest = pg.restSkip;
  }
  for (const s of systems) {
    metadata.versions[s.name] = s.version;
    assert.equal(await s.count(), n);
  }
  for (const q of ["Q1", "Q2", "Q3", "Q3b", "Q4", "Q5", "Q6", "Q7", "Q8", "Q9"]) {
    console.error(`measuring ${q}`);
    const active = new Map<System, Result>();
    for (const s of systems) {
      const r: Result = {
        query: q,
        system: s.name,
        correct: true,
        samples: [],
      };
      results.push(r);
      if (s.unsupported[q]) {
        r.correct = "unsupported";
        r.error = s.unsupported[q];
        continue;
      }
      try {
        const first = await s.query(q);
        validate(q, first.answer);
        r.first = { clientMs: first.clientMs, serverMs: first.serverMs };
        active.set(s, r);
      } catch (e) {
        r.correct = false;
        r.error = String(e);
        console.error(`${q} ${s.name}: ${e}`);
      }
    }
    for (let i = 0; i < samples; i++) {
      if (i % 25 === 0) console.error(`${q} warm sample ${i}/${samples}`);
      const order = [...active.keys()];
      if (order.length) order.push(...order.splice(0, i % order.length));
      for (const s of order) {
        const r = active.get(s)!;
        try {
          const sample = await s.query(q);
          validate(q, sample.answer);
          r.samples.push({
            clientMs: sample.clientMs,
            serverMs: sample.serverMs,
          });
        } catch (e) {
          r.correct = false;
          r.error = String(e);
          r.samples = [];
          active.delete(s);
        }
      }
    }
    report();
  }
  for (const s of systems) {
    console.error(`writes ${s.name}`);
    const r: Result = {
      query: "W1",
      system: s.name,
      correct: true,
      samples: [],
    };
    results.push(r);
    try {
      const half = Math.min(5000, n);
      await s.resetWrites?.();
      const records = Array.from({ length: half * 2 }, (_, i) => ({
        ...account(i < half ? i : n + i - half, seed),
        ownerId: `bulk-${i}`,
      }));
      const start = performance.now();
      let server = 0;
      for (let b = 0; b < Math.ceil(records.length / 2500); b++) {
        const x = await s.bulk(
          records.slice(b * 2500, (b + 1) * 2500),
          "w1-" + b,
        );
        server += x.serverMs ?? 0;
      }
      const measurement = {
        clientMs: performance.now() - start,
        serverMs: server,
      };
      assert.equal(await s.count(), n + half);
      for (const a of records) await s.checkWrite(a.domain, a.ownerId);
      r.first = measurement;
      r.samples.push(measurement);
    } catch (e) {
      r.correct = false;
      r.error = String(e);
      r.samples = [];
    }
    const w: Result = {
      query: "W2",
      system: s.name,
      correct: true,
      samples: [],
    };
    results.push(w);
    const start = performance.now();
    let count = 0;
    const final = new Map<number, string>();
    try {
      await Promise.all(
        Array.from({ length: 32 }, async (_, worker) => {
          let k = 0;
          while (performance.now() - start < seconds * 1000) {
            const i = worker,
              owner = `edit-${worker}-${k++}`;
            const x = await s.edit(
              account(i, seed).id,
              owner,
              `w2-${worker}-${k}`,
            );
            w.samples.push({ clientMs: x.clientMs, serverMs: x.serverMs });
            final.set(i, owner);
            count++;
          }
        }),
      );
      const elapsed = performance.now() - start;
      for (const [i, value] of final)
        await s.checkWrite(account(i, seed).domain, value);
      w.writesPerSec = count / (elapsed / 1000);
    } catch (e) {
      w.correct = false;
      w.error = String(e);
      w.samples = [];
    }
    report();
  }
  report();
  console.error(`results ${out}`);
  if (results.some((r) => r.correct === false)) process.exitCode = 1;
} finally {
  await cleanup();
}
