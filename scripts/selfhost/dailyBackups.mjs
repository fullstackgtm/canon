import { createHash } from "node:crypto";
import { basename } from "node:path";

// When a self-hosted Canon backs itself up, and what it remembers about it. entrypoint.mjs runs this and pauses the
// databases, backupJobs.mjs writes the archives, and src/lib/installBackups.ts says the status in words.

export const STATUS_FILE = "/data/backup-status.json";
/** What `backup.mjs --now` talks to. */
export const SOCKET = "/tmp/canon-backup.sock";
const HOUR = 3_600_000;
const WEEK = 7 * 24 * HOUR;

/**
 * What this install's own daily archives begin with, so that it never clears another's in a folder or bucket they share.
 * The Compose project tells a restored copy from the install it came from, and the secret two installs in folders of one name.
 */
export const dailyPrefix = (project, secret) =>
  `canon-daily-${(project || "canon").toLowerCase().replace(/[^a-z0-9_-]/g, "-")}-${createHash("sha256").update(`backup ${secret}`).digest("hex").slice(0, 6)}-`;
export const dailyName = (prefix, at) => `${prefix}${new Date(at).toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z")}.tar.gz`;
const STAMP = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z\.tar\.gz(\.enc)?$/;

/** Whether `prefix` is one of this Compose project's. Root in the container checks the names it gets from Canon's own user. */
export const ownPrefix = (project, prefix) => prefix.slice(0, -7) === dailyPrefix(project, "").slice(0, -7) && /-[0-9a-f]{6}-$/.test(prefix);

/** When the daily archive `file` was made, or null for any other file. */
export function madeAt(prefix, file) {
  const name = basename(file);
  const stamp = name.startsWith(prefix) ? STAMP.exec(name.slice(prefix.length)) : null;
  return stamp && Date.UTC(+stamp[1], +stamp[2] - 1, +stamp[3], +stamp[4], +stamp[5], +stamp[6]);
}

/**
 * Which of `files` to clear: all but the newest seven, and the newest of each of the four weeks before those. A week
 * starts at a fixed moment, so the one kept for it stays the same once the week is over. The newest always stays.
 */
export function surplus(prefix, files) {
  const dated = files.flatMap((file) => { const at = madeAt(prefix, file); return at === null ? [] : [{ file, at }]; }).sort((a, b) => b.at - a.at);
  const weeks = new Set();
  return dated.slice(7).filter(({ at }) => {
    const week = Math.floor(at / WEEK);
    if (weeks.has(week) || weeks.size === 4) return true;
    weeks.add(week);
    return false;
  }).map(({ file }) => file);
}

/** The latest moment at or before `now` when clocks in `timeZone` showed `hour`:00. */
export function lastDue(now, timeZone, hour) {
  let clock;
  try { clock = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }); }
  catch { return lastDue(now, "UTC", hour); }
  const wanted = `${String(hour).padStart(2, "0")}:00`, step = HOUR / 4;
  // Every offset from UTC is a multiple of a quarter of an hour. An hour that a clock change skips has no such moment that day.
  for (let at = Math.floor(now / step) * step; at > now - 50 * HOUR; at -= step) if (clock.format(at) === wanted) return at;
  return now - 24 * HOUR;
}

/**
 * Whether anything runs in the Convex backend that stopping it would cut off, from its metrics. Crons, scheduled
 * functions, requests and isolates have a gauge. A Node action that a browser started over its socket has not: the
 * backend only counts one more each time one starts or ends, after a first 0, so an even count means one is running.
 */
export function running(metrics) {
  const value = (name) => {
    const found = [...metrics.matchAll(new RegExp(`^convex_local_backend_${name}(?:\\{[^}]*\\})? ([0-9.e+-]+)$`, "gm"))];
    return found.length ? found.reduce((sum, [, n]) => sum + Number(n), 0) : null;
  };
  const gauges = ["cron_job_running_jobs_info", "scheduled_job_running_jobs_info", "backend_http_service_concurrent_requests", "isolate_pool_running_count_info"].map(value);
  const node = /^convex_local_backend_application_function_runner_outstanding_total_count\{env_type="node",state="running",udf_type="action"\} (\d+)$/m.exec(metrics);
  return { known: gauges[0] !== null && gauges[1] !== null, gauges: gauges.reduce((sum, n) => sum + (n ?? 0), 0), nodeEvents: node ? Number(node[1]) : 1 };
}

/**
 * Answers whether stopping the databases now would cut something off. `metrics` reads the backend's, `pagesOpen` says
 * whether a browser is connected to it.
 */
export function quietWatch({ metrics, pagesOpen, now = Date.now, wait = (ms) => new Promise((done) => setTimeout(done, ms)) }) {
  let pageAt = now(), blockedSince = null;
  const look = async () => {
    const { known, gauges, nodeEvents } = running(await metrics());
    if (!known) throw new Error("The backend's metrics do not say what is running");
    // A clock that was set back must not hold backups up until it has caught up.
    pageAt = Math.min(pageAt, now());
    if (blockedSince > now()) blockedSince = now();
    // An action ends after ten minutes at most, also one whose page is closed. The count could also go wrong once, for good.
    const uncounted = nodeEvents % 2 === 0 && now() - pageAt < 11 * 60_000 && (blockedSince === null || now() - blockedSince < 12 * HOUR);
    if (gauges === 0 && uncounted) blockedSince ??= now(); else if (!uncounted) blockedSince = null;
    return gauges === 0 && !uncounted ? nodeEvents : null;
  };
  return async () => {
    if (await pagesOpen()) pageAt = now();
    const before = await look();
    if (before === null) return false;
    await wait(1000);
    return await look() === before;
  };
}

const RETRY = HOUR;
const SETTLE = 10 * 60_000;

/**
 * Decides when to back up, and runs one. Everything it touches is passed in.
 * @param {{
 *   prefix: string, off?: boolean, hour?: number, folder?: { path: string, chosen: boolean } | null, bucket?: string | null,
 *   job: (job: Record<string, unknown>) => Promise<any>, meta: () => Promise<object>,
 *   pause: (seconds: number) => Promise<void>, resume: () => Promise<void>, quiet: () => Promise<boolean>, timeZone: () => Promise<string>,
 *   keySaved: () => Promise<boolean>, load: () => Promise<any>, save: (status: object) => Promise<void>,
 *   now?: () => number, log?: (line: string) => void,
 * }} options
 */
export function createBackups({ prefix, off = false, hour = 3, folder = null, bucket = null, job, meta, pause, resume, quiet, timeZone, keySaved, load, save, now = Date.now, log = console.log }) {
  let started = now(), seen = started, status, busy = false;

  async function remember(change) {
    status = { ...status, ...change, off, folder, bucket, hour, keySaved: await keySaved() };
    await save(status);
  }
  const problem = (error) => ({ at: now(), kind: error.kind ?? "failed", detail: String(error.detail ?? error.message ?? error).slice(0, 300) });

  /** Sends the archive that is ready to the bucket, and says what the status then holds. */
  async function toBucket(name) {
    if (!bucket) return { bucketProblem: null, unsent: null };
    const { problem: refused, ...sent } = await job({ op: "send", prefix, name, kept: Boolean(folder) }).catch((error) => ({ problem: { kind: "failed", detail: error.message }, gone: true }));
    // `gone`: the archive could not be read, so the next one goes there instead.
    if (refused) { log(`The backup did not reach the bucket: ${refused.detail}`); return { bucketProblem: { ...refused, at: now() }, unsent: sent.gone ? null : name }; }
    return { bucketProblem: null, unsent: null, lastSent: { at: madeAt(prefix, name), name, ...sent } };
  }

  /** One backup. `ready` waits for a quiet moment, and answers false to leave it for later. */
  async function run(ready, say = log) {
    if (busy) throw new Error("A backup is already running");
    busy = true;
    try {
      const prepared = await job({ op: "prepare", prefix, expect: status.last?.bytes ?? null, last: status.last?.name ?? null });
      const about = await meta();
      if (!await ready()) return false;
      const at = now(), name = dailyName(prefix, at);
      say("Pausing Canon to copy its data.");
      let pausedMs;
      try {
        await pause(prepared.seconds);
        await job({ op: "pack", prefix, name, meta: about, seconds: prepared.seconds });
      } finally {
        await resume();
        pausedMs = now() - at;
        say(`Canon is back after ${(pausedMs / 1000).toFixed(1)} s.`);
      }
      const done = await job({ op: "keep", prefix, name, more: Boolean(bucket) });
      const last = { at, name, bytes: done.bytes, kept: done.kept, pausedMs };
      // Without a folder, the copy in the bucket is the backup.
      if (folder) await remember({ last, problem: null, waiting: null, oneDisk: prepared.oneDisk });
      const sent = await toBucket(name);
      await remember({ ...sent, waiting: null, ...(sent.lastSent && !folder ? { last: { ...last, kept: sent.lastSent.kept }, problem: null } : {}) });
      say(`Backed up ${done.files} files (${Math.ceil(done.bytes / 1e6)} MB) to ${folder && !sent.lastSent ? folder.path : folder ? `${folder.path} and the bucket` : "the bucket"}, as ${name}.`);
      return true;
    } catch (error) {
      await remember({ problem: problem(error), waiting: null });
      log(`The backup failed: ${error.detail ?? error.message}`);
      throw error;
    } finally { busy = false; }
  }

  /** Tries a bucket again, without another pause. */
  async function sendAgain() {
    busy = true;
    const name = status.unsent;
    try {
      // The archive it was to send is gone. The next backup goes there itself.
      if (folder && (await job({ op: "fetch", prefix, name })).gone) return await remember({ unsent: null, bucketProblem: null });
      const sent = await toBucket(name);
      await remember({ ...sent, ...(sent.lastSent && !folder ? { last: { ...sent.lastSent, pausedMs: null }, problem: null } : {}) });
    } catch (error) {
      await remember({ bucketProblem: problem(error) });
    } finally { busy = false; }
  }

  // Whoever restarts Canon may have changed what was wrong.
  const failedRecently = (what) => !!what && what.at >= started && now() >= what.at && now() - what.at < RETRY;
  const isDue = async () => {
    const latest = lastDue(now(), await timeZone(), hour);
    const made = status.last?.at ?? status.since;
    // A clock that was ahead leaves a date in the future behind. That must not put backups off until then.
    return made < latest || made > now() + HOUR;
  };

  return {
    async begin() {
      status = (await load()) ?? {};
      if (!status.since) status.since = now();
      const { problem: before, lastSent, last } = status;
      await remember({
        waiting: null, problem: before?.kind === "no-place" && (folder || bucket) ? null : before,
        // A bucket that is new gets the last backup now, which shows whether its settings work.
        ...(!bucket ? { bucketProblem: null, unsent: null, lastSent: null } : folder && last && !lastSent ? { unsent: last.name } : {}),
      });
    },
    /** Called every few seconds. */
    async tick() {
      // A machine that slept, or a clock that was set: wait again as after a start, for who just sat down and for what isn't back yet.
      if (Math.abs(now() - seen) > 5 * 60_000) started = now();
      seen = now();
      if (off || busy || !status) return;
      if (bucket && status.keySaved !== await keySaved()) await remember({});
      if (status.unsent && !failedRecently(status.bucketProblem)) return sendAgain();
      if (now() - started < SETTLE || failedRecently(status.problem) || (status.unsent && !folder) || !await isDue()) return;
      if (!folder && !bucket) { if (status.problem?.kind !== "no-place") await remember({ problem: { at: now(), kind: "no-place", detail: "" } }); return; }
      const calm = await quiet().catch(async (error) => { await remember({ problem: problem(error) }); throw error; });
      if (!calm) { if (!status.waiting) await remember({ waiting: now() }); return; }
      await run(quiet).catch(() => {});
    },
    /** For `backup.mjs --now`: waits up to ten minutes for a quiet moment. */
    async runNow(say, delay = (ms) => new Promise((done) => setTimeout(done, ms))) {
      if (!folder && !bucket) throw new Error("There is no place to keep a backup. See \"Back up and restore\" in docs/updating.md.");
      const until = now() + 10 * 60_000;
      let told = false;
      const finished = await run(async () => {
        while (!await quiet()) {
          if (now() > until) return false;
          if (!told) { say("Something is running, such as an import. Waiting until it is done."); told = true; }
          await delay(2000);
        }
        return true;
      }, say);
      if (!finished) throw new Error("Something has been running for ten minutes, so nothing was backed up. Try again later.");
      if (status.bucketProblem) throw new Error(`The backup ${folder ? "is in the folder, but " : ""}did not reach the bucket: ${status.bucketProblem.detail}`);
    },
    status: () => status,
  };
}
