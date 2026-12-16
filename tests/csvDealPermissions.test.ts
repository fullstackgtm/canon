import assert from "node:assert/strict";
import test from "node:test";
import type { ObjectRule } from "../convex/lib/access.ts";
import { loadConvex, memoryDb } from "./convexHandlers.ts";

const handlers = loadConvex(["csvImports.ts", "backgroundJobs.ts", "deals.ts"], {
  "records.ts": real => ({ ...real, clientFor: ({ contactStream }: { contactStream?: string }) => ({
    listRegister: async (_org: string, object: string) => ({ rows: object === "contact"
      ? [{ id: "con_lee", stream: contactStream ?? null, values: { email: "lee@example.test" } }]
      : [{ id: "acc_acme", values: { name: "Acme", domain: "acme.test" } }] }),
  }) }),
}, { process: { env: {} } });
const csv = handlers["csvImports.ts"];
const input = { object: "deal", storageId: "file" };
const scope = { orgId: "org", userId: "manager" };

function workspace(file: string, rule: Omit<ObjectRule, "object"> = {}) {
  const db = memoryDb({
    users: [
      { _id: "manager", orgId: "org", role: "manager", isActive: true, clerkUserId: "caller", email: "manager@example.test", name: "Manager" },
      { _id: "rep", orgId: "org", role: "rep", isActive: true, clerkUserId: "rep", email: "rep@example.test", name: "Rep" },
    ],
    rolePermissions: [{ _id: "policy", orgId: "org", role: "manager", rules: [{ object: "deal", ...rule }] }],
    objectDefs: [{ _id: "def", orgId: "org", apiName: "deal", registryVersion: 1,
      customFields: [{ fieldId: "custom.score", apiName: "custom.score", label: "Score", type: "number" }] }],
    csvUploads: [{ _id: "claim", storageId: "file", orgId: "org" }],
  });
  let scheduled: unknown;
  let background = false;
  const invoke = async (ref: unknown, args: unknown) => {
    const [, module, name] = String(ref).split(".");
    return handlers[module + ".ts"][name].handler(ctx, args);
  };
  const ctx = {
    db: { ...db, system: { get: async () => null } }, auth: { getUserIdentity: async () => background ? null : { subject: "caller", tokenIdentifier: "caller" } },
    storage: { get: async () => new Blob([file]), delete: async () => {} },
    scheduler: { runAfter: async (_delay: number, _ref: unknown, args: unknown) => { scheduled = args; return "job"; } },
    runQuery: invoke, runMutation: invoke,
  };
  const run = async (mapping: (string | null)[], createCompanies = false, addOwners?: string[]) => {
    const { jobId } = await csv.start.handler(ctx, { ...input, mapping, createCompanies, addOwners });
    background = true;
    await csv.run.handler(ctx, scheduled);
    background = false;
    return db.get(jobId);
  };
  const write = (rows: unknown[]) => csv.writeDeals.handler({ db, scheduler: ctx.scheduler }, { ...scope, importId: "test", rows });
  return { db, ctx, run, write };
}

test("a read-only owner permits the CSV default but refuses explicit assignments just like manual create", async () => {
  const { db, ctx, run } = workspace([
    "Deal name,Close date,Stage,Owner",
    "Assigned,2026-12-15,Proposal,rep@example.test",
    "Self,2026-12-15,Proposal,manager@example.test",
    "Default,2026-12-15,Proposal,",
    "Unmatched,2026-12-15,Proposal,unknown@example.test",
  ].join("\n"), { fields: [{ apiName: "ownerId", level: "readOnly" }] });
  await assert.rejects(handlers["deals.ts"].create.handler(ctx, {
    name: "Manual", closeDate: "2026-12-15", stage: "proposal", primaryRepId: "rep",
  }), /ownerId/);
  const preview = await csv.preview.handler(ctx, input);
  const job = await run(preview.mapping);
  assert.equal(job?.status, "completed");
  assert.deepEqual(db.rows("deals").map(d => [d.name, d.primaryRepId]), [["Default", "manager"], ["Unmatched", "manager"]]);
  assert.deepEqual(structuredClone(preview.counts), { create: 2, update: 0, skip: 0, error: 2 });
});

const create = { kind: "create", row: 2, companyId: null, values: { name: "A", stage: "proposal", closeDate: "2026-12-15" } };

test("deal CSV checks permissions again before any ledger, column or ownership change", async () => {
  const { db, ctx, write } = workspace("Deal name,Close date,Stage,Owner\nA,2026-12-15,Proposal,rep@example.test");
  assert.equal((await csv.preview.handler(ctx, input)).counts.create, 1);
  assert.equal((await write([{ ...create, ownerId: "rep" }])).created, 1);
  const deal = db.rows("deals")[0];
  assert.equal(deal.primaryRepId, "rep");
  const update = { kind: "update", dealId: deal._id, companyId: null, columns: { products: ["Widget"] } };
  await db.patch("policy", { rules: [{ object: "deal", fields: ["ownerId", "amount", "custom.score", "contractLengthMonths"]
    .map(apiName => ({ apiName, level: "readOnly" })) }] });
  const before = db.checkpoint();
  const result = await write([
    { ...create, ownerId: "rep" },
    { ...update, row: 3, values: { name: "A", amount: 100 } },
    { ...update, row: 4, values: { name: "A", "custom.score": 9 } },
    { ...update, row: 5, values: { name: "A", nextStep: "Call" }, ownerId: "manager" },
    { ...update, row: 6, values: { name: "A", nextStep: "Call" }, columns: { contractLengthMonths: 12 } },
  ]);
  assert.deepEqual([...result.failed].map(f => f.row), [2, 3, 4, 5, 6]);
  assert.deepEqual([...result.streams], []);
  assert.deepEqual(db.checkpoint(), before);
  await db.patch("manager", { role: "admin" });
  assert.equal((await write([{ ...update, row: 3, values: { name: "A", amount: 100 }, ownerId: "manager" }])).updated, 1);
  assert.equal((await db.get(deal._id))?.primaryRepId, "manager");
});

test("a matched CSV deal can use read-only match keys while a create still needs create permission", async () => {
  const { db, ctx, run, write } = workspace("Deal name,Company,Amount,Stage,Close date\nA,Acme,150,,\nB,,200,Proposal,2026-12-15");
  await write([{ ...create, companyId: "acc_acme" }]);
  await db.patch("policy", { rules: [{ object: "deal", create: false, fields: ["name", "companyId"].map(apiName => ({ apiName, level: "readOnly" })) }] });
  const preview = await csv.preview.handler(ctx, input);
  assert.deepEqual(structuredClone(preview.counts), { create: 0, update: 1, skip: 0, error: 1 });
  assert.equal((await run(preview.mapping))?.status, "completed");
  assert.deepEqual(db.rows("deals").map(d => [d.name, d.companyId, d.amount]), [["A", "acc_acme", 15000]]);
  const dealId = db.rows("deals")[0]._id;
  const stale = { kind: "update", dealId, row: 2, companyId: "acc_acme", values: { name: "A", amount: 20000 } };
  await db.patch(dealId, { companyId: "other" });
  assert.equal((await write([stale])).failed.length, 1);
  assert.equal((await db.get(dealId))?.companyId, "other");
});

test("an import re-plans matched edits, contact links and new companies before writing any part of a denied row", async () => {
  const { db, ctx, run, write } = workspace([
    "Deal name,Company,Amount,Stage,Close date,Contacts",
    "A,,100,,,",
    "B,Newco,200,Proposal,2026-12-15,",
    "C,,300,Proposal,2026-12-15,lee@example.test",
    "D,,400,Proposal,2026-12-15,",
  ].join("\n"));
  await write([create]);
  const preview = await csv.preview.handler(ctx, { ...input, createCompanies: true });
  assert.deepEqual(structuredClone(preview.counts), { create: 3, update: 1, skip: 0, error: 0 });
  await db.patch("policy", { rules: [{ object: "deal", edit: false }, { object: "account", create: false }] });
  const job = await run(preview.mapping, true);
  assert.equal(job?.status, "completed");
  assert.deepEqual(db.rows("deals").map(d => [d.name, d.amount]), [["A", undefined], ["D", 40000]]);
  assert.equal(db.rows("canonEntities").length, 2);
});

test("deal imports use the current workspace role and stop on lost access or view-as", async () => {
  const { db, ctx, write } = workspace("Deal name,Stage,Close date\nA,Proposal,2026-12-15");
  await db.insert("orgRoles", { _id: "custom", orgId: "org", key: "ops", capabilities: ["imports.run"] });
  await db.insert("orgMemberships", { _id: "membership", userId: "manager", orgId: "org", role: "ops", isActive: true });
  assert.equal(await csv.permissions.handler(ctx, { object: "deal" }), null);
  assert.equal((await csv.permissions.handler(ctx, { object: "account" })).canAddMembers, false);
  await assert.rejects(csv.preview.handler(ctx, input), /deal/i);
  await assert.rejects(csv.start.handler(ctx, { ...input, mapping: ["name", "stage", "closeDate"] }), /deal/i);
  await assert.rejects(write([create]), /deal/i);
  await db.patch("custom", { capabilities: ["deals.write"] });
  await assert.rejects(write([create]), /import/i);
  await assert.rejects(csv.writeDealMembers.handler({ db }, { ...scope, rows: [{ row: 2, streamId: "s", members: [{ contactId: "person", role: "involved" }] }] }), /import/i);
  await db.patch("custom", { capabilities: ["imports.run", "deals.write"] });
  assert.equal((await csv.preview.handler(ctx, input)).counts.create, 1);
  await db.patch("membership", { role: "manager" });
  await db.patch("policy", { rules: [{ object: "deal", fields: [{ apiName: "amount", level: "hidden" }] }] });
  await assert.rejects(csv.preview.handler(ctx, input), /role/i);
  await assert.rejects(write([create]), /role/i);
  await db.patch("membership", { role: "admin" });
  await db.insert("accessPreviews", { userId: "manager", orgId: "org", asUserId: "rep", expiresAt: Date.now() + 60_000 });
  await assert.rejects(write([create]), /preview/i);
  await db.patch("membership", { isActive: false });
  await assert.rejects(write([create]), /import/i);
  assert.deepEqual([db.rows("deals").length, db.rows("backgroundJobs").length], [0, 0]);
});

test("deal import ownership is checked before automatic companies, deal creation and stage outcomes", async () => {
  for (const auto of [true, false]) for (const attribute of ["amount", "ownerId", "probability"]) {
    const { db, ctx, run } = workspace("Deal name,Stage,Close date,Amount,Company\nNorth,Proposal,2026-12-15,200," + (auto ? "Newco" : ""));
    const plan = await csv.preview.handler(ctx, { ...input, createCompanies: true });
    assert.equal(plan.counts.create, 1);
    const invoke = ctx.runMutation;
    ctx.runMutation = async (ref, args) => {
      if (String(ref).endsWith(auto ? ".writeAutoCompanies" : ".writeDeals")) {
        await db.insert("canonFieldOwnership", { orgId: "org", sourceKind: "import", attribute, allowed: false });
      }
      return invoke(ref, args);
    };
    assert.match(String((await run(plan.mapping, true))?.detail), new RegExp("1 failed.*" + attribute));
    await db.insert("csvUploads", { orgId: "org", storageId: "file" });
    assert.equal((await csv.preview.handler(ctx, { ...input, createCompanies: true })).counts.error, 1);
    for (const table of ["deals", "canonEntities", "canonExternalIds", "facts", "ledgerEntries", "recordRows", "orgOnboardingSteps"]) assert.deepEqual(db.rows(table), []);
  }
});

test("an approved unknown owner needs a permitted deal assignment before adding a member", async () => {
  const { db, ctx, run } = workspace("Deal name,Amount,Owner\nNorth,200,unlisted@north.test");
  await db.patch("manager", { role: "admin" });
  await csv.writeDeals.handler(ctx, { ...scope, importId: "prior", rows: [
    { kind: "create", row: 2, companyId: null, values: { name: "North", stage: "proposal", closeDate: "2026-12-15" } },
  ] });
  const plan = await csv.preview.handler(ctx, { ...input, createCompanies: true });
  assert.equal(plan.counts.update, 1);
  assert.deepEqual([...plan.newOwners], ["unlisted@north.test"]);
  const before = structuredClone(db.rows("users"));
  const invoke = ctx.runMutation;
  ctx.runMutation = async (ref, args) => {
    if (String(ref).endsWith(".resolveOwners")) {
      await db.insert("canonFieldOwnership", { orgId: "org", sourceKind: "import", attribute: "ownerId", allowed: false });
    }
    return invoke(ref, args);
  };
  const denied = await run(plan.mapping, false, [...plan.newOwners]);
  assert.match(String(denied?.error ?? denied?.detail), /ownerId/);
  assert.deepEqual(db.rows("users"), before);
  assert.equal(db.rows("deals")[0].amount, undefined);
  const fallback = await csv.preview.handler(ctx, { ...input, createCompanies: true });
  assert.deepEqual([...fallback.newOwners], []);
  assert.equal(fallback.counts.update, 1);
  assert.match(String((await run(plan.mapping, true))?.detail), /0 failed/);
  assert.equal(db.rows("deals")[0].amount, 20000);
  assert.equal(db.rows("deals")[0].primaryRepId, scope.userId);
});

test("a derived outcome denial keeps a matched deal's fields and products unchanged", async () => {
  const { db, write } = workspace("");
  await write([create]);
  const dealId = db.rows("deals")[0]._id;
  await db.insert("canonFieldOwnership", { orgId: "org", sourceKind: "import", attribute: "isWon", allowed: false });
  const before = db.checkpoint();
  const result = await write([{
    kind: "update", row: 2, dealId, companyId: null, values: { name: "A", forecastCategory: "closed_won" }, columns: { products: ["Widget"] },
  }]);
  assert.match(result.failed[0].message, /isWon/);
  assert.deepEqual(db.checkpoint(), before);
});

test("CSV deal roles reject contacts merged or archived between matching and assignment", async () => {
  for (const change of ["active", "merged", "archived"]) {
    const { db, ctx, run } = workspace("Deal name,Stage,Close date,Contacts\nA,Proposal,2026-12-15,lee@example.test:champion");
    const streamId = await db.insert("canonEntities", { orgId: "org", entityType: "contact", projectionId: change === "merged" ? "con_lee" : "csv:old:2" });
    if (change !== "merged") Object.assign(ctx, { contactStream: streamId });
    const invoke = ctx.runMutation;
    ctx.runMutation = async (ref, args) => {
      if (String(ref).endsWith(".writeDealMembers")) {
        if (change === "merged") await db.patch(streamId, { mergedInto: "survivor" });
        if (change === "archived") await db.insert("recordRows", { orgId: "org", object: "contact", streamId, lifecycle: { status: "deleted" } });
      }
      return invoke(ref, args);
    };
    const job = await run((await csv.preview.handler(ctx, input)).mapping);
    assert.match(String(job?.detail), change === "active" ? /0 failed/ : /1 failed.*(merged|no longer active)/, change);
    const links = db.rows("associations").filter(e => e.association === "deal_contact");
    assert.deepEqual(links.map(e => e.toId), change === "active" ? ["con_lee"] : []);
  }
});
