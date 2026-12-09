/**
 * API sources' runs (docs/api-sources.md, convex/apiSources.ts): a refresh of every record keeps one run per source,
 * survives an edit of the source, gives way when it stalls, and stops when its admin may no longer run it; many records
 * are called a few at a time, and a busy API (429) is waited for. Two of these held bugs a review found in #1703.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { loadConvex, memoryDb } from "./convexHandlers.ts";
import { can } from "../convex/lib/capabilities.ts";
import { accessOf } from "../convex/lib/access.ts";
import { MAX_TOTAL_WAIT_MS, MAX_WAIT_MS, POOL_ATTEMPTS, retryAfterMs, runPool, type PoolClock } from "../convex/lib/apiSources/pool.ts";

const ORG = "organizations:org";
const RILEY = "users:riley";
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

let signedIn: Record<string, unknown> | null = null;
/** The companies the admin's scoped client lists, and what the API answers for each record id. */
let companies: Array<Record<string, unknown>> = [];
let answers: Record<string, unknown> = {};
const M = loadConvex(["apiSources.ts"], {
  "lib.ts": (real) => ({
    ...real,
    getCurrentUser: async () => signedIn,
    requireUser: async () => { if (!signedIn) throw new Error("Not authenticated"); return signedIn; },
    requireCap: async (_ctx: unknown, cap: string) => {
      if (!signedIn || !can(signedIn as never, cap as never)) throw new Error(`refused: ${cap}`);
      return signedIn;
    },
    memberInOrg: async (ctx: { db: { get: (id: string) => Promise<Record<string, unknown> | null> } }, id: string, orgId: string) => {
      const user = await ctx.db.get(id);
      return user && user.orgId === orgId && user.isActive ? user : null;
    },
  }),
  "permissions.ts": (real) => ({ ...real, principalAccess: async (_ctx: unknown, _org: string, ids: string[]) => ids.map((userId) => accessOf({ userId, role: "admin" })) }),
  "canon.ts": (real) => ({ ...real, readPartyDef: async () => ({ row: null, ext: undefined }), registerTypedCustomFields: async () => undefined }),
  "records.ts": (real) => ({
    ...real,
    principalClient: () => ({ listRegister: async () => ({ rows: companies, nextCursor: null, total: companies.length, projectedThrough: {} }) }),
  }),
});
const sources = M["apiSources.ts"]!;

function workspace() {
  const db = memoryDb({ users: [{ _id: RILEY, orgId: ORG, role: "admin", isActive: true, name: "Riley", email: "riley@acme.test" }] });
  const scheduled: Array<{ ref: string; args: Record<string, any> }> = [];
  const ctx: Record<string, any> = { db, scheduler: { runAfter: async (_ms: number, ref: unknown, args: Record<string, any>) => void scheduled.push({ ref: String(ref), args }) } };
  // An action's calls run the real handlers on the same tables; the API answers from `answers`.
  ctx.runQuery = (ref: unknown, args: Record<string, unknown>) => sources[String(ref).split(".").pop()!].handler(ctx, args);
  ctx.runMutation = ctx.runQuery;
  ctx.runAction = async (ref: unknown, args: { vars: Record<string, string>; fields: Array<{ slug: string; label: string; path: string }> }) => {
    assert.equal(String(ref), "internal.apiSourceActions.callSource");
    const answer = answers[args.vars.id];
    if (answer instanceof Error) return { ok: false, display: null, error: answer.message };
    return { ok: true, status: 200, method: "GET", display: `https://api.example.test/${args.vars.id}`, values: args.fields.map((f) => ({ ...f, value: null, reason: "not in the reply", evidence: null })) };
  };
  return { db, ctx, scheduled };
}
type W = ReturnType<typeof workspace>;

async function addSource(w: W, extra: Record<string, unknown> = {}): Promise<string> {
  return await w.db.insert("apiSources", {
    orgId: ORG, name: "Echo", object: "account", method: "GET", url: "https://api.example.test/{{id}}", headers: [],
    fields: [{ slug: "employees", label: "Employees", path: "employees", type: "number" }], enabled: true,
    createdBy: RILEY, createdAt: 0, updatedAt: 0, ...extra,
  }) as string;
}
const source = (w: W, id: string) => w.db.get(id) as Promise<Record<string, any>>;
const asRiley = async (w: W) => (signedIn = await w.db.get(RILEY));

test("editing a source keeps its schedule and its latest refresh", async () => {
  const w = workspace();
  const run = { startedAt: 5, by: RILEY, scheduled: true, records: 3, applied: 1, unchanged: 2, skipped: 0, failed: 0, finishedAt: 9 };
  const id = await addSource(w, { refresh: { everyDays: 7, by: RILEY }, nextRefreshAt: 7 * DAY, run });
  await asRiley(w);
  await sources.store.handler(w.ctx, {
    id, object: "account", name: "Echo v2", method: "GET", url: "https://api.example.test/v2/{{id}}", headers: [], auth: null,
    fields: [{ slug: "employees", label: "Headcount", path: "data.employees", type: "number" }],
  });
  const after = await source(w, id);
  assert.equal(after.name, "Echo v2");
  assert.deepEqual(after.refresh, { everyDays: 7, by: RILEY });
  assert.equal(after.nextRefreshAt, 7 * DAY);
  assert.deepEqual(after.run, run);
});

test("Refresh all starts one run at a time; a run that stopped reporting gives way", async () => {
  const w = workspace();
  await asRiley(w);
  const now = Date.now();
  const id = await addSource(w, { run: { startedAt: now - HOUR, by: RILEY, scheduled: false, records: 0, applied: 0, unchanged: 0, skipped: 0, failed: 0 } });
  await assert.rejects(sources.refreshAll.handler(w.ctx, { id }), /already running/);
  assert.equal(w.scheduled.length, 0);

  await w.db.patch(id, { run: { ...(await source(w, id)).run, startedAt: now - (sources.RUN_STALE_MS as unknown as number) - 1 } } as never);
  await sources.refreshAll.handler(w.ctx, { id });
  const run = (await source(w, id)).run;
  assert.ok(run.startedAt >= now && run.finishedAt === undefined && run.by === RILEY && !run.scheduled);
  assert.deepEqual(JSON.parse(JSON.stringify(w.scheduled)), [{ ref: "internal.apiSources.refreshPage", args: { sourceId: id, startedAt: run.startedAt } }]);

  await w.db.patch(id, { enabled: false, run: { ...run, finishedAt: run.startedAt } } as never);
  await assert.rejects(sources.refreshAll.handler(w.ctx, { id }), /Turn the source on/);
});

test("the hourly turn starts due schedules as their admin, moves each to its next time, and skips one off or running", async () => {
  const w = workspace();
  const now = Date.now();
  const due = await addSource(w, { refresh: { everyDays: 1, by: RILEY }, nextRefreshAt: now - 1 });
  const later = await addSource(w, { refresh: { everyDays: 1, by: RILEY }, nextRefreshAt: now + HOUR });
  const off = await addSource(w, { enabled: false, refresh: { everyDays: 7, by: RILEY }, nextRefreshAt: now - 1 });
  const busy = { startedAt: now - HOUR, by: RILEY, scheduled: true, records: 0, applied: 0, unchanged: 0, skipped: 0, failed: 0 };
  const running = await addSource(w, { refresh: { everyDays: 30, by: RILEY }, nextRefreshAt: now - 1, run: busy });
  const unscheduled = await addSource(w, { nextRefreshAt: now - 1 });
  await sources.startDueRefreshes.handler(w.ctx, {});

  const started = await source(w, due);
  assert.ok(started.run.scheduled && started.run.by === RILEY);
  assert.ok(started.nextRefreshAt >= now + DAY);
  assert.deepEqual(w.scheduled.map((s) => s.args.sourceId), [due]);
  assert.equal((await source(w, later)).nextRefreshAt, now + HOUR);
  assert.ok((await source(w, off)).nextRefreshAt >= now + 7 * DAY && (await source(w, off)).run === undefined);
  assert.ok((await source(w, running)).nextRefreshAt >= now + 30 * DAY);
  assert.deepEqual((await source(w, running)).run, busy);
  assert.equal((await source(w, unscheduled)).nextRefreshAt, undefined);
});

test("a run's pages count what each record did; a replaced run's report is dropped; an admin who lost the right stops it", async () => {
  const w = workspace();
  await asRiley(w);
  const id = await addSource(w);
  companies = [
    { id: "acc_1", title: "Acme", values: {} },
    { id: "acc_2", title: "Globex", values: {} },
    { id: "", title: "No id", values: {} },
  ];
  answers = { acc_2: new Error("The API answered 500") };
  await sources.refreshAll.handler(w.ctx, { id });
  const { startedAt } = (await source(w, id)).run;
  await sources.refreshPage.handler(w.ctx, { sourceId: id, startedAt });
  const run = (await source(w, id)).run;
  assert.deepEqual(
    { records: run.records, unchanged: run.unchanged, failed: run.failed, skipped: run.skipped, done: run.finishedAt !== undefined },
    { records: 3, unchanged: 1, failed: 1, skipped: 1, done: true },
  );
  assert.equal(run.error, "Globex: The API answered 500");

  assert.equal(await sources.recordRefresh.handler(w.ctx, { sourceId: id, startedAt: startedAt - 1, done: false, records: 9, applied: 9, unchanged: 0, skipped: 0, failed: 0 }), false);
  assert.equal((await source(w, id)).run.records, 3);

  await w.db.patch(id, { run: { ...run, startedAt: run.startedAt + 1, finishedAt: undefined, error: undefined } } as never);
  await w.db.patch(RILEY, { role: "rep" } as never);
  await sources.refreshPage.handler(w.ctx, { sourceId: id, startedAt: run.startedAt + 1 });
  const refused = (await source(w, id)).run;
  assert.equal(refused.error, "Riley can no longer change the data model");
  assert.ok(refused.finishedAt !== undefined && refused.records === 3);
});

/** A clock that only moves when a worker sleeps. */
function fakeClock(): PoolClock & { slept: number[] } {
  let now = 0;
  const slept: number[] = [];
  return { slept, now: () => now, sleep: async (ms) => { slept.push(ms); now += ms; } };
}

test("a busy API pauses every worker for as long as it asks, then the record is tried again, a few times at most", async () => {
  assert.equal(retryAfterMs("2", 0), 2_000);
  assert.equal(retryAfterMs(new Date(30_000).toUTCString(), 0), 30_000);
  assert.equal(retryAfterMs("3600", 0), MAX_WAIT_MS);
  assert.equal(retryAfterMs("soon", 0), 10_000);

  const clock = fakeClock();
  const tries = new Map<string, number[]>();
  const out = await runPool(["a", "b", "c"], async (item) => {
    tries.set(item, [...(tries.get(item) ?? []), clock.now()]);
    if (item === "b" && tries.get("b")!.length === 1) return { value: "busy", retryAfterMs: 5_000 };
    if (item === "c") return { value: "busy", retryAfterMs: 1_000 };
    return { value: `${item} done` };
  }, 2, clock);
  assert.deepEqual(out, ["a done", "b done", "busy"]);
  // b's retry waits out its own pause and the one c's first busy answer added: every worker pauses for every busy answer.
  assert.equal(tries.get("b")![0], 0);
  assert.ok(tries.get("b")![1] >= 5_000);
  assert.equal(tries.get("c")!.length, POOL_ATTEMPTS);
  assert.ok(tries.get("c")![1] >= 5_000, "c's retry waits out b's pause too");

  // A record's last busy answer still pauses the next record.
  const last = fakeClock();
  const at: number[] = [];
  await runPool(["x", "y"], async (item) => (at.push(last.now()), item === "x" ? { value: 0, retryAfterMs: 2_000 } : { value: 1 }), 1, last);
  assert.deepEqual(at, [0, 2_000, 4_000, 6_000]);

  const slow = fakeClock();
  let calls = 0;
  await runPool(Array.from({ length: 50 }, (_, i) => i), async () => (calls++, { value: 0, retryAfterMs: MAX_WAIT_MS }), 4, slow);
  assert.ok(slow.now() <= MAX_TOTAL_WAIT_MS + MAX_WAIT_MS, `waited ${slow.now()} ms in all`);
  assert.ok(calls < 50 * POOL_ATTEMPTS, "once the wait budget is spent, each record is tried once more at most");
});
