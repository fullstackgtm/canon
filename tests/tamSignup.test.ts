import assert from "node:assert/strict";
import test from "node:test";
import { loadConvex, memoryDb } from "./convexHandlers.ts";
import { creditMonth, MICRO } from "../convex/lib/creditPacks.ts";

const user = { _id: "user", orgId: "org", role: "admin" };
const spec = { market: { industries: ["software development"], countries: [], employeeBands: [] }, persona: { titles: ["Django developer"], levels: [], departments: [] }, exclude: { industries: [], countries: [], titles: [] } };
const modules = loadConvex(["researchSessions.ts", "tamInvestigations.ts", "marketSources.ts", "credits.ts", "tamInvestigationWorker.ts", "staging.ts"], {
  "lib.ts": (real) => ({ ...real, requireUser: async () => user, requireCap: async () => user, getCurrentUser: async () => user, agentClientOf: async () => null }),
  "permissions.ts": (real) => ({ ...real, accessFor: async () => ({ role: "admin", rules: {} }) }),
  "lib/access.ts": (real) => ({ ...real, refuseNarrowed: () => undefined }),
  "lib/treg.ts": (real) => ({ ...real, paidCallsAllowed: () => false }),
  "records.ts": (real) => ({ ...real, clientFor: () => ({ list: async () => ({ rows: [{ name: "Django shop", domain: "shop.example" }] }) }) }),
  "moduleDefaults.ts": (real) => ({ ...real, applyStartingPlan: async () => undefined }),
  "lib/clerkPost.ts": (real) => ({ ...real, clerkPost: async (path: string, body: object) => { assert.deepEqual([path, plain(body)], ["/organizations", { name: "vendor.example", created_by: "user_ryan", public_metadata: { researchSession: "first" } }]); return { id: "org_made" }; } }),
});

function fixture(existing = false, noIcp = false) {
  const now = Date.now();
  const db = memoryDb({
    organizations: [{ _id: "org", createdAt: existing ? 0 : now, startingPlan: {}, creditUnit: "credits", creditBalanceMicro: 1000 * MICRO }],
    researchSessions: ["first", "second"].map((id) => ({ _id: id, token: id, status: "ready", domain: "vendor.example", createdAt: now - 1000, invitedEmail: "ryan@vendor.example", events: [] })),
    icps: noIcp ? [] : [{ _id: "icp", orgId: "org", name: "Django developers", active: true, source: "research", sourceDomain: "vendor.example", spec }],
  });
  const scheduled: { ref: string; args: Record<string, string> }[] = [];
  const ctx = { db, auth: { getUserIdentity: async () => ({ email: "ryan@vendor.example", emailVerified: true }) }, scheduler: { runAfter: async (_delay: number, ref: unknown, args: Record<string, string>) => { scheduled.push({ ref: String(ref), args }); } } };
  return { modules, db, scheduled, ctx };
}
const plain = (v: unknown) => JSON.parse(JSON.stringify(v));

test("claim schedules exactly one signup investigation after import, including second claims and completion retries", async () => {
  const { modules: m, ctx, db, scheduled } = fixture();
  await m["researchSessions.ts"].claim.handler(ctx, { token: "first" });
  await m["researchSessions.ts"].claim.handler(ctx, { token: "first" });
  await m["researchSessions.ts"].claim.handler(ctx, { token: "second" });
  assert.deepEqual(plain((await db.get("org"))!.signupInvestigation), { state: "pending", sessionId: "first" });
  assert.equal(db.rows("tamInvestigations").length, 0);
  await m["tamInvestigations.ts"].afterImport.handler(ctx, { sessionId: "first" });
  assert.equal(db.rows("tamInvestigations").length, 0);
  for (const sessionId of ["first", "first", "second"]) {
    await m["researchSessions.ts"].patchImport.handler(ctx, { sessionId, importStatus: "done", importedAccounts: 2 });
    await m["tamInvestigations.ts"].afterImport.handler(ctx, { sessionId });
  }
  assert.equal(scheduled.filter((s) => s.ref === "internal.tamInvestigations.afterImport").length, 2);
  assert.equal(scheduled.filter((s) => s.ref === "internal.tamInvestigationWorker.signupSearch").length, 1);
  const runs = db.rows("tamInvestigations");
  assert.equal(runs.length, 1);
  assert.deepEqual([runs[0].trigger, runs[0].status, runs[0].capCredits, runs[0].freeOnly], ["signup", "planning", 500, true]);
  assert.deepEqual(plain((await db.get("org"))!.signupInvestigation), { state: "started", sessionId: "first", investigationId: runs[0]._id });
});

test("only the workspace the invitation created gets signup setup, whichever way the person reaches it", async () => {
  const fresh = async () => {
    const f = fixture();
    await f.db.patch("org", { clerkOrgId: "org_made" });
    const fn = f.modules["researchSessions.ts"];
    const create = (identity: object | null = { subject: "user_ryan", email: "ryan@vendor.example", emailVerified: true }) => {
      const ctx = { ...f.ctx, auth: { getUserIdentity: async () => identity } };
      const run = (ref: unknown, args: object) => fn[String(ref).split(".").at(-1)!].handler(ctx, args);
      return fn.createWorkspace.handler({ ...ctx, runQuery: run, runMutation: run }, { token: "first" });
    };
    return { ...f, create, claim: (args: object) => fn.claim.handler(f.ctx, { token: "first", ...args }) };
  };
  // The claim failed after the workspace was made, and the person came back and picked it from their workspaces.
  const made = await fresh();
  assert.equal(await made.create(), "org_made");
  await made.claim({ existingWorkspace: true });
  assert.equal((await made.claim({ existingWorkspace: true })).alreadyClaimed, true);
  assert.deepEqual(plain((await made.db.get("org"))!.signupInvestigation), { state: "pending", sessionId: "first" });
  assert.equal((await made.db.get("org"))!.domain, "vendor.example");
  assert.equal(made.scheduled.filter((s) => s.ref === "internal.recordActions.importSession").length, 1);

  // A workspace made after the research by other means: an old tab can't say so and is refused, and choosing it changes no settings.
  const other = await fresh();
  const before = plain(await other.db.get("org"));
  await assert.rejects(other.claim({}), /out of date/);
  assert.equal((await other.db.get("first"))!.claimedByOrgId, undefined);
  await other.claim({ existingWorkspace: true });
  assert.deepEqual(plain(await other.db.get("org")), before);
  assert.equal(other.scheduled.filter((s) => s.ref === "internal.recordActions.importSession").length, 1);

  // Nobody but the invited person can have one created.
  const guarded = await fresh();
  for (const identity of [null, { email: "other@vendor.example", emailVerified: true }, { email: "ryan@vendor.example", emailVerified: false }])
    await assert.rejects(guarded.create(identity), /verified email/);
  assert.equal((await guarded.db.get("first"))!.createdWorkspaces, undefined);
});

test("existing workspaces are excluded and a missing ICP records one event without a run", async () => {
  for (const existing of [true, false]) {
    const { modules: m, ctx, db } = fixture(existing, true);
    await m["researchSessions.ts"].claim.handler(ctx, { token: "first" });
    await m["researchSessions.ts"].patchImport.handler(ctx, { sessionId: "first", importStatus: "done" });
    await m["tamInvestigations.ts"].afterImport.handler(ctx, { sessionId: "first" });
    await m["tamInvestigations.ts"].afterImport.handler(ctx, { sessionId: "first" });
    assert.equal(db.rows("tamInvestigations").length, 0);
    const events = (await db.get("first"))!.events as { text: string }[];
    assert.equal(events.length, existing ? 0 : 1);
    if (!existing) assert.equal(events[0].text, "Market mapping was not started because this workspace has no ICP.");
  }
});

test("free-only holds refuse bought credits and signup pauses until explicit continuation", async () => {
  const { modules: m, ctx, db } = fixture();
  await db.patch("org", { freeCreditsMonth: creditMonth(Date.now()), freeCreditsUsedMicro: 1000 * MICRO });
  const hold = { orgId: "org", ref: "free-only", amountMicro: MICRO, note: "signup", freeOnly: true };
  assert.deepEqual(plain(await m["credits.ts"].hold.handler(ctx, hold)), { ok: false, reason: "balance" });
  assert.equal(db.rows("creditLedger").length, 0);
  await m["researchSessions.ts"].claim.handler(ctx, { token: "first" });
  await m["researchSessions.ts"].patchImport.handler(ctx, { sessionId: "first", importStatus: "done" });
  const id = await m["tamInvestigations.ts"].afterImport.handler(ctx, { sessionId: "first" });
  await m["tamInvestigations.ts"].planned.handler(ctx, { investigationId: id, sources: [{ kind: "people_phrase", ref: "Django developer", label: "Developers", estimatedCompanies: 100 }], note: "No directories found." });
  assert.equal((await db.get(id))!.status, "paused_at_cap");
  const block = m["staging.ts"].heldImportBlock as unknown as (ctx: unknown, org: string, key: string) => Promise<unknown>;
  // Even a full page of paused investigations leaves the daily search free to run.
  for (let i = 0; i < 4; i++) {
    const jobId = await db.insert("backgroundJobs", { orgId: "org", status: "pending" });
    await db.insert("stagedRuns", { orgId: "org", jobId, icpKey: "icp", state: "collecting" });
  }
  await m["staging.ts"].expire.handler(ctx, {});
  assert.equal(await block(ctx, "org", "icp"), null);
  assert.equal((await db.get("org"))!.creditBalanceMicro, 1000 * MICRO);
  await m["tamInvestigations.ts"].start.handler(ctx, { investigationId: id });
  assert.deepEqual([(await db.get(id))!.status, (await db.get(id))!.freeOnly, (await db.get("org"))!.creditBalanceMicro], ["running", false, 900 * MICRO]);
  await m["tamInvestigations.ts"].stop.handler(ctx, { investigationId: id });
  assert.equal(await block(ctx, "org", "icp"), null);
  assert.equal(await block(ctx, "org", "another"), null);
});

test("signup starts without a click, reserves remaining free balance and never exceeds its cap", async () => {
  const { modules: m, ctx, db } = fixture();
  await db.patch("org", { freeCreditsMonth: creditMonth(Date.now()), freeCreditsUsedMicro: 999 * MICRO });
  await m["researchSessions.ts"].claim.handler(ctx, { token: "first" });
  await m["researchSessions.ts"].patchImport.handler(ctx, { sessionId: "first", importStatus: "done" });
  const id = await m["tamInvestigations.ts"].afterImport.handler(ctx, { sessionId: "first" });
  const sources = [{ kind: "people_phrase", ref: "Django developer", label: "Developers", estimatedCompanies: 1000 }];
  await m["tamInvestigations.ts"].planned.handler(ctx, { investigationId: id, sources, note: "No directories found." });
  await m["tamInvestigations.ts"].planned.handler(ctx, { investigationId: id, sources, note: "Retry" });
  assert.equal((await db.get(id))!.status, "running");
  assert.equal(db.rows("creditLedger").length, 1);
  assert.deepEqual([db.rows("creditLedger")[0].amountMicro, db.rows("creditLedger")[0].freeMicro], [-MICRO, MICRO]);
  const candidateId = await db.insert("tamCandidates", { investigationId: id, orgId: "org", name: "Django shop", state: "found", keys: {}, sources: [] });
  const resolving = { ...ctx, runMutation: async () => null };
  await m["tamInvestigations.ts"].resolved.handler(resolving, { investigationId: id, candidateId, step: 0, domain: "shop.example" });
  const other = await db.insert("tamCandidates", { investigationId: id, orgId: "org", name: "Other shop", state: "found", keys: {}, sources: [] });
  await assert.rejects(m["tamInvestigations.ts"].resolved.handler(resolving, { investigationId: id, candidateId: other, step: 1, domain: "other.example" }), /No credit was set aside/);
  assert.equal(await m["tamInvestigations.ts"].fund.handler(ctx, { investigationId: id, step: 1 }), false);
  assert.deepEqual([(await db.get(id))!.status, (await db.get(id))!.spentCredits, (await db.get("org"))!.creditBalanceMicro], ["paused_at_cap", 1, 1000 * MICRO]);
  const [review] = db.rows("stagedRuns");
  const before = Date.now();
  await db.patch(review.jobId as string, { startedAt: before - 16 * 86_400_000 });
  await db.patch(review._id, { expiresAt: before - 2 * 86_400_000 });
  await m["tamInvestigations.ts"].start.handler(ctx, { investigationId: id });
  const block = m["staging.ts"].heldImportBlock as unknown as (ctx: unknown, org: string, key: string) => Promise<unknown>;
  assert.ok(await block(ctx, "org", "icp"));
  await m["tamInvestigations.ts"].stop.handler(ctx, { investigationId: id });
  assert.ok(await block(ctx, "org", "icp"));
  assert.ok(Number((await db.get(review._id))?.expiresAt) >= before + 14 * 86_400_000);
});

test("refused and empty directory searches schedule planning once, pinned to the signup run", async () => {
  for (const refused of [true, false]) {
    const { modules: m, ctx, db, scheduled } = fixture();
    await m["researchSessions.ts"].claim.handler(ctx, { token: "first" });
    await m["researchSessions.ts"].patchImport.handler(ctx, { sessionId: "first", importStatus: "done" });
    const id = await m["tamInvestigations.ts"].afterImport.handler(ctx, { sessionId: "first" });
    const args = { orgId: "org", startedBy: "user", investigationId: id, seeds: [], ...(refused ? { reason: "Paid calls off" } : {}) };
    const runId = await m["marketSources.ts"].begin.handler(ctx, args);
    assert.equal(await m["marketSources.ts"].begin.handler(ctx, args), runId);
    if (!refused) {
      await m["marketSources.ts"].finish.handler(ctx, { runId, status: "done" });
      await m["marketSources.ts"].finish.handler(ctx, { runId, status: "done" });
    }
    assert.equal((await db.get(id))!.searchId, runId);
    assert.equal(db.rows("marketSourceSearches").length, 1);
    assert.equal(scheduled.filter((s) => s.ref === "internal.tamInvestigationWorker.makePlan").length, 1);
  }
});

test("with paid calls off no company can be checked, so the signup map ends by itself and leaves nothing waiting", async () => {
  const { modules: m, ctx, db } = fixture();
  await m["researchSessions.ts"].claim.handler(ctx, { token: "first" });
  await m["researchSessions.ts"].patchImport.handler(ctx, { sessionId: "first", importStatus: "done" });
  const id = await m["tamInvestigations.ts"].afterImport.handler(ctx, { sessionId: "first" });
  const actions = {
    ...ctx,
    runQuery: async (_ref: unknown, args: unknown) => m["tamInvestigations.ts"].load.handler(ctx, args),
    runMutation: async (ref: unknown, args: unknown) => {
      if (String(ref) === "internal.marketSources.begin") return m["marketSources.ts"].begin.handler(ctx, args);
      if (String(ref) === "internal.tamInvestigations.planned") return m["tamInvestigations.ts"].planned.handler(ctx, args);
      throw new Error(`Unexpected call ${String(ref)}`);
    },
  };
  await m["tamInvestigationWorker.ts"].signupSearch.handler(actions, { investigationId: id });
  await m["tamInvestigationWorker.ts"].makePlan.handler(actions, { investigationId: id });
  assert.equal(db.rows("marketSourceSearches")[0].status, "refused");
  assert.deepEqual(plain(db.rows("marketSourceSearches")[0].seeds), [{ name: "Django shop", domain: "shop.example" }]);
  const run = (await db.get(id))!;
  assert.deepEqual([run.status, plain(run.plan), (await db.get(run.jobId as string))!.status, db.rows("creditLedger").length], ["done", { sources: [] }, "completed", 0]);
});

test("a map open for one ICP is never handed to someone mapping another, until it is dropped", async () => {
  const { modules: m, ctx, db } = fixture();
  await db.insert("icps", { _id: "other", orgId: "org", name: "Agencies", active: true, source: "manual", spec });
  const fn = m["tamInvestigations.ts"], plan = (icpId: string) => fn.plan.handler(ctx, { icpId });
  const id = await plan("icp");
  await fn.planned.handler(ctx, { investigationId: id, sources: [{ kind: "people_phrase", ref: "Django developer", label: "Developers", estimatedCompanies: 100 }], note: "Planned" });
  assert.equal(await plan("icp"), id);
  await assert.rejects(plan("other"), /Django developers/);
  await fn.stop.handler(ctx, { investigationId: id });
  assert.deepEqual([(await db.get(id))!.status, (await db.get((await db.get(id))!.jobId as string))!.status], ["done", "completed"]);
  assert.equal((await db.get(await plan("other") as string))!.icpId, "other");
});

test("a signup estimate above 500 reserves only the automatic cap and Stop returns it", async () => {
  const { modules: m, ctx, db } = fixture();
  await m["researchSessions.ts"].claim.handler(ctx, { token: "first" });
  await m["researchSessions.ts"].patchImport.handler(ctx, { sessionId: "first", importStatus: "done" });
  const id = await m["tamInvestigations.ts"].afterImport.handler(ctx, { sessionId: "first" });
  await m["tamInvestigations.ts"].planned.handler(ctx, { investigationId: id, sources: [{ kind: "people_phrase", ref: "Django developer", label: "Developers", estimatedCompanies: 1000 }], note: "Large estimate" });
  assert.deepEqual([db.rows("creditLedger")[0].amountMicro, db.rows("creditLedger")[0].freeMicro], [-500 * MICRO, 500 * MICRO]);
  await m["tamInvestigations.ts"].stop.handler(ctx, { investigationId: id });
  assert.deepEqual([(await db.get(id))!.status, (await db.get("org"))!.freeCreditsUsedMicro, (await db.get("org"))!.creditBalanceMicro], ["done", 0, 1000 * MICRO]);
});

test("only a billing admin can authorize nightly email searches at signup", async () => {
  try {
    for (const role of ["admin", "manager"]) {
      user.role = role;
      const { db, ctx } = fixture();
      await db.patch("org", { nightlyEmailSignup: true });
      await modules["researchSessions.ts"].claim.handler(ctx, { token: "first" });
      assert.equal((await db.get("org"))?.nightlyEmailOwner, role === "admin" ? user._id : undefined);
    }
  } finally { user.role = "admin"; }
});
