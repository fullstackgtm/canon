/**
 * #326: the visibility classes #324 left, one test per family, through the
 * Convex handlers people and agents call (tests/convexHandlers.ts), on the
 * seed's shape: Avery (rep) owns Atlas Cloud and Sam Rivera, Jordan owns
 * Northstar Data and Lee Park; reps and managers see only their own companies
 * and people. Every test also reads with no rules saved, which reads as before.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { loadConvex, memoryDb, type Handler } from "./convexHandlers.ts";
import { scopedRecordClient } from "../convex/lib/scopedRecordClient.ts";
import { accountIdFor, createFakeRecordClient, createMemoryRecordStore } from "../convex/lib/recordClient.ts";
import type { AccountRow, ContactRow } from "../convex/lib/recordContract.ts";
import { accessOf, type Access, type ObjectRule } from "../convex/lib/access.ts";
import { ID } from "../convex/lib/canon/identity.ts";

const ORG = "organizations:org";
const AVERY = "users:avery";
const MORGAN = "users:morgan";
const ownOnly: ObjectRule[] = [{ object: "account", visibility: "own", unowned: false }, { object: "contact", visibility: "own", unowned: false }];

let signedIn: Record<string, unknown> | null = null;
let caller: { orgId: string; userId: string; access: Access } | null = null;
let records: ReturnType<typeof createFakeRecordClient>;
const requireSigned = async () => { if (!signedIn) throw new Error("Not authenticated"); return signedIn; };
const M = loadConvex(["objects.ts", "patchPlans.ts", "gtm.ts", "dialer.ts", "observations.ts", "recordMerges.ts", "cliRuns.ts", "salesforceImport.ts", "canonGate.ts", "canonEntities.ts", "staging.ts", "addRecords.ts", "competitive.ts", "permissions.ts"], {
  "lib.ts": (real) => ({
    ...real, getCurrentUser: async () => signedIn, requireUser: requireSigned,
    requireCap: async () => { const u = await requireSigned(); if (u.role !== "admin" && u.role !== "manager") throw new Error("managers only"); return u; },
  }),
  "records.ts": (real) => ({
    ...real,
    requireCaller: async () => caller,
    clientFor: () => records,
    callerClient: (_ctx: unknown, c: { access: Access }) => scopedRecordClient(records, [c.access], async () => null),
    principalClient: (_ctx: unknown, _org: string, accesses: Access[]) => scopedRecordClient(records, accesses, async () => null),
  }),
});
const perms = M["permissions.ts"] as unknown as { accessFor: (ctx: unknown, user: unknown) => Promise<Access> };
const plain = <T,>(value: T): T => JSON.parse(JSON.stringify(value ?? null));
const fn = (path: string): Handler => {
  const [file, name] = path.replace(/^(internal|api)\./, "").split(".");
  const h = M[`${file}.ts`]![name]!;
  return { handler: async (ctx, args) => plain(await h.handler(ctx, args)) };
};
/** A call's error message, or null when it succeeds. */
const refusal = async (p: Promise<unknown>) => p.then(() => null, (e: Error) => e.message);

async function workspace() {
  const store = createMemoryRecordStore();
  const account = (id: string, name: string, ownerId: string, extra: Partial<AccountRow> = {}) =>
    ({ id, domain: `${id}.example`, name, fit: 0.5, status: "new", segmentIds: [], source: "pdl", updatedAt: 1, version: 1, ownerId, ...extra }) as AccountRow;
  const contact = (id: string, accountId: string, fullName: string, ownerId: string) =>
    ({ id, accountId, fullName, email: `${id}@${accountId}.example`, status: "new", updatedAt: 1, ownerId }) as ContactRow;
  await store.putAccounts(ORG, [account("atlas", "Atlas Cloud", AVERY), account("northstar", "Northstar Data", "users:jordan")]);
  await store.putContacts(ORG, [contact("sam", "atlas", "Sam Rivera", AVERY), contact("lee", "northstar", "Lee Park", "users:jordan")]);
  return createFakeRecordClient({ store });
}

/** The seed's people and Canon entities, plus whatever a test adds; `rules: false` saves none. */
function seed(extra: Record<string, Array<Record<string, unknown>>> = {}, rules = true) {
  const entity = (id: string, entityType: string, table: string, label: string) => ({ _id: `canonEntities:${id}`, orgId: ORG, entityType, projectionTable: table, projectionId: id, label, createdAt: 1 });
  const { users = [], rolePermissions = [], canonEntities = [], canonExternalIds = [], ...rest } = extra;
  return memoryDb({
    users: [
      { _id: AVERY, orgId: ORG, role: "rep", isActive: true, name: "Avery Chen" }, { _id: MORGAN, orgId: ORG, role: "manager", isActive: true, name: "Morgan Lee" },
      { _id: "users:riley", orgId: ORG, role: "admin", isActive: true, name: "Riley" }, ...users,
    ],
    rolePermissions: rules ? [{ _id: "rolePermissions:rep", orgId: ORG, role: "rep", rules: ownOnly }, { _id: "rolePermissions:manager", orgId: ORG, role: "manager", rules: ownOnly }, ...rolePermissions] : [],
    canonEntities: [
      entity("atlas", "account", "recordAccounts", "Atlas Cloud"), entity("northstar", "account", "recordAccounts", "Northstar Data"),
      entity("sam", "contact", "recordContacts", "Sam Rivera"), entity("lee", "contact", "recordContacts", "Lee Park"), ...canonEntities,
    ],
    canonExternalIds: [
      ...["atlas", "northstar"].map((id) => ({ _id: `canonExternalIds:${id}`, orgId: ORG, provider: ID.recordAccount, externalId: id, entityId: `canonEntities:${id}` })),
      ...["sam", "lee"].map((id) => ({ _id: `canonExternalIds:${id}`, orgId: ORG, provider: ID.recordContact, externalId: id, entityId: `canonEntities:${id}` })),
      ...canonExternalIds,
    ],
    ...rest,
  });
}

/** A query or action context over `db`, signed in as `userId`: runQuery calls the real handlers; runMutation is recorded. */
async function as(db: ReturnType<typeof memoryDb>, userId: string) {
  signedIn = await db.get(userId);
  caller = { orgId: ORG, userId, access: await perms.accessFor({ db }, signedIn) };
  const mutations: Array<{ ref: string; args: Record<string, unknown> }> = [];
  const ctx = {
    db, scheduler: { runAfter: async () => null }, storage: { getUrl: async () => null },
    runQuery: (ref: unknown, args: unknown) => fn(String(ref)).handler(ctx, args),
    runMutation: async (ref: unknown, args: Record<string, unknown>) => (mutations.push({ ref: String(ref), args: plain(args) }), null),
  };
  return { ctx, mutations };
}

const page = { numItems: 25, cursor: null };
const entry = (stream: string, version: number) => ({
  _id: `ledgerEntries:${stream}:${version}`, orgId: ORG, streamId: `canonEntities:${stream}`, version, observedAt: version, shard: 0, seq: version,
  source: { kind: "user", ref: "user:x" }, actor: { kind: "user", id: "users:riley" }, body: { kind: "assert", assertions: [] },
});

test("a company's history: a rep reads only their own company's, through the action that admits it", async () => {
  records = await workspace();
  const history = {
    ledgerEntries: [entry("atlas", 1), entry("northstar", 1), entry("northstar", 2), entry("atlasMirror", 1)],
    // A company synced from the CRM before the register held it: one stream, linked to its register row by domain.
    canonEntities: [{ _id: "canonEntities:atlasMirror", orgId: ORG, entityType: "account", projectionTable: "crmAccounts", projectionId: "crmAccounts:a", label: "Atlas Cloud", createdAt: 1 }],
    canonExternalIds: [{ _id: "canonExternalIds:atlasMirror", orgId: ORG, provider: ID.domain, externalId: "atlas.example", entityId: "canonEntities:atlasMirror" }],
  };
  const avery = await as(seed(history), AVERY);
  assert.equal((await fn("objects.historyScoped").handler(avery.ctx, { streamId: "canonEntities:atlasMirror", paginationOpts: page })).page.length, 1);
  // The live query cannot judge a record-service company for her: nothing, not Jordan's Northstar entries.
  assert.equal((await fn("objects.history").handler(avery.ctx, { streamId: "canonEntities:northstar", paginationOpts: page })).page.length, 0);
  assert.equal((await fn("objects.historyScoped").handler(avery.ctx, { streamId: "canonEntities:northstar", paginationOpts: page })).page.length, 0);
  assert.equal((await fn("objects.historyScoped").handler(avery.ctx, { streamId: "canonEntities:atlas", paginationOpts: page })).page.length, 1);
  const open = await as(seed(history, false), AVERY);
  assert.equal((await fn("objects.history").handler(open.ctx, { streamId: "canonEntities:northstar", paginationOpts: page })).page.length, 2);
});

test("a hidden field's past values leave a company's history whatever kind of entry holds them", async () => {
  records = await workspace();
  // One edit gives every field it sets the same quotes, so a visible field's quote can state the hidden value.
  const evidence = "Atlas makes secret things";
  const fact = (fieldId: string, value: string) => ({ factId: `f:${fieldId}`, fieldId, value, sourceKind: "agent", sourceRef: "a", observedAt: 1, confidence: 0.9, evidence });
  const bodies = [
    { kind: "assert", status: "accepted", assertions: [{ fieldId: "industry", value: "secret", evidence }, { fieldId: "name", value: "Atlas", evidence }, { fieldId: "country", value: "US", evidence: "Based in Austin" }] },
    { kind: "decide", decisions: [{ fact: fact("industry", "secret"), status: "rejected" }, { fact: fact("name", "Atlas Inc"), status: "accepted" }] },
    { kind: "decide", decisions: [{ fact: fact("industry", "secret"), status: "accepted" }] },
    { kind: "lifecycle", op: "absorb", mergeId: "m1", from: [{ streamId: "s", recordId: "r", title: "Atlas LLC", values: [{ fieldId: "industry", value: "secret", sourceKind: null }, { fieldId: "name", value: "Atlas LLC", sourceKind: null }] }] },
    { kind: "revert", mergeId: "m1", fields: [{ fieldId: "industry", fold: { candidates: [fact("industry", "secret")], pending: [], observed: [] } }, { fieldId: "name", fold: { candidates: [fact("name", "Atlas")], pending: [fact("name", "Atlas Co")], observed: [{ sourceKind: "agent", sourceRef: "a", value: "Atlas", evidence }] } }] },
    // A decision on a visible field alone copies the quotes of the edit that proposed both.
    { kind: "decide", decisions: [{ fact: fact("name", "Atlas"), status: "accepted" }] },
    { kind: "confirm", fieldIds: ["industry", "name"] },
  ];
  const history = {
    ledgerEntries: bodies.map((body, i) => ({ ...entry("atlas", i + 1), object: "account", body })),
    rolePermissions: [{ _id: "rolePermissions:rep", orgId: ORG, role: "rep", rules: [{ object: "account", fields: [{ apiName: "industry", level: "hidden" }] }] }],
  };
  const read = async (userId: string) => (await fn("objects.history").handler((await as(seed(history, true), userId)).ctx, { streamId: "canonEntities:atlas", paginationOpts: page })).page as Array<{ version: number }>;
  const rep = await read(AVERY);
  assert.doesNotMatch(JSON.stringify(rep), /secret|industry/);
  for (const kept of ["Atlas Inc", "Atlas LLC", "Atlas Co"]) assert.ok(JSON.stringify(rep).includes(kept), kept);
  assert.deepEqual(rep.map((e) => e.version).sort(), [1, 2, 4, 5, 6, 7]);
  const admin = await read("users:riley");
  assert.equal(admin.length, 7);
  assert.match(JSON.stringify(admin), /Based in Austin/);
});

test("contact column filters and sorting respect ownership and cannot probe a hidden title", async () => {
  const rep = accessOf({ userId: AVERY, role: "rep", rules: [{ ...ownOnly[1], fields: [{ apiName: "title", level: "hidden" }] }] });
  const client = scopedRecordClient(await workspace(), [rep], async () => null);
  const page = await client.listContacts(ORG, { sort: { field: "fullName", descending: false }, limit: 1 });
  assert.equal(page.total, 1);
  assert.equal(page.rows[0].id, "sam");
  // Counts by seniority would tell what a hidden title says.
  assert.equal((await client.listContacts(ORG, { levels: true })).levels, undefined);
  const reader = scopedRecordClient(await workspace(), [accessOf({ userId: AVERY, role: "rep", rules: [ownOnly[1]] })], async () => null);
  const { levels, total } = await reader.listContacts(ORG, { levels: true, limit: 1 });
  assert.equal(Object.values(levels!).reduce((n, c) => n + c, 0), total);
  await assert.rejects(client.listContacts(ORG, { sort: { field: "title", descending: true } }), /hidden/);
  await assert.rejects(client.listContacts(ORG, { column: { field: "title", contains: "", missing: true } }), /hidden/);
});

test("patch plans hold the CRM's before-values: a narrowed role neither reads them nor makes one", async () => {
  records = await workspace();
  const plans = {
    patchPlans: [{ _id: "patchPlans:p", orgId: ORG, createdBy: "users:riley", verb: "set", operation: "deal.next_step", args: {}, status: "pending_approval", createdAt: 1, updatedAt: 1 }],
    patchOperations: [{ _id: "patchOperations:o", orgId: ORG, patchPlanId: "patchPlans:p", objectType: "deal", objectId: "deals:d", fieldOrAction: "nextStep", beforeValue: "Northstar renewal call" }],
  };
  const original = plans.patchPlans[0];
  plans.patchPlans.push(...Array.from({ length: 100 }, (_, i) => ({ ...original, _id: `patchPlans:${i}`, status: "approved" })));
  plans.patchPlans.push({ ...original, _id: "patchPlans:foreign", orgId: "organizations:other" });
  const paginationOpts = { numItems: 100, cursor: null };
  const history = fn("patchPlans.history");
  const morgan = await as(seed(plans), MORGAN);
  assert.deepEqual((await history.handler(morgan.ctx, { paginationOpts })).page, []);
  assert.deepEqual(await fn("patchPlans.list").handler(morgan.ctx, {}), []);
  assert.equal(await fn("patchPlans.get").handler(morgan.ctx, { patchPlanId: "patchPlans:p" }), null);
  assert.match((await refusal(fn("gtm.set").handler(morgan.ctx, { operation: "deal.next_step", args: { dealId: "deals:d", nextStep: "x" } })))!, /sees only some records/);
  const open = await as(seed(plans, false), MORGAN);
  const first = await history.handler(open.ctx, { paginationOpts });
  assert.equal(first.page.length, 100);
  assert.equal(first.isDone, false);
  const last = await history.handler(open.ctx, { paginationOpts: { ...paginationOpts, cursor: first.continueCursor } });
  assert.equal(last.page.length, 1);
  assert.equal(last.page[0]._id, original._id);
  assert.equal(last.isDone, true);
  const pending = await history.handler(open.ctx, { paginationOpts, status: "pending_approval" });
  assert.deepEqual(pending.page, last.page);
  assert.equal(await fn("patchPlans.get").handler(open.ctx, { patchPlanId: "patchPlans:foreign" }), null);
  assert.equal(await fn("patchPlans.get").handler(open.ctx, { patchPlanId: "invalid" }), null);
  assert.equal((await fn("patchPlans.list").handler(open.ctx, {})).length, 50);
  assert.equal((await fn("patchPlans.get").handler(open.ctx, { patchPlanId: "patchPlans:p" })).operations[0].beforeValue, "Northstar renewal call");
});

test("reads keyed by a record's id: a rep gets nothing about a contact, merge, run or import row they cannot see", async () => {
  records = await workspace();
  const keyed = {
    dialerCalls: [{ _id: "dialerCalls:c", orgId: ORG, userId: "users:jordan", contactId: "lee", to: "+15550100", state: "completed", startedAt: 1, transcriptStatus: "none" }],
    observations: [{ _id: "observations:o", orgId: ORG, shard: 0, seq: 1, observedAt: 1, subject: { contactId: "lee" }, body: { type: "note", key: "n:1" } }],
    recordMerges: [{ _id: "recordMerges:m", orgId: ORG, mergeId: "m1", object: "account", survivorId: "northstar", losers: [{ recordId: "northstar-old", title: "Northstar (old)" }], mergedAt: 1 }],
    cliRuns: [{ _id: "cliRuns:r", orgId: ORG, command: "audit", status: "success", findings: [{ objectType: "account", objectId: "northstar", severity: "high", ruleId: "r" }], createdAt: 1, startedAt: 1, finishedAt: 2 }],
    sfImportJobs: [{ _id: "sfImportJobs:j", orgId: ORG, status: "completed", objects: [], rejectedCount: 1, rejectedSample: [{ sfId: "001", reason: "bad", name: "Northstar Data" }], startedAt: 1 }],
  };
  const reads = async (rules: boolean) => {
    const avery = await as(seed(keyed, rules), AVERY);
    const ctx = avery.ctx;
    return [
      await fn("dialer.contactCalls").handler(ctx, { contactId: "lee" }),
      await fn("dialer.contactCallsScoped").handler(ctx, { contactId: "lee" }).then((r) => r.length),
      await fn("observations.forContactScoped").handler(ctx, { contactId: "lee" }).then((r) => r?.log.length ?? null),
      await fn("recordMerges.get").handler(ctx, { mergeId: "m1" }).then((r) => r?.losers[0].title ?? null),
      await fn("cliRuns.getRun").handler(ctx, { runId: "cliRuns:r" }).then((r) => r?.findings.length ?? null),
      await fn("salesforceImport.listRejected").handler(ctx, { jobId: "sfImportJobs:j" }).then((r) => [r.rows.length, r.total]),
    ];
  };
  assert.deepEqual(await reads(true), [null, 0, null, null, null, [0, 1]]);
  assert.deepEqual(await reads(false), [[{ _id: "dialerCalls:c", userId: "users:jordan", mine: false, to: "+15550100", state: "completed", startedAt: 1, durationSeconds: null, outcome: null, confirmed: false, notes: null, error: null, transcriptStatus: "none", recordingUrl: null, transcript: null, insightStatus: null, insights: [] }], 1, 1, "Northstar (old)", 1, [1, 1]]);
});

const facts = {
  facts: [
    { _id: "facts:a", orgId: ORG, entityId: "canonEntities:atlas", entityType: "account", attribute: "industry", value: "Software", status: "proposed", confidence: 0.9, evidence: "atlas says so", observedAt: 1, sourceKind: "enrichment", actor: { kind: "integration", id: "enrichment" } },
    { _id: "facts:n", orgId: ORG, entityId: "canonEntities:northstar", entityType: "account", attribute: "industry", value: "Data", status: "proposed", confidence: 0.9, evidence: "northstar says so", observedAt: 2, sourceKind: "enrichment", actor: { kind: "integration", id: "enrichment" } },
  ],
};

test("a narrowed manager reviews facts only on the records they see: the queue and receipts come back, a hidden fact reads as missing", async () => {
  records = await workspace();
  const morgan = await as(seed(facts), MORGAN);
  // The live queue cannot judge companies for him: null, and the page asks the action, which shows Atlas and not Northstar.
  assert.equal(await fn("canonGate.reviewQueue").handler(morgan.ctx, {}), null);
  const queue = await fn("canonGate.reviewQueueScoped").handler(morgan.ctx, {});
  assert.deepEqual(queue.proposed.map((p: { label: string }) => p.label), []);
  assert.equal((await fn("canonGate.entityReceiptsScoped").handler(morgan.ctx, { entityId: "canonEntities:northstar", attribute: "industry" })), null);
  // Deciding Northstar's fact: missing to him, through either path; the action admits nothing he cannot see.
  assert.match((await refusal(fn("canonGate.decide").handler(morgan.ctx, { decisions: [{ factId: "facts:n", status: "accepted" }] })))!, /Fact not found/);
  await fn("canonGate.decideScoped").handler(morgan.ctx, { decisions: [{ factId: "facts:n", status: "rejected" }] });
  assert.deepEqual(morgan.mutations.map((m) => m.args.admitted), [[]]);
  assert.match((await refusal(fn("internal.canonGate.decideAdmitted").handler(morgan.ctx, morgan.mutations[0]!.args)))!, /Fact not found/);
  // A whole-CRM job is refused to him.
  await assert.rejects(fn("competitive.generateFromDeals").handler(morgan.ctx, {}), /retired/);
  // With no rules saved: the live queue shows both, as before.
  const open = await as(seed(facts, false), MORGAN);
  assert.deepEqual((await fn("canonGate.reviewQueue").handler(open.ctx, {})).proposed.map((p: { label: string }) => p.label).sort(), ["Atlas Cloud", "Northstar Data"]);
});

test("a rep's own company keeps its review rows, receipts and fit citations, through the actions that admit it", async () => {
  records = await workspace();
  const cited = {
    ...facts,
    canonFieldState: [{ _id: "canonFieldState:a", orgId: ORG, entityId: "canonEntities:atlas", attribute: "industry", state: "resolved", factId: "facts:c", value: "Software", sourceKind: "enrichment" }],
  };
  cited.facts = [...facts.facts, { ...facts.facts[0]!, _id: "facts:c", status: "accepted", evidence: "\"Atlas sells software\"\nSource: https://atlas.example/about" }];
  const avery = await as(seed(cited), AVERY);
  const queue = await fn("canonGate.reviewQueueScoped").handler(avery.ctx, {});
  assert.deepEqual(queue.proposed.map((p: { label: string }) => p.label), ["Atlas Cloud"]);
  assert.equal((await fn("canonGate.entityReceiptsScoped").handler(avery.ctx, { entityId: "canonEntities:atlas", attribute: "industry" })).facts.length, 2);
  assert.equal(await fn("canonEntities.fitCitations").handler(avery.ctx, { recordId: "atlas" }), null);
  assert.deepEqual((await fn("canonEntities.fitCitationsScoped").handler(avery.ctx, { recordId: "atlas" })).map((c: { attribute: string }) => c.attribute), ["industry"]);
  assert.deepEqual(await fn("canonEntities.fitCitationsScoped").handler(avery.ctx, { recordId: "northstar" }), []);
});

test("approving a staged fill as a narrowed manager writes no field onto a company he cannot see", async () => {
  const run = async (rules: boolean) => {
    // Jordan's Northstar, keyed as the record service keys a company by its domain, with no industry yet.
    const store = createMemoryRecordStore();
    await store.putAccounts(ORG, [{ id: accountIdFor("northstar.example"), domain: "northstar.example", name: "Northstar Data", fit: 0.5, status: "new", segmentIds: [], source: "pdl", updatedAt: 1, version: 1, ownerId: "users:jordan" } as AccountRow]);
    records = createFakeRecordClient({ store });
    const staged = (key: string, name: string, existing: boolean) => ({
      _id: `stagedRecords:${key}`, jobId: "backgroundJobs:j", kind: "account", key: `${key}.example`, cell: "c", existing, name, domain: `${key}.example`,
      region: "NA", industry: "Software", sizeBand: "51-200", source: "pdl", employees: 120, country: "US",
    });
    const db = seed({
      backgroundJobs: [{ _id: "backgroundJobs:j", orgId: ORG, status: "completed", phases: [] }, { _id: "backgroundJobs:a", orgId: ORG, status: "processing", phases: [{ key: "add" }] }],
      stagedRuns: [{ _id: "stagedRuns:r", jobId: "backgroundJobs:j", orgId: ORG, state: "approving", approval: { jobId: "backgroundJobs:a", selection: {}, accounts: 2, contacts: 0, byUserId: MORGAN } }],
      stagedRecords: [staged("northstar", "Northstar Data", true), staged("fresh", "Fresh Co", false)],
    }, rules);
    const { ctx, mutations } = await as(db, MORGAN);
    const jobId = "backgroundJobs:j";
    await fn("internal.staging.promote").handler(ctx, { jobId, approvalJobId: "backgroundJobs:a", kind: "account", cursor: null, added: 3 });
    if (rules) {
      // The approver lost access between pages. Keep the failed job visible even though a retry is possible.
      const stopped = mutations.find((m) => m.ref === "internal.staging.settleApproval")!;
      await fn("internal.staging.settleApproval").handler(ctx, stopped.args);
      const run = await fn("staging.run").handler(ctx, { jobId });
      assert.equal(run.state, "ready");
      assert.equal(run.canApprove, false);
      assert.equal(run.approval.status, "failed");
      assert.equal(run.approval.added, 3);
      assert.match(run.approval.detail, /3 records.*only some records/);
      await assert.rejects(fn("staging.approve").handler(ctx, { jobId, selection: {} }), /staged import/);
    }
    if (!rules) {
      await fn("internal.staging.settleApproval").handler(ctx, { jobId, approvalJobId: "backgroundJobs:a", added: 1, refused: 1 });
      const { approval } = await fn("staging.run").handler(ctx, { jobId });
      assert.equal(approval.refused, 1);
      assert.match(approval.detail, /1 record.*1 refused/);
    }
    const page = await records.listRegister(ORG, "account", { limit: 10 });
    return page.rows.map((r) => [r.values.domain, r.values.industry ?? null]).sort();
  };
  // A narrowed approver cannot promote even apparently new rows: the service can match on other keys.
  assert.deepEqual(await run(true), [["northstar.example", null]]);
  // No rules: Northstar's missing industry is filled, as before.
  assert.deepEqual(await run(false), [["fresh.example", "Software"], ["northstar.example", "Software"]]);
});

test("staged approval rechecks the approver and both kinds before writing a contact's company", async () => {
  const jobId = "backgroundJobs:j";
  const selection = { accountsWithContacts: true };
  const db = seed({
    stagedRuns: [{ _id: "stagedRuns:r", jobId, orgId: ORG, state: "ready" }],
    stagedCells: ["account", "contact"].map(kind => ({ _id: `stagedCells:${kind}`, jobId,
      cell: JSON.stringify([kind, "NA", "Software", "small", false, null, null]), count: 1 })),
    stagedRecords: [
      { _id: "stagedRecords:a", jobId, source: "pdl", kind: "account", key: "new.example", domain: "new.example", name: "New", industry: "Software" },
      { _id: "stagedRecords:c", jobId, source: "pdl", kind: "contact", key: "c", accountDomain: "new.example", fullName: "Sam", title: "VP" },
    ],
  });
  const { ctx, mutations } = await as(db, MORGAN);
  records = await workspace();
  const rules = (rule: ObjectRule) => db.patch("rolePermissions:manager", { rules: [rule] });
  const locked = (object: string, apiName: string): ObjectRule => ({ object, fields: [{ apiName, level: "readOnly" }] });
  const approve = () => fn("staging.approve").handler(ctx, { jobId, selection });
  await rules({ object: "contact", create: false });
  const byTitle = (title: string) => fn("staging.approve").handler(ctx, {
    jobId, selection: { keywords: { title: { include: [title] } } }, counted: { accounts: 1, contacts: 0 },
  });
  await assert.rejects(byTitle("VP"), /create contact/); // A caller's count cannot hide a selected contact.
  const before = db.checkpoint();
  await byTitle("Engineer"); // Only the company survives.
  db.rollback(before);
  await db.patch("stagedRuns:r", { newRows: { accounts: 0, contacts: 1 } });
  await rules({ object: "account", visibility: "own", unowned: false });
  await assert.rejects(fn("staging.discard").handler(ctx, { jobId }));
  const denied = await refusal(approve());
  assert.ok(denied);
  await db.patch("stagedRuns:r", { state: "discarded" });
  assert.equal(await refusal(approve()), denied);
  await db.patch("stagedRuns:r", { state: "ready", newRows: undefined, expiresAt: Date.now() - 1 });
  await rules({ object: "account" });
  await assert.rejects(approve());
  await db.patch("stagedRuns:r", { expiresAt: Date.now() + 60_000 });
  await rules({ object: "account", edit: false });
  await assert.rejects(approve(), /edit account/);
  await rules(locked("contact", "title"));
  await assert.rejects(approve(), /title is read-only/);
  await rules(locked("contact", "email"));
  await approve();
  const promote = async () => {
    mutations.length = 0;
    await fn("internal.staging.promote").handler(ctx, { jobId, approvalJobId: (db.rows("stagedRuns")[0].approval as { jobId: string }).jobId, kind: "contact", cursor: null, added: 2 });
    return mutations.find(m => m.ref === "internal.staging.settleApproval")?.args ?? {};
  };
  await rules(locked("contact", "title"));
  assert.match(String((await promote()).error), /title is read-only/);
  await rules(locked("account", "industry"));
  assert.match(String((await promote()).error), /industry is read-only/);
  await rules({ object: "contact", create: false });
  assert.match(String((await promote()).error), /create contact/);
  await db.patch(MORGAN, { role: "rep" });
  assert.match(String((await promote()).error), /role can't do this/);
  await db.patch(MORGAN, { role: "manager", isActive: false });
  assert.match(String((await promote()).error), /role can't do this/);
  assert.equal((await records.listRegister(ORG, "account", { limit: 10 })).rows.length, 2);
  await db.patch(MORGAN, { role: "manager", isActive: true });
  await rules(locked("contact", "email"));
  records.upsertContacts = async () => ({ upserted: 0, ids: [], rejected: [{ index: 0, reason: "invalid" }] });
  // The two companies the first page added.
  await db.patch((db.rows("stagedRuns")[0].approval as { jobId: string }).jobId, { counters: { added: 2, refused: 0 } });
  await promote();
  await fn("internal.staging.finishPage").handler(ctx, mutations.find(m => m.ref === "internal.staging.finishPage")!.args);
  const { approval } = await fn("staging.run").handler(ctx, { jobId });
  assert.equal(approval.added, 3);
  assert.equal(approval.refused, 1);
  assert.match(approval.detail, /3 records.*1 refused/);
});

test("a staged approval returns to review when a page still cannot be read after retries", async () => {
  const jobId = "backgroundJobs:j";
  const db = seed({
    backgroundJobs: [{ _id: "backgroundJobs:a", orgId: ORG, status: "processing", phases: [{ key: "add" }] }],
    stagedRuns: [{ _id: "stagedRuns:r", jobId, orgId: ORG, state: "approving",
      approval: { jobId: "backgroundJobs:a", selection: {}, accounts: 1, contacts: 501, byUserId: MORGAN } }],
  }, false);
  const { ctx } = await as(db, MORGAN);
  await fn("internal.staging.promote").handler({
    ...ctx,
    runQuery: async () => { throw new Error("InvalidCursor"); },
    runMutation: (ref: unknown, args: unknown) => fn(String(ref)).handler(ctx, args),
  }, { jobId, approvalJobId: "backgroundJobs:a", kind: "contact", cursor: "invalid", added: 501, attempt: 4 });
  const run = await fn("staging.run").handler(ctx, { jobId });
  assert.equal(run.state, "ready");
  assert.equal(run.approval.status, "failed");
  assert.equal(run.approval.added, 501);
});

test("a preview blocks a new staged approval but does not suspend an admitted one", async () => {
  const jobId = "backgroundJobs:j";
  const admin = "users:riley";
  const db = seed({
    stagedRuns: [{ _id: "stagedRuns:r", jobId, orgId: ORG, state: "ready" }],
    stagedCells: [{ _id: "stagedCells:a", jobId, cell: JSON.stringify(["account", "NA", "Software", "small", false, null, null]), count: 1 }],
    stagedRecords: [{ _id: "stagedRecords:a", jobId, source: "pdl", kind: "account", key: "new.example", domain: "new.example", name: "New", industry: "Software" }],
  });
  records = await workspace();
  const { ctx } = await as(db, admin);
  const preview = () => db.insert("accessPreviews", { orgId: ORG, userId: admin, asUserId: AVERY, expiresAt: Date.now() + 60000 });
  const approve = () => fn("staging.approve").handler(ctx, { jobId, selection: {} });
  const id = await preview();
  await assert.rejects(approve(), /preview/);
  await db.delete(id);
  const { approvalJobId } = await approve();
  await preview();
  await fn("internal.staging.promote").handler(ctx, { jobId, approvalJobId, kind: "account", cursor: null, added: 0 });
  const page = await records.listRegister(ORG, "account", { limit: 10 });
  assert.ok(page.rows.some(r => r.values.domain === "new.example"));
});

test("a restricted manager's recent fills keep a manual review past daily imports, and leave out a search at picked accounts", async () => {
  const db = seed({ stagedRuns: [{ _id: "manual", orgId: ORG, jobId: "first" }] });
  for (let i = 0; i < 20; i++) await db.insert("stagedRuns", { orgId: ORG, jobId: String(i), newRows: { accounts: 0, contacts: 0 } });
  await db.insert("stagedRuns", { orgId: ORG, jobId: "picked", companies: [{ id: "acc_1", domain: "one.test", name: "One" }] });
  const { ctx } = await as(db, MORGAN);
  const fills = await fn("addRecords.recentFills").handler(ctx, {});
  assert.deepEqual(fills.map((f: { jobId: string }) => f.jobId), ["first"]);
});
