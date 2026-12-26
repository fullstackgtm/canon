import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, randomInt } from "node:crypto";
import { constants, createReadStream, createWriteStream } from "node:fs";
import { chown, lstat, mkdir, open, readdir, readFile, readlink, rename, rm, stat, statfs } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { pack, STAGING, verifyArchive } from "./backup.mjs";
import { madeAt, ownPrefix, surplus } from "./dailyBackups.mjs";

// The steps of a daily backup. `prepare`, `keep` and `fetch` run as root, one by one: the backup folder belongs to whoever
// installed Canon, and only root in the container can write there. `pack` and `send` run as Canon's own user, and
// entrypoint.mjs can end them at any time. dailyBackups.mjs decides when.

export const FOLDER = "/backups";
const DATA = "/data";
const MIB = 1024 * 1024;
/** What a backup leaves free on a disk, and where it gives up when something else fills the disk meanwhile. */
const LEFT = 512 * MIB, STOP = 256 * MIB;
const CANON_UID = 1001;

/** A failure with a kind that src/lib/installBackups.ts has words for. */
const failure = (kind, detail) => Object.assign(new Error(detail), { kind, detail });
const kindOf = (error) => error.kind ?? (["ENOSPC", "EDQUOT"].includes(error.code) ? "full" : ["EACCES", "EPERM", "EROFS"].includes(error.code) ? "unwritable" : "failed");

/** Does `work` with the rights of Canon's own user. /data is theirs, so a link they put there must not lead root anywhere. */
async function asCanon(work) {
  if (process.getuid?.() !== 0) return work();
  process.setgroups?.([]);
  process.setegid?.(CANON_UID);
  process.seteuid?.(CANON_UID);
  try { return await work(); } finally { process.seteuid?.(0); process.setegid?.(0); }
}

async function newStaging(data) {
  const staging = join(data, STAGING);
  await rm(staging, { recursive: true, force: true });
  await mkdir(staging, { mode: 0o700 });
}

/** Whether something is mounted at `path`: a folder of the image itself goes away with the container. */
export async function mounted(path) {
  return (await readFile("/proc/self/mountinfo", "utf8")).split("\n").some((line) => line.split(" ")[4] === path);
}

const free = async (path) => { const { bavail, bsize } = await statfs(path); return bavail * bsize; };

/** Fails before the disk under `path` is full, so that Canon, which is often on the same one, can go on writing. */
function guard(path) {
  let since = Infinity;
  return new Transform({
    transform(chunk, _encoding, next) {
      since += chunk.length;
      if (since < 16 * MIB) return next(null, chunk);
      since = 0;
      free(path).then((left) => (left < STOP ? next(failure("full", `${Math.floor(left / MIB)} MiB free`)) : next(null, chunk)), next);
    },
  });
}

async function syncPath(path) {
  const handle = await open(path, "r");
  try { await handle.sync(); } finally { await handle.close(); }
}

/** Gives Canon a file of root's in the volume, and only there: what was opened says where it is, however its path changes meanwhile. */
async function giveBack(root, path) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try { if ((await readlink(`/proc/self/fd/${file.fd}`)).startsWith(`${root}/`)) await file.chown(CANON_UID, CANON_UID); } finally { await file.close(); }
}

/** Bytes in the volume that an archive will hold. Gives back to Canon what a command run as root in the container left there. */
async function measure(root, dir = root) {
  let bytes = 0;
  for (const name of await readdir(dir)) {
    if (dir === root && name === STAGING) continue;
    const path = join(dir, name);
    const info = await lstat(path).catch((error) => { if (error.code === "ENOENT") return null; throw error; });
    if (!info) continue;
    if (process.getuid?.() === 0 && info.uid !== CANON_UID) await giveBack(root, path).catch(() => {});
    bytes += info.isDirectory() ? await measure(root, path) : info.size;
  }
  return bytes;
}

const own = async (prefix, folder) => (await readdir(folder)).filter((name) => madeAt(prefix, name) !== null).sort();

/** @typedef {{ data?: string, folder?: string, hasFolder?: boolean, left?: number }} Places Where to work; tests use other folders. */

/**
 * Before the pause: clears what an interrupted backup left, tries the folder, and makes room.
 * @param {{ prefix: string, expect?: number | null, last?: string | null }} job `last`: the newest backup that is known to be good
 * @param {Places} [places]
 */
export async function prepare({ prefix, expect, last }, { data = DATA, folder = FOLDER, hasFolder, left = LEFT } = {}) {
  hasFolder ??= await mounted(folder);
  await asCanon(() => newStaging(data));
  const bytes = await measure(data);
  const need = Math.min(bytes, expect ? expect * 1.25 + 64 * MIB : Infinity) + left;
  const seconds = 60 + Math.ceil(bytes / (10 * MIB));
  const enough = async () => {
    const room = await free(data);
    if (room < need) throw failure("full", `${Math.floor(room / MIB)} MiB free where Canon keeps its data, ${Math.ceil(need / MIB)} MiB needed`);
  };
  let oneDisk = false, packed = false;
  if (hasFolder) {
    const probe = join(folder, `${prefix}probe.partial`);
    try {
      for (const name of await readdir(folder)) if (name.startsWith(prefix) && name.endsWith(".partial")) await rm(join(folder, name), { force: true });
      const owner = await stat(folder);
      oneDisk = owner.dev === (await stat(data)).dev;
      const file = await open(probe, "wx", 0o600);
      try { await file.write("Canon"); await file.sync(); } finally { await file.close(); }
      if (process.getuid?.() === 0) await chown(probe, owner.uid, owner.gid);
      await rename(probe, `${probe}.partial`);
      await rm(`${probe}.partial`);
    } catch (error) {
      await rm(probe, { force: true }).catch(() => {});
      // A folder without any room may have some once old backups are cleared, below.
      const kind = kindOf(error);
      if (kind !== "full") throw failure(kind === "failed" ? "unwritable" : kind, error.code ?? error.message);
      packed = true;
    }
    const wanted = oneDisk ? need * 2 - left : need;
    if (!oneDisk) await enough(); // Nothing goes for a backup that can't be made anyway.
    const kept = await own(prefix, folder);
    let room = packed ? 0 : await free(folder); // With a quota, a disk that is full for Canon can say it has room.
    // The last good one stays, whatever happens. A clock that was ahead can have left a name that looks newer.
    const safe = kept.includes(last) ? last : kept.at(-1), older = kept.filter((name) => name !== safe);
    const sizes = await Promise.all(older.map(async (name) => (await stat(join(folder, name))).size));
    // Nothing goes when it would not be enough, or when the one that stays can't be read any more.
    if (room < wanted && room + sizes.reduce((sum, size) => sum + size, 0) >= wanted && await verifyArchive(join(folder, safe)).then(() => true, () => false)) {
      for (const [at, name] of older.entries()) {
        if (room >= wanted) break;
        await rm(join(folder, name));
        room = packed ? room + sizes[at] : Math.max(await free(folder), room + sizes[at]);
      }
    }
    if (room < wanted) throw failure("full", `${Math.floor(room / MIB)} MiB free in the backup folder, ${Math.ceil(wanted / MIB)} MiB needed`);
  }
  await enough();
  return { seconds, oneDisk };
}

/** While the databases are stopped. */
export async function packStaged({ name, meta }, { data = DATA } = {}) {
  const file = join(data, STAGING, name);
  await pack(data, file, meta, { level: 1, guard: guard(data) });
  return {};
}

/**
 * Once Canon is back: puts the archive in the folder, checks it there, and clears old ones.
 * @param {{ prefix: string, name: string, more?: boolean }} job `more`: the bucket is next, and needs the archive too
 * @param {Places} [places]
 */
export async function keep({ prefix, name, more }, { data = DATA, folder = FOLDER, hasFolder } = {}) {
  hasFolder ??= await mounted(folder);
  const staged = join(data, STAGING, name);
  const drop = () => asCanon(() => rm(staged, { force: true }));
  if (!hasFolder) {
    try { return await asCanon(async () => ({ bytes: (await stat(staged)).size, files: (await verifyArchive(staged)).members.length, kept: null })); }
    catch (error) { await drop(); throw error; }
  }
  const source = await asCanon(() => open(staged, "r")), { size: bytes } = await source.stat();
  const partial = join(folder, `${name}.partial`);
  let files;
  try {
    await rm(partial, { force: true });
    await pipeline(source.createReadStream(), guard(folder), createWriteStream(partial, { mode: 0o600, flags: "wx" }));
    await syncPath(partial);
    files = (await verifyArchive(partial)).members.length;
    if (process.getuid?.() === 0) { const { uid, gid } = await stat(folder); await chown(partial, uid, gid); }
    await rename(partial, join(folder, name));
    await syncPath(folder).catch(() => {}); // Not every file system can.
  } catch (error) { await rm(partial, { force: true }).catch(() => {}); await drop(); throw failure(kindOf(error), error.message); }
  // A clock that was ahead for a while leaves names behind that look newer than this one.
  for (const old of surplus(prefix, await own(prefix, folder))) if (old !== name) await rm(join(folder, old), { force: true });
  if (!more) await drop();
  return { bytes, files, kept: (await own(prefix, folder)).length };
}

/** Puts an archive from the folder where `send` can read it, for a bucket that did not answer before. `gone`: it isn't there any more. */
export async function fetchBack({ name }, { data = DATA, folder = FOLDER } = {}) {
  const staged = join(data, STAGING, name);
  const source = await open(join(folder, name), "r").catch((error) => { if (error.code === "ENOENT") return null; throw error; });
  if (!source) return { gone: true };
  try {
    const { size } = await source.stat();
    await asCanon(async () => {
      await newStaging(data);
      if (await free(data) < size + LEFT) throw failure("full", "Not enough room to read the backup for the bucket");
      try { await pipeline(source.createReadStream({ autoClose: false }), guard(data), createWriteStream(staged, { mode: 0o600, flags: "wx" })); }
      catch (error) { await rm(staged, { force: true }); throw error; }
    });
  } finally { await source.close(); }
  return {};
}

/**
 * Puts the archive that is ready into the bucket, encrypted, and clears old ones there.
 * @param {{ prefix: string, name: string, kept?: boolean }} job `kept`: the folder has it too, so a next try can get it there
 * @param {{ data?: string, env?: Record<string, string | undefined>, keyFile?: string, store?: any }} [options]
 */
export async function send({ prefix, name, kept: inFolder }, { data = DATA, env = process.env, keyFile = join(data, "credentials/backup_key"), store } = {}) {
  const staged = join(data, STAGING, name);
  const { size: bytes } = await stat(staged);
  store ??= await bucketStore(env);
  try {
    await store.clear(prefix);
    await store.put(`${name}.enc`, encrypted(staged, await readFile(keyFile, "utf8")));
  } catch (error) {
    if (inFolder) await rm(staged, { force: true });
    return { bytes, problem: bucketProblem(error) };
  }
  await rm(staged, { force: true });
  // Keys that may only add are a good choice. Then clearing old copies is up to the bucket's own rules.
  const kept = await store.list(prefix).then(async (names) => {
    const old = surplus(prefix, names).filter((each) => each !== `${name}.enc`);
    for (const each of old) await store.remove(each);
    return names.length - old.length;
  }).catch(() => null);
  return { bytes, kept };
}

function bucketProblem(error) {
  const code = error.$metadata?.httpStatusCode;
  const kind = code === 401 || code === 403 ? "refused" : error.name === "NoSuchBucket" || code === 404 ? "missing" : code ? "failed" : "unreachable";
  return { kind, detail: [error.name, code ?? error.code].filter((part) => part && part !== "Error").join(" ") || "no answer" };
}

/** The S3-compatible bucket the BACKUP_S3_* settings name, or null. */
async function bucketStore(env) {
  const at = bucketOf(env);
  if (!at) return null;
  // The record service brings the client; the image has it.
  const s3 = createRequire(new URL("../../services/record-service/package.json", import.meta.url))("@aws-sdk/client-s3");
  const client = new s3.S3Client({
    endpoint: at.endpoint, region: env.BACKUP_S3_REGION || "auto", forcePathStyle: true, requestChecksumCalculation: "WHEN_REQUIRED", responseChecksumValidation: "WHEN_REQUIRED",
    credentials: { accessKeyId: env.BACKUP_S3_ACCESS_KEY_ID, secretAccessKey: env.BACKUP_S3_SECRET_ACCESS_KEY },
    requestHandler: { connectionTimeout: 15_000, requestTimeout: 300_000 },
  });
  const Bucket = at.bucket, base = env.BACKUP_PREFIX || "canon-backups/";
  const call = (Command, input) => client.send(new s3[Command]({ Bucket, ...input }));
  return {
    /** Parts of an upload that was cut off cost money until they are cleared. */
    async clear(prefix) {
      const cut = await call("ListMultipartUploadsCommand", { Prefix: base + prefix }).catch(() => null);
      for (const { Key, UploadId } of cut?.Uploads ?? []) await call("AbortMultipartUploadCommand", { Key, UploadId }).catch(() => {});
    },
    async list(prefix) {
      const names = [];
      let ContinuationToken;
      do {
        const page = await call("ListObjectsV2Command", { Prefix: base + prefix, ContinuationToken });
        names.push(...(page.Contents ?? []).map(({ Key }) => Key.slice(base.length)));
        ContinuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
      } while (ContinuationToken);
      return names;
    },
    remove: (name) => call("DeleteObjectCommand", { Key: base + name }),
    async put(name, chunks) {
      const Key = base + name, Parts = [];
      let UploadId;
      try {
        for await (const { body, last } of parts(chunks, 16 * MIB)) {
          if (last && !UploadId) { await call("PutObjectCommand", { Key, Body: body }); return; }
          UploadId ??= (await call("CreateMultipartUploadCommand", { Key })).UploadId;
          const PartNumber = Parts.length + 1;
          Parts.push({ PartNumber, ETag: (await call("UploadPartCommand", { Key, UploadId, PartNumber, Body: body })).ETag });
        }
        await call("CompleteMultipartUploadCommand", { Key, UploadId, MultipartUpload: { Parts } });
      } catch (error) {
        if (UploadId) await call("AbortMultipartUploadCommand", { Key, UploadId }).catch(() => {});
        throw error;
      }
    },
  };
}

/** The bucket that is set up, for the status. The settings are the ones the record service's own copies used before. */
export function bucketOf(env) {
  if (!["BACKUP_S3_ENDPOINT", "BACKUP_S3_BUCKET", "BACKUP_S3_ACCESS_KEY_ID", "BACKUP_S3_SECRET_ACCESS_KEY"].every((name) => env[name]?.trim())) return null;
  return { endpoint: env.BACKUP_S3_ENDPOINT, bucket: env.BACKUP_S3_BUCKET };
}

async function* parts(chunks, size) {
  let held = [], length = 0;
  for await (const chunk of chunks) {
    held.push(chunk);
    length += chunk.length;
    while (length > size) {
      const all = Buffer.concat(held);
      yield { body: all.subarray(0, size), last: false };
      held = [all.subarray(size)];
      length -= size;
    }
  }
  yield { body: Buffer.concat(held), last: true };
}

// ---- The copies that leave the machine ----

const MAGIC = Buffer.from("CANONBK1");
const LETTERS = "23456789ABCDEFGHJKMNPQRSTVWXYZ";

/** Opens the copies in the bucket: 35 letters, about 171 bits, to be typed or pasted from where the owner keeps it. */
export function newBackupKey() {
  return Array.from({ length: 7 }, () => Array.from({ length: 5 }, () => LETTERS[randomInt(LETTERS.length)]).join("")).join("-");
}

const fileKey = (key, salt) => {
  const letters = key.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (letters.length !== 35) throw new Error("That is not a recovery key. It has seven groups of five letters and digits");
  return Buffer.from(hkdfSync("sha256", letters, salt, "canon-backup", 32));
};

/** `file` as AES-256-GCM: 8 bytes that name the format, a 16-byte salt, a 12-byte nonce, the content, and the 16-byte tag. */
export async function* encrypted(file, key) {
  const salt = randomBytes(16), nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", fileKey(key, salt), nonce).setAAD(MAGIC);
  yield Buffer.concat([MAGIC, salt, nonce]);
  for await (const chunk of createReadStream(file, { highWaterMark: MIB })) yield cipher.update(chunk);
  yield cipher.final();
  yield cipher.getAuthTag();
}

/** Writes what `encrypted` made back to `target`, which exists only if every byte was right. */
export async function decrypt(file, key, target) {
  const { size } = await stat(file);
  const head = Buffer.alloc(36), tag = Buffer.alloc(16);
  const input = await open(file, "r");
  try { await input.read(head, 0, 36, 0); if (size > 52) await input.read(tag, 0, 16, size - 16); } finally { await input.close(); }
  if (size <= 52 || !head.subarray(0, 8).equals(MAGIC)) throw new Error("Not an encrypted Canon backup");
  const decipher = createDecipheriv("aes-256-gcm", fileKey(key, head.subarray(8, 24)), head.subarray(24)).setAAD(MAGIC).setAuthTag(tag);
  const partial = `${target}.partial`;
  try {
    await pipeline(createReadStream(file, { start: 36, end: size - 17 }), decipher, createWriteStream(partial, { mode: 0o600 }));
    await rename(partial, target);
  } catch (error) {
    await rm(partial, { force: true });
    throw error.code ? error : new Error("This recovery key does not open the backup, or the file is damaged");
  }
}

/**
 * One job from entrypoint.mjs. The answer is one line of JSON. A job for root is a word and a name and nothing else: Canon's
 * own user writes them, so where to read and write is not in it, and only this project's backups can be named.
 */
export async function runJob({ op, prefix, name, expect, last, meta, more, kept }, { project = process.env.CANON_PROJECT } = {}) {
  const step = { prepare, pack: packStaged, keep, fetch: fetchBack, send }[op];
  if (!step || !ownPrefix(project, String(prefix)) || (op !== "prepare" && madeAt(prefix, name) === null) || (name && name !== basename(name))) throw new Error("Not a backup job");
  try { return { ok: await step({ prefix, name, expect: Number(expect) || null, last, meta, more: Boolean(more), kept: Boolean(kept) }) }; }
  catch (error) { return { error: { kind: kindOf(error), detail: error.detail ?? error.message } }; }
}
