// Per-workspace backups to an S3-compatible bucket (Cloudflare R2 in production,
// MinIO in tests). A backup is a byte copy of a checkpointed DuckDB file,
// gzipped and uploaded to
//   {prefix}{wsId}/{timestamp}.duckdb.gz
// A workspace that is open is copied while its single writer is held, after a
// CHECKPOINT when its WAL holds anything. One that is not open and has no WAL
// (it was checkpointed when it closed) is copied straight from disk, without
// opening it, so a backup pass never evicts the workspaces people are using.
import { randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { copyFile, mkdir, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { createGzip, createGunzip } from "node:zlib";
import { GetObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { metrics } from "./metrics.ts";
import { timerMs } from "./timers.ts";
import { walBytes, type Registry } from "./registry.ts";

export type BackupConfig = { endpoint: string; bucket: string; accessKeyId: string; secretAccessKey: string; region: string; prefix: string };

/** Reads BACKUP_* env. Returns null (backups disabled) unless all required values are set. */
export function backupConfigFromEnv(env = process.env): BackupConfig | null {
  const { BACKUP_S3_ENDPOINT, BACKUP_S3_BUCKET, BACKUP_S3_ACCESS_KEY_ID, BACKUP_S3_SECRET_ACCESS_KEY } = env;
  if (!BACKUP_S3_ENDPOINT || !BACKUP_S3_BUCKET || !BACKUP_S3_ACCESS_KEY_ID || !BACKUP_S3_SECRET_ACCESS_KEY) return null;
  return {
    endpoint: BACKUP_S3_ENDPOINT, bucket: BACKUP_S3_BUCKET, accessKeyId: BACKUP_S3_ACCESS_KEY_ID,
    secretAccessKey: BACKUP_S3_SECRET_ACCESS_KEY, region: env.BACKUP_S3_REGION ?? "auto", prefix: env.BACKUP_PREFIX ?? "record-service/",
  };
}

export function s3For(cfg: BackupConfig) {
  return new S3Client({
    endpoint: cfg.endpoint, region: cfg.region, forcePathStyle: true,
    credentials: { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey },
  });
}

/** Back up one workspace. No write lands mid-copy: the file is closed, or its writer is held. */
const CHECKPOINT_RETRIES = 40;

export async function backupWorkspace(reg: Registry, cfg: BackupConfig, wsId: string, s3 = s3For(cfg)): Promise<{ key: string; bytes: number }> {
  // Unique per run: two backups of one workspace (a manual run beside the schedule) never share a file.
  const tmp = join(reg.dataDir, "tmp", `${wsId}.${Date.now()}.${randomUUID()}.duckdb`);
  await mkdir(dirname(tmp), { recursive: true });
  try {
    const idle = await reg.withIdleFile(wsId, (path) => copyFile(path, tmp));
    if (!idle.ran) {
      await reg.with(wsId, async (ws) => {
        // DuckDB refuses CHECKPOINT while an older read transaction is open; reads are short, so retry.
        for (let attempt = 0; ; attempt++) {
          try {
            return await ws.write(async (c) => {
              // Holding the writer, an empty WAL means the file already holds every commit.
              if (walBytes(ws.path) > 0) await c.run("CHECKPOINT");
              ws.dirty = false;
              await copyFile(ws.path, tmp);
            }, "raw");
          } catch (e) {
            if (attempt >= CHECKPOINT_RETRIES || !/Cannot CHECKPOINT/.test(String(e))) throw e;
            await new Promise((r) => setTimeout(r, 50));
          }
        }
      });
    }
    const key = `${cfg.prefix}${wsId}/${new Date().toISOString().replace(/[:.]/g, "-")}.duckdb.gz`;
    await pipeline(createReadStream(tmp), createGzip(), createWriteStream(`${tmp}.gz`));
    const bytes = (await stat(`${tmp}.gz`)).size;
    await s3.send(new PutObjectCommand({ Bucket: cfg.bucket, Key: key, Body: createReadStream(`${tmp}.gz`), ContentLength: bytes }));
    metrics.backups.inc({ result: "ok" });
    return { key, bytes };
  } catch (e) {
    metrics.backups.inc({ result: "error" });
    throw e;
  } finally {
    await rm(tmp, { force: true });
    await rm(`${tmp}.gz`, { force: true });
  }
}

/** The newest backup key for a workspace, or null. */
export async function latestBackupKey(cfg: BackupConfig, wsId: string, s3 = s3For(cfg)): Promise<string | null> {
  let token: string | undefined;
  let latest: string | null = null;
  do {
    const out = await s3.send(new ListObjectsV2Command({ Bucket: cfg.bucket, Prefix: `${cfg.prefix}${wsId}/`, ContinuationToken: token }));
    for (const o of out.Contents ?? []) if (o.Key && (!latest || o.Key > latest)) latest = o.Key;
    token = out.IsTruncated ? out.NextContinuationToken : undefined;
  } while (token);
  return latest;
}

/**
 * Download a backup to `destPath` (atomically: temp file, then rename). The
 * service must not have that workspace open; run this with the service stopped
 * or into a path the service is not serving.
 */
export async function restoreBackup(cfg: BackupConfig, key: string, destPath: string, s3 = s3For(cfg)) {
  const out = await s3.send(new GetObjectCommand({ Bucket: cfg.bucket, Key: key }));
  await mkdir(dirname(destPath), { recursive: true });
  const tmp = `${destPath}.restore-${Date.now()}`;
  await pipeline(out.Body as Readable, createGunzip(), createWriteStream(tmp));
  await rm(`${destPath}.wal`, { force: true });
  await rename(tmp, destPath);
}

/**
 * Backs up every workspace file on disk once per interval. A pass still running
 * when the next is due is not overlapped: the due pass is skipped.
 */
export function scheduleBackups(
  reg: Registry, cfg: BackupConfig, intervalMs: number, listWorkspaces: () => Promise<string[]>,
  firstDelayMs = timerMs("BACKUP_FIRST_DELAY_MS", process.env.BACKUP_FIRST_DELAY_MS, 5 * 60_000),
  backup: typeof backupWorkspace = backupWorkspace,
) {
  const s3 = s3For(cfg);
  let inProgress = false;
  const run = async () => {
    if (inProgress) {
      console.error(JSON.stringify({ msg: "backup pass skipped: the previous pass is still running" }));
      return;
    }
    inProgress = true;
    try {
      for (const wsId of await listWorkspaces()) {
        try {
          const r = await backup(reg, cfg, wsId, s3);
          console.log(JSON.stringify({ msg: "backup ok", ws: wsId, key: r.key, bytes: r.bytes }));
        } catch (e) {
          console.error(JSON.stringify({ msg: "backup failed", ws: wsId, err: String(e) }));
        }
      }
    } catch (e) {
      console.error(JSON.stringify({ msg: "backup pass failed", err: String(e) }));
    } finally {
      inProgress = false;
    }
  };
  // First backup shortly after startup: with only setInterval, every deploy
  // restarted the clock and a frequently deployed service never backed up.
  const first = setTimeout(run, firstDelayMs);
  first.unref();
  const t = setInterval(run, intervalMs);
  t.unref();
  return () => (clearTimeout(first), clearInterval(t));
}
