// The archive of a Canon install: writes one, checks it, and puts it back. See docs/updating.md, "Back up and restore".
//
//   docker compose exec canoncrm node scripts/selfhost/backup.mjs --now      back up now, as Canon does by itself every day
//   docker compose exec canoncrm node scripts/selfhost/backup.mjs --key      show the recovery key for the copies in a bucket
//   node scripts/selfhost/backup.mjs --verify <archive>                      check one; `restore.sh --check` does it without Node
//
// An archive holds the whole /data volume with a manifest of every file's size and SHA-256. It is made while the Convex
// SQLite database and every DuckDB workspace are closed, at one moment. It holds the generated credentials, so treat it
// as a secret. dailyBackups.mjs decides when Canon makes one and backupJobs.mjs where it goes; update.sh and restore.sh
// call `--inside pack` and `--inside extract` in a container of their own. Node built-ins only.
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, readFileSync } from "node:fs";
import { chmod, chown, lstat, mkdir, open, readdir, rename, rm, utimes, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { dirname, join, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline/promises";
import { PassThrough, Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { createGunzip, createGzip } from "node:zlib";
import { parseContract, planData } from "./releases.mjs";

export const FORMAT = "canon-selfhost-backup";
export const FORMAT_VERSION = 1;
/** Where a daily backup is made before it goes to its place. */
export const STAGING = ".backup-staging";
// Not in an archive: that, what the daily backups remember of this install, and what a restore in an earlier release set aside.
const LEFT_OUT = new Set([STAGING, "backup-status.json", ".restore-previous"]);
const MANIFEST = "manifest.json";
const BLOCK = 512;
const CANON_UID = 1001;
/** What opens the copies in a bucket, and the mark that its owner has it elsewhere too. Both are in every archive. */
export const KEY_FILE = "/data/credentials/backup_key";
export const KEY_SAVED_FILE = "/data/credentials/backup_key_saved";
// The Convex backend's scratch space: each boot unpacks its function runtime there. Kept as an empty directory.
const SCRATCH = new Set(["convex/tmp"]);

// The archive is a tar any tar tool reads: ustar headers, plus a pax header for a path over
// 100 bytes or a file over 8 GiB. Layout: data/<path in the volume> for every file and
// directory, then manifest.json.
function header(path, { type, size = 0, mode, mtime }) {
  const block = Buffer.alloc(BLOCK);
  const field = (offset, length, value) => block.write(value, offset, length, "utf8");
  const octal = (offset, length, value) => field(offset, length, `${value.toString(8).padStart(length - 1, "0")}\0`);
  field(0, 100, path.slice(0, 100));
  octal(100, 8, mode & 0o7777);
  octal(108, 8, CANON_UID);
  octal(116, 8, CANON_UID);
  octal(124, 12, size < 8 ** 11 ? size : 0);
  octal(136, 12, Math.floor(mtime));
  field(148, 8, "        ");
  field(156, 1, type);
  field(257, 8, "ustar\u000000");
  let sum = 0;
  for (const byte of block) sum += byte;
  field(148, 8, `${sum.toString(8).padStart(6, "0")}\0 `);
  return block;
}

function* entryHeaders(path, meta) {
  const pax = [];
  if (Buffer.byteLength(path) > 100) pax.push(["path", path]);
  if ((meta.size ?? 0) >= 8 ** 11) pax.push(["size", String(meta.size)]);
  if (pax.length) {
    const body = Buffer.from(pax.map(([key, value]) => {
      const text = ` ${key}=${value}\n`;
      let length = 0;
      while (Buffer.byteLength(`${length}${text}`) !== length) length = Buffer.byteLength(`${length}${text}`);
      return `${length}${text}`;
    }).join(""));
    yield header("pax", { type: "x", size: body.length, mode: 0o644, mtime: meta.mtime });
    yield body;
    yield padding(body.length);
  }
  yield header(path, meta);
}

const padding = (size) => Buffer.alloc((BLOCK - (size % BLOCK)) % BLOCK);

async function collect(chunks) {
  const all = [];
  for await (const chunk of chunks) all.push(chunk);
  return Buffer.concat(all);
}

function parseHeader(block) {
  if (block.every((byte) => byte === 0)) return null;
  const text = (offset, length) => block.subarray(offset, offset + length).toString("utf8").replace(/\0.*$/s, "");
  const number = (offset, length) => Number.parseInt(text(offset, length).trim() || "0", 8);
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 32 : block[i];
  if (sum !== number(148, 8)) throw new Error("Archive header checksum mismatch");
  const prefix = text(345, 155);
  return { path: prefix ? `${prefix}/${text(0, 100)}` : text(0, 100), type: text(156, 1) || "0", mode: number(100, 8), size: number(124, 12), mtime: number(136, 12) };
}

// Each entry's `chunks` must be read to the end before the next entry is taken.
async function* readTar(file) {
  const input = createReadStream(file).pipe(createGunzip())[Symbol.asyncIterator]();
  let buffer = Buffer.alloc(0);
  const fill = async (n) => {
    while (buffer.length < n) {
      const next = await input.next();
      if (next.done) throw new Error("Archive ends early");
      buffer = buffer.length ? Buffer.concat([buffer, next.value]) : next.value;
    }
  };
  const take = async (n) => { await fill(n); const out = buffer.subarray(0, n); buffer = buffer.subarray(n); return out; };
  async function* body(size) {
    let left = size;
    while (left > 0) {
      if (!buffer.length) await fill(1);
      const chunk = buffer.subarray(0, Math.min(left, buffer.length));
      buffer = buffer.subarray(chunk.length);
      left -= chunk.length;
      yield chunk;
    }
    await take(padding(size).length);
  }
  let pax = {};
  for (;;) {
    const entry = parseHeader(await take(BLOCK));
    if (!entry) return;
    if (entry.type === "x") {
      const text = (await collect(body(entry.size))).toString("utf8");
      pax = Object.fromEntries([...text.matchAll(/^\d+ ([^=]+)=(.*)$/gm)].map((m) => [m[1], m[2]]));
      continue;
    }
    if (pax.path) entry.path = pax.path;
    if (pax.size) entry.size = Number(pax.size);
    pax = {};
    if (entry.type !== "0" && entry.type !== "5") throw new Error(`Archive entry ${entry.path} is not a file or directory`);
    entry.path = entry.path.replace(/\/$/, "");
    const chunks = body(entry.type === "0" ? entry.size : 0);
    yield { ...entry, chunks };
    for await (const chunk of chunks) void chunk;
  }
}

const safePath = (path) => path.split("/").every((part) => part && part !== "." && part !== ".." && !part.includes("\\"));

async function* walk(root, dir = root) {
  for (const name of (await readdir(dir)).sort()) {
    if (dir === root && LEFT_OUT.has(name)) continue;
    const path = join(dir, name);
    const info = await lstat(path);
    const rel = relative(root, path).split(sep).join("/");
    if (info.isDirectory()) {
      yield { rel, path, info, type: "5" };
      if (!SCRATCH.has(rel)) yield* walk(root, path);
    }
    else if (info.isFile()) yield { rel, path, info, type: "0" };
    else if (info.isSocket() || info.isFIFO()) continue;
    else throw new Error(`${rel} is not a regular file or directory`);
  }
}

/**
 * Writes the volume at `dataDir` to `file` and returns the manifest. The services must be stopped. Check the result with
 * verifyArchive. `guard` sees every chunk of the archive on its way to the disk, and can stop it.
 */
export async function pack(dataDir, file, meta, { level = undefined, guard = new PassThrough() } = {}) {
  const members = [];
  let manifest;
  async function* stream() {
    for await (const { rel, path, info, type } of walk(dataDir)) {
      const name = `data/${rel}`;
      if (type === "5") { yield* entryHeaders(`${name}/`, { type, mode: info.mode, mtime: info.mtimeMs / 1000 }); continue; }
      yield* entryHeaders(name, { type, size: info.size, mode: info.mode, mtime: info.mtimeMs / 1000 });
      const hash = createHash("sha256");
      let size = 0;
      for await (const chunk of createReadStream(path)) { hash.update(chunk); size += chunk.length; yield chunk; }
      if (size !== info.size) throw new Error(`${rel} changed while it was archived. Stop Canon and try again`);
      yield padding(size);
      members.push({ path: name, size, sha256: hash.digest("hex") });
    }
    manifest = { format: FORMAT, formatVersion: FORMAT_VERSION, createdAt: new Date().toISOString(), ...meta, members };
    const bytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
    yield* entryHeaders(MANIFEST, { type: "0", size: bytes.length, mode: 0o600, mtime: Date.now() / 1000 });
    yield bytes;
    yield padding(bytes.length);
    yield Buffer.alloc(BLOCK * 2);
  }
  const partial = `${file}.partial`;
  try {
    await pipeline(Readable.from(stream()), createGzip({ level }), guard, createWriteStream(partial, { mode: 0o600 }));
    const written = await open(partial, "r");
    try { await written.sync(); } finally { await written.close(); }
  } catch (error) {
    await rm(partial, { force: true });
    throw error;
  }
  await rename(partial, file);
  return manifest;
}

function checkManifest(manifest, seen) {
  if (manifest?.format !== FORMAT) throw new Error("Not a Canon backup");
  if (manifest.formatVersion !== FORMAT_VERSION) throw new Error(`Backup format ${manifest.formatVersion} is not supported by this version of Canon`);
  if (!Number.isSafeInteger(manifest.dataEpoch) || manifest.dataEpoch < 0) throw new Error("Backup manifest has no valid data epoch");
  const listed = new Map(manifest.members.map((m) => [m.path, m]));
  if (listed.size !== seen.size) throw new Error(`Backup holds ${seen.size} files but its manifest lists ${listed.size}`);
  for (const [path, actual] of seen) {
    const expected = listed.get(path);
    if (!expected) throw new Error(`${path} is in the backup but not in its manifest`);
    if (expected.size !== actual.size || expected.sha256 !== actual.sha256) throw new Error(`${path} does not match its checksum`);
  }
}

/** Reads the whole archive and checks every file against the manifest. Writes nothing. */
export async function verifyArchive(file) {
  const seen = new Map();
  let manifest;
  for await (const entry of readTar(file)) {
    if (entry.path === MANIFEST) { manifest = JSON.parse((await collect(entry.chunks)).toString("utf8")); continue; }
    if (!entry.path.startsWith("data/") || !safePath(entry.path)) throw new Error(`Unexpected path ${entry.path} in backup`);
    if (entry.type !== "0") continue;
    if (seen.has(entry.path)) throw new Error(`${entry.path} is in the backup twice`);
    const hash = createHash("sha256");
    let size = 0;
    for await (const chunk of entry.chunks) { hash.update(chunk); size += chunk.length; }
    seen.set(entry.path, { size, sha256: hash.digest("hex") });
  }
  if (!manifest) throw new Error("Backup has no manifest");
  checkManifest(manifest, seen);
  return manifest;
}

/** Whether this version of Canon can run on the archive's data, and the migrations to run after restoring it. */
export function restorePlan(manifest, contract) {
  if (manifest.dataEpoch > contract.epoch) {
    return { ok: false, reason: `The backup's data is at epoch ${manifest.dataEpoch}, newer than this version of Canon supports (${contract.epoch}). Update Canon to the release the backup came from, or a later one` };
  }
  const [plan] = planData({ epoch: manifest.dataEpoch, minEpoch: 0, migrations: [] }, [{ name: "this checkout", contract }]);
  if (!plan.safe) return { ok: false, reason: `The backup's data is at epoch ${manifest.dataEpoch}, older than this version of Canon can read (${contract.minEpoch}). Install an earlier release, restore, and update from there` };
  return { ok: true, migrations: plan.migrations.map((m) => m.run) };
}

/** Puts the files of the archive into the empty volume at `dataDir`. `owner` is the uid and gid they get, or null to leave them. */
export async function extract(file, dataDir, owner = process.getuid?.() === 0 ? CANON_UID : null) {
  const seen = new Map();
  let manifest;
  const dirs = [];
  for await (const entry of readTar(file)) {
    if (entry.path === MANIFEST) { manifest = JSON.parse((await collect(entry.chunks)).toString("utf8")); continue; }
    if (!entry.path.startsWith("data/") || !safePath(entry.path)) throw new Error(`Unexpected path ${entry.path} in backup`);
    const target = join(dataDir, entry.path.slice("data/".length));
    if (entry.type === "5") {
      await mkdir(target, { recursive: true, mode: 0o700 });
      dirs.push([target, entry]);
      continue;
    }
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    const hash = createHash("sha256");
    let size = 0;
    const out = await open(target, "wx", 0o600);
    try {
      for await (const chunk of entry.chunks) { hash.update(chunk); size += chunk.length; await out.write(chunk); }
      await out.sync();
    } finally { await out.close(); }
    seen.set(entry.path, { size, sha256: hash.digest("hex") });
    await chmod(target, entry.mode);
    await utimes(target, entry.mtime, entry.mtime);
    if (owner !== null) await chown(target, owner, owner);
  }
  for (const [target, entry] of dirs.reverse()) {
    await chmod(target, entry.mode);
    if (owner !== null) await chown(target, owner, owner);
  }
  if (!manifest) throw new Error("Backup has no manifest");
  checkManifest(manifest, seen);
  return { restored: seen.size };
}

/** The steps update.sh and restore.sh run in a container of their own. Copies of update.sh in older installs call them too. */
async function inside(op, args) {
  if (op === "extract") return extract(args[0], "/data");
  if (op === "check") {
    const manifest = await verifyArchive(args[0]);
    const plan = restorePlan(manifest, ownContract());
    if (!plan.ok) throw new Error(plan.reason);
    const { app = {}, members } = manifest, word = (value) => String(value || "unknown").replace(/\s+/g, "-");
    const settings = members.some(({ path, size }) => path === "data/credentials/integrations.env" && size > 0);
    return [Math.ceil(members.reduce((sum, { size }) => sum + size, 0) / 1024), word(manifest.createdAt), word(app.commit), word(app.auth), settings ? "settings" : "none"].join(" ");
  }
  if (op === "decrypt") {
    const { decrypt } = await import("./backupJobs.mjs");
    const [from, target] = args, folder = await lstat(dirname(target));
    await decrypt(from, (await collect(process.stdin)).toString("utf8"), target);
    await chown(target, folder.uid, folder.gid);
    return "opened";
  }
  if (op !== "pack") throw new Error(`Unknown volume step ${op}`);
  const [file, meta, uid, gid] = args;
  const manifest = await pack("/data", file, JSON.parse(meta));
  if (uid && gid) await chown(file, Number(uid), Number(gid));
  return manifest;
}

const ownContract = () => parseContract(readFileSync(new URL("./data-contract.json", import.meta.url), "utf8"));

/** Asks the running Canon for a backup, and says what it says until it is done. */
async function backUpNow() {
  const { SOCKET } = await import("./dailyBackups.mjs");
  const socket = createConnection(SOCKET);
  let failed = "Canon stopped before the backup was done.";
  const lines = createInterface({ input: socket });
  lines.on("line", (line) => {
    const { say, error, done } = JSON.parse(line);
    if (say) console.log(say);
    if (done) failed = "";
    if (error) failed = error;
  });
  await new Promise((closed, reject) => { lines.once("close", closed); socket.once("error", reject); }).catch(() => {
    failed = "Canon is not running yet, or was started without its own backups. Try again once docker compose ps says healthy.";
  });
  if (failed) throw new Error(failed);
}

async function showKey() {
  // The credentials folder is Canon's own user's, so root has no business writing there.
  if (process.getuid?.() === 0) { process.setgroups([]); process.setgid(CANON_UID); process.setuid(CANON_UID); }
  const key = readFileSync(KEY_FILE, "utf8").trim();
  console.log(`\n    ${key}\n\nThis recovery key opens the copies of your backups that Canon sends to a bucket. Without it nobody can, you included.
Keep it away from this machine, in a password manager for example. Do not put it in the bucket.\n`);
  if (!process.stdin.isTTY) { console.log("Run this in a terminal to confirm that you saved it. Until then Canon goes on reminding its admins."); return; }
  const ask = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await ask.question("Saved it? Type its last five characters, from where you saved it: ");
  ask.close();
  if (answer.trim().toUpperCase() !== key.slice(-5)) throw new Error("Those are not its last five characters. Save the key, then run this again.");
  await writeFile(KEY_SAVED_FILE, `${new Date().toISOString()}\n`, { mode: 0o600 });
  console.log("Good. Canon stops reminding you.");
}

async function command(args) {
  try {
    if (args[0] === "--inside") { const answer = await inside(args[1], args.slice(2)); console.log(typeof answer === "string" ? answer : JSON.stringify(answer)); }
    else if (args[0] === "--job") console.log(JSON.stringify(await (await import("./backupJobs.mjs")).runJob(JSON.parse(args[1]))));
    else if (args[0] === "--now" && args.length === 1) await backUpNow();
    else if (args[0] === "--key" && args.length === 1) await showKey();
    else if (args[0] === "--verify" && args.length === 2) {
      const manifest = await verifyArchive(args[1]);
      const plan = restorePlan(manifest, ownContract());
      const bytes = manifest.members.reduce((sum, m) => sum + m.size, 0);
      console.log(`OK: ${manifest.members.length} files, ${bytes} bytes, taken ${manifest.createdAt} at commit ${String(manifest.app.commit).slice(0, 12)}, data epoch ${manifest.dataEpoch}.`);
      console.log(plan.ok ? "This version of Canon can restore it." : `This version of Canon cannot restore it. ${plan.reason}.`);
      if (!plan.ok) process.exitCode = 1;
    } else throw new Error("Usage: node scripts/selfhost/backup.mjs --now | --key | --verify <archive>");
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

// Not awaited: backupJobs.mjs imports this file, and would wait for it as long as this waits for that.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) void command(process.argv.slice(2));
