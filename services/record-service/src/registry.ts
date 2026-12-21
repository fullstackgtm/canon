// Per-workspace registry: lazily opens /data/ws/{wsId}.duckdb, keeps at most
// maxOpen open (LRU), and never closes a workspace that has requests in flight.
import { existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { WORKSPACE_ID_RE } from "./contract.ts";
import { HttpError } from "./errors.ts";
import { metrics } from "./metrics.ts";
import { Workspace, type WorkspaceOptions } from "./workspace.ts";

type Entry = { ws: Promise<Workspace>; refs: number; lastUsed: number };

export class Registry {
  private open = new Map<string, Entry>();
  private closing = new Map<string, Promise<void>>();
  private shuttingDown = false;
  readonly wsDir: string;

  readonly dataDir: string;
  readonly maxOpen: number;
  readonly opts: WorkspaceOptions;
  constructor(dataDir: string, maxOpen: number, opts: WorkspaceOptions) {
    this.dataDir = dataDir;
    this.maxOpen = maxOpen;
    this.opts = opts;
    this.wsDir = join(dataDir, "ws");
    mkdirSync(this.wsDir, { recursive: true });
    metrics.openWorkspaces.bind(() => this.open.size);
  }

  get openCount() {
    return this.open.size;
  }

  /** Whether the workspace is open or opening (holding one of the maxOpen slots). */
  isOpen(wsId: string) {
    return this.open.has(wsId);
  }

  /** Validates the id and returns the file path. Rejects anything that could escape the directory. */
  pathFor(wsId: string) {
    if (!WORKSPACE_ID_RE.test(wsId)) throw new HttpError(400, "invalid workspace id");
    return join(this.wsDir, `${wsId}.duckdb`);
  }

  exists(wsId: string) {
    return existsSync(this.pathFor(wsId));
  }

  /** Creates the workspace file if needed. Returns whether it was created. */
  async provision(wsId: string): Promise<boolean> {
    const existed = this.exists(wsId) || this.open.has(wsId);
    await this.with(wsId, async () => {}, true);
    return !existed;
  }

  async with<T>(wsId: string, fn: (ws: Workspace) => Promise<T>, create = false): Promise<T> {
    if (this.shuttingDown) throw new HttpError(503, "shutting down");
    const path = this.pathFor(wsId);
    let e = this.open.get(wsId);
    // A just-evicted workspace must finish closing before its file is reopened.
    while (!e && this.closing.has(wsId)) {
      await this.closing.get(wsId);
      e = this.open.get(wsId);
    }
    if (this.shuttingDown) throw new HttpError(503, "shutting down");
    if (!e) {
      if (!create && !existsSync(path)) throw new HttpError(404, "workspace not provisioned");
      e = { ws: Workspace.open(wsId, path, this.opts), refs: 0, lastUsed: Date.now() };
      this.open.set(wsId, e);
      e.ws.catch(() => this.open.delete(wsId));
    }
    e.refs++;
    e.lastUsed = Date.now();
    try {
      return await fn(await e.ws);
    } finally {
      e.refs--;
      this.evict();
    }
  }

  private evict() {
    if (this.open.size <= this.maxOpen) return;
    const idle = [...this.open.entries()].filter(([, e]) => e.refs === 0).sort((a, b) => a[1].lastUsed - b[1].lastUsed);
    for (const [id, e] of idle) {
      if (this.open.size <= this.maxOpen) break;
      this.open.delete(id);
      metrics.evictions.inc();
      const p = e.ws.then((w) => w.close()).catch((err) => console.error(JSON.stringify({ msg: "close failed", ws: id, err: String(err) })));
      this.closing.set(id, p);
      void p.finally(() => {
        if (this.closing.get(id) === p) this.closing.delete(id);
      });
    }
  }

  /**
   * Run `fn` on the file of a workspace that is not open, without opening it:
   * no DuckDB instance, and no open workspace is evicted for it. Returns
   * `{ ran: false }` when open or opening. An in-flight closing fence is
   * awaited before rechecking eligibility. Also returns false when
   * its WAL holds commits not yet checkpointed into the file (only opening it
   * replays them). While `fn` runs the workspace counts as closing, so a request
   * for it waits and nothing reopens or deletes the file underneath `fn`.
   */
  async withIdleFile<T>(wsId: string, fn: (path: string) => Promise<T>): Promise<{ ran: true; value: T } | { ran: false }> {
    const path = this.pathFor(wsId);
    // If an eviction or another idle backup is finishing a close, wait for it and recheck eligibility instead of reopening.
    while (!this.open.has(wsId) && this.closing.has(wsId)) await this.closing.get(wsId);
    if (this.shuttingDown) throw new HttpError(503, "shutting down");
    if (this.open.has(wsId)) return { ran: false };
    if (!existsSync(path)) throw new HttpError(404, "workspace not provisioned");
    if (walBytes(path) > 0) return { ran: false };
    // Registered synchronously after the checks above, so no open can start between them and the lock.
    const run = fn(path);
    const held = run.then(() => {}, () => {});
    this.closing.set(wsId, held);
    void held.finally(() => {
      if (this.closing.get(wsId) === held) this.closing.delete(wsId);
    });
    return { ran: true, value: await run };
  }

  /**
   * Close and delete a workspace's files (database + WAL). Refuses while it
   * has requests in flight. Backups in object storage are kept on purpose, so
   * a mistaken delete can still be restored.
   */
  async remove(wsId: string): Promise<boolean> {
    const path = this.pathFor(wsId);
    // Another close (an eviction, or a concurrent remove) finishes first.
    while (this.closing.has(wsId)) await this.closing.get(wsId);
    const e = this.open.get(wsId);
    if (e && e.refs > 0) throw new HttpError(409, "workspace has requests in flight; retry");
    // Registered as closing so a request that arrives meanwhile waits for the
    // delete instead of reopening the file underneath it.
    const removal = (async () => {
      if (e) {
        this.open.delete(wsId);
        await e.ws.then((w) => w.close()).catch(() => {});
      }
      const existed = existsSync(path);
      for (const f of [path, `${path}.wal`]) rmSync(f, { force: true });
      return existed;
    })();
    const done = removal.then(() => {}, () => {});
    this.closing.set(wsId, done);
    void done.finally(() => {
      if (this.closing.get(wsId) === done) this.closing.delete(wsId);
    });
    return removal;
  }

  /** Checkpoint every open workspace that has written since its last checkpoint. */
  async checkpointDirty() {
    for (const [id, e] of [...this.open]) {
      // Held like a request, so eviction or remove() cannot close it mid-checkpoint.
      e.refs++;
      try {
        const ws = await e.ws.catch(() => null);
        if (!ws?.dirty || this.open.get(id) !== e) continue;
        await ws.checkpoint();
        metrics.checkpoints.inc();
      } catch (err) {
        console.error(JSON.stringify({ msg: "checkpoint failed", ws: id, err: String(err) }));
      } finally {
        e.refs--;
      }
    }
    this.evict();
  }

  /** Stop accepting work, drain every queue, checkpoint and close all files. */
  async closeAll() {
    this.shuttingDown = true;
    const entries = [...this.open.values()];
    this.open.clear();
    await Promise.all(entries.map(async (e) => (await e.ws.catch(() => null))?.close()));
    await Promise.all(this.closing.values());
  }
}

/** Bytes in a workspace's WAL, 0 when the WAL file does not exist (ENOENT). Non-ENOENT stat errors propagate. */
export function walBytes(path: string): number {
  try {
    return statSync(`${path}.wal`).size;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return 0;
    throw err;
  }
}
