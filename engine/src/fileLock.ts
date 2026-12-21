import { randomUUID } from "node:crypto";
import { closeSync, linkSync, lstatSync, openSync, unlinkSync, writeFileSync } from "node:fs";
import { readSecureRegularFile } from "./secureFile.ts";

function recoverStaleLock(lockPath: string): void {
  const original = lstatSync(lockPath);
  if (!original.isFile()) return;
  const raw = readSecureRegularFile(lockPath);
  let owner: { pid: number; createdAt: number } | undefined;
  try {
    owner = JSON.parse(raw);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  if (owner && Number.isSafeInteger(owner.pid) && owner.pid > 0 && Number.isFinite(owner.createdAt)) {
    if (Date.now() - owner.createdAt < 60_000) return;
    try {
      process.kill(owner.pid, 0);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") return;
    }
  } else {
    // Older reapers created empty markers. Never infer main lock liveness from mtime.
    if (!/\.recovery-\d+$/.test(lockPath) || Date.now() - original.mtimeMs < 60_000) return;
  }
  // Serialize reapers for this inode so a late reaper cannot unlink a fresh lock.
  const recoveryPath = `${lockPath}.recovery-${original.ino}`;
  // Publish complete pid/createdAt metadata atomically. A crashed reaper
  // can itself be recovered under the same age, liveness and inode checks.
  const candidate = `${recoveryPath}.${randomUUID()}`;
  const fd = openSync(candidate, "wx", 0o600);
  try {
    writeFileSync(fd, JSON.stringify({ pid: process.pid, createdAt: Date.now() }));
    try {
      linkSync(candidate, recoveryPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      recoverStaleLock(recoveryPath);
      linkSync(candidate, recoveryPath);
    }
  } finally {
    closeSync(fd);
    unlinkSync(candidate);
  }
  try {
    const current = lstatSync(lockPath);
    if (current.dev === original.dev && current.ino === original.ino && current.birthtimeMs === original.birthtimeMs) {
      unlinkSync(lockPath);
    }
  } finally {
    unlinkSync(recoveryPath);
  }
}

/** Hold an exclusive process lock for the duration of a synchronous file update. */
export function withFileLock<T>(path: string, label: string, action: () => T): T {
  const lockPath = `${path}.lock`;
  const candidate = `${lockPath}.${randomUUID()}`;
  writeFileSync(candidate, JSON.stringify({ pid: process.pid, createdAt: Date.now() }), { flag: "wx", mode: 0o600 });
  try {
    try {
      linkSync(candidate, lockPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      try {
        recoverStaleLock(lockPath);
        linkSync(candidate, lockPath);
      } catch {
        throw new Error(`${label} is being updated by another process; retry after it finishes.`);
      }
    }
  } finally {
    unlinkSync(candidate);
  }
  try {
    return action();
  } finally {
    try {
      unlinkSync(lockPath);
    } catch {
      // Lock was already removed; never mask action()'s error.
    }
  }
}
