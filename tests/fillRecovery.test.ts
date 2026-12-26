import assert from "node:assert/strict";
import test from "node:test";
import { loadConvex, memoryDb } from "./convexHandlers.ts";

const orgId = "organizations:one";
const sessionId = "researchSessions:signup";
let now = Date.now();
let response = 503;
const ceilings: string[] = [];
const env: Record<string, string> = { TREG_TOKEN: "test-transport" };
const modules = loadConvex(["populateActions.ts", "staging.ts", "backgroundJobs.ts", "researchSessions.ts", "addRecords.ts", "companyWebFacts.ts", "dataHealth.ts"], {
  "lib.ts": m => ({ ...m, requireUser: async () => ({ _id: "users:admin", orgId, role: "admin" }), requireCap: async () => ({ orgId }) }),
  "lib/icpsInterface.ts": m => ({ ...m, readIcps: async () => { throw new Error("upgrading"); } }),
  "records.ts": (m) => ({ ...m, callerOf: async () => ({ orgId, userId: "users:admin", role: "admin", access: {} }), clientFor: () => ({
    listRegister: async (_ws: string, object: string) => ({ rows: object === "account"
      ? ["known.test", "mixed.test"].map(domain => ({ values: { domain } }))
      : ["known", "returning"].map(slug => ({ values: { linkedinUrl: "https://www.linkedin.com/in/" + slug } })) }),
    upsertAccounts: async () => ({ upserted: 1, ids: ["a"] }), upsertContacts: async () => response === 298 ? ({ upserted: 0, ids: [], rejected: [{ index: 0, reason: "invalid" }] }) : { upserted: 1, ids: ["c"] },
    contractVersion: async () => "1.5.0", list: async () => ({ total: 500 }), listContacts: async () => ({ total: 3000 }),
  }) }),
  "lib/twins.ts": (m) => ({ ...m, twinFetch: async (_url: string, init: RequestInit) => {
    ceilings.push(new Headers(init.headers).get("X-Treg-Route-Max-Cost") ?? "missing");
    if (response === 295) return Response.json({ data: [
      { first_name: "Known", employee_linkedin: "https://www.linkedin.com/in/known", company_name: "Known", company_url: "known.test" },
      { first_name: "New", employee_linkedin: "https://www.linkedin.com/in/new", company_name: "Mixed", company_url: "mixed.test" },
      { first_name: "Returning", employee_linkedin: "https://www.linkedin.com/in/returning", company_name: "Fresh", company_url: "fresh.test" },
    ] });
    if (response === 296) return Response.json({
      data: [{ first_name: "Sample", company_name: "Example", company_url: "example.test" }],
      meta: { has_more: true, next_cursor: "next" },
    });
    if (response === 297) return Response.json({ data: ["One", "Two"].map(first_name => ({ first_name, company_name: "Example", company_url: "example.test" })) });
    if (response === 298) return Response.json({ data: [{ first_name: "Sample", company_name: "Example", company_url: "example.test" }] });
    if (response === 299) return Response.json({ error: "private@example.test" });
    if (response === 499) return Response.json({}, { status: 429, headers: { "X-Treg-Cost-Micro": "1", "X-Treg-Error": "1" } });
    if (response === 403) return Response.json({ error: "tag_blocked" }, { status: 403, headers: { "X-Treg-Error": "1" } });
    return new Response(response === 200 ? '{"data":[]}' : 'private@example.test', {
      status: response, headers: response === 201 ? { "X-Treg-Cost-Micro": "1" } : {},
    });
  } }),
}, { Date: class extends Date { static now() { return now; } }, process: { env } });

function fixture(blockAtSlot = false) {
  const db = memoryDb({
    organizations: [{ _id: orgId }],
    users: [{ _id: "users:admin", name: "User", isActive: true, orgId, role: "admin" }, { _id: "users:rep", name: "User", isActive: true, orgId, role: "rep" }],
    researchSessions: [{ _id: sessionId, claimedByOrgId: orgId }],
  });
  const queue: { at: number; ref: string; args: Record<string, unknown> }[] = [];
  const schedule = async (at: number, ref: unknown, args: Record<string, unknown>) => { queue.push({ at, ref: String(ref), args }); };
  async function call(ref: unknown, args: unknown): Promise<unknown> {
    const [, file, fn] = String(ref).split(".");
    if (fn === "scope") return { orgId };
    const result = await modules[file + ".ts"][fn].handler(ctx, args);
    if (fn === "spawnChildren" && response === 296) {
      response = 403;
      await step(); // The next page settles before the current page writes its records.
    }
    if (blockAtSlot && fn === "takeSlot") await call("internal.populateActions.pause", { provider: "crustdata", reason: "not_free" });
    return result;
  }
  const ctx = { db: { ...db, system: db }, scheduler: { cancel: db.delete, runAt: schedule, runAfter: (ms: number, ref: unknown, args: Record<string, unknown>) => schedule(now + ms, ref, args) }, runQuery: call, runMutation: call };
  const start = modules["populateActions.ts"].startPopulation as unknown as (ctx: unknown, session: string, org: string, roots: unknown[], label?: unknown, opts?: unknown) => Promise<string>;
  const begin = (options?: object, query = {}) => start(ctx, sessionId, orgId, [{ kind: "people", source: "quickenrich", query }], undefined, options);
  async function step() {
    const next = queue.shift()!;
    now = Math.max(now, next.at);
    await call(next.ref, next.args);
    return next;
  }
  const block = modules["staging.ts"].heldImportBlock as unknown as (ctx: unknown, org: string, key: string) => Promise<unknown>;
  return { db, queue, begin, step, call, ctx, blocked: () => block(ctx, orgId, "market") };
}

test("expiry settles lost signup and rule tasks once, preserving only actual reviews", async t => {
  for (const kind of ["signup", "retry", "rule", "partial", "old signup", "old partial"]) await t.test(kind, async () => {
    const w = fixture();
    const signup = kind.endsWith("signup") || kind === "retry";
    const partial = kind.endsWith("partial");
    const jobId = await w.begin(signup ? {} : { stage: true, icpKey: "market", ruleId: "automationRules:one", actsAs: "users:admin" });
    if (kind === "retry") {
      response = 503;
      for (let i = 0; i < 3; i++) await w.step();
    }
    if (partial) await w.call("internal.staging.addBatch", { jobId, source: "quickenrich",
      accounts: [{ domain: "new.test", name: "New", existing: false }], contacts: [] });
    const task = w.queue.shift()!;
    const old = kind.startsWith("old");
    const prior = { ...await w.db.get(sessionId) };
    if (kind === "rule") {
      const started = now;
      now += 24 * 3_600_000 + 12 * 60_000;
      await w.call("internal.staging.expire", {});
      assert.equal(w.queue.length, 0);
      assert.ok(await w.blocked());
      assert.equal((await w.db.get(jobId))?.status, "processing");
      now = started + 25 * 3_600_000;
    } else now += (old ? 96 : 25) * 3_600_000;
    await w.call("internal.staging.expire", {});
    await w.call("internal.staging.expire", {});
    while (w.queue[0]?.at <= now) await w.step();
    const job = await w.db.get(jobId);
    assert.equal(job?.fillPlan, undefined);
    assert.equal(job?.status, partial ? "completed" : "failed");
    assert.equal(Boolean(await w.blocked()), partial);
    if (kind === "retry") {
      await w.call("internal.staging.expire", {});
      assert.equal(w.queue.length, 0);
    }
    if (kind === "partial") {
      const review = w.db.rows("stagedRuns")[0];
      const approvalId = await w.db.insert("backgroundJobs", { orgId, status: "processing", startedAt: now });
      await w.db.patch(review._id, { state: "approving", approval: { jobId: approvalId }, expiresAt: now - 1 });
      assert.ok(await w.blocked());
      now += 25 * 3_600_000;
      assert.equal(await w.blocked(), null);
      await w.db.delete(approvalId);
      assert.equal(await w.blocked(), null);
      await w.db.patch(review._id, { state: "ready" });
      assert.equal(await w.blocked(), null);
    }
    await w.call(task.ref, task.args);
    assert.equal(w.db.rows("notifications").length, old ? 0 : 1);
    if (old) assert.deepEqual(await w.db.get(sessionId), prior);
  });
});

test("the first email search starts once a workspace's first people are all in the CRM", async () => {
  const cases = [
    { name: "owner", org: { nightlyEmailOwner: "users:admin" }, starts: 1 },
    { name: "switched off", org: {}, starts: 0 },
    { name: "already searched", org: { nightlyEmailOwner: "users:admin", nightlyEmailRun: { startedAt: 1, lookups: 0, found: 0 } }, starts: 0 },
    { name: "held for review", org: { nightlyEmailOwner: "users:admin" }, options: { stage: true, icpKey: "market" }, starts: 0 },
    { name: "nobody found", org: { nightlyEmailOwner: "users:admin" }, people: 0, starts: 0 },
  ];
  for (const { name, org, options, people = 1, starts } of cases) {
    const w = fixture();
    await w.db.patch(orgId, org);
    const jobId = await w.begin(options);
    const { task } = w.queue.shift()!.args;
    const searches = () => w.queue.filter((q) => q.ref === "internal.nightlyEmails.start").map((q) => ({ ...q.args }));
    // The company-name worker is still running; another page is still to come.
    await w.call("internal.populateActions.recordTask", { jobId, task, taskId: "t1", people, children: [task], startNames: true });
    assert.deepEqual(searches(), [], name);
    await w.call("internal.populateActions.recordTask", { jobId, task, taskId: "t2", people: 0, children: [] });
    assert.deepEqual(searches(), Array(starts).fill({ orgId, first: true }), name);
  }
});

test("a rule finding only known people on its successful page does not retry or alert on a partial search", async () => {
  const w = fixture();
  const jobId = await w.begin({ stage: true, icpKey: "market", ruleId: "automationRules:one", actsAs: "users:admin" });
  const job = await w.db.get(jobId);
  await w.db.patch(jobId, { counters: { ...job?.counters as object, people: 10, searches: 1 } });
  response = 503;
  for (let i = 0; i < 3; i++) await w.step();
  assert.equal(job?.status, "completed");
  assert.equal(job?.fillPlan, undefined);
  assert.equal(w.db.rows("notifications").length, 0);
  assert.equal(await w.blocked(), null);
});

test("three waiting rules leave room for a person's fill", async () => {
  const w = fixture();
  for (let i = 0; i < 3; i++) await w.begin({ stage: true, ruleId: "automationRules:" + i }, { i });
  const scope = () => modules["addRecords.ts"].scope.handler(w.ctx, {});
  assert.equal((await scope()).running, 0);
  await w.begin({ stage: true, starter: "users:admin" });
  assert.equal((await scope()).running, 1);
});

test("twenty simultaneous rule fills leave a signup a short wait and defer excess pages without an attempt", async () => {
  const w = fixture();
  const provider = "quickenrich";
  const take = (jobId: string) => w.call("internal.populateActions.takeSlot", { provider, jobId }) as Promise<number>;
  const ids: string[] = [];
  for (let i = 0; i < 20; i++) ids.push(await w.begin({ stage: true, ruleId: "automationRules:" + i }, { i }));
  for (const id of ids) await take(id);
  const signup = await w.begin();
  const delay = await take(signup) - now;
  assert.ok(delay <= 3000, `signup waited ${delay} ms`);
  const page = w.queue.find(t => t.args.jobId === ids.at(-1))!;
  await w.call(page.ref, { ...page.args, attempt: 1 });
  const later = w.queue.at(-1)!;
  assert.equal(later.args.jobId, page.args.jobId);
  assert.equal(later.args.attempt, 1);
  assert.ok(later.at >= now + 60_000 && later.at <= now + 300_000);
  const job = await w.db.get(ids.at(-1)!);
  assert.equal((job?.counters as Record<string, number>).waitingUntil, later.at);
});

test("a rule reaching its deadline keeps partial results without reporting a provider outage or starting over", async () => {
  const w = fixture();
  const jobId = await w.begin({ stage: true, icpKey: "market", ruleId: "automationRules:one", actsAs: "users:admin" });
  await w.call("internal.staging.addBatch", { jobId, source: "quickenrich", accounts: [
    { domain: "new.test", name: "New", existing: false },
  ], contacts: [] });
  now += 86_400_000 - 1;
  await w.db.insert("providerPacing", { provider: "quickenrich", nextSlotAt: now + 10_000, pausedUntil: 0 });
  await w.step();
  assert.equal(w.queue[0].at, now + 1);
  await w.step();
  const job = await w.db.get(jobId);
  assert.equal(job?.fillPlan, undefined);
  assert.equal(w.db.rows("stagedRuns")[0].state, "ready");
  assert.equal(w.db.rows("providerPacing")[0].fillHealth, undefined);
  assert.equal(w.db.rows("notifications").length, 1);
});

test("only a rule prunes existing rows, retains the new person's company and notifies its owner once", async () => {
  for (const rule of [true, false]) {
    const w = fixture();
    response = 295;
    const jobId = await w.begin({ stage: true, ...(rule ? { icpKey: "market", ruleId: "automationRules:one", actsAs: "users:admin" } : {}) });
    await w.step();
    await w.call("internal.populateActions.finishJob", { jobId });
    assert.deepEqual(w.db.rows("stagedRecords").map(r => r.domain ?? r.fullName),
      rule ? ["mixed.test", "fresh.test", "New"] : ["known.test", "mixed.test", "fresh.test", "Known", "New", "Returning"]);
    assert.deepEqual(w.db.rows("notifications").map(n => [n.userId, n.link]), rule ? [["users:admin", "/dashboard/imports/" + jobId]] : []);
    if (rule) {
      assert.equal(w.queue.length, 1);
      assert.equal(w.queue[0].at - now, 7 * 86_400_000);
      await w.step();
      assert.equal(w.db.rows("notifications").length, 2);
    }
  }
});

test("auto-import closes only an all-existing review and counts each new person once", async () => {
  const tray = [];
  for (const existing of [false, true]) {
    const w = fixture();
    const jobId = await w.begin({ stage: true, icpKey: "market", ruleId: "automationRules:one" });
    const batch = {
      jobId, source: "quickenrich", accounts: [{ domain: "sample.test", name: "Sample", existing: true }],
      contacts: [{ fullName: "Sample Buyer", accountDomain: "sample.test", existing }],
    };
    await w.call("internal.staging.addBatch", batch);
    await w.call("internal.staging.addBatch", batch);
    const { task } = w.queue.shift()!.args;
    await w.call("internal.populateActions.recordTask", { jobId, task, people: 1, children: [], startNames: !existing, namesQueued: existing ? 0 : 1 });
    if (!existing) await w.call("internal.populateActions.addNames", { jobId, names: 1 });
    const job = await w.db.get(jobId);
    const progress = JSON.stringify([job?.detail, job?.phases]);
    if (!existing) await w.call("internal.populateActions.recordTask", { jobId, people: 0, children: [], namesDone: true });
    await w.call("internal.populateActions.finishJob", { jobId });
    tray.push([progress, (await w.db.get(jobId))?.detail]);
    const [review] = w.db.rows("stagedRuns");
    assert.equal(review.state, existing ? "discarding" : "ready");
    assert.equal((review.newRows as { contacts: number }).contacts, existing ? 0 : 1);
  }
  assert.deepEqual(tray[0], tray[1]);
});

test("a failed signup search stays failed in a full workspace, then retries only three times and alerts admins once", async () => {
  const w = fixture();
  response = 503;
  ceilings.length = 0;
  const jobId = await w.begin();
  for (let attempt = 0; attempt <= 3; attempt++) {
    for (let i = 0; i < 3; i++) await w.step();
    const job = await w.db.get(jobId);
    assert.equal(job?.status, "failed");
    assert.equal((await w.db.get(sessionId))?.contactsSampled, 0);
    assert.doesNotMatch(JSON.stringify(job), /private@example/);
    await w.call("internal.populateActions.finishJob", { jobId, sessionId });
    if (attempt === 3) break;
    assert.equal(w.queue.length, 1);
    assert.equal(w.queue[0].at - now, [30, 360, 1440][attempt] * 60_000);
    const scheduled = await w.step();
    await w.call(scheduled.ref, scheduled.args);
    assert.equal(w.queue.length, 1);
  }
  assert.equal(w.queue.length, 0);
  assert.deepEqual(w.db.rows("notifications").map(n => [n.userId, n.link]), [["users:admin", "/dashboard/imports/" + jobId]]);
  assert.deepEqual(ceilings, Array(12).fill("0"));
});

test("a newer search cancels a scheduled retry, and an empty successful search ends the outage streak", async () => {
  const w = fixture();
  response = 503;
  const old = await w.begin();
  for (let i = 0; i < 3; i++) await w.step();
  const next = await w.begin();
  response = 200;
  await w.step();
  await w.step();
  assert.equal((await w.db.get(old))?.status, "failed");
  assert.equal((await w.db.get(next))?.status, "completed");
  assert.equal(w.queue.length, 0);
  assert.equal(w.db.rows("notifications").length, 0);
  assert.equal((w.db.rows("providerPacing")[0].fillHealth as { failures: number[] }).failures.length, 0);
  const { page } = await w.call("internal.dataHealth.importsPage", { orgId, at: now, cursor: null }) as { page: unknown[] };
  assert.deepEqual(structuredClone(page), ["failed", { found: false, retried: false }]);
});

test("a free source reporting a charge fails closed and notifies only the starter", async () => {
  const w = fixture();
  response = 201;
  const jobId = await w.begin({ stage: true, starter: "users:rep" });
  await w.step();
  const job = await w.db.get(jobId);
  assert.equal(job?.status, "failed");
  assert.equal(w.queue.length, 0);
  assert.deepEqual(w.db.rows("notifications").map(n => n.userId), ["users:rep"]);
});

test("a charge alerts operators once per free-search pause, including after a manual resume", async t => {
  env.FSGTM_AGENT_SLACK_BOT_TOKEN = "test-transport";
  t.after(() => { delete env.FSGTM_AGENT_SLACK_BOT_TOKEN; });
  const w = fixture();
  response = 201;
  await w.begin();
  await w.step();
  const provider = "quickenrich";
  const alert = "internal.waitlistSlack.freeSearchPaused";
  assert.deepEqual(w.queue.map(item => [item.ref, item.args.provider]), [[alert, provider]]);
  const charge = () => w.call("internal.populateActions.pause", { provider, reason: "not_free" });
  await charge();
  assert.equal(w.queue.length, 1);
  await w.call("internal.populateActions.resumeProvider", { provider });
  await charge();
  assert.deepEqual(w.queue.map(item => item.ref), [alert, alert]);
});

test("a credit cap excludes the job from recovery even with a free root", async () => {
  const w = fixture();
  response = 503;
  const jobId = await w.begin({ capMicro: 100 });
  for (let i = 0; i < 3; i++) await w.step();
  assert.equal((await w.db.get(jobId))?.status, "failed");
  assert.ok(w.queue.every(item => item.ref === "internal.credits.meterRun"));
});

test("a deleted workspace cannot restart a pending search", async () => {
  const w = fixture();
  response = 503;
  await w.begin();
  for (let i = 0; i < 3; i++) await w.step();
  await w.db.patch(orgId, { clerkDeletedAt: now });
  await w.step();
  assert.equal(w.queue.length, 0);
  const running = await w.begin();
  ceilings.length = 0;
  await w.step();
  assert.equal(ceilings.length, 0);
  assert.equal((await w.db.get(running))?.error, undefined);
  assert.equal(w.db.rows("notifications").length, 0);
  assert.equal(w.queue.length, 0);
});

test("an outage queues one safe alert and one recovery even when the first working search is empty", async (t) => {
  env.FSGTM_AGENT_SLACK_BOT_TOKEN = "test-transport";
  t.after(() => { delete env.FSGTM_AGENT_SLACK_BOT_TOKEN; });
  const w = fixture();
  const alerts = [];
  for (const [index, status] of [503, 503, 503, 503, 503, 200, 200, 503, 503, 503].entries()) {
    now += 1_000;
    response = status;
    await w.begin({}, { page: Math.max(1, index) });
    for (let i = 0; i < (status === 200 ? 1 : 3); i++) await w.step();
    for (const item of w.queue.splice(0)) {
      if (item.ref === "internal.waitlistSlack.fillAlert") alerts.push(JSON.parse(JSON.stringify(item.args)));
    }
    if (index === 2) assert.equal(alerts.length, 0);
  }
  assert.deepEqual(alerts, [{ provider: "quickenrich", code: "http_503" }, { provider: "quickenrich" }]);
});

test("a paid root rules out automatic recovery even without a cap", async () => {
  const w = fixture();
  const jobId = await w.call("internal.populateActions.beginFill", {
    orgId, title: "Market", detail: "", roots: [
      { kind: "people", source: "quickenrich", query: {} },
      { kind: "people", source: "paid", provider: "prospeo", page: 1, market: {}, persona: {} },
    ],
  });
  for (const { args } of w.queue.splice(0)) {
    await w.call("internal.populateActions.recordTask", {
      jobId, task: args.task, taskId: args.taskId, people: 0, children: [], error: "http_503",
    });
  }
  await w.call("internal.populateActions.finishJob", { jobId });
  assert.equal((await w.db.get(String(jobId)))?.status, "failed");
  assert.equal(w.db.rows("notifications").length, 1);
  assert.equal(w.queue.length, 0);
});

test("an error envelope with HTTP 200 is a failed search", async () => {
  const w = fixture();
  response = 299;
  const job = await w.begin();
  for (let i = 0; i < 3 && w.queue.length; i++) await w.step();
  assert.equal((await w.db.get(job))?.status, "failed");
  assert.equal(w.queue.length, 1);
  assert.doesNotMatch(JSON.stringify(await w.db.get(job)), /private@example/);
});

test("a day spent rate limited retries the fill", async () => {
  const w = fixture();
  response = 429;
  await w.begin();
  await w.step();
  now += 86_400_001;
  await w.step();
  assert.equal(w.queue[0]?.ref, "internal.populateActions.retryFill");
});

test("a permanent refusal notifies admins immediately if the starter left", async () => {
  const w = fixture();
  response = 403;
  await w.begin({ starter: "users:gone" });
  await w.step();
  assert.deepEqual(w.db.rows("notifications").map(n => n.userId), ["users:admin"]);
  assert.equal(w.queue.length, 0);
});

test("replacing a daily failed search cannot defer its notice forever", async () => {
  const w = fixture();
  response = 503;
  for (let i = 0; i < 3; i++) {
    await w.begin({ ruleId: "automationRules:daily" });
    for (let n = 0; n < 3; n++) await w.step();
    w.queue.splice(0);
    now += 23 * 3_600_000;
    assert.equal(w.db.rows("notifications").length, i ? 1 : 0);
  }
});

test("overlapping runs and a different review mode cannot erase a live plan", async () => {
  const w = fixture();
  response = 503;
  const job = await w.begin();
  const newer = await w.begin();
  assert.ok((await w.db.get(job))?.fillPlan);
  await w.call("api.populateActions.stop", { jobId: newer });
  for (let n = 0; n < 5; n++) await w.step();
  assert.equal(w.queue[0]?.args.jobId, job);
  assert.equal(w.queue[0]?.ref, "internal.populateActions.retryFill");
  assert.equal((await w.db.get(newer))?.fillErrors, undefined);
  const other = fixture();
  const direct = await other.begin();
  for (let i = 0; i < 3; i++) await other.step();
  await other.begin({ stage: true });
  assert.ok((await other.db.get(direct))?.fillPlan);
});

test("stopping while waiting cancels a direct fill", async () => {
  const w = fixture();
  response = 503;
  const jobId = await w.begin();
  for (let i = 0; i < 3; i++) await w.step();
  await w.call("api.populateActions.stop", { jobId });
  await w.step();
  assert.equal(w.queue.length, 0);
});

test("a billed refusal blocks later free calls, even on a rate limit", async () => {
  const w = fixture();
  response = 499;
  ceilings.length = 0;
  const job = await w.begin();
  await w.step();
  assert.equal((await w.db.get(job))?.status, "failed");
  await w.begin();
  await w.step();
  assert.equal(ceilings.length, 1);
  assert.equal(w.queue[0]?.ref, "internal.populateActions.retryFill");
  assert.equal(w.db.rows("notifications").length, 1);
  for (let attempt = 0; attempt < 3; attempt++) {
    await w.step();
    await w.step();
  }
  assert.equal(ceilings.length, 1);
  assert.equal(w.queue.length, 0);
  assert.equal(w.db.rows("notifications").length, 2);
});

test("a late task cannot search or stage records in the next attempt", async () => {
  const w = fixture();
  response = 503;
  const jobId = await w.begin({ stage: true });
  const old = await w.step();
  for (let i = 0; i < 3; i++) await w.step();
  ceilings.length = 0;
  await w.call(old.ref, old.args);
  await w.call("internal.staging.addBatch", { jobId, fillAttempt: 0, source: "quickenrich", accounts: [{ domain: "stale.test", name: "Stale", existing: false }], contacts: [] });
  assert.deepEqual([ceilings.length, w.db.rows("stagedRecords").length], [0, 0]);
});

test("signup counts only accepted writes and a rejected contact is not a failed search", async () => {
  const w = fixture();
  response = 298;
  const id = await w.begin();
  await w.step();
  const job = await w.db.get(id);
  const c = job?.counters as Record<string, number>;
  assert.deepEqual([c.accounts, c.people, c.failed, c.searchFailures ?? 0], [1, 0, 1, 0]);
  assert.equal((await w.db.get(sessionId))?.signupAddedRecords, true);
  assert.equal(w.queue.length, 0);
  response = 297;
  const merged = await w.begin();
  await w.step();
  assert.equal((await w.db.get(merged))?.fillErrors, undefined);
});

test("an early retry waits for a slot and checks permission again before using it", async () => {
  const w = fixture();
  response = 503;
  const id = await w.begin({ starter: "users:admin" });
  for (let i = 0; i < 3; i++) await w.step();
  const early = w.queue.shift()!;
  await w.call(early.ref, early.args);
  assert.equal(w.queue[0].at, early.at);
  const busy = await Promise.all([1, 2, 3].map(() => w.db.insert("backgroundJobs", {
    orgId, kind: "contact_sweep", status: "processing", startedAt: now,
  })));
  await w.step();
  assert.ok(w.queue[0].at > now);
  await w.db.delete(busy[0]);
  await w.db.patch("users:admin", { role: "rep" });
  await w.step();
  assert.equal(w.queue.length, 0);
  assert.equal((await w.db.get(id))?.status, "failed");
  assert.equal(w.db.rows("notifications").length, 1);
});

test("a charged preview blocks every later preview before transport", async () => {
  const w = fixture();
  response = 201;
  ceilings.length = 0;
  const preview = () => w.call("api.addRecords.previewMarket", {
    market: { industries: [], employeeBands: [], countries: ["us"] }, persona: { levels: [], departments: [], titles: [] },
  });
  await assert.rejects(preview());
  await assert.rejects(preview());
  assert.deepEqual(ceilings, ["0"]);
});

test("an ICP upgrade defers the same retry and cannot strand it indefinitely", async () => {
  const w = fixture();
  response = 503;
  const id = await w.begin({ icpKey: "market" });
  for (let i = 0; i < 4; i++) await w.step();
  assert.equal(w.queue[0].at - now, 300_000);
  now += 86_400_000;
  await w.step();
  assert.equal((await w.db.get(id))?.fillPlan, undefined);
  assert.equal(w.queue.length, 0);
  assert.equal(w.db.rows("notifications").length, 1);
});

test("a later refusal preserves a direct page already returned by the source", async () => {
  const w = fixture();
  response = 296;
  const id = await w.begin();
  await w.step();
  const job = await w.db.get(id);
  const c = job!.counters as Record<string, number>;
  assert.equal(c.searchFailures, 1);
  assert.equal(c.searches, 2);
  assert.equal(c.people, 1);
  assert.equal((await w.db.get(sessionId))?.contactsSampled, 1);
  assert.equal(job?.status, "completed");
});

test("a changed price or missing paid provider stops before charging and preserves the reason", async () => {
  for (const [provider, code] of [["icypeas", "price_changed"], ["missing", "unknown_source"]]) {
    const w = fixture();
    ceilings.length = 0;
    const jobId = await w.call("internal.populateActions.beginFill", {
      orgId, stage: true, title: "Market", detail: "", capMicro: 100,
      roots: [{ kind: "people", source: "paid", provider, page: 1, market: {}, persona: {}, confirmedCreditsPerRecord: 0 }],
    });
    await w.step();
    const job = await w.db.get(String(jobId));
    assert.equal(job?.status, "failed");
    assert.equal((job?.fillErrors as Record<string, { code: string }>)[provider]?.code, code);
    assert.equal(ceilings.length, 0);
    assert.equal(job?.fillPlan, undefined);
  }
});

test("a later refusal does not discard a paid page already in flight", async () => {
  const w = fixture();
  const task = { kind: "people", source: "paid", provider: "icypeas", page: 1, market: {}, persona: {} };
  const jobId = await w.call("internal.populateActions.beginFill", {
    orgId, stage: true, title: "Market", detail: "", roots: [task, { ...task, page: 2 }], capMicro: 100,
  });
  await w.call("internal.populateActions.recordTask", { jobId, task, taskId: "t2", error: "refused_403", fatal: true, people: 0, children: [] });
  await w.call("internal.staging.addBatch", { jobId, fillAttempt: 0, source: "icypeas",
    accounts: [{ domain: "example.test", name: "Sample", existing: false }],
    contacts: [{ accountDomain: "example.test", fullName: "Sample", email: "sample@example.test", existing: false }],
  });
  assert.equal(w.db.rows("stagedRecords").filter(row => row.kind === "contact").length, 1);
});

test("a name resolver paused after slot reservation cannot stop a paid fill", async () => {
  const w = fixture(true);
  const jobId = await w.begin({ capMicro: 100, stage: true });
  await w.call("internal.staging.addBatch", { jobId, fillAttempt: 0, source: "icypeas",
    accounts: [{ domain: "known.test", name: "Guess", nameGuessed: true, existing: false }], contacts: [],
  });
  await w.db.insert("companyNames", { domain: "known.test", name: "Resolved", updatedAt: now });
  await w.db.insert("populateNames", { jobId, domain: "known.test", resolved: false });
  await w.db.insert("populateNames", { jobId, domain: "example.test", resolved: false });
  await w.db.patch(jobId, { counters: { cap_micro: 100, pending: 2, namesWorker: 1 } });
  await w.call("internal.populateActions.runNames", { jobId, workerId: "w2" });
  const c = (await w.db.get(jobId))!.counters as Record<string, number>;
  assert.equal(c.namesAbandoned, 1);
  assert.equal(w.db.rows("stagedRecords")[0].name, "Resolved");
  assert.equal(c.stopped, undefined);
  assert.equal(c.failed, undefined);
});

test("a save failure cannot hide a source outage or its retry across two workspaces", async t => {
  env.FSGTM_AGENT_SLACK_BOT_TOKEN = "test-transport";
  t.after(() => { delete env.FSGTM_AGENT_SLACK_BOT_TOKEN; });
  const w = fixture();
  const second = await w.db.insert("organizations", {});
  const task = { kind: "people", source: "quickenrich", query: {} };
  for (const org of [orgId, second]) {
    const jobId = await w.call("internal.populateActions.beginFill", { orgId: org, title: "Search", detail: "", roots: [task, task] });
    for (const error of ["http_503", "processing"]) {
      await w.call("internal.populateActions.recordTask", { jobId, task, taskId: error, people: 0, children: [], error });
    }
    await w.call("internal.populateActions.finishJob", { jobId });
  }
  assert.equal(w.queue.filter(entry => entry.ref === "internal.populateActions.retryFill").length, 2);
  const alerts = w.queue.filter(entry => entry.ref === "internal.waitlistSlack.fillAlert");
  assert.deepEqual(alerts.map(a => a.args.code), ["http_503"]);
});

test("a new starter gets a separate notification even if the previous starter already got one", async () => {
  const w = fixture();
  response = 503;
  for (const starter of ["users:admin", "users:admin", "users:rep"]) {
    await w.begin({ starter });
    for (let i = 0; i < 3; i++) await w.step();
    w.queue.splice(0);
    now += 23 * 3_600_000;
  }
  assert.deepEqual(w.db.rows("notifications").map(row => row.userId), ["users:admin"]);
  response = 403;
  await w.begin({ starter: "users:rep" });
  await w.step();
  assert.deepEqual(w.db.rows("notifications").map(row => row.userId), ["users:admin", "users:rep"]);
});

test("resuming a resolver wakes its name worker and old refusal text stays private", async () => {
  const w = fixture();
  const provider = "crustdata";
  await w.call("internal.populateActions.pause", { provider, reason: "private@example.test" });
  assert.doesNotMatch(JSON.stringify(w.db.rows("providerPacing")), /private@example/);
  const id = await w.db.insert("_scheduled_functions", {
    name: "populateActions:runNames", state: { kind: "pending" }, scheduledTime: now + 60_000,
    args: [{ jobId: "backgroundJobs:one", workerId: "w1" }],
  });
  await w.call("internal.populateActions.resumeProvider", { provider });
  assert.equal(await w.db.get(id), null);
  assert.deepEqual(w.queue.map(row => [row.ref, row.args.workerId, row.at]), [["internal.populateActions.runNames", "w1", now]]);
});

test("daily decisions release the next import before saving 90 days of review history for the workspace and ICP", async t => {
  for (const decision of ["discard", "approve", "expire"]) await t.test(decision, async () => {
    const w = fixture();
    const domain = "buyer.test";
    const person = { accountDomain: domain, existing: false, fullName: "Lee", linkedinUrl: "https://www.linkedin.com/in/Lee/", email: "Lee@buyer.test" };
    const second = { accountDomain: domain, existing: false, fullName: "Pat Kim", title: "Engineer" };
    const stage = async (jobId: string, org = orgId, icpKey = "market", daily = true) => {
      const id = await w.db.insert("stagedRuns", { jobId, orgId: org, icpKey, state: "collecting", expiresAt: now + 86400000,
        ...(daily && { newRows: { accounts: 0, contacts: 0 } }) });
      const returning = decision === "approve" ? { ...person, email: "lee@buyer.test", linkedinUrl: undefined }
        : { ...person, email: undefined, linkedinUrl: "https://linkedin.com/in/lee" };
      const batch = { jobId, source: "quickenrich", accounts: [{ name: "Buyer", domain, existing: false }],
        contacts: jobId === "namesake" ? [{ ...second, fullName: person.fullName }] : jobId === "first" ? [person, second] : [returning, { ...second, fullName: "Pat  Kim" }] };
      await w.call("internal.staging.addBatch", batch);
      await w.call("internal.staging.addBatch", batch);
      await w.db.patch(id, { state: "ready" });
      return w.db.rows("stagedRecords").filter(r => r.jobId === jobId).length;
    };
    assert.equal(await stage("first"), 3);
    if (decision === "expire") {
      now += 2 * 86400000;
      await w.call("internal.staging.expire", {});
    } else {
      const decide = () => decision === "discard" ? w.call("api.staging.discard", { jobId: "first" })
        : w.call("api.staging.approve", { jobId: "first", selection: { keywords: { title: { include: ["Engineer"] } } } });
      await decide();
      if (decision === "approve") {
        // Nobody was added, so nobody may stay out of the next import.
        await w.call("internal.staging.settleApproval", { jobId: "first", approvalJobId: (w.db.rows("stagedRuns")[0].approval as { jobId: string }).jobId, added: 0, error: "Failed" });
        assert.ok(!w.queue.some(task => task.ref === "internal.staging.rememberPage"));
        w.queue.length = 0;
        await decide();
        // The second try ends after the review's deadline.
        await w.db.patch(w.db.rows("stagedRuns")[0]._id, { expiresAt: now - 1 });
      }
      await assert.rejects(decide());
    }
    const saves: typeof w.queue = [];
    const due = () => w.queue.sort((a, b) => a.at - b.at)[0]?.at <= now;
    while (due()) {
      if (w.queue[0].ref === "internal.staging.rememberPage") saves.push(w.queue.shift()!);
      else await w.step();
    }
    assert.equal(saves.length, decision === "expire" ? 0 : 1);
    assert.equal(w.db.rows("stagedRuns")[0].state, decision === "approve" ? "approved" : "discarded");
    assert.equal(await w.blocked(), null);
    for (const save of saves) await w.call(save.ref, save.args);
    w.queue.sort((a, b) => a.at - b.at);
    while (w.queue[0]?.at <= now) await w.step();
    if (decision === "discard") assert.equal(w.db.rows("stagedRecords").length, 0);
    now += 86400000;
    assert.equal(await stage("next"), decision === "expire" ? 3 : 0);
    if (decision === "expire") return;
    assert.equal(w.db.rows("stagedRuns")[1].passedOver, 2);
    assert.equal(await stage("namesake"), 2);
    assert.equal(await stage("other", orgId, "another"), 3);
    assert.equal(await stage("elsewhere", "organizations:other"), 3);
    assert.equal(await stage("manual", orgId, "market", false), 3);
    now += 89 * 86400000;
    assert.equal(await stage("later"), 3);
    if (decision === "discard") {
      await w.call("api.staging.discard", { jobId: "later" });
      const deadline = now + 86400000;
      while (w.queue[0]?.at <= deadline) {
        if (w.queue[0].ref === "internal.staging.rememberPage") w.queue.shift();
        else await w.step();
      }
      assert.equal(w.db.rows("stagedRecords").some(row => row.jobId === "later"), false);
    }
  });
});

test("a later review cannot remember an erased person under a shorter name or anyone else at that domain", async () => {
  const w = fixture();
  await w.call("internal.companyWebFacts.erasePerson", { domain: "example.com", fullName: "Ada Lovelace", reason: "Deletion request" });
  now += 86400000;
  const jobId = "later";
  const id = await w.db.insert("stagedRuns", { orgId, icpKey: "market", jobId, state: "collecting",
    createdAt: now, expiresAt: now + 86400000, newRows: { accounts: 0, contacts: 0 } });
  const accounts = ["example.com", "other.com"].map(domain => ({ domain, name: domain, existing: false }));
  await w.call("internal.staging.addBatch", { jobId, source: "quickenrich", accounts, contacts: [
    { accountDomain: "example.com", existing: false, fullName: "Ada", email: "ada@example.com" },
    { accountDomain: "example.com", existing: false, fullName: "Grace" },
    { accountDomain: "other.com", existing: false, fullName: "Pat" },
  ] });
  await w.db.patch(id, { state: "ready" });
  await w.call("api.staging.discard", { jobId });
  while (w.queue.length) await w.step();
  assert.deepEqual(w.db.rows("reviewedPeople").map(r => r.domain), ["other.com"]);
  assert.equal(w.db.rows("stagedRecords").length, 0);
});
