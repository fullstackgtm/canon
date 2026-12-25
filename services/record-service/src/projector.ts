// The object-layer projector (docs/cp0-object-layer.md, migration step 6).
//
// Per workspace (a Convex org), it snapshots each shard's target head at the
// start of a catch-up cycle, pulls bounded pages round-robin across shards from
// Convex (GET /ledger/tail), keeps a cursor per shard, mirrors the entries it
// applied, folds them with the same pure fold Convex saves with (src/core is a
// generated copy of convex/lib), and keeps one typed wide table per object.
//
// - A page is applied in one transaction: mirror rows, projected rows, fold
//   states and the shard cursor commit together, so a crash replays the page
//   and the replay changes nothing (entries at or below a stream's version are
//   skipped, mirror rows are keyed by (stream, version)).
// - A version gap (a stream's earlier entry never reached the mirror) is filled
//   from GET /ledger/stream before folding.
// - Every catch-up reads the object definitions with the shard heads, so a
//   registry change that alters an object's columns rebuilds that object even
//   when no shard moved. A rebuild folds the mirror into new tables, in chunks
//   that each commit with a cursor, and then swaps the p_<object> view. A
//   rebuild cut off partway resumes there, and before the swap re-folds every
//   stream the mirror has moved past since it was built.
// - Round-robin shares one workspace's serialized slot across its shards. The
//   next few requests go out while a page is applied; only the fetches overlap.
//   Pulling the remaining shards for association reconciliation extends that slot.
// - Runs for one workspace are serialized; nudges that arrive while one is
//   queued merge into it. stop() refuses new runs and cuts running ones off at
//   the next page or chunk; a later catch-up resumes from the committed cursors.
import { createHash } from "node:crypto";
import { fold, type FoldState, type LedgerEntry } from "./core/objects/fold.ts";
import { ASSOCIATION_OBJECT, indexObjectDef, plainObjectDef, type ObjectDef, type ResolvedObjectDef } from "./core/objects/registry.ts";
import { settleMergedLinks } from "./survivors.ts";
import { collectContact, flushPendingAssociations, hasPendingAssociations, queueAssociationBuild, queueContacts } from "./associations.ts";
import type { DuckDBAppender, DuckDBConnection } from "@duckdb/node-api";
import { all, lit } from "./db.ts";
import { HttpError } from "./errors.ts";
import { metrics } from "./metrics.ts";
import { appendRecord, columnsOf, createBuildTables, ident, indexBuildTables, OBJECT_TABLE_RE, rowTable, signatureOf, stateTable, viewName, type Column } from "./projection.ts";
import type { Registry } from "./registry.ts";
import { isRegisterObject, writeBackRegister } from "./register.ts";
import type { Workspace } from "./workspace.ts";

export const SHARDS = 16;

export type WireEntry = LedgerEntry & { object: string; shard: number; seq: number };
export type TailPage = { entries: WireEntry[]; head: number };
/** One shard's page to ask for: at most `limit` entries after `after`. */
export type ShardPage = { shard: number; after: number; limit: number };
/** Last issued `seq` per shard, keyed by the shard number as a string. */
export type Heads = Record<string, number>;
export type HeadsPage = { heads: Heads; defs: ObjectDef[] };

export interface LedgerSource {
  /** A shard's page and, when they fit in the same response, the first of the other shards' pages in `more`. */
  tail(ws: string, shard: number, after: number, limit: number, more?: ShardPage[]): Promise<TailPage & { more?: Array<TailPage & { shard: number }> }>;
  /** The shard heads and the org's object definitions, read together on every catch-up. */
  heads(ws: string): Promise<HeadsPage>;
  /** A stream's entries from `fromVersion` on, ascending. */
  stream(ws: string, streamId: string, fromVersion: number): Promise<WireEntry[]>;
  /** False until the source knows where the ledger is (see httpLedgerSource). */
  ready?(): boolean;
}

const STREAM_PAGE = 500;
/** One stream's gap fill stops after this many pages (STREAM_PAGE entries each). */
const MAX_STREAM_PAGES = 2000;

/**
 * The ledger over Convex's HTTP site. `baseUrl` may be a function: the
 * service learns the URL from Convex's nudges, so it needs no configuration,
 * and the source is not ready until the first nudge arrives.
 */
export function httpLedgerSource(opts: { baseUrl: string | (() => string | null); token: string; timeoutMs?: number; fetchImpl?: typeof fetch }): LedgerSource {
  const baseOf = () => {
    const url = typeof opts.baseUrl === "function" ? opts.baseUrl() : opts.baseUrl;
    return url ? url.replace(/\/$/, "") : null;
  };
  const doFetch = opts.fetchImpl ?? fetch;
  async function get<T>(path: string, params: Record<string, string | number>): Promise<T> {
    const base = baseOf();
    if (!base) throw new Error("ledger source not known yet: no nudge from Convex has arrived");
    const query = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]));
    const res = await doFetch(`${base}${path}?${query}`, {
      headers: { authorization: `Bearer ${opts.token}` },
      // The bearer token must never follow a redirect to another host.
      redirect: "error",
      signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000),
    });
    if (!res.ok) throw new Error(`ledger source ${path} failed: HTTP ${res.status}`);
    return (await res.json()) as T;
  }
  return {
    ready: () => baseOf() !== null,
    tail: (ws, shard, after, limit, more = []) => get("/ledger/tail", {
      org: ws, shard, after, limit,
      ...(more.length > 0 ? { more: more.map((p) => `${p.shard}.${p.after}.${p.limit}`).join(",") } : {}),
    }),
    heads: (ws) => get<HeadsPage>("/ledger/heads", { org: ws }),
    async stream(ws, id, fromVersion) {
      const out: WireEntry[] = [];
      for (let from = fromVersion, pages = 0; ; pages++) {
        if (pages >= MAX_STREAM_PAGES) throw new Error(`ledger source /ledger/stream: more than ${MAX_STREAM_PAGES} pages for one stream`);
        const page = await get<{ entries: WireEntry[]; done: boolean }>("/ledger/stream", { org: ws, id, fromVersion: from, limit: STREAM_PAGE });
        if (!Array.isArray(page.entries)) throw new Error("ledger source /ledger/stream: malformed page");
        out.push(...page.entries);
        if (page.done || page.entries.length === 0) return out;
        const next = page.entries[page.entries.length - 1].version + 1;
        // A page that does not move past `from` would loop forever.
        if (!Number.isSafeInteger(next) || next <= from) throw new Error("ledger source /ledger/stream: page did not advance");
        from = next;
      }
    },
  };
}

/**
 * Open appenders on `tables`, run `fill`, and close every opened appender even
 * when `fill` (or opening a later one) throws, so a failed page never leaks a
 * native appender into the next transaction.
 */
async function withAppenders(c: DuckDBConnection, tables: string[], fill: (apps: DuckDBAppender[]) => void): Promise<void> {
  const apps: DuckDBAppender[] = [];
  const closeAll = () => {
    let first: unknown = null;
    for (const a of apps) {
      try {
        a.closeSync();
      } catch (e) {
        first ??= e;
      }
    }
    return first;
  };
  try {
    for (const t of tables) apps.push(await c.createAppender(t));
    fill(apps);
  } catch (e) {
    closeAll();
    throw e;
  }
  // closeSync flushes, so a close failure is the write's failure.
  const err = closeAll();
  if (err) throw err;
}

export type ProjectorOptions = {
  /** Most entries per tail request (Convex may return fewer: it also bounds a page by bytes). */
  pageSize: number;
  /** Streams per committed rebuild chunk. */
  rebuildChunk: number;
  /** How often recently active workspaces are caught up without a nudge; 0 disables. */
  pollMs: number;
  /** A workspace nudged or listed within this window is polled. */
  activeMs: number;
  /** Called after each committed rebuild chunk (tests use it to cut a rebuild off). */
  onRebuildChunk?: (object: string, chunk: number) => void;
};

export const DEFAULT_PROJECTOR_OPTIONS: ProjectorOptions = { pageSize: 500, rebuildChunk: 2000, pollMs: 30_000, activeMs: 15 * 60_000 };

/** The current table set of one object: the build its p_<object> view points at. */
type Build = { build: number; def: ResolvedObjectDef; stored: string; signature: string; cols: Column[] };

/** The definition as projection_builds stores it. */
const storedDef = (def: ResolvedObjectDef) => JSON.stringify(plainObjectDef(def));

const FIRST_READ_WAIT_MS = 1_500;
const FIRST_READ_RETRY_MS = 5_000;

/**
 * Page requests the whole service has out or holds before their turn, across
 * its workspaces, on top of the one each running catch-up works through. Convex
 * answers one with at most 4 MiB of entries. A catch-up that finds them all
 * taken sends each request when its turn comes.
 */
const MAX_REQUESTS_AHEAD = 2;

type ShardPull = { shard: number; after: number; target: number };
type PageRequest = { items: ShardPull[]; pages: Promise<Map<number, TailPage>> };
type Job = { heads: Heads | "all"; done: Promise<void>; readWait?: Promise<void> };
type Activity = { at: number; initial?: Job | { retryAt: number } | "ready" };

function waitForRead(ws: string, done: Promise<void>): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, FIRST_READ_WAIT_MS).unref();
    void done.catch((e) => console.error(JSON.stringify({ msg: "projector first read failed", ws, err: String(e).slice(0, 500) }))).finally(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

export class Projector {
  private readonly registry: Registry;
  private readonly source: LedgerSource | null;
  private readonly opts: ProjectorOptions;
  /** The last run scheduled per workspace; each run starts after the one before it. */
  private readonly chains = new Map<string, Promise<unknown>>();
  /** A catch-up waiting to start, which later nudges merge into. */
  private readonly queued = new Map<string, Job>();
  private readonly active = new Map<string, Activity>();
  private readonly timer: NodeJS.Timeout | null;
  private stopping = false;
  /** How many of MAX_REQUESTS_AHEAD are taken. */
  private requestsAhead = 0;
  /** Workspaces being removed: their runs stop and new ones are refused. */
  private readonly paused = new Set<string>();
  /**
   * Per workspace, what its last completed catch-up left: the shard cursors it
   * committed and a hash of the definitions it applied. A catch-up of a closed
   * workspace whose target heads are all at or below those cursors, with the
   * same definitions, has nothing to do, so it does not open the workspace
   * (which would evict another from the registry). The file cannot have changed
   * meanwhile: migrations run when this process first opens it, before any
   * catch-up is remembered, and only the projector writes cursors and builds. Dropped when a run starts, so a run cut off partway
   * never vouches for a file it left half-changed.
   */
  private readonly projected = new Map<string, { through: Heads; defs: string }>();

  constructor(registry: Registry, source: LedgerSource | null, opts: Partial<ProjectorOptions> = {}) {
    this.registry = registry;
    this.source = source;
    this.opts = { ...DEFAULT_PROJECTOR_OPTIONS, ...opts };
    this.timer = source && this.opts.pollMs > 0 ? setInterval(() => this.poll(), this.opts.pollMs) : null;
    this.timer?.unref();
  }

  get enabled() {
    return this.source !== null;
  }

  private touch(ws: string): Activity {
    const now = Date.now();
    let activity = this.active.get(ws);
    if (!activity || (now - activity.at > this.opts.activeMs && !this.chains.has(ws))) {
      activity = { at: now };
      this.active.set(ws, activity);
    }
    activity.at = now;
    return activity;
  }

  /**
   * Every shard's cursor as the workspace's last completed catch-up left it,
   * while the workspace is closed (nothing can have moved them since), else null.
   */
  knownThrough(ws: string): Heads | null {
    const known = this.projected.get(ws);
    if (!known || this.registry.isOpen(ws)) return null;
    return Object.fromEntries(Array.from({ length: SHARDS }, (_, s) => [String(s), known.through[String(s)] ?? 0]));
  }

  /** Share one bounded wait for missed nudges before readers open their snapshots. */
  async beforeRead(ws: string) {
    this.checkStopping(ws);
    const activity = this.touch(ws);
    const first = activity.initial;
    if (first === "ready" || !this.source || this.source.ready?.() === false) return;
    if (first && "retryAt" in first && activity.at < first.retryAt) return;
    if (!this.registry.exists(ws)) return;
    const job = first && "done" in first ? first : this.enqueue(ws, activity);
    await (job.readWait ??= waitForRead(ws, job.done));
    this.checkStopping(ws);
  }

  private serial<T>(ws: string, fn: () => Promise<T>): Promise<T> {
    const run = (this.chains.get(ws) ?? Promise.resolve()).catch(() => {}).then(() => {
      this.checkStopping(ws);
      return fn();
    });
    this.chains.set(ws, run);
    void run.catch(() => {}).finally(() => {
      if (this.chains.get(ws) === run) this.chains.delete(ws);
    });
    return run;
  }

  /**
   * Catch a workspace up to `heads` (every shard behind it), or to Convex's
   * current heads when omitted. Explicit targets stop there unless pending
   * associations require the full heads snapshot. Later writes wait for
   * their own nudges or the next poll.
   */
  catchUp(ws: string, heads?: Heads): Promise<void> {
    if (!this.source) return Promise.reject(new HttpError(503, "projector not configured"));
    if (this.stopping) return Promise.reject(new HttpError(503, "projector stopping"));
    if (this.paused.has(ws)) return Promise.reject(new HttpError(409, "workspace is being removed"));
    return this.enqueue(ws, this.touch(ws), heads).done;
  }

  private enqueue(ws: string, activity: Activity, heads?: Heads): Job {
    const waiting = this.queued.get(ws);
    if (waiting) {
      if (!heads) waiting.heads = "all";
      else if (waiting.heads !== "all") for (const [s, seq] of Object.entries(heads)) waiting.heads[s] = Math.max(waiting.heads[s] ?? 0, seq);
      return waiting;
    }
    const job = { heads: heads ? { ...heads } : "all" } as Job;
    job.done = this.serial(ws, async () => {
      this.queued.delete(ws);
      if (job.heads !== "all" || activity.initial === "ready") return this.runCatchUp(ws, job.heads);
      activity.initial = job;
      try {
        await this.runCatchUp(ws, job.heads);
        activity.initial = "ready";
      } catch (e) {
        activity.initial = { retryAt: Date.now() + FIRST_READ_RETRY_MS };
        throw e;
      }
    });
    this.queued.set(ws, job);
    return job;
  }

  /** Rebuild one object from the mirror into new tables and swap its view, even if its columns did not change. */
  rebuild(ws: string, object: string): Promise<{ build: number; rows: number }> {
    return this.serial(ws, async () => {
      const result = await this.registry.with(ws, async (w) => {
        this.projected.delete(ws);
        const current = (await loadBuilds(w)).get(object);
        if (!current) throw new HttpError(404, `no projection of ${object}`);
        const build = await this.rebuildObject(w, current.def, { force: true });
        await w.checkpoint();
        const [{ n }] = await w.read((c) => all(c, `SELECT count(*) AS n FROM ${ident(viewName(object))}`));
        return { build, rows: Number(n) };
      });
      if ((object === ASSOCIATION_OBJECT || object === "contact") && this.source && this.source.ready?.() !== false) {
        try {
          await this.runCatchUp(ws, "all");
        } catch (err) {
          console.warn(JSON.stringify({ msg: "post-rebuild catch-up failed", ws, object, err: String(err).slice(0, 500) }));
        }
      }
      return result;
    });
  }

  private poll() {
    if (this.source?.ready?.() === false) return;
    const now = Date.now();
    for (const [ws, activity] of this.active) {
      if (this.chains.has(ws)) continue;
      if (now - activity.at > this.opts.activeMs) {
        this.active.delete(ws);
        continue;
      }
      this.enqueue(ws, activity).done.catch((e) => console.error(JSON.stringify({ msg: "projector poll failed", ws, err: String(e).slice(0, 500) })));
    }
  }

  /**
   * Stop polling, refuse new runs, and cut running ones off at their next page
   * or rebuild chunk. Resolves once every scheduled run has settled.
   */
  async stop() {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    await Promise.allSettled([...this.chains.values()]);
  }

  private checkStopping(ws: string) {
    if (this.stopping) throw new HttpError(503, "projector stopping");
    if (this.paused.has(ws)) throw new HttpError(409, "workspace is being removed");
  }

  /**
   * Run `fn` (a workspace delete) with the workspace's projector runs cut off:
   * queued runs are dropped, a running one stops at its next page or chunk,
   * and no new run starts until `fn` settles, so none recreates the file.
   */
  async withoutRuns<T>(ws: string, fn: () => Promise<T>): Promise<T> {
    this.paused.add(ws);
    try {
      this.projected.delete(ws);
      this.queued.delete(ws);
      this.active.delete(ws);
      for (let tail = this.chains.get(ws); tail; tail = this.chains.get(ws)) {
        await tail.catch(() => {});
        if (this.chains.get(ws) === tail) this.chains.delete(ws);
      }
      return await fn();
    } finally {
      this.projected.delete(ws);
      this.paused.delete(ws);
    }
  }

  private async runCatchUp(ws: string, heads: Heads | "all") {
    const source = this.source!;
    const t0 = performance.now();
    const current = await source.heads(ws);
    this.checkStopping(ws);
    const target = heads === "all" ? current.heads : Object.fromEntries(
      Object.entries(heads).map(([s, seq]) => [s, Math.min(seq, current.heads[s] ?? 0)]),
    );
    const defs = defsHash(current.defs);
    const known = this.projected.get(ws);
    // Only a closed workspace is skipped: opening it would evict another, while an open one costs a few reads.
    if (known && known.defs === defs && !this.registry.isOpen(ws) && Object.entries(target).every(([s, seq]) => seq <= (known.through[s] ?? 0))) {
      metrics.projectorIdleSkips.inc();
      return;
    }
    this.projected.delete(ws);
    await this.registry.with(ws, async (w) => {
      const builds = await this.ensureDefs(w, current.defs, await loadBuilds(w));
      let through = await this.pullTo(w, builds, await readCursors(w), target);
      if (await w.read(hasPendingAssociations)) {
        // The heads query reads all shards together. A nudge can name only
        // the demotion, leaving the replacement primary on an unrequested shard.
        const covered = () => Object.entries(current.heads).every(([s, seq]) => (through[s] ?? 0) >= seq);
        if (!covered() && heads !== "all") through = await this.pullTo(w, builds, through, current.heads);
        const association = builds.get(ASSOCIATION_OBJECT);
        if (!covered()) {
          console.warn(JSON.stringify({ msg: "association reconciliation deferred for incomplete shard snapshot", ws, through, heads: current.heads }));
          return;
        }
        let after = "";
        do {
          this.checkStopping(ws);
          after = await w.write((c) => flushPendingAssociations(c, association, after), "exclusive");
        } while (after);
        // The extra shards pulled above can themselves include a company merge.
        let moved = 0;
        while (await w.read(async c => (await all(c, "SELECT 1 FROM pending_merge_links LIMIT 1")).length > 0)) {
          this.checkStopping(ws);
          moved += await w.write(settleMergedLinks, "exclusive");
        }
        if (moved) console.info(JSON.stringify({ msg: "settled merged company links", ws, moved }));
      }
      this.projected.set(ws, { through, defs });
    }, true);
    metrics.projectorCatchUpMs.observe(performance.now() - t0);
  }

  /**
   * Pull and apply every shard's bounded pages up to `target`, one page per
   * shard in turn. The next requests go out while a page is applied, and small
   * pages whose turns follow each other share one, but pages are applied one at
   * a time in turn order, and a shard's cursor moves only with its applied
   * page. Pages fetched and not applied when a run is cut off are dropped; the
   * next run fetches them again.
   */
  private async pullTo(w: Workspace, builds: Map<string, Build>, cursors: Heads, target: Heads) {
    /** Pages nobody has asked for, one per shard, in the order they apply. */
    const waiting: ShardPull[] = [];
    for (let shard = 0; shard < SHARDS; shard++) {
      const after = cursors[String(shard)] ?? 0;
      const goal = target[String(shard)] ?? 0;
      if (goal > after) waiting.push({ shard, after, target: goal });
    }
    /** Requests sent before their pages' turns. Those pages all apply before any in `waiting`. */
    const asked: PageRequest[] = [];
    const ask = (): PageRequest => {
      const items = [waiting.shift()!];
      let room = this.opts.pageSize - this.limitOf(items[0]);
      while (waiting.length > 0 && this.limitOf(waiting[0]) <= room) {
        room -= this.limitOf(waiting[0]);
        items.push(waiting.shift()!);
      }
      return { items, pages: this.fetchPages(w.id, items) };
    };
    const askAhead = () => {
      while (waiting.length > 0 && this.requestsAhead < MAX_REQUESTS_AHEAD) {
        const request = ask();
        request.pages.catch(() => {}); // A failure is thrown when the request's turn comes.
        this.requestsAhead++;
        asked.push(request);
      }
    };
    try {
      for (;;) {
        this.checkStopping(w.id);
        askAhead();
        let request = asked.shift();
        if (request) this.requestsAhead--;
        else if (waiting.length > 0) request = ask();
        else break;
        const pages = await request.pages;
        for (const item of request.items) {
          this.checkStopping(w.id);
          // Convex leaves out a page that did not fit, and one older than this request returns only the first.
          const page = pages.get(item.shard) ?? (await this.fetchPages(w.id, [item])).get(item.shard)!;
          this.checkStopping(w.id);
          const { entries, head } = page;
          if (entries.length === 0) continue; // The source has no further entries yet.
          const last = entries[entries.length - 1].seq;
          // Convex cuts a page short at its byte budget, so keep going until the captured target (or live head) is reached.
          if (last < item.target && last < head) waiting.push({ ...item, after: last });
          askAhead();
          const t0 = performance.now();
          await this.apply(w, item.shard, entries, builds);
          metrics.projectorApplyMs.observe(performance.now() - t0);
          metrics.projectorEntries.inc({}, entries.length);
        }
      }
    } finally {
      // Cut off: a dropped request counts until it ends.
      for (const { pages } of asked) void pages.catch(() => {}).then(() => this.requestsAhead--);
    }
    return readCursors(w);
  }

  private limitOf(item: ShardPull): number {
    return Math.min(this.opts.pageSize, item.target - item.after);
  }

  /** One request for the next bounded page of each shard in `items`, up to its captured `target`. Always returns the first shard's. */
  private async fetchPages(ws: string, items: ShardPull[]): Promise<Map<number, TailPage>> {
    const [first, ...more] = items.map((item) => ({ shard: item.shard, after: item.after, limit: this.limitOf(item) }));
    const t0 = performance.now();
    const response = await this.source!.tail(ws, first.shard, first.after, first.limit, more);
    metrics.projectorTailMs.observe(performance.now() - t0);
    const pages = new Map<number, TailPage>([[first.shard, response]]);
    for (const page of response.more ?? []) pages.set(page.shard, page);
    for (const { shard, after, limit } of [first, ...more]) {
      const entries = pages.get(shard)?.entries ?? [];
      if (entries.length > limit) throw new Error(`tail page for shard ${shard} exceeds limit ${limit}`);
      entries.forEach((e, i) => {
        if (e.shard !== shard || e.seq !== after + i + 1) throw new Error(`tail page for shard ${shard} after ${after} is not contiguous at ${i}`);
      });
    }
    return pages;
  }

  /**
   * Create tables for new objects, rebuild objects whose columns changed, and
   * store the definition of every other object whose definition changed (an
   * apiName, label or option), which list requests are validated against.
   */
  private async ensureDefs(w: Workspace, defs: readonly ObjectDef[], builds: Map<string, Build>): Promise<Map<string, Build>> {
    let changed = false;
    for (const plain of defs) {
      if (plain.storage !== "ledger" || !OBJECT_TABLE_RE.test(plain.apiName)) continue;
      const def = indexObjectDef(plain);
      const current = builds.get(def.apiName);
      if (current?.signature === signatureOf(def)) {
        if (current.stored === storedDef(def)) continue;
        await w.write((c) => c.run(`UPDATE projection_builds SET def = $d WHERE object = $o AND build_id = $b`, { d: storedDef(def), o: def.apiName, b: current.build }), "exclusive");
      } else {
        await this.rebuildObject(w, def, { force: false });
      }
      changed = true;
    }
    if (!changed) return builds;
    await w.checkpoint();
    return loadBuilds(w);
  }

  private async apply(w: Workspace, shard: number, entries: readonly WireEntry[], builds: Map<string, Build>) {
    const mirrored = await mirroredOf(w, entries);

    const states = new Map<string, FoldState>();
    const objects = new Set(entries.map((e) => e.object).filter((o) => builds.has(o)));
    for (const object of objects) {
      const ids = [...new Set(entries.filter((e) => e.object === object).map((e) => e.streamId))].map(lit).join(", ");
      const rows = await w.read((c) => all(c, `SELECT state FROM ${ident(stateTable(object, builds.get(object)!.build))} WHERE id IN (${ids})`));
      for (const r of rows) {
        const st = JSON.parse(String(r.state)) as FoldState;
        states.set(st.streamId, st);
      }
    }

    const toMirror: WireEntry[] = [];
    const mirror = (e: WireEntry) => {
      const key = mirrorKey(e);
      if (mirrored.has(key)) return;
      mirrored.add(key);
      toMirror.push(e);
    };
    const contacts = new Set<string>();
    const touched = new Map<string, Map<string, FoldState>>();
    // Fold preserves the field object until a subsequent edit replaces it, including within this page.
    const reverted = new Map<string, Map<string, FoldState["fields"][string] | null>>();
    const noteUndo = ({ streamId, body }: LedgerEntry) => {
      if (body.kind !== "revert" || body.mergeId.startsWith("job-transfer:")) return;
      const fields = reverted.get(streamId) ?? new Map();
      for (const field of body.fields) fields.set(field.fieldId, field.fold);
      reverted.set(streamId, fields);
    };
    for (const e of entries) {
      mirror(e);
      // An object with no definition yet is only mirrored; its first build folds it from the mirror.
      if (!builds.has(e.object)) continue;
      let st = states.get(e.streamId) ?? null;
      if (st && e.version <= st.version) continue;
      const association = e.object === ASSOCIATION_OBJECT ? builds.get(e.object) : undefined;
      if (association && st) collectContact(contacts, association.def, st);
      if (e.version !== (st?.version ?? 0) + 1) {
        const fetched = await this.source!.stream(w.id, e.streamId, (st?.version ?? 0) + 1);
        const gap = fetched.filter((m) => m.version < e.version);
        for (const key of await mirroredOf(w, gap.filter((m) => !mirrored.has(mirrorKey(m))))) mirrored.add(key);
        for (const missing of gap) {
          mirror(missing);
          st = fold(st, missing);
          if (association) collectContact(contacts, association.def, st);
          noteUndo(missing);
        }
      }
      st = fold(st, e);
      if (association) collectContact(contacts, association.def, st);
      states.set(e.streamId, st);
      noteUndo(e);
      const perObject = touched.get(e.object) ?? new Map<string, FoldState>();
      perObject.set(e.streamId, st);
      touched.set(e.object, perObject);
    }

    const lastSeq = entries[entries.length - 1].seq;
    await w.write(async (c) => {
      await queueContacts(c, contacts);
      for (const [object, changed] of touched) {
        const b = builds.get(object)!;
        const ids = [...changed.keys()].map(lit).join(", ");
        await c.run(`DELETE FROM ${ident(rowTable(object, b.build))} WHERE id IN (${ids})`);
        await c.run(`DELETE FROM ${ident(stateTable(object, b.build))} WHERE id IN (${ids})`);
        await withAppenders(c, [rowTable(object, b.build), stateTable(object, b.build)], ([rows, states]) => {
          for (const st of changed.values()) appendRecord(rows, states, b.def, b.cols, st);
        });
      }
      // New contacts must see edges from this page regardless of object order.
      for (const [object, changed] of touched) {
        if (isRegisterObject(object)) await writeBackRegister(c, object, builds.get(object)!.def, [...changed.values()], Date.now(), reverted);
      }
      if (toMirror.length) {
        await withAppenders(c, ["ledger_mirror"], ([m]) => {
          for (const e of toMirror) {
            m.appendVarchar(e.streamId);
            m.appendInteger(e.version);
            m.appendVarchar(e.object);
            m.appendInteger(e.shard);
            m.appendBigInt(BigInt(e.seq));
            m.appendVarchar(JSON.stringify(e));
            m.endRow();
          }
        });
      }
      await c.run(`DELETE FROM projector_cursor WHERE shard = ${shard}`);
      await c.run(`INSERT INTO projector_cursor VALUES (${shard}, ${lastSeq})`);
    }, "exclusive");
  }

  /**
   * Fold one object's streams from the mirror into a new build and point its
   * view at it. A build left `building` with the same columns is resumed from
   * its cursor (the last stream it committed); one with other columns is dropped.
   * Catch-ups that ran while it was cut off moved the mirror past streams it had
   * already committed, so before the swap it re-folds every stream whose mirror
   * holds a later version than the build.
   */
  private async rebuildObject(w: Workspace, def: ResolvedObjectDef, opts: { force: boolean }): Promise<number> {
    const object = def.apiName;
    const signature = signatureOf(def);
    const open = await w.read((c) => all(c, `SELECT build_id, signature, cursor FROM projection_builds WHERE object = $o AND status = 'building'`, { o: object }));
    let build: number | null = null;
    let cursor = "";
    for (const b of open) {
      if (b.signature === signature && build === null) {
        build = Number(b.build_id);
        cursor = String(b.cursor);
      } else {
        await w.write(async (c) => {
          await c.run(`DROP TABLE IF EXISTS ${ident(rowTable(object, Number(b.build_id)))}`);
          await c.run(`DROP TABLE IF EXISTS ${ident(stateTable(object, Number(b.build_id)))}`);
          await c.run(`UPDATE projection_builds SET status = 'abandoned', finished_at = $t WHERE object = $o AND build_id = $b`, { o: object, b: Number(b.build_id), t: Date.now() });
        }, "exclusive");
      }
    }
    if (build === null && !opts.force) {
      const current = (await loadBuilds(w)).get(object);
      if (current?.signature === signature) return current.build;
    }
    if (build === null) {
      const [{ next }] = await w.read((c) => all(c, `SELECT coalesce(max(build_id), 0) + 1 AS next FROM projection_builds WHERE object = $o`, { o: object }));
      const id = Number(next);
      await w.write(async (c) => {
        for (const stmt of createBuildTables(def, id)) await c.run(stmt);
        await c.run(`INSERT INTO projection_builds VALUES ($b, $o, $s, $d, '', 'building', $t, NULL)`, {
          b: id, o: object, s: signature, d: JSON.stringify(plainObjectDef(def)), t: Date.now(),
        });
      }, "exclusive");
      build = id;
    }

    const cols = columnsOf(def);
    const b = build;
    const unbuilt = () => `SELECT DISTINCT stream FROM ledger_mirror WHERE object = $o AND stream > $cur ORDER BY stream LIMIT ${this.opts.rebuildChunk}`;
    const stale = () => `SELECT m.stream FROM ledger_mirror m LEFT JOIN ${ident(stateTable(object, b))} s ON s.id = m.stream
      WHERE m.object = $o GROUP BY m.stream HAVING max(m.version) > coalesce(max(s.version), 0) ORDER BY m.stream LIMIT ${this.opts.rebuildChunk}`;
    let refreshing = false;
    for (let chunk = 1; ; chunk++) {
      this.checkStopping(w.id);
      const rows = await w.read((c) => all(c,
        `SELECT entry FROM ledger_mirror WHERE object = $o AND stream IN (${refreshing ? stale() : unbuilt()}) ORDER BY stream, version`,
        refreshing ? { o: object } : { o: object, cur: cursor }));
      if (rows.length === 0) {
        if (refreshing) break;
        refreshing = true;
        continue;
      }
      const folded: FoldState[] = [];
      let st: FoldState | null = null;
      for (const r of rows) {
        const e = JSON.parse(String(r.entry)) as WireEntry;
        if (st && st.streamId !== e.streamId) {
          folded.push(st);
          st = null;
        }
        st = fold(st, e);
      }
      folded.push(st!);
      const last = refreshing ? cursor : folded[folded.length - 1].streamId;
      await w.write(async (c) => {
        if (refreshing) {
          const ids = folded.map((f) => lit(f.streamId)).join(", ");
          await c.run(`DELETE FROM ${ident(rowTable(object, b))} WHERE id IN (${ids})`);
          await c.run(`DELETE FROM ${ident(stateTable(object, b))} WHERE id IN (${ids})`);
        }
        await withAppenders(c, [rowTable(object, b), stateTable(object, b)], ([rowApp, stateApp]) => {
          for (const s of folded) appendRecord(rowApp, stateApp, def, cols, s);
        });
        // A rebuild links and writes back every stream it folds; rows already current change nothing.
        if (isRegisterObject(object)) await writeBackRegister(c, object, def, folded, Date.now());
        await c.run(`UPDATE projection_builds SET cursor = $cur WHERE object = $o AND build_id = $b`, { cur: last, o: object, b });
      }, "exclusive");
      cursor = last;
      this.opts.onRebuildChunk?.(object, chunk);
    }

    const previous = (await loadBuilds(w)).get(object);
    await w.write(async (c) => {
      for (const stmt of indexBuildTables(def, b)) await c.run(stmt.replace("CREATE INDEX ", "CREATE INDEX IF NOT EXISTS "));
      if (object === ASSOCIATION_OBJECT) await queueAssociationBuild(c, def, b);
      await c.run(`CREATE OR REPLACE VIEW ${ident(viewName(object))} AS SELECT * FROM ${ident(rowTable(object, b))}`);
      await c.run(`UPDATE projection_builds SET status = 'done', def = $d, finished_at = $t WHERE object = $o AND build_id = $b`, { o: object, b, d: storedDef(def), t: Date.now() });
      if (previous) {
        await c.run(`UPDATE projection_builds SET status = 'replaced' WHERE object = $o AND build_id = $b`, { o: object, b: previous.build });
        await c.run(`DROP TABLE IF EXISTS ${ident(rowTable(object, previous.build))}`);
        await c.run(`DROP TABLE IF EXISTS ${ident(stateTable(object, previous.build))}`);
      }
    }, "exclusive");
    return b;
  }
}

/** What decides how a workspace's objects are projected, as `ensureDefs` reads it: the definitions, in order. */
const defsHash = (defs: readonly ObjectDef[]) => createHash("sha256").update(JSON.stringify(defs)).digest("hex");

const mirrorKey = (e: { streamId: string; version: number }) => `${e.streamId}@${e.version}`;

/**
 * Which of these (stream, version) pairs the mirror already holds. Reads only
 * those pairs (the stream index narrows the scan), never a stream's whole
 * history, so a hot record's catch-up does not grow with its version count.
 */
async function mirroredOf(w: Workspace, pairs: readonly { streamId: string; version: number }[]): Promise<Set<string>> {
  if (pairs.length === 0) return new Set();
  for (const p of pairs) if (!Number.isSafeInteger(p.version)) throw new Error(`ledger entry ${p.streamId} has a bad version`);
  const streams = [...new Set(pairs.map((p) => lit(p.streamId)))].join(", ");
  const keys = pairs.map((p) => `(${lit(p.streamId)}, ${p.version})`).join(", ");
  const rows = await w.read((c) => all(c, `SELECT m.stream, m.version FROM ledger_mirror m
    JOIN (VALUES ${keys}) AS k(stream, version) ON m.stream = k.stream AND m.version = k.version
    WHERE m.stream IN (${streams})`));
  return new Set(rows.map((r) => `${r.stream}@${r.version}`));
}

/** Every object's current build (the one its view points at). */
export async function buildsOf(c: DuckDBConnection): Promise<Map<string, Build>> {
  const rows = await all(c, `SELECT object, build_id, signature, def FROM projection_builds WHERE status = 'done'`);
  const out = new Map<string, Build>();
  for (const r of rows) {
    const def = indexObjectDef(JSON.parse(String(r.def)) as ObjectDef);
    out.set(String(r.object), { build: Number(r.build_id), def, stored: String(r.def), signature: String(r.signature), cols: columnsOf(def) });
  }
  return out;
}

export const loadBuilds = (w: Workspace) => w.read(buildsOf);

async function cursorsOf(c: DuckDBConnection): Promise<Heads> {
  const rows = await all(c, `SELECT shard, seq FROM projector_cursor`);
  return Object.fromEntries(rows.map((r) => [String(r.shard), Number(r.seq)]));
}

const readCursors = (w: Workspace) => w.read(cursorsOf);

/** The projector's cursor for every shard, 0 where it has applied nothing. */
export async function throughOf(c: DuckDBConnection): Promise<Heads> {
  const cursors = await cursorsOf(c);
  return Object.fromEntries(Array.from({ length: SHARDS }, (_, s) => [String(s), cursors[String(s)] ?? 0]));
}

export const projectedThrough = (w: Workspace) => w.read(throughOf);
