import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statfsSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";
import { extract, pack, restorePlan, verifyArchive } from "../scripts/selfhost/backup.mjs";
import { decrypt, fetchBack, keep, newBackupKey, packStaged, prepare, send } from "../scripts/selfhost/backupJobs.mjs";
import { createBackups, dailyName, dailyPrefix, quietWatch, surplus } from "../scripts/selfhost/dailyBackups.mjs";

const HOUR = 3_600_000, DAY = 24 * HOUR;
const META = { app: { commit: "abc" }, dataEpoch: 1, recordServiceContract: "1.0.0" };

function snapshot(dir: string): Record<string, string> {
  const files: Record<string, string> = {};
  const walk = (at: string) => {
    for (const name of readdirSync(at).sort()) {
      const path = join(at, name);
      if (statSync(path).isDirectory()) { files[`${relative(dir, path)}/`] = ""; walk(path); }
      else files[relative(dir, path)] = readFileSync(path, "utf8");
    }
  };
  walk(dir);
  return files;
}

function setup() {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), "selfhost-backup-test-")));
  const data = join(temp, "data"), folder = join(temp, "backups");
  mkdirSync(folder);
  const files = {
    "convex/db.sqlite3": "sqlite pages",
    "convex/tmp/.tmpA/runtime.js": "scratch",
    "records/ws/ws1.duckdb": "duckdb pages",
    [`records/ws/${"w".repeat(120)}.duckdb`]: "a path past the ustar name field",
    "credentials/backup_key": newBackupKey(),
  };
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(join(data, path, ".."), { recursive: true });
    writeFileSync(join(data, path), body);
  }
  const expected = snapshot(data);
  delete expected["convex/tmp/.tmpA/"];
  delete expected["convex/tmp/.tmpA/runtime.js"];
  const restored = async (file: string) => { const dir = mkdtempSync(join(temp, "restored-")); await extract(file, dir, null); return snapshot(dir); };
  return { temp, data, folder, expected, restored, done: () => rmSync(temp, { recursive: true, force: true }) };
}

test("a backup restores the same files, and a damaged one or one from another data epoch is refused", async () => {
  const t = setup();
  try {
    const good = join(t.temp, "good.tar.gz");
    await pack(t.data, good, META);
    assert.deepEqual(await t.restored(good), t.expected);
    const raw = gunzipSync(readFileSync(good));
    raw[raw.indexOf("duckdb pages")] ^= 1;
    const damaged = join(t.temp, "damaged.tar.gz");
    writeFileSync(damaged, gzipSync(raw));
    await assert.rejects(verifyArchive(damaged), /checksum/);
    const contract = { epoch: 2, minEpoch: 1, migrations: [{ epoch: 2, run: "npm run migrate-two" }] };
    const plans = [0, 1, 2, 3].map((dataEpoch) => restorePlan({ dataEpoch }, contract));
    assert.deepEqual(plans.map((plan) => plan.ok), [false, true, true, false]);
    assert.deepEqual([plans[1].migrations, plans[2].migrations], [["npm run migrate-two"], []]);
  } finally { t.done(); }
});

test("the container's steps run as a command of their own, and take no path or other install from Canon's own user", () => {
  const job = (value: object) => spawnSync(process.execPath, ["scripts/selfhost/backup.mjs", "--job", JSON.stringify(value)], { encoding: "utf8" });
  for (const value of [{ op: "prepare", prefix: "../canon-daily-" }, { op: "fetch", prefix: dailyPrefix("", "a"), name: `${dailyPrefix("", "a")}/../../x` }, { op: "prepare", prefix: dailyPrefix("canon-b", "a") }]) {
    const run = job(value);
    assert.deepEqual([run.status, run.stdout, run.stderr], [1, "", "Not a backup job\n"]);
  }
});

test("only this install's own old backups are cleared, and never the newest", () => {
  const mine = dailyPrefix("canon", "a"), start = Date.UTC(2026, 0, 1, 3);
  let kept: string[] = [];
  for (let day = 0; day < 120; day++) {
    kept.push(dailyName(mine, start + day * DAY));
    const old = new Set(surplus(mine, kept));
    kept = kept.filter((name) => !old.has(name));
    assert.ok(kept.includes(dailyName(mine, start + day * DAY)));
  }
  assert.equal(kept.length, 11);
  assert.ok(kept.includes(dailyName(mine, start + 113 * DAY)) && kept[0] < dailyName(mine, start + 98 * DAY));
  const others = Array.from({ length: 30 }, (_, day) => dailyName(dailyPrefix("canon", "b"), start + day * DAY));
  assert.deepEqual(surplus(mine, [...others, "canon-backup-20260101T000000Z.tar.gz", "notes.txt"]), []);
});

test("a full folder is never cleared of the last good backup, whatever the names say, and of none when that one can't be read", async () => {
  const t = setup();
  try {
    const prefix = dailyPrefix("canon", "a"), [old, good, ahead] = [0, 1, 400].map((day) => dailyName(prefix, Date.UTC(2026, 0, 1, 3) + day * DAY));
    // Files that say they are large and take no room stand in for a disk that they fill.
    for (const name of [old, ahead]) { writeFileSync(join(t.folder, name), ""); truncateSync(join(t.folder, name), 2 ** 40); }
    await pack(t.data, join(t.folder, good), META);
    const { bavail, bsize } = statfsSync(t.folder);
    const full = async () => { await assert.rejects(prepare({ prefix, last: good }, { data: t.data, folder: t.folder, hasFolder: true, left: bavail * bsize + 1.5 * 2 ** 40 }), { kind: "full" }); return readdirSync(t.folder); };
    const bytes = readFileSync(join(t.folder, good));
    writeFileSync(join(t.folder, good), bytes.subarray(0, 100));
    assert.deepEqual(await full(), [old, good, ahead]);
    writeFileSync(join(t.folder, good), bytes);
    assert.deepEqual(await full(), [good]);
  } finally { t.done(); }
});

test("Canon comes back after every backup, keeps the last good one when the next fails, and sends a refused copy again without a pause", async () => {
  const t = setup();
  try {
    let now = Date.UTC(2026, 11, 1, 12), saved: any = null, running = true, pauses = 0, refuse = true, full = false;
    const bucket = new Map<string, Buffer>();
    const store = {
      clear: async () => {}, list: async () => [...bucket.keys()], remove: async (name: string) => { bucket.delete(name); },
      put: async (name: string, chunks: AsyncIterable<Buffer>) => {
        if (refuse) throw Object.assign(new Error("no"), { name: "AccessDenied", $metadata: { httpStatusCode: 403 } });
        const all: Buffer[] = []; for await (const chunk of chunks) all.push(chunk);
        bucket.set(name, Buffer.concat(all));
      },
    };
    const prefix = dailyPrefix("canon", "secret");
    const at = { data: t.data, folder: t.folder, hasFolder: true };
    const jobs: Record<string, (job: any) => Promise<unknown>> = {
      prepare: (job) => prepare(job, { ...at, left: full ? 2 ** 60 : 0 }), keep: (job) => keep(job, at), fetch: (job) => fetchBack(job, at), send: (job) => send(job, { data: t.data, store }),
      pack: (job) => { assert.equal(running, false); return packStaged(job, at); },
    };
    const backups = createBackups({
      prefix, folder: { path: "../canon-backups", chosen: false }, bucket: "mine", now: () => now, log: () => {},
      job: (job: any) => jobs[job.op](job), meta: async () => META, pause: async () => { running = false; pauses++; }, resume: async () => { running = true; },
      quiet: async () => true, timeZone: async () => "America/New_York", keySaved: async () => false, load: async () => saved, save: async (status: any) => { saved = status; },
    });
    // The machine sleeps for a while, and is then used.
    const tick = async (later: number) => { for (const step of [later, 4 * 60_000, 4 * 60_000, 4 * 60_000]) { now += step; await backups.tick(); assert.equal(running, true); } };
    const names = () => readdirSync(t.folder);
    await backups.begin();
    await tick(HOUR);
    assert.equal(pauses, 0);

    now += DAY; // Past 3:00 in New York, and just awake.
    await backups.tick();
    assert.equal(pauses, 0);
    await tick(0);
    assert.equal(pauses, 1);
    const [first] = names();
    assert.deepEqual([saved.last.name, saved.bucketProblem.kind, saved.unsent], [first, "refused", first]);
    assert.deepEqual(await t.restored(join(t.folder, first)), t.expected);
    assert.equal(statSync(join(t.folder, first)).mode & 0o077, 0);

    refuse = false;
    await tick(2 * HOUR);
    assert.deepEqual([pauses, [...bucket.keys()], saved.bucketProblem], [1, [`${first}.enc`], null]);
    const copy = join(t.temp, "copy.enc"), opened = join(t.temp, "opened.tar.gz");
    writeFileSync(copy, bucket.get(`${first}.enc`)!);
    await assert.rejects(decrypt(copy, newBackupKey(), opened));
    assert.equal(existsSync(opened), false);
    await decrypt(copy, readFileSync(join(t.data, "credentials/backup_key"), "utf8").toLowerCase(), opened);
    assert.deepEqual(readFileSync(opened), readFileSync(join(t.folder, first)));

    full = true;
    await tick(DAY);
    assert.deepEqual([pauses, names(), saved.problem.kind, saved.last.name], [1, [first], "full", first]);
    full = false;
    const packs = jobs.pack;
    jobs.pack = async () => { throw new Error("cut off"); };
    await tick(2 * HOUR);
    assert.deepEqual([pauses, names(), saved.problem.kind], [2, [first], "failed"]);
    jobs.pack = packs;
    await tick(2 * HOUR);
    assert.deepEqual([names().length, saved.problem, saved.unsent], [2, null, null]);

    // The clock was a year ahead when a backup was made.
    now += 365 * DAY;
    await tick(0);
    now -= 364 * DAY;
    await tick(DAY);
    assert.ok(names().includes(saved.last.name) && now - saved.last.at < 10 * 60_000);
  } finally { t.done(); }
});

test("a backup waits for imports and sends, also those only a page started", async () => {
  const metrics = (gauges: number, events: number) => ["cron_job_running_jobs_info", "scheduled_job_running_jobs_info", "backend_http_service_concurrent_requests", "isolate_pool_running_count_info"]
    .map((name, at) => `convex_local_backend_${name}{component=""} ${at === 1 ? gauges : 0}`)
    .concat(`convex_local_backend_application_function_runner_outstanding_total_count{env_type="node",state="running",udf_type="action"} ${events}`).join("\n");
  let now = 0, page = true, text = metrics(0, 3);
  const quiet = quietWatch({ metrics: async () => text, pagesOpen: async () => page, now: () => now, wait: async () => {} });
  assert.equal(await quiet(), true);
  text = metrics(1, 3);
  assert.equal(await quiet(), false);
  text = metrics(0, 4);
  assert.equal(await quiet(), false);
  page = false;
  assert.equal(await quiet(), false);
  now += 12 * 60_000;
  assert.equal(await quiet(), true);
});
