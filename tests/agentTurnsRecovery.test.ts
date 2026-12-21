import assert from "node:assert/strict";
import test from "node:test";
import { loadConvex, memoryDb } from "./convexHandlers.ts";

const orgId = "organizations:one";
const agentId = "agents:watch";
const ownerUserId = "users:owner";
const audienceId = "audiences:qualified";
const turnId = "agentTurns:running";
const email = "person@example.test";
const modules = loadConvex(["agentTurns.ts", "agentTurnActions.ts"], {
  "records.ts": real => ({ ...real, principalClient: () => ({ listContacts: async () => ({ rows: [{ id: "contact", email }] }) }) }),
});

function world(padding = 0) {
  const agent = { orgId, ownerUserId, kind: "hosted", fieldSlugs: ["fit"], slack: { mode: "all" }, label: "Watch", ledgerKey: "agent:watch" };
  const db = memoryDb({
    organizations: [{ _id: orgId }],
    users: [{ _id: ownerUserId, orgId, role: "manager", isActive: true, clerkUserId: "owner" }],
    agents: [...Array.from({ length: padding }, (_, i) => ({ ...agent, _id: `agents:${i}` })), { ...agent, _id: agentId }],
    audiences: [{ _id: audienceId, orgId, createdBy: ownerUserId, name: "Qualified" }],
    integrations: [{ _id: "integrations:slack", orgId, provider: "slack", accessToken: "cipher", isActive: true }],
    agentTurns: [{ _id: turnId, orgId, agentId, status: "running", trigger: "webhook", subject: { email }, updatedAt: 1 }],
  });
  const jobs: { name: string; args: Record<string, unknown> }[] = [];
  const invoke = (ref: unknown, args: Record<string, unknown>): Promise<unknown> => {
    const [, file, name] = String(ref).split(".");
    return modules[`${file}.ts`]![name!]!.handler({
      db, runQuery: invoke, runMutation: invoke,
      scheduler: { runAfter: async (_: number, target: unknown, data: Record<string, unknown>) => jobs.push({ name: String(target), args: data }) },
    }, args);
  };
  return { db, jobs, invoke };
}

test("the sweep advances past a full page and redispatches a stalled queue once", async () => {
  const { db, jobs, invoke } = world(30);
  await db.insert("agentTurns", { _id: "agentTurns:next", orgId, agentId, status: "queued", updatedAt: 1 });
  const sweep = "internal.agentTurns.sweepStale";
  await invoke(sweep, {});
  assert.equal((await db.get(turnId))?.status, "running");
  const next = jobs.find(job => job.name === sweep)!;
  await invoke(next.name, next.args);
  await invoke(next.name, next.args);
  assert.equal((await db.get(turnId))?.status, "failed");
  assert.deepEqual(jobs.filter(job => job.name.endsWith(".runTurn")).map(job => job.args.turnId), ["agentTurns:next"]);
});

test("finish alone commits the live routing decision and one notification despite mid-turn edits", async () => {
  for (const added of [true, false]) {
    const { db, jobs, invoke } = world();
    if (!added) await db.patch(agentId, { route: { audienceId } });
    await invoke("internal.agentTurns.loadTurn", { turnId });
    await db.patch(agentId, { route: added ? { audienceId } : undefined });
    await invoke("internal.agentTurns.finishTurn", { turnId, status: "done", outputs: [], facts: [], spend: { modelCalls: 0, tokens: 0, pagesRead: 0, ms: 0 } });
    const routes = jobs.filter(job => job.name.endsWith(".routeFinishedTurn"));
    const sends = () => jobs.filter(job => job.name.endsWith(".agentSlack.send")).length;
    assert.equal(routes.length, added ? 1 : 0);
    assert.equal(sends(), added ? 0 : 1);
    for (const job of routes) {
      await invoke(job.name, job.args);
      await invoke(job.name, job.args);
    }
    assert.equal(db.rows("audienceAdditions").length, added ? 1 : 0);
    assert.equal(sends(), 1);
  }
});

test("a lost routing action is retried once when stale and settles once even if the original runs", async () => {
  const { db, jobs, invoke } = world();
  await db.patch(agentId, { route: { audienceId } });
  await invoke("internal.agentTurns.finishTurn", { turnId, status: "done", outputs: [], facts: [], spend: { modelCalls: 0, tokens: 0, pagesRead: 0, ms: 0 } });
  const routing = (await db.get(turnId))?.routing as { status: string };
  assert.equal(routing.status, "pending");
  await db.patch(turnId, { updatedAt: 1 });
  await invoke("internal.agentTurns.sweepStale", {});
  await invoke("internal.agentTurns.sweepStale", {});
  const routes = jobs.filter(job => job.name.endsWith(".routeFinishedTurn"));
  assert.equal(routes.length, 2);
  for (const job of routes.reverse()) await invoke(job.name, job.args);
  assert.equal(db.rows("audienceAdditions").length, 1);
  assert.equal(jobs.filter(job => job.name.endsWith(".agentSlack.send")).length, 1);
});

test("a paused agent's dead turn ends without dispatching the queue", async () => {
  const { db, jobs, invoke } = world();
  await db.patch(agentId, { pause: { reason: "paused_by_user", at: 1, by: ownerUserId } });
  await db.insert("agentTurns", { _id: "agentTurns:next", orgId, agentId, status: "queued", updatedAt: 1 });
  await invoke("internal.agentTurns.sweepStale", {});
  assert.equal((await db.get(turnId))?.status, "failed");
  assert.deepEqual(jobs, []);
});
