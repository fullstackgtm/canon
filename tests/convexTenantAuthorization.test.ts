import assert from "node:assert/strict";
import test from "node:test";
import { loadConvex, memoryDb } from "./convexHandlers.ts";

const convexRefusal = { name: "ConvexError" };

const modules = loadConvex([
  "accountHierarchy.ts", "agentGrants.ts", "callIntelligence.ts", "callSuggestions.ts", "cliArtifacts.ts", "cliPatchPlans.ts", "competitive.ts",
  "conversations.ts", "customerHealth.ts", "dealCommittee.ts", "dealGaps.ts", "dealPlays.ts", "deals.ts", "gtm.ts", "healthSnapshots.ts", "hygiene.ts",
  "leadScoring.ts", "linkedinNetworkMap.ts", "marketSources.ts", "objects.ts", "opportunities.ts", "outbound.ts", "records.ts", "researchAgents.ts",
  "notifications.ts", "patchPlanActions.ts", "patchPlans.ts", "tam.ts", "tamSuggestions.ts", "users.ts",
], {
  "records.ts": (real) => ({
    ...real,
    callerClient: () => ({
      get: async (org: string, id: string) => org === "org" && id === "acc_visible" ? { account: { id: "acc_visible", domain: "visible.example" }, contacts: [], history: [] } : null,
      listRegister: async (org: string, object: string, { filter }: { filter: [{ value: string[] }] }) => ({
        rows: org === "org" && object === "account" && filter[0].value.includes("acc_visible") ? [{ id: "acc_visible" }] : [],
      }),
    }),
  }),
}, { process: { ...process, env: { ...process.env, CANON_AUTH: "clerk", CANON_SERVICE_JWT_ISSUER: "https://service.example" } } });

function fixture(role = "admin", rows: Parameters<typeof memoryDb>[0] = {}, agent = false) {
  const user = { _id: "member", orgId: "org", clerkUserId: "session-member", isActive: true, role };
  const db = memoryDb({ ...rows, users: [user, ...(rows.users ?? [])] });
  const auth = { getUserIdentity: async () => ({ subject: user.clerkUserId, issuer: agent ? "https://service.example" : "https://clerk.example" }) };
  const scheduled: unknown[] = [];
  const ctx = {
    db,
    auth,
    scheduler: { runAfter: async (_delay: number, ref: unknown) => scheduled.push(ref) },
    runMutation: async (ref: unknown, args: unknown) => {
      if (String(ref).startsWith("internal.patchPlans.")) return call(String(ref).slice("internal.".length), args);
      assert.equal(String(ref), "internal.objects.createManyAdmitted");
      return call("objects.createManyAdmitted", args);
    },
    runQuery: async (ref: unknown, args: unknown) => {
      const [, module, name] = String(ref).split(".");
      assert.ok(["users.currentUser", "records.callerContext", "callSuggestions.pendingOf", "deals.forCompanyAdmitted", "dealCommittee.companyRoles",
        "patchPlans.list", "patchPlans.get", "patchPlans.getApplyContextInternal"].includes(`${module}.${name}`));
      return call(`${module}.${name}`, args);
    },
  };
  const call = (name: string, args: unknown = {}): Promise<any> => {
    const [module, fn] = name.split(".");
    return modules[`${module}.ts`][fn].handler(ctx, args);
  };
  return { ctx, db, call, scheduled };
}

const forecast = "@canon/forecast";
const legacyId = { patchPlanId: "legacy" };
function forecastPlans() {
  const plan = { orgId: "org", verb: "set", operation: "module.call", status: "approved", approvedBy: "member", approvedOperationIds: ["1"], totalOperationCount: 1 };
  const proposal = { kind: "call", module: forecast, call: "saveCall", epoch: 1 };
  return {
    patchPlans: [
      { ...plan, _id: "foreign", orgId: "elsewhere", args: proposal },
      { ...plan, _id: "other", args: { ...proposal, module: "@other/forecast", intents: ["other module"] } },
      { ...plan, _id: "manual", args: { ...proposal, call: "draftCall", intents: [{ data: { call: 4200 } }] } },
      { ...plan, _id: "legacy", args: { ...proposal, intents: [{ data: { system: { won: 61065 } } }] }, reason: "private note", error: "private error", valueOverrides: { "1": "private value" } },
    ],
    patchOperations: [{ _id: "write", ...legacyId, packageOpId: "1", afterValue: { system: { won: 61066 } }, status: "pending" }],
    approvalRequests: [{ _id: "request", ...legacyId, reason: "private decision", status: "approved" }],
    operationAuditLog: [{ _id: "audit", ...legacyId, details: { summary: "private summary" } }],
    modulePackages: [{ _id: "pkg", orgId: "org", moduleId: forecast, status: "installed", epoch: 1, manifestHash: "old", manifest: JSON.stringify({ calls: { saveCall: { agent: "propose" } } }) }],
    recipeEnablements: [{ _id: "on", orgId: "org", point: "module", recipeId: forecast, contributionKey: "nav", enabled: true }],
  };
}

test("legacy Forecast content and decisions require a human admin across the plan readers and executors", async () => {
  const reads = { list: {}, history: { paginationOpts: { cursor: null, numItems: 1 } }, get: legacyId, canReadHistory: {} };
  const actions = { approve: { decision: "approved" }, revokeApproval: {}, recoverStaleApplyClaim: { reason: "Check a stale claim" }, getApplyContextInternal: {}, claimHostedApply: {}, apply: {} };
  // A new plan entry point must join this check or be an internal result writer.
  assert.deepEqual(Object.keys(modules["patchPlans.ts"]).sort(), [...Object.keys(reads), ...Object.keys(actions), "recordApplyFailure", "recordOperationResults", "recordPatchPlanRun"].sort());
  for (const [role, agent] of [["manager", false], ["rep", true], ["admin", true]] as const) {
    const { call, db } = fixture(role, forecastPlans(), agent);
    const before = db.checkpoint();
    for (const [method, args] of Object.entries(reads)) {
      const result = await call(`patchPlans.${method}`, args);
      assert.doesNotMatch(JSON.stringify(result), /6106[56]|private (note|error|value|decision|summary)/, method);
      if (method === "history") {
        assert.deepEqual([result.page.length, result.page[0]._id, result.page[0].status, result.isDone], [1, "legacy", "approved", false]);
        const next = await call("patchPlans.history", { paginationOpts: { cursor: result.continueCursor, numItems: 1 } });
        assert.equal(next.page[0].args.intents[0].data.call, 4200);
      }
    }
    const find = (args: object) => call("gtm.find", { resource: "patch_plan", args });
    assert.equal(await find(legacyId), null);
    const context = await find({ view: "context" });
    assert.equal(context.readiness.signals.patchPlanCount, 3);
    assert.doesNotMatch(JSON.stringify([context, await find({ view: "records" })]), /6106[56]|private note/);
    assert.equal((await find({ patchPlanId: "other" })).plan.args.intents[0], "other module");
    for (const [method, args] of Object.entries(actions)) await assert.rejects(call(`patchPlans.${method}`, { ...legacyId, ...args }), convexRefusal);
    await assert.rejects(call("patchPlanActions.apply", legacyId), convexRefusal);
    assert.deepEqual(db.checkpoint(), before);
  }
});

test("human admins can inspect legacy operations and retire approvals after a Forecast upgrade", async () => {
  const { call, db } = fixture("admin", forecastPlans());
  const detail = () => call("patchPlans.get", legacyId);
  assert.equal(await call("patchPlans.get", { patchPlanId: "foreign" }), null);
  const first = await detail();
  assert.deepEqual([first.plan.args.intents[0].data.system.won, first.operations[0].afterValue.system.won, first.execution.canApplyHosted], [61065, 61066, true]);
  await db.patch("pkg", { epoch: 2 });
  assert.equal((await detail()).execution.canApplyHosted, false);
  await assert.rejects(call("patchPlanActions.apply", legacyId), convexRefusal);
  assert.equal((await db.get("legacy"))?.status, "approved");
  await call("patchPlans.revokeApproval", legacyId);
  await assert.rejects(call("patchPlans.approve", { ...legacyId, decision: "approved" }), convexRefusal);
  await call("patchPlans.approve", { ...legacyId, decision: "rejected" });
  assert.equal((await detail()).plan.status, "rejected");
  await db.patch("member", { isActive: false });
  assert.equal(await detail(), null);
});

test("losing admin access between claim and apply releases only that claim and leaves the submission pending", async () => {
  const { ctx, call, db } = fixture("admin", forecastPlans());
  const run = ctx.runMutation;
  ctx.runMutation = async (ref, args) => {
    const result = await run(ref, args);
    if (String(ref) === "internal.patchPlans.claimHostedApply") await db.patch("member", { role: "manager" });
    return result;
  };
  await assert.rejects(call("patchPlanActions.apply", legacyId), convexRefusal);
  const plan = await db.get("legacy");
  assert.deepEqual([plan?.status, plan?.applyClaim, (await db.get("write"))?.status], ["approved", undefined, "pending"]);
  assert.equal(await call("patchPlans.get", legacyId), null);
});

test("Forecast risk evidence stays out of the bell, including preview, without losing unread notices", async () => {
  const risk = { orgId: "org", userId: "rep", source: { kind: "module", moduleId: forecast }, link: "/dashboard/m/forecast/inspect", subject: "Hidden deal is at risk", message: "Closed 2026-12-03", at: 1 };
  const { call, db } = fixture("admin", {
    users: [{ _id: "rep", orgId: "org", isActive: true, role: "rep", name: "Rep" }],
    accessPreviews: [{ _id: "preview", orgId: "org", userId: "member", asUserId: "rep", expiresAt: Date.now() + 60000 }],
    rolePermissions: [{ _id: "rules", orgId: "org", role: "rep", rules: [{ object: "deal", read: false }] }],
    notifications: [
      { ...risk, _id: "foreign", orgId: "elsewhere" },
      { ...risk, _id: "due", link: "/dashboard/m/forecast/mine", subject: "Reminder", message: "Call due", readAt: 2 },
      { ...risk, _id: "risk" },
    ],
  });
  const bell = await call("notifications.list");
  assert.doesNotMatch(JSON.stringify([bell, await call("notifications.forMember", { userId: "rep" })]), /Hidden deal|2026-12-03/);
  assert.deepEqual([bell.preview, bell.unread, bell.items.length, bell.items[0].id, bell.items[0].link, bell.items[1].message], ["Rep", 1, 2, "risk", risk.link, "Call due"]);
  await assert.rejects(call("notifications.markRead", { all: true }), convexRefusal);
  assert.equal((await db.get("risk"))?.subject, risk.subject);

  const agent = fixture("rep", { notifications: [
    { ...risk, _id: "mine", userId: "member" },
    { ...risk, _id: "other", userId: "member", source: { kind: "module", moduleId: "@other/forecast" } },
  ] }, true);
  const feed = () => agent.call("notifications.list", { module: forecast });
  assert.doesNotMatch(JSON.stringify(await feed()), /Hidden deal|2026-12-03/);
  assert.equal(await agent.call("notifications.markRead", { ids: ["mine"] }), 1);
  const after = await feed();
  assert.deepEqual([after.unread, after.items[0].read, (await agent.call("notifications.list")).items[0].subject], [1, true, risk.subject]);
});

test("GTM previews normalize the target table before reading it", async () => {
  const { call, ctx } = fixture("admin", { organizations: [{ _id: "org", name: "Workspace" }] });
  const get = ctx.db.get;
  const reads: string[] = [];
  ctx.db.get = async (id) => { reads.push(id); return get(id); };
  const preview = await call("gtm.set", { operation: "deal.next_step", args: { dealId: "org", nextStep: "Review" } });
  assert.equal(preview.operations[0].beforeValue, null);
  assert.ok(!reads.includes("org"));
});

test("GTM previews show only supported before-values for targets in the caller's workspace", async () => {
  const { call } = fixture("admin", { deals: [
    { _id: "local-deal", orgId: "org", name: "Local deal", nextStep: "Qualify" },
    { _id: "foreign-deal", orgId: "other", nextStep: "Plan" },
    { _id: "unscoped-deal", nextStep: "Plan" },
  ] });
  const before = async (dealId: string) => (await call("gtm.set", { operation: "deal.next_step", args: { dealId, nextStep: "Review", name: "Ignored" } })).operations[0].beforeValue;
  assert.deepEqual({ ...await before("local-deal") }, { nextStep: "Qualify" });
  assert.equal(await before("foreign-deal"), null);
  assert.equal(await before("unscoped-deal"), null);
});

test("GTM and TAM proposals refuse a capability holder whose reads are restricted", async () => {
  const { call, db, scheduled } = fixture("manager", { rolePermissions: [
    { _id: "manager-rules", orgId: "org", role: "manager", rules: [{ object: "account", visibility: "own" }] },
  ] });
  await assert.rejects(call("gtm.set", { operation: "deal.next_step" }), convexRefusal);
  await assert.rejects(call("gtm.proposeDo", { operation: "backfill.stripe" }), convexRefusal);
  await assert.rejects(call("tamSuggestions.start", { filter: {} }), convexRefusal);
  assert.equal(db.rows("patchPlans").length, 0);
  assert.equal(db.rows("tamSuggestionRuns").length, 0);
  assert.deepEqual(scheduled, []);
});

test("win/loss accepts only workspace deal and competitor references and excludes invalid historical rows", async () => {
  const { call, db } = fixture("admin", {
    deals: [{ _id: "local-deal", orgId: "org", name: "Local deal" }, { _id: "foreign-deal", orgId: "other", name: "Foreign deal" }],
    competitors: [{ _id: "foreign-competitor", orgId: "other", name: "Foreign competitor" }],
    winLossRecords: [
      { _id: "invalid-deal", orgId: "org", dealId: "foreign-deal", outcome: "lost" },
      { _id: "invalid-competitor", orgId: "org", dealId: "local-deal", competitorId: "foreign-competitor", outcome: "won" },
    ],
  });
  await assert.rejects(call("competitive.recordWinLoss", { dealId: "foreign-deal", outcome: "lost" }), convexRefusal);
  await assert.rejects(call("competitive.recordWinLoss", { dealId: "local-deal", competitorId: "foreign-competitor", outcome: "won" }), convexRefusal);
  const id = await call("competitive.recordWinLoss", { dealId: "local-deal", outcome: "won" });
  assert.equal(db.rows("winLossRecords").length, 3);
  assert.deepEqual(Array.from(await call("competitive.listWinLoss"), (row: any) => row._id), [id]);
  const stats = await call("competitive.getWinLossStats");
  assert.deepEqual([stats.total, stats.wins, stats.losses, stats.byCompetitor[0].competitorId], [1, 1, 0, null]);
});

test("health scores require workspace references and update only the caller's row", async () => {
  const { call, db } = fixture("admin", {
    crmAccounts: [{ _id: "local-account", orgId: "org", name: "Local account" }, { _id: "foreign-account", orgId: "other", name: "Foreign account" }],
    customerHealthConfigs: [{ _id: "config", orgId: "org" }, { _id: "foreign-config", orgId: "other" }],
    customerHealthScores: [
      { _id: "other-score", orgId: "other", accountId: "local-account", overallScore: 10 },
      { _id: "local-score", orgId: "org", accountId: "local-account", health: "healthy" },
      { _id: "invalid-score", orgId: "org", accountId: "foreign-account", health: "healthy" },
    ],
  });
  const score = { accountId: "local-account", configId: "config", overallScore: 80, health: "healthy" };
  await assert.rejects(call("customerHealth.upsertScore", { ...score, accountId: "foreign-account" }), convexRefusal);
  await assert.rejects(call("customerHealth.upsertScore", { ...score, configId: "foreign-config" }), convexRefusal);
  assert.equal(await call("customerHealth.upsertScore", score), "local-score");
  assert.equal(db.rows("customerHealthScores").length, 3);
  assert.equal((await db.get("other-score"))?.overallScore, 10);
  for (const query of ["customerHealth.listScores", "customerHealth.listByHealth"]) {
    assert.deepEqual(Array.from(await call(query, { health: "healthy" }), (row: any) => row.accountName), ["Local account"]);
  }
});

test("transcript owner validation accepts active memberships and refuses foreign users", async () => {
  const { call, db } = fixture("admin", {
    users: [{ _id: "foreign", orgId: "other", role: "rep", isActive: true }, { _id: "shared", orgId: "other", role: "rep", isActive: true }],
    orgMemberships: [{ _id: "membership", userId: "shared", orgId: "org", role: "rep", isActive: true }],
  });
  const transcript = { title: "Planning", transcriptText: "We agreed on a follow-up." };
  await assert.rejects(call("callIntelligence.ingestTranscript", { ...transcript, ownerId: "foreign" }), convexRefusal);
  await call("callIntelligence.ingestTranscript", { ...transcript, ownerId: "shared" });
  assert.deepEqual(db.rows("callRecordings").map((row) => row.ownerId), ["shared"]);
});

test("batch creation refuses inaccessible references and admits visible register records for CSV", async () => {
  const { call } = fixture("rep", {
    objectDefs: [{ _id: "project-def", orgId: "org", apiName: "custom_project", registryVersion: 1,
      object: { label: "Project", pluralLabel: "Projects", icon: "folder", titleField: "custom.name" },
      customFields: [
        { fieldId: "custom.name", apiName: "custom.name", label: "Name", type: "text", required: true },
        { fieldId: "custom.deal", apiName: "custom.deal", label: "Deal", type: "lookup", lookupTo: "deal" },
        { fieldId: "custom.company", apiName: "custom.company", label: "Company", type: "lookup", lookupTo: "account" },
      ],
    }],
    rolePermissions: [{ _id: "rules", orgId: "org", role: "rep", rules: [{ object: "deal", visibility: "own", unowned: false }] }],
    canonEntities: [
      { _id: "foreign", orgId: "other", entityType: "deal" },
      { _id: "hidden", orgId: "org", entityType: "deal", projectionTable: "deals", projectionId: "hidden-deal" },
      { _id: "visible", orgId: "org", entityType: "deal", projectionTable: "deals", projectionId: "visible-deal" },
    ],
    deals: [{ _id: "hidden-deal", orgId: "org", primaryRepId: "teammate" }, { _id: "visible-deal", orgId: "org", primaryRepId: "member" }],
  });
  const results = await call("objects.createMany", { object: "custom_project", rows: ["foreign", "hidden", "visible"].map((id) => ({ "custom.name": "Project", "custom.deal": id })) });
  assert.deepEqual(Array.from(results, (row: { status: string }) => row.status), ["invalid", "invalid", "applied"]);

  const csv = await call("objects.createManyScoped", {
    object: "custom_project", allowInvalidRows: true,
    rows: ["acc_visible", "acc_unavailable"].map((id) => ({ "custom.name": "Project", "custom.company": id })),
  });
  assert.deepEqual(Array.from(csv, (row: { status: string }) => row.status), ["applied", "invalid"]);
});

test("deal suggestions require both deal visibility and edit authority before record creation", async () => {
  const { call, db } = fixture("rep", {
    rolePermissions: [{ _id: "rules", orgId: "org", role: "rep", rules: [{ object: "deal", read: false }] }],
    canonEntities: [{ _id: "stream", orgId: "org", projectionTable: "deals", projectionId: "deal" }],
    deals: [{ _id: "deal", orgId: "org", primaryRepId: "member" }],
    callSuggestions: [{ _id: "suggestion", orgId: "org", userId: "member", dealId: "stream", status: "pending" }],
  });
  await assert.rejects(call("callSuggestions.create", { ids: ["suggestion"] }), convexRefusal);
  assert.equal((await call("callSuggestions.mine")).groups.length, 0);
  await call("callSuggestions.dismiss", { ids: ["suggestion"] });
  assert.equal((await db.get("suggestion"))?.status, "pending");
  const open = fixture("rep", {
    canonEntities: [{ _id: "stream", orgId: "org", projectionTable: "deals", projectionId: "deal" }],
    deals: [{ _id: "deal", orgId: "org", primaryRepId: "someone-else" }],
    callSuggestions: [{ _id: "suggestion", orgId: "org", userId: "member", dealId: "stream", status: "pending" }],
  });
  await assert.rejects(open.call("callSuggestions.create", { ids: ["suggestion"] }), convexRefusal);
});

test("service identities cannot invoke human-only entry points", async () => {
  const { call, ctx } = fixture("admin", {}, true);
  const { get, query } = ctx.db;
  const authTables = new Set(["users", "orgMemberships", "accessPreviews", "teamGroups"]);
  ctx.db.get = (id) => { assert.equal(id, "member"); return get(id); };
  ctx.db.query = (table) => { assert.ok(authTables.has(table), table); return query(table); };
  const item = { researchId: "research", itemKey: "item" };
  const cases = {
    "agentGrants.create": { agentId: "agent", fieldSlug: "field", days: 1 },
    "agentGrants.revoke": { grantId: "grant" },
    "accountHierarchy.savePolicy": { policy: {} },
    "accountHierarchy.decide": { ...item, decision: "rejected" },
    "accountHierarchy.approveParent": item,
    "accountHierarchy.undoParent": item,
    "accountHierarchy.approveFields": item,
    "accountHierarchy.undoFields": item,
    "accountHierarchy.approveMerge": item,
    "accountHierarchy.undoMerge": item,
    "conversations.setIntake": { accountId: "mailbox", on: true },
    "conversations.deleteRead": { accountId: "mailbox" },
    "outbound.act": { id: "message", action: "approve" },
    "outbound.setChannel": { moduleId: "module", channel: "email", on: true },
    "outbound.mapSlack": { name: "alerts", url: "https://example.test/hook" },
    "outbound.addWebhook": { name: "alerts", url: "https://example.test/hook", events: ["visit.done"] },
    "outbound.removeTarget": { id: "target" },
  };
  for (const [name, args] of Object.entries(cases)) await assert.rejects(call(name, args), convexRefusal, name);
});

test("read-only roles cannot create plans, change strategy or start paid work", async () => {
  const { call, db, scheduled } = fixture("viewer");
  const cases = {
    "gtm.set": { operation: "deal.next_step" },
    "gtm.proposeDo": { operation: "backfill.stripe" },
    "customerHealth.createConfig": { name: "Scorecard", signals: [] },
    "customerHealth.updateConfig": { configId: "config" },
    "customerHealth.upsertScore": { accountId: "account", configId: "config", overallScore: 80, health: "healthy" },
    "researchAgents.startRun": { slug: "field" },
    "researchAgents.startProbe": { slug: "field" },
    "researchAgents.cancelRun": { runId: "run" },
    "callIntelligence.proposeDealNextStepPatchPlan": { insightId: "insight" },
    "callIntelligence.ingestTranscript": { title: "Planning", transcriptText: "Follow up next week." },
    "callIntelligence.analyzeCall": { callId: "call" },
    "callIntelligence.ingestAndAnalyzeDemo": {},
    "hygiene.createPlanForRule": { rule: "findings-only" },
    "healthSnapshots.capture": {},
    "tam.createSegment": { label: "Segment", criterion: "Current customers" },
    "tam.ensureJtbd": {},
    "tam.startJob": { kind: "revenue", filter: {} },
    "tam.cancelJob": { jobId: "job" },
    "tamSuggestions.start": { filter: {} },
    "tamSuggestions.add": { runId: "run", index: 0 },
    "linkedinNetworkMap.start": { confirmedCap: 1 },
    "marketSources.start": {},
  };
  const before = db.checkpoint();
  for (const [name, args] of Object.entries(cases)) {
    await assert.rejects(call(name, args), { name: "ConvexError", message: /^Your role can't do this/ }, name);
  }
  assert.deepEqual(db.checkpoint(), before);
  assert.deepEqual(scheduled, []);
});

test("deal and artifact reads apply CP14 to company links and workspace aggregates", async () => {
  const rows = {
    organizations: [{ _id: "org", crmCounts: { deals: 1, openDeals: 1 } }],
    deals: [{ _id: "deal", orgId: "org", companyId: "acc_private", name: "Hidden account deal", closeDate: "2026-12-01" }],
    cliArtifacts: [{ _id: "artifact", orgId: "org", kind: "icp" }],
    cliArtifactRevisions: [{ _id: "rev", orgId: "org", artifactId: "artifact" }],
    healthSnapshots: [{ _id: "snapshot", orgId: "org", at: 1, score: 99 }],
  };
  const restricted = fixture("manager", {
    ...rows, rolePermissions: [{ _id: "rules", orgId: "org", role: "manager", rules: [{ object: "account", visibility: "own" }] }],
  }).call;
  assert.equal(await restricted("deals.forCompany", { companyId: "acc_private" }), null);
  assert.equal((await restricted("deals.readiness")).signals.dealCount, 0);
  assert.equal((await restricted("cliArtifacts.list")).length, 0);
  assert.equal(await restricted("cliArtifacts.get", { artifactId: "artifact" }), null);
  assert.equal((await restricted("cliArtifacts.history", { artifactId: "artifact" })).length, 0);
  assert.equal(await restricted("healthSnapshots.timeline"), null);
  assert.equal(await restricted("hygiene.auditOrg"), null);

  const hidden = fixture("manager", {
    ...rows, rolePermissions: [{ _id: "rules", orgId: "org", role: "manager", rules: [{ object: "deal", fields: [{ apiName: "companyId", level: "hidden" }] }] }],
  }).call;
  await assert.rejects(hidden("deals.forCompany", { companyId: "acc_private" }), convexRefusal);

  const admin = fixture("admin", rows).call;
  assert.equal((await admin("deals.forCompany", { companyId: "acc_private" })).length, 1);
  assert.equal((await admin("deals.readiness")).signals.dealCount, 1);
  assert.equal((await admin("cliArtifacts.list")).length, 1);
  assert.equal((await admin("cliArtifacts.get", { artifactId: "artifact" }))._id, "artifact");
  assert.equal((await admin("cliArtifacts.history", { artifactId: "artifact" })).length, 1);
  assert.equal((await admin("healthSnapshots.timeline")).current.score, 99);
});

test("deal principals receive only the target workspace's active role and custom grants", async () => {
  const { call, db } = fixture("admin", {
    orgMemberships: [
      { _id: "member-b", userId: "member", orgId: "b", role: "custom", isActive: true },
      { _id: "member-c", userId: "member", orgId: "c", role: "admin", isActive: false },
    ],
    orgRoles: [
      { _id: "home-custom", orgId: "org", key: "custom", capabilities: ["deals.write"] },
      { _id: "b-custom", orgId: "b", key: "custom", capabilities: [] },
    ],
    deals: ["org", "b", "c", "d"].map((orgId) => ({ _id: `deal-${orgId}`, orgId, primaryRepId: "someone-else" })),
    canonEntities: ["org", "b", "c", "d"].map((orgId) =>
      ({ _id: `stream-${orgId}`, orgId, projectionTable: "deals", projectionId: `deal-${orgId}` })),
    associations: ["org", "b", "c", "d"].map((orgId) => ({ _id: `edge-${orgId}`, orgId, association: "deal_contact", fromId: `stream-${orgId}`, toId: "ana", label: "champion", active: true, primary: false, createdAt: 1 })),
  });
  const read = (orgId: string) => call("dealCommittee.dealPeople", { userId: "member", orgId, streamId: `stream-${orgId}` });
  // A list's read of many deals shows the same people, and none on another workspace's deal.
  const each = async (orgId: string) => (await call("dealCommittee.peopleOnEach", { userId: "member", orgId, streams: ["org", "b", "c", "d"].map((o) => `stream-${o}`), access: null })).map((m: unknown[]) => m.length);
  assert.deepEqual([[...await each("org")], [...await each("b")], [...await each("c")], [...await each("d")]], [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0]]);
  assert.equal((await read("org")).canEdit, true);
  assert.equal((await read("b")).canEdit, false);
  assert.equal(await read("c"), null);
  assert.equal(await read("d"), null);
  await db.patch("b-custom", { capabilities: ["deals.write"] });
  assert.equal((await read("b")).canEdit, true);
});

test("internal deal play writes require both deal visibility and edit permission", async () => {
  const { call, db } = fixture("manager", {
    deals: [{ _id: "deal", orgId: "org", primaryRepId: "other" }],
    canonEntities: [{ _id: "stream", orgId: "org", projectionTable: "deals", projectionId: "deal" }],
    rolePermissions: [{ _id: "rules", orgId: "org", role: "manager", rules: [{ object: "deal", visibility: "own" }] }],
  });
  const args = { orgId: "org", userId: "member", streamId: "stream" };
  const apply = { ...args, command: { op: "setBrief", context: "Call prep" } };
  const refuseWrites = async () => {
    await assert.rejects(call("dealPlays.apply", apply), convexRefusal);
    await assert.rejects(call("dealPlays.claimResearch", args), convexRefusal);
    await assert.rejects(call("dealPlays.claimPeopleResearch", { ...args, contactIds: ["contact"] }), convexRefusal);
    assert.equal(db.rows("dealPlays").length, 0);
  };
  await refuseWrites();
  await db.patch("rules", { rules: [{ object: "deal", edit: false }] });
  await refuseWrites();
  await db.patch("rules", { rules: [] });
  await call("dealPlays.apply", apply);
  assert.equal(db.rows("dealPlays")[0].context, "Call prep");
});

test("team administration changes a secondary membership without writing the home user row", async () => {
  const { call, db } = fixture("admin", {
    users: [{ _id: "secondary", orgId: "home", name: "Secondary", role: "admin", isActive: true, crmOwnerId: "home-crm-id" }],
    orgMemberships: [{ _id: "secondary-here", orgId: "org", userId: "secondary", role: "rep", isActive: true }],
  });
  const listed = (await call("users.list")).find((m: { _id: string }) => m._id === "secondary");
  assert.equal(listed.role, "rep");
  assert.equal(listed.crmOwnerId, undefined);
  await call("users.update", { userId: "secondary", role: "manager" });
  await assert.rejects(call("users.update", { userId: "secondary", name: "Other name" }), convexRefusal);
  assert.equal((await db.get("secondary"))?.role, "admin");
  assert.equal((await db.get("secondary-here"))?.role, "manager");
});

test("audit pages and first-sync counts stay in the caller's workspace and exclude windowed readings", async () => {
  const { call, db } = fixture("admin", {
    users: [{ _id: "other", orgId: "foreign" }],
    crmAccounts: [{ _id: "company", orgId: "foreign", lastSyncAt: 1 }],
    crmContacts: [{ _id: "person", orgId: "foreign", lastSyncAt: 1 }],
    deals: [{ _id: "foreign", orgId: "foreign", updatedAt: 1 }, { _id: "archived", orgId: "org", archivedAt: 1 }],
    healthSnapshots: [
      { _id: "old", orgId: "org", findings: 999 },
      { _id: "foreignReading", orgId: "foreign", coverage: { syncRunId: "run", complete: true }, findings: 500, byRule: {} },
    ],
  });
  const orgId = await call("hygiene.auditOrg");
  assert.equal(orgId, "org");
  for (const table of ["deals", "contacts", "accounts", "users"]) {
    const page = await call("hygiene.auditPage", { orgId, table, cursor: null, limit: 10 });
    assert.deepEqual(JSON.parse(page.json).map((row: { id: string }) => row.id), table === "users" ? ["member"] : []);
  }
  const summary = () => call("healthSnapshots.forSync", { syncRunId: "run" });
  assert.equal(await summary(), null);
  for (const id of ["run", "otherRun"]) await db.insert("integrationSyncRuns", { _id: id, orgId, finishedAt: 10 });
  await db.insert("healthSnapshots", { orgId, at: 8, source: "manual", coverage: { complete: true }, findings: 55 });
  assert.match((await summary()).message, /No health check/);
  await db.insert("healthSnapshots", { orgId, at: 11, source: "sync", coverage: { complete: false }, findings: 20 });
  assert.match((await summary()).message, /checks were skipped/);
  assert.deepEqual({ ...(await call("healthSnapshots.timeline")).current.byObjectType }, {});
  const check = await db.insert("healthChecks", { orgId, attempt: 1 });
  assert.match((await summary()).message, /Checking/);
  await db.delete(check);
  for (let i = 0; i < 31; i++) await db.insert("healthSnapshots", { orgId, at: 12 + i, score: i, source: "cli" });
  assert.equal((await call("healthSnapshots.timeline")).scoreDelta, 1);
  await db.insert("healthSnapshots", { orgId, at: 50, source: "manual", coverage: { complete: true }, score: 88, findings: 600, byRule: { "stale-deal": 600 } });
  await db.insert("healthSnapshots", { orgId, at: Date.now() + 1_000_000, source: "cli", score: 0 });
  assert.equal((await call("healthSnapshots.timeline")).current.score, 88);
  for (const syncRunId of ["run", "otherRun"]) {
    const result = await call("healthSnapshots.forSync", { syncRunId });
    assert.equal(result.complete, true);
    assert.equal(result.findings, 600);
    assert.equal(result.categories, 1);
  }
});

test("opportunity summaries count the selected provider and flag incomplete workspace totals", async () => {
  const hubspotRows = ["orphan-account", "missing-deal-owner"].flatMap((rule) =>
    Array.from({ length: 1_501 }, (_, i) => ({ _id: `${rule}-${i}`, orgId: "org", rule, provider: "hubspot", status: "open", severity: "info" })));
  const { call } = fixture("admin", { crmOpportunities: [
    ...hubspotRows,
    { _id: "salesforce", orgId: "org", rule: "orphan-account", provider: "salesforce", status: "open", severity: "warning" },
  ] });
  const all = await call("opportunities.summary");
  assert.equal(all.totalOpen, 3_000);
  assert.equal(all.totalOpenTruncated, true);
  const salesforce = await call("opportunities.summaryForProvider", { provider: "salesforce" });
  assert.equal(salesforce.totalOpen, 1);
  assert.equal(salesforce.totalOpenTruncated, false);
  assert.equal(salesforce.categories[0].severity, "warning");
});

test("transcript ingestion caps stored text and segments before analysis", async () => {
  const { call, db } = fixture();
  const transcriptText = ("Speaker: " + "a".repeat(60) + "\n").repeat(2_500);
  const { callId } = await call("callIntelligence.ingestTranscript", { title: "Long meeting", transcriptText });
  const stored = await db.get(callId);
  assert.equal((stored?.transcriptText as string).length, 128_000);
  assert.ok(db.rows("callTranscriptSegments").length < 2_000);
  const detail = await call("callIntelligence.getCall", { callId });
  assert.equal(detail.call.transcriptText, transcriptText.slice(0, 128_000));
});

test("scoped company deal and committee actions admit accounts through callerClient and enforce hidden deal.companyId", async () => {
  const rows = {
    deals: [
      { _id: "deal_visible", orgId: "org", companyId: "acc_visible", name: "Visible deal", closeDate: "2026-12-01" },
      { _id: "deal_private", orgId: "org", companyId: "acc_private", name: "Private deal", closeDate: "2026-12-01" },
    ],
    dealContacts: [
      { _id: "dc_private", orgId: "org", dealId: "deal_private", contactId: "c1", slot: "champion", contactName: "Secret Person" },
    ],
  };
  const restricted = fixture("manager", {
    ...rows, rolePermissions: [{ _id: "rules", orgId: "org", role: "manager", rules: [{ object: "account", visibility: "own" }] }],
  }).call;
  assert.equal((await restricted("deals.forCompanyScoped", { companyId: "acc_visible" })).length, 1);
  assert.equal((await restricted("deals.forCompanyScoped", { companyId: "acc_private", domain: "secret.example" })).length, 0);
  assert.equal((await restricted("dealCommittee.forCompany", { companyId: "acc_private", domain: "secret.example" })).length, 0);

  const hidden = fixture("manager", {
    ...rows, rolePermissions: [{ _id: "rules", orgId: "org", role: "manager", rules: [{ object: "deal", fields: [{ apiName: "companyId", level: "hidden" }] }] }],
  }).call;
  await assert.rejects(hidden("deals.forCompanyScoped", { companyId: "acc_visible" }), convexRefusal);
  await assert.rejects(hidden("dealCommittee.forCompany", { companyId: "acc_visible" }), convexRefusal);

  // The people proposed for a deal say where they work, and research runs on its company: neither reaches that role.
  const reads = async (rules: unknown[]) => {
    const { call } = fixture("manager", {
      ...rows, rolePermissions: [{ _id: "rules", orgId: "org", role: "manager", rules }],
      canonEntities: [{ _id: "stream", orgId: "org", projectionTable: "deals", projectionId: "deal_visible" }],
      callSuggestions: [{ _id: "gap", orgId: "org", userId: "member", dealId: "stream", kind: "contact", values: { name: "Bo" }, evidence: "Works at Acme", via: "crm", status: "pending", createdAt: 1 }],
    });
    const at = { orgId: "org", userId: "member", streamId: "stream" };
    const { access } = await call("records.callerContext");
    return [
      (await call("dealGaps.forDeal", { streamId: "stream" })).suggestions.length, (await call("callSuggestions.mine")).groups.length,
      (await call("dealPlays.load", { ...at, access })).deal.companyId, (await call("dealCommittee.dealPeople", { ...at, access })).companyId,
    ];
  };
  assert.deepEqual(await reads([{ object: "deal", fields: [{ apiName: "companyId", level: "hidden" }] }]), [0, 0, null, null]);
  assert.deepEqual(await reads([]), [1, 1, "acc_visible", "acc_visible"]);
});

test("routing rules accept active secondary members whose home workspace row is inactive", async () => {
  const { call } = fixture("admin", {
    users: [
      { _id: "sec-active", orgId: "home", name: "Active Here", role: "rep", isActive: false },
      { _id: "sec-inactive", orgId: "home", name: "Inactive Here", role: "rep", isActive: true },
    ],
    orgMemberships: [
      { _id: "m-active", orgId: "org", userId: "sec-active", role: "rep", isActive: true },
      { _id: "m-inactive", orgId: "org", userId: "sec-inactive", role: "rep", isActive: false },
    ],
  });
  const ruleId = await call("leadScoring.createRoutingRule", {
    name: "Inbound", method: "round_robin", assignees: [{ userId: "sec-active" }],
  });
  assert.ok(ruleId);
  await assert.rejects(
    call("leadScoring.updateRoutingRule", { ruleId, assignees: [{ userId: "sec-inactive" }] }),
    /Assignee not found/,
  );
});

test("only the claiming replica can settle a CLI plan and late failures cannot erase success", async () => {
  for (const status of ["failed", "applied"]) {
    const identity = { orgId: "org", externalPlanId: "cli", documentSha256: "hash", cliTokenId: "token" };
    const approval = { approvedOperationIds: ["a"], valueOverrides: { a: "reviewed" } };
    const { call, db } = fixture("admin", {
      patchPlans: [{ _id: "p", ...identity, ...approval, status: "approved", approvedBy: "reviewer", approvedAt: 123 }],
      patchOperations: [{ _id: "op", patchPlanId: "p", packageOpId: "a", status: "pending" }],
    });
    const claim = await call("cliPatchPlans.claimApply", identity);
    assert.equal(claim.valueOverrides.a, "reviewed");
    assert.equal(claim.approvedOperationIds[0], "a");
    const report = { ...identity, ...approval, userId: "member", claimId: claim.claimId, status,
      operationReceipts: [{ packageOpId: "a", status }], runRecord: { status } };
    for (const change of [{ cliTokenId: "other" }, { claimId: "other" }, { status: "approved" }, { status: "rejected" }]) {
      await assert.rejects(call("cliPatchPlans.reportLifecycle", { ...report, ...change }), (error: unknown) => {
        const data = (error as { data?: { code: string; currentStatus: string } }).data;
        return data?.code === "CLI_PLAN_CLAIMED" && data.currentStatus === "approved";
      });
    }
    await call("patchPlans.recordApplyFailure", { patchPlanId: "p", claimId: "stale", error: "late" });
    await call("cliPatchPlans.reportLifecycle", report);
    await call("patchPlans.recordApplyFailure", { patchPlanId: "p", claimId: claim.claimId, error: "late" });
    const plan = await db.get("p");
    assert.deepEqual([plan?.status, plan?.applyClaim, plan?.approvedBy, plan?.approvedAt, (await db.get("op"))?.status],
      [status, undefined, "reviewer", 123, status]);
  }
});

test("hosted dispatch uses the approval at claim even when review changed after context load", async () => {
  const { ctx, db, call } = fixture("admin", {
    patchPlans: [{ _id: "p", orgId: "org", operation: "cli.patch_plan", verb: "do", status: "approved",
      approvedOperationIds: ["a"], valueOverrides: { a: "old" } }],
    patchOperations: ["a", "b"].map(packageOpId => ({ _id: packageOpId, patchPlanId: "p", packageOpId, status: "pending" })),
  });
  const run = ctx.runMutation;
  ctx.runMutation = async (ref, args) => {
    if (String(ref) === "internal.patchPlans.claimHostedApply") {
      await db.patch("p", { approvedOperationIds: ["b"], valueOverrides: { b: "new" } });
    }
    return run(ref, args);
  };
  let dispatched: unknown;
  Object.assign(ctx, { runAction: async (_ref: unknown, args: { operations: { packageOpId: string }[]; valueOverrides: unknown }) => {
    dispatched = [Array.from(args.operations, op => op.packageOpId), args.valueOverrides];
    throw new Error("provider failed");
  } });
  await assert.rejects(call("patchPlanActions.apply", { patchPlanId: "p" }), /provider failed/);
  assert.deepEqual(dispatched, [["b"], { b: "new" }]);
  assert.equal((await db.get("p"))?.status, "failed");
});

test("revocation clears the decision and prevents a delayed approval report from restoring it", async () => {
  const identity = { orgId: "org", externalPlanId: "cli", documentSha256: "hash" };
  const { call } = fixture("admin", {
    patchPlans: [{ _id: "p", ...identity, operation: "cli.patch_plan", verb: "do", status: "approved",
      approvedAt: 1, approvedOperationIds: ["a"], valueOverrides: { a: "old" } }],
    patchOperations: [{ _id: "a", patchPlanId: "p", packageOpId: "a", status: "pending" }],
  });
  await call("patchPlans.revokeApproval", { patchPlanId: "p" });
  const plan = await call("cliPatchPlans.getByExternalId", identity);
  assert.equal(plan.revocationVersion, 1);
  assert.equal(plan.approvedOperationIds.length, 0);
  assert.equal(plan.valueOverrides, undefined);
  await assert.rejects(call("cliPatchPlans.reportLifecycle", {
    ...identity, userId: "member", cliTokenId: "token", status: "approved", observedRevocationVersion: 0, approvedOperationIds: ["a"],
  }), /CLI_PLAN_DECISION_CONFLICT/);
  const approval = { ...identity, userId: "member", cliTokenId: "token", status: "approved", observedRevocationVersion: 1, approvedOperationIds: ["a"] };
  await call("cliPatchPlans.reportLifecycle", approval);
  await assert.rejects(call("cliPatchPlans.reportLifecycle", {
    ...approval, userId: "other", cliTokenId: "other-token", valueOverrides: { a: "injected" },
  }), /CLI_PLAN_DECISION_CONFLICT/);
  assert.equal((await call("cliPatchPlans.getByExternalId", identity)).valueOverrides, undefined);
});

test("recovering a stale hosted claim prevents its executor settling a later approval", async () => {
  const { call, db } = fixture("admin", {
    patchPlans: [{ _id: "p", orgId: "org", operation: "cli.patch_plan", verb: "do", status: "approved",
      approvedOperationIds: ["a"], applyClaim: { id: "stale", claimedAt: 1, replica: "hosted" } }],
  });
  await call("patchPlans.recoverStaleApplyClaim", { patchPlanId: "p", reason: "Checked provider results" });
  await db.patch("p", { approvedOperationIds: ["b"] });
  await assert.rejects(call("patchPlans.apply", { patchPlanId: "p", claimId: "stale", alreadyDispatched: true }), /claimed by another executor/);
  assert.equal((await db.get("p"))?.status, "approved");
});
