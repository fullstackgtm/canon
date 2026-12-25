import assert from "node:assert/strict";
import test from "node:test";
import { applyEdgeCommand, type EdgeStore } from "../convex/lib/objects/associations.ts";
import { importIdOf } from "../convex/lib/objects/csvImport.ts";
import { createHttpRecordClient } from "../convex/lib/recordClient.ts";
import type { ObjectRule } from "../convex/lib/access.ts";
import { loadConvex, memoryDb } from "./convexHandlers.ts";

const handlers = loadConvex(["csvImports.ts", "backgroundJobs.ts", "ledgerFeed.ts", "permissions.ts", "associations.ts"], {
  "records.ts": real => ({ ...real, clientFor: ({ client }: { client: unknown }) => client }),
}, { process: { env: {} } });
const csv = handlers["csvImports.ts"];
const scope = { orgId: "org", userId: "ada" };
const sources = { company: "single", companies: "list" };
const history = { importId: "demo", emailColumn: 0, companyColumn: 1, composite: [], lists: [] };
const company = { id: "acc_north", values: { name: "North", domain: "north.test" }, stream: null, updatedAt: 1 };
const prior = { id: "acc_south", values: { name: "South", domain: "south.test" }, stream: null, updatedAt: 1 };
const person = { id: "con_lee", values: { fullName: "Lee", email: "lee@north.test" }, stream: null, updatedAt: 1, accountId: prior.id };
const lock = (object: string, apiName: string): ObjectRule => ({ object, fields: [{ apiName, level: "readOnly" }] });
type Row = { id: string; values: Record<string, string>; additionalEmails?: string[]; stream: string | null; updatedAt: number; accountId?: string; fieldUpdatedAt?: Record<string, number> };

function workspace(rules: ObjectRule[] = [], file: BlobPart = "") {
  const register: Record<string, Row[]> = { account: [company, prior], contact: [person] };
  const db = memoryDb({
    users: [
      { _id: "ada", orgId: "org", name: "Ada", role: "manager", isActive: true, clerkUserId: "caller" },
      { _id: "rep", orgId: "org", name: "Rep", role: "rep", isActive: true, clerkUserId: "rep" },
    ],
    csvUploads: [{ _id: "claim", orgId: "org", storageId: "file" }],
    rolePermissions: [{ _id: "policy", orgId: "org", role: "manager", rules }],
  });
  let scheduled: unknown;
  let closing: unknown;
  let background = false;
  const invoke = async (ref: unknown, args: unknown) => {
    const [, module, name] = String(ref).split(".");
    return handlers[module + ".ts"][name].handler(ctx, args);
  };
  const ctx = {
    db: { ...db, system: { get: async () => null } }, runQuery: invoke, runMutation: invoke,
    auth: { getUserIdentity: async () => background ? null : { subject: "caller", tokenIdentifier: "caller" } },
    storage: { get: async () => new Blob([file]), delete: async () => {} },
    scheduler: { runAfter: async (_delay: number, ref: unknown, args: unknown) => { if (String(ref).endsWith(".closeAbandoned")) closing = args; else scheduled = args; return "scheduled"; } },
    client: {
      mode: "http",
      getContact: async (_org: string, id: string) => {
        const row = register.contact.find(r => r.id === id);
        return row && { ...row, fieldUpdatedAt: row.fieldUpdatedAt ?? {} };
      },
      csvCompanyContacts: async (_org: string, _importId: string, _fileRows: number): Promise<string[]> => [],
      nudgeProjector: async (_org: string, heads: Record<string, number>) => heads,
      listRegister: async (org: string, object: string, req: { filter: { field: string; value: string[] }[] }) => {
        assert.equal(org, scope.orgId);
        const { field, value } = req.filter[0];
        return { rows: register[object].filter(row => value.includes(field === "id" ? row.id : row.values[field]) ||
          (field === "email" && row.additionalEmails?.some(email => value.includes(email))))
          .map(row => ({ ...row, values: { ...row.values, additionalEmails: row.additionalEmails } })) };
      },
    },
  };
  const upload = async () => {
    if (!db.rows("csvUploads").length) await db.insert("csvUploads", { orgId: "org", storageId: "file" });
  };
  const preview = async (object: string) => {
    await upload();
    return csv.preview.handler(ctx, { object, storageId: "file", createCompanies: true });
  };
  const run = async (object: string, mapping: (string | null)[], createCompanies = true, addOwners?: string[], more: object = {}) => {
    await upload();
    const { jobId } = await csv.start.handler(ctx, { object, mapping, storageId: "file", createCompanies, addOwners, ...more });
    background = true;
    await csv.run.handler(ctx, scheduled);
    background = false;
    return db.get(jobId);
  };
  /** Runs the close scheduled when the import began to wait. */
  const close = () => csv.closeAbandoned.handler(ctx, closing);
  return { db, ctx, preview, run, register, close };
}

test("CSV preview reports whole-file Windows-1252 fallback without treating it as a row problem", async () => {
  const excel = new Blob(["Email,Jos", Uint8Array.of(0xe9), " O", Uint8Array.of(0x92), "Neil\na@example.com,A"]);
  const legacy = await workspace([], excel).preview("contact");
  assert.equal(legacy.header[1], "José O’Neil");
  assert.equal(legacy.counts.create, 1);

  const utf8 = "Email,Name\na@example.com,José";
  const joined = new Blob([utf8, "\nb@example.com,O", Uint8Array.of(0x92), "Neil"]);
  const mixed = await workspace([], joined).preview("contact");
  assert.match(mixed.encodingWarning, /Windows-1252/);
  assert.equal(mixed.counts.create, 2);
  assert.equal(mixed.problems.length, 0);
  assert.equal((await workspace([], utf8).preview("contact")).encodingWarning, undefined);
});

test("a planned company create that resolves to a ledger record requires edit before claiming the file identity", async () => {
  const { db, ctx } = workspace();
  const write = (importId: string, industry: string) => csv.writeBatch.handler(ctx, { ...scope, importId, object: "account", rows: [
    { kind: "create", row: 2, key: "north.test", values: { name: "North", domain: "north.test", industry } },
  ] });
  assert.equal((await write("first", "Sales")).created, 1);
  assert.equal((await write("first", "Sales")).unchanged, 1);
  for (const rule of [{ object: "account", edit: false }, lock("account", "industry")]) {
    await db.patch("policy", { rules: [rule] });
    const before = db.checkpoint();
    assert.match((await write("another", "Tech")).failed[0].message, /edit|industry/);
    assert.deepEqual(db.checkpoint(), before);
  }
  await db.patch("ada", { role: "admin" });
  assert.equal((await write("another", "Tech")).updated, 1);
  const foreign = await db.insert("canonEntities", { orgId: "other", entityType: "account" });
  const wrongType = await db.insert("canonEntities", { orgId: "org", entityType: "contact" });
  const before = db.checkpoint();
  const rows = [foreign, wrongType].map((stream, i) => ({
    kind: "update", row: i + 2, key: company.values.domain, values: { industry: "Unrelated" },
    match: { recordId: company.id, stream, snapshot: { id: company.id, ...company.values, updatedAt: 1 } },
  }));
  assert.equal((await csv.writeBatch.handler(ctx, { ...scope, object: "account", importId: "stale", rows })).failed.length, 2);
  assert.deepEqual(db.checkpoint(), before);
});

test("company links and their automatic companies are checked before promoting an unworked person", async () => {
  const { db, preview, run } = workspace([], "Email,Title,Company,Companies\nlee@north.test,CEO,north.test,other.test");
  const allowed = await preview("contact");
  assert.equal(allowed.counts.update, 1);
  for (const rule of [
    { object: "contact", edit: false }, lock("contact", "title"), lock("contact", "accountId"),
    { object: "account", create: false }, lock("account", "domain"),
  ]) {
    await db.patch("policy", { rules: [rule] });
    assert.equal((await preview("contact")).counts.error, 1);
  }
  const job = await run("contact", allowed.mapping);
  assert.equal(job?.status, "completed");
  assert.match(String(job?.detail), /domain is read-only/);
  assert.equal(db.rows("canonEntities").length, 0);
});

test("a role narrowed during matching cannot see the completed preview", async () => {
  const { ctx, db, preview } = workspace([], "Email,Company\nlee@north.test,north.test");
  const list = ctx.client.listRegister;
  ctx.client.listRegister = async (org, object, request) => {
    const result = await list(org, object, request);
    await db.patch("policy", { rules: [{ object: "contact", visibility: "own" }] });
    return result;
  };
  await assert.rejects(preview("contact"), /role/);
  assert.deepEqual(db.rows("canonEntities"), []);
});

test("a source denial beyond the first 500 workspace rules still protects submitted contact fields", async () => {
  const { db, preview, run } = workspace([], "Email,Title\nlee@north.test,CEO");
  for (let i = 0; i < 500; i++) {
    await db.insert("canonFieldOwnership", { orgId: "org", entityType: "account", sourceKind: "user", attribute: "custom.field" + i, allowed: true });
  }
  await db.insert("canonFieldOwnership", { orgId: "org", sourceKind: "import", entityType: "contact", attribute: "title", allowed: false });
  const plan = await preview("contact");
  assert.equal(plan.counts.error, 1);
  assert.match(String((await run("contact", plan.mapping))?.detail), /1 failed.*title/);
  assert.deepEqual(db.rows("canonEntities"), []);
});

test("a stale register match cannot split values and company links across two people", async () => {
  for (const cell of ["north.test", "Newco"]) for (const worked of [false, true]) {
    const { db, ctx, preview, run, register } = workspace([], "Email,Title,Company\nlee@north.test,CEO," + cell);
    if (worked) {
      const email = "old@north.test";
      const first = await csv.writeBatch.handler(ctx, { ...scope, object: "contact", importId: "first", rows: [
        { kind: "create", row: 2, key: email, values: { fullName: person.values.fullName, email } },
      ] });
      register.contact = [{ ...person, stream: first.streams[0].streamId }];
    }
    const holder = await csv.writeBatch.handler(ctx, { ...scope, object: "contact", importId: "other", rows: [
      { kind: "create", row: 2, key: person.values.email, values: { fullName: "Other person", email: person.values.email } },
    ] });
    assert.equal(holder.created, 1);
    const businessRows = () => db.checkpoint().entries.filter(([, e]) => !["backgroundJobs", "csvUploads", "csvFailurePages", "csvImportRuns"].includes(e.table));
    const before = businessRows();
    const plan = await preview("contact");
    assert.equal(plan.counts.error, 1);
    assert.match(String((await run("contact", plan.mapping))?.detail), /1 failed/);
    assert.deepEqual(businessRows(), before);
  }
});

test("one row cannot claim another person's primary email as an alias before their company link is written", async () => {
  const { db, preview, run } = workspace([], [
    "Email,Full Name,Additional Emails,Title,Company",
    "other@north.test,Other,LEE@north.test,Engineer,",
    "lee@north.test,Lee,,CEO,north.test",
  ].join("\n"));
  const plan = await preview("contact");
  assert.equal(plan.counts.error, 2);
  assert.match(String((await run("contact", plan.mapping))?.detail), /2 failed/);
  for (const table of ["canonEntities", "canonExternalIds", "ledgerEntries", "associations"]) assert.deepEqual(db.rows(table), []);
});

test("import ownership is checked before claiming an identity, including at automatic company creation", async () => {
  for (const [object, attribute] of [["account", "domain"], ["contact", "title"]]) {
    const { db, ctx, preview, run } = workspace([], "Email,Title,Company\nlee@north.test,VP,new.test");
    const plan = await preview("contact");
    assert.equal(plan.counts.update, 1);
    const invoke = ctx.runMutation;
    ctx.runMutation = async (ref, args) => {
      if (String(ref).endsWith(".writeAutoCompanies")) {
        await db.insert("canonFieldOwnership", { orgId: "org", sourceKind: "import", entityType: object, attribute, allowed: false });
      }
      return invoke(ref, args);
    };
    assert.match(String((await run("contact", plan.mapping))?.detail), new RegExp("1 failed.*" + attribute));
    assert.equal((await preview("contact")).counts.error, 1);
    for (const table of ["canonEntities", "canonExternalIds", "canonFieldState", "facts", "ledgerEntries", "recordRows", "associations"]) assert.deepEqual(db.rows(table), []);
  }
});

test("a revoked link permission or merged target refuses every edge, including the contact's seed", async () => {
  const { db, ctx } = workspace([lock("contact", "accountId")]);
  await db.insert("canonEntities", { _id: "lee", orgId: "org", entityType: "contact" });
  const write = (primary: boolean) => csv.writeCompanyLinks.handler(ctx, { ...scope, sources, history, rows: [
    { row: 2, populated: "11", contactId: person.id, streamId: "lee", accountStreams: {}, seed: prior.id, links: primary
      ? [{ field: "company", op: "promote", targets: ["acc_old"] }]
      : [{ field: "companies", op: "add", targets: [company.id, "acc_old"] }] },
  ] });
  for (const primary of [true, false]) assert.match((await write(primary)).failed[0].message, /accountId/);
  await db.patch("policy", { rules: [] });
  await db.insert("canonEntities", { orgId: "org", entityType: "account", projectionId: "acc_old", mergedInto: "survivor" });
  for (const primary of [true, false]) assert.match((await write(primary)).failed[0].message, /merged/);
  assert.deepEqual(db.rows("canonExternalIds"), []);
  assert.equal(db.rows("ledgerEntries").length, 0);
});

test("activity imports check the concrete type, derived lookups and replays, without requiring edits on targets", async () => {
  const { db, ctx, preview, run } = workspace([
    { object: "account", edit: false }, lock("note", "accountId"), { object: "task", create: false },
  ], "Type,Subject,Company\nNote,Intro,north.test\nTask,Follow up,north.test");
  assert.equal((await preview("activity")).counts.error, 2);
  await db.patch("policy", { rules: [{ object: "account", edit: false }, lock("note", "accountId")] });
  const plan = await preview("activity");
  assert.equal(plan.counts.create, 1);
  assert.equal((await run("activity", plan.mapping))?.status, "completed");
  assert.deepEqual(db.rows("canonEntities").map(r => r.entityType), ["task", "association"]);
  const write = (object: string, values: Record<string, string>, targets: string[] = []) =>
    csv.writeRecords.handler(ctx, { ...scope, importId: "file", admitted: { [company.id]: null }, rows: [{ object, row: 2, values, targets, createdAt: null }] });
  assert.equal((await write("product", { name: "Gadget" })).created, 1);
  await db.patch("policy", { rules: [{ object: "product", edit: false }, lock("note", "accountId")] });
  const before = db.checkpoint();
  assert.match((await write("product", { name: "Changed" })).failed[0].message, /edit/);
  assert.match((await write("note", { body: "Intro", accountId: company.id }, [company.id])).failed[0].message, /accountId/);
  assert.equal((await write("task", { subject: "Call", dealId: "missing" }, ["missing"])).failed.length, 1);
  assert.equal((await write("task", { subject: "Call", accountId: "acc_missing" }, ["acc_missing"])).failed.length, 1);
  assert.equal((await write("task", { subject: "Call", ownerId: "inactive" })).failed.length, 1);
  assert.deepEqual(db.checkpoint(), before);
});

test("an activity cannot follow a shared alias or a register target merged before the save", async () => {
  const { db, ctx, preview, register, run } = workspace([], "Type,Subject,Person\nNote,Intro,lee@north.test");
  register.contact = ["one", "two"].map(id => ({
    ...person, id: "con_" + id, values: { email: id + "@north.test" }, additionalEmails: [person.values.email],
  }));
  assert.equal((await preview("activity")).counts.error, 1);
  const stream = await db.insert("canonEntities", { orgId: "org", entityType: "contact", projectionId: "csv:previous:2" });
  register.contact = [{ ...person, stream }];
  const plan = await preview("activity");
  assert.equal(plan.counts.create, 1);
  const invoke = ctx.runMutation;
  ctx.runMutation = async (ref, args) => {
    if (String(ref).endsWith(".writeRecords")) await db.patch(stream, { mergedInto: "survivor" });
    return invoke(ref, args);
  };
  assert.match(String((await run("activity", plan.mapping))?.detail), /1 failed/);
  assert.deepEqual(db.rows("canonEntities").map(row => row.entityType), ["contact"]);
  assert.deepEqual(db.rows("associations"), []);
});

test("each scheduled CSV writer refuses lost workspace membership, hidden fields and an active preview", async () => {
  const { db, ctx } = workspace();
  const writes = {
    writeBatch: { ...scope, importId: "demo", object: "account", rows: [{ kind: "create", row: 2, key: null, values: { name: "North" } }] },
    writeAutoCompanies: { ...scope, importId: "demo", rows: [] },
    writeCompanyLinks: { ...scope, sources, history, rows: [{ row: 2, populated: "11", contactId: person.id, accountStreams: {}, streamId: "lee", links: [{ field: "company", op: "promote", targets: [company.id] }] }] },
    writeRecords: { ...scope, importId: "demo", admitted: {}, rows: [{ object: "product", row: 2, values: { name: "Gadget" }, targets: [], createdAt: null }] },
  };
  // The deal writers have their own capability and fixtures in csvDealPermissions.test.ts.
  const writers = Object.keys(csv).filter(name => typeof csv[name].handler === "function" && name.startsWith("write") && !name.startsWith("writeDeal"));
  assert.deepEqual(writers.sort(), Object.keys(writes).sort());
  const refused = async (reason: RegExp) => {
    const before = db.checkpoint();
    for (const [name, args] of Object.entries(writes)) await assert.rejects(csv[name].handler(ctx, args), reason);
    assert.deepEqual(db.checkpoint(), before);
  };
  await db.patch("policy", { rules: [{ object: "contact", fields: [{ apiName: "title", level: "hidden" }] }] });
  await refused(/role/);
  await db.insert("orgMemberships", { _id: "membership", userId: "ada", orgId: "org", role: "rep", isActive: true });
  await refused(/import/i);
  await db.insert("orgRoles", { orgId: "org", key: "billing", capabilities: ["integrations.manage", "deals.write"] });
  await db.patch("membership", { role: "billing" });
  await refused(/import/i);
  await db.patch("membership", { role: "admin" });
  await db.insert("accessPreviews", { userId: "ada", orgId: "org", asUserId: "rep", expiresAt: Date.now() + 60_000 });
  await refused(/preview/i);
  await db.patch("membership", { isActive: false });
  await refused(/import/i);
});

test("a file can edit a delayed company only if the importer can edit, including under a different file identity", async () => {
  const { db, ctx, register, preview, run } = workspace([], "Name,Domain,Industry\nNorth,north.test,Sales");
  register.account = [];
  const { mapping } = await preview("account");
  await run("account", mapping);
  assert.equal(db.rows("canonEntities").length, 1);
  const ids = db.rows("canonExternalIds");
  const facts = db.rows("ledgerEntries");
  ctx.storage.get = async () => new Blob(["Name,Domain,Industry\nNorth,north.test,Tech"]);
  await db.patch("policy", { rules: [{ object: "account", edit: false }] });
  assert.equal((await preview("account")).counts.error, 1);
  assert.match(String((await run("account", mapping))?.detail), /cannot edit/);
  assert.deepEqual(db.rows("canonExternalIds"), ids);
  assert.deepEqual(db.rows("ledgerEntries"), facts);
  await db.patch("policy", { rules: [{ object: "account", create: false }] });
  assert.equal((await preview("account")).counts.update, 1);
  assert.match(String((await run("account", mapping))?.detail), /0 failed/);
  assert.equal(db.rows("canonEntities").length, 1);
});

test("losing access to the originating row before auto-creation leaves no company, identity, fact or edge", async () => {
  for (const rule of [lock("contact", "title"), lock("contact", "accountId"), { object: "contact", edit: false }]) {
    const { db, ctx, run } = workspace([], "Email,Title,Company\nlee@north.test,VP,new.test");
    const invoke = ctx.runMutation;
    let revoked = false;
    ctx.runMutation = async (ref, args) => {
      if (String(ref).endsWith(".writeAutoCompanies")) {
        revoked = true;
        await db.patch("policy", { rules: [rule] });
      }
      return invoke(ref, args);
    };
    const job = await run("contact", ["email", "title", "company"]);
    assert.ok(revoked);
    assert.match(String(job?.detail), /1 failed/);
    for (const table of ["canonEntities", "canonExternalIds", "canonFieldState", "ledgerEntries", "facts", "associations"]) assert.deepEqual(db.rows(table), []);
  }
});

test("an archived contact awaiting projection cannot create a company or claim an import identity", async () => {
  const { db, register, run } = workspace([], "Email,Company\nlee@north.test,Newco");
  const streamId = await db.insert("canonEntities", { orgId: "org", entityType: "contact", projectionId: person.id });
  await db.insert("recordRows", { orgId: "org", object: "contact", streamId, lifecycle: { status: "deleted" } });
  register.contact = [{ ...person, stream: streamId }];
  assert.match(String((await run("contact", ["email", "company"]))?.detail), /1 failed/);
  assert.deepEqual(db.rows("canonEntities").map(row => row.entityType), ["contact"]);
  for (const table of ["canonExternalIds", "facts", "ledgerEntries", "associations"]) assert.deepEqual(db.rows(table), []);
});

test("a deal retry accepts the original company stream and refuses a replacement by name or domain", async () => {
  for (const cell of ["north.test", "North"]) {
    const { db, register, preview, run } = workspace([], "Deal name,Stage,Close date,Amount,Company\nExpansion,Proposal,2026-12-15,200," + cell);
    register.account = [prior];
    const { mapping } = await preview("deal");
    // The company commits but is not visible in the register yet.
    assert.match(String((await run("deal", mapping))?.detail), /1 failed/);
    const original = db.rows("canonEntities").find(r => r.entityType === "account");
    assert.ok(original);
    register.account = [prior, { ...company, stream: "another" }];
    const retry = await preview("deal");
    assert.equal(retry.counts.error, 1);
    assert.match(retry.problems[0].message, /different company/);
    assert.match(String((await run("deal", mapping))?.detail), /1 failed/);
    assert.deepEqual(db.rows("deals"), []);
    register.account = [prior, { ...company, stream: original._id }];
    assert.match(String((await run("deal", mapping))?.detail), /0 failed/);
    assert.deepEqual(db.rows("deals").map(d => d.companyId), [company.id]);
  }
});

test("a contact waits for the created company even when a replacement has the same domain", async () => {
  const { db, ctx, register, run } = workspace([], "Email,Company\nlee@north.test,north.test");
  register.account = [prior];
  ctx.client.nudgeProjector = async (_org, heads) => {
    if (db.rows("canonEntities").some(r => r.entityType === "account")) register.account = [prior, { ...company, stream: "another" }];
    return heads;
  };
  const mapping = ["email", "company"];
  assert.match(String((await run("contact", mapping))?.detail), /1 failed/);
  assert.match(String((await run("contact", mapping))?.detail), /1 failed/);
  assert.deepEqual(db.rows("canonEntities").map(e => e.entityType), ["account"]);
  assert.deepEqual(db.rows("associations"), []);
  assert.ok(!db.rows("canonExternalIds").some(r => String(r.provider).includes(":links:")));
});

test("an exact primary email wins over an alias for both the field edit and the Company link", async () => {
  const { db, register, run } = workspace([], "Email,Title,Company\nlee@north.test,Director,North");
  register.contact.unshift({ ...person, id: "con_other", values: { email: "other@north.test" }, additionalEmails: [person.values.email] });
  assert.match(String((await run("contact", ["email", "title", "company"]))?.detail), /0 failed/);
  const contact = db.rows("canonEntities").find(e => e.entityType === "contact");
  assert.equal(contact?.projectionId, person.id);
  assert.equal(db.rows("canonFieldState").find(f => f.entityId === contact?._id && f.attribute === "title")?.value, "Director");
  assert.deepEqual(db.rows("associations").filter(e => e.primary).map(e => [e.fromId, e.toId]), [[person.id, company.id]]);
});

test("a merge between lookup and Company commit refuses the contact, seed or target without a receipt", async () => {
  for (const endpoint of ["contact", "seed", "target"]) {
    const { ctx, db, register, run } = workspace([], "Email,Company\nlee@north.test,North");
    const account = await db.insert("canonEntities", { orgId: "org", entityType: "account" });
    register.account = endpoint === "seed" ? [company, { ...prior, stream: account }] : [{ ...company, stream: account }, prior];
    const invoke = ctx.runMutation;
    let merged = false;
    ctx.runMutation = async (ref, args) => {
      if (String(ref).endsWith(".writeCompanyLinks")) {
        const contact = db.rows("canonEntities").find(e => e.entityType === "contact")!;
        await db.patch(endpoint === "contact" ? contact._id : account, { mergedInto: "survivor" });
        merged = true;
      }
      return invoke(ref, args);
    };
    const job = await run("contact", ["email", "company"]);
    assert.ok(merged, endpoint);
    assert.match(String(job?.detail), /1 failed.*merged/);
    assert.deepEqual(db.rows("associations"), []);
    assert.ok(!db.rows("canonExternalIds").some(r => String(r.provider).includes(":links:")));
  }
});

test("a recovered Company link is written once even when a later row already used its batch", async () => {
  const { db, register, run } = workspace([], "Email,Company\nlee@north.test,North\nkim@south.test,South");
  register.account = [prior];
  register.contact = [{ ...person, accountId: undefined }, { ...person, accountId: undefined, id: "con_kim", values: { email: "kim@south.test" } }];
  const linked = () => db.rows("associations").map(e => [e.fromId, e.toId, e.primary]);
  const receipts = () => db.rows("canonExternalIds").filter(r => String(r.provider).includes(":links:")).map(r => r.externalId);
  const mapping = ["email", "company"];
  assert.match(String((await run("contact", mapping))?.detail), /1 failed/);
  assert.deepEqual(linked(), [["con_kim", prior.id, true]]);
  assert.deepEqual(receipts(), ["3"]);
  const original = db.rows("canonEntities").find(r => r.entityType === "account");
  assert.ok(original);
  register.account.push({ ...company, stream: original._id });
  for (let i = 0; i < 2; i++) assert.match(String((await run("contact", mapping))?.detail), /0 failed/);
  assert.deepEqual(linked(), [["con_kim", prior.id, true], [person.id, company.id, true]]);
  assert.deepEqual(receipts(), ["3", "2"]);
});

test("a lost Company mutation reply cannot promote a replacement over a seller's later choice", async () => {
  const { ctx, db, register, run } = workspace([], "Email,Company\nlee@north.test,North");
  const mapping = ["email", "company"];
  const invoke = ctx.runMutation;
  ctx.runMutation = async (ref, args) => {
    const result = await invoke(ref, args);
    if (String(ref).endsWith(".writeCompanyLinks")) throw new Error("Lost reply");
    return result;
  };
  assert.match(String((await run("contact", mapping))?.error), /Lost reply/);
  const primary = () => db.rows("associations").filter(e => e.primary).map(e => e.toId);
  assert.deepEqual(primary(), [company.id]);
  assert.equal(db.rows("canonExternalIds").filter(r => String(r.provider).includes(":links:")).length, 1);
  ctx.runMutation = invoke;
  await handlers["associations.ts"].apply.handler(ctx, { ...scope, command: { op: "makePrimary", fromId: person.id, toId: prior.id } });
  register.account = [prior, { ...company, values: { name: "Renamed" } }, { ...company, id: "acc_replacement" }];
  assert.match(String((await run("contact", mapping))?.detail), /0 failed/);
  assert.deepEqual(primary(), [prior.id]);
  assert.deepEqual(db.rows("associations").map(e => e.toId).sort(), [company.id, prior.id]);
});

test("a mixed Companies list preserves the existing primary and a pre-upgrade Company stays complete", async () => {
  const mixed = workspace([], "Email,Company,Companies\nlee@north.test,North,South");
  assert.match(String((await mixed.run("contact", ["email", "company", "companies"]))?.detail), /0 failed/);
  assert.deepEqual(mixed.db.rows("associations").filter(e => e.primary).map(e => e.toId), [prior.id]);
  assert.equal(mixed.db.rows("associations").length, 2);
  const legacy = workspace([], "Email,Company\nlee@north.test,North");
  legacy.ctx.client.csvCompanyContacts = async () => [person.id];
  legacy.register.account = [prior];
  assert.match(String((await legacy.run("contact", ["email", "company"]))?.detail), /0 failed/);
  assert.deepEqual(legacy.db.rows("associations"), []);
  assert.ok(!legacy.db.rows("canonEntities").some(r => r.entityType === "account"));
});

test("pre-upgrade company receipts prevent replacement or duplication after a partial file", async () => {
  for (const object of ["deal", "contact"]) for (const cell of ["north.test", "North"]) {
    const file = (object === "deal" ? "Deal name,Stage,Close date,Company\nExpansion,Proposal,2026-12-15," : "Email,Company\nlee@north.test,") + cell;
    const { ctx, db, register, preview, run } = workspace([], file);
    const domain = cell === "north.test" ? cell : null;
    const saved = await csv.writeBatch.handler(ctx, {
      ...scope, object: "account", importId: importIdOf(object, file) + ".company",
      rows: [{ kind: "create", row: 2, key: domain, values: { name: cell, ...(domain ? { domain } : {}) } }],
    });
    assert.equal(saved.created, 1);
    const original = db.rows("canonEntities")[0]._id;
    await db.patch(original, { label: "Renamed" });
    register.account = [prior, { ...company, stream: "different" }];
    const plan = await preview(object);
    assert.equal(plan.counts.error, 1);
    assert.match(String((await run(object, plan.mapping))?.detail), /1 failed/);
    register.account = [prior];
    assert.match(String((await run(object, plan.mapping))?.detail), /1 failed/);
    assert.equal(db.rows("canonEntities").length, 1);
    assert.deepEqual(db.rows("deals"), []);
    register.account.push({ ...company, stream: original });
    assert.equal((await preview(object)).counts.error, 0);
  }
});

test("a displaced first company still reserves its contact's email on retry", async () => {
  for (const column of ["Company", "Companies"]) {
    const { db, register, preview, run } = workspace([], `Email,Title,${column}\nlee@north.test,First,North\nLEE@north.test,Second,South`);
    register.account = [prior];
    const { mapping } = await preview("contact");
    assert.match(String((await run("contact", mapping))?.detail), /1 failed/);
    register.account.push({ ...company, stream: "replacement" });
    const retry = await preview("contact");
    assert.equal(retry.counts.error, 1);
    assert.equal(retry.counts.skip, 1);
    assert.match(retry.problems[1].message, /Same email as row 2/);
    assert.match(String((await run("contact", mapping))?.detail), /1 failed/);
    assert.deepEqual(db.rows("canonEntities").map(e => e.entityType), ["account"]);
    assert.deepEqual(db.rows("associations"), []);
  }
});

test("two companies created from one row keep independent identities through projection", async () => {
  const { db, register, preview, run } = workspace([], "Email,Companies\nlee@north.test,North;South");
  register.account = [];
  const { mapping } = await preview("contact");
  assert.match(String((await run("contact", mapping))?.detail), /1 failed/);
  const accounts = db.rows("canonEntities").filter(e => e.entityType === "account");
  assert.equal(accounts.length, 2);
  const north = accounts.find(e => e.label === "North")!;
  const south = accounts.find(e => e.label === "South")!;
  register.account = [{ ...company, stream: south._id }, { ...prior, stream: north._id }];
  assert.equal((await preview("contact")).counts.error, 1);
  register.account = [{ ...company, stream: north._id }, { ...prior, stream: south._id }];
  assert.match(String((await run("contact", mapping))?.detail), /0 failed/);
  assert.deepEqual(db.rows("associations").map(e => e.toId).sort(), [company.id, prior.id]);
});

test("a mixed company batch checks each originating row before creating its account", async () => {
  const { db, ctx } = workspace([lock("contact", "title"), lock("deal", "amount")]);
  const contact = (row: number, cell: string, values: Record<string, string>) => ({
    cell, origin: { object: "contact", field: "company", fields: [{ field: "company", provider: sources.company, targets: [], streams: [], create: [cell] }],
      input: { kind: "create", row, key: values.email, values } },
  });
  const deal = (row: number, cell: string, amount?: number) => ({
    cell, origin: { object: "deal", input: { kind: "create", row, companyId: null, hasMembers: false,
      values: { name: cell, stage: "proposal", closeDate: "2026-12-15", ...(amount ? { amount } : {}) } } },
  });
  const result = await csv.writeAutoCompanies.handler(ctx, { ...scope, importId: "mixed", rows: [
    contact(2, "First", { email: "first@example.test", title: "VP" }),
    deal(3, "Second"),
    deal(4, "Third", 100),
    contact(5, "Fourth", { email: "fourth@example.test" }),
  ].map((request, row) => ({ ...request, row })) });
  assert.deepEqual([...result.failed].map(f => f.row), [0, 2]);
  assert.deepEqual([...result.streams].map(s => s.row), [1, 3]);
  assert.deepEqual(db.rows("canonEntities").map(e => e.label), ["Second", "Fourth"]);
});

test("an edit-only import links the existing contact once and preserves the name and later primary changes", async () => {
  const { db, ctx, register, preview, run } = workspace([
    { ...lock("contact", "fullName"), create: false }, { object: "account", edit: false, create: false },
  ], "Email,Title,Company,Alternate\nlee@north.test,CEO,north.test,east.test");
  register.account.push({ ...company, id: "acc_east", values: { name: "East", domain: "east.test" } });
  const plan = await preview("contact");
  assert.equal(plan.counts.update, 1);
  assert.equal((await run("contact", plan.mapping))?.status, "completed");
  assert.deepEqual(db.rows("associations").map(r => [r.fromId, r.toId, r.primary]), [[person.id, prior.id, false], [person.id, company.id, true]]);
  assert.equal(db.rows("canonFieldState").find(r => r.attribute === "fullName")?.value, "Lee");
  const ledger = db.rows("ledgerEntries").length;
  await run("contact", plan.mapping);
  assert.equal(db.rows("ledgerEntries").length, ledger);
  await handlers["associations.ts"].apply.handler(ctx, { ...scope, command: { op: "makePrimary", fromId: person.id, toId: prior.id } });
  const afterManualEdit = db.rows("ledgerEntries").length;
  assert.equal((await run("contact", plan.mapping))?.status, "completed");
  assert.deepEqual(db.rows("associations").map(r => [r.toId, r.primary]), [[prior.id, true], [company.id, false]]);
  assert.equal(db.rows("ledgerEntries").length, afterManualEdit);
  await run("contact", ["email", "title", null, "company"]);
  assert.deepEqual(db.rows("associations").filter(r => r.primary).map(r => r.toId), ["acc_east"]);
});

test("a legacy Company receipt preserves the manual primary without creating a replacement or suppressing an unfinished row", async () => {
  const { db, ctx, register, preview, run } = workspace([],
    "Email,Title,Company,Alternate\nlee@north.test,VP,former.test,north.test\nada@north.test,Co-founder,north.test,north.test");
  register.contact.push({ ...person, id: "con_ada", values: { fullName: "Ada", email: "ada@north.test" } });
  await handlers["associations.ts"].apply.handler(ctx, { ...scope, seed: company.id, command: { op: "link", fromId: person.id, toId: prior.id, primary: true } });
  ctx.client.csvCompanyContacts = async (org, file, fileRows) => {
    assert.equal(fileRows, 2);
    assert.equal(org, scope.orgId);
    assert.match(file, /^contact-[0-9a-f]{16}$/);
    return [person.id];
  };
  const { mapping } = await preview("contact");
  const primaries = () => db.rows("associations").filter(r => r.active && r.primary).map(r => [r.fromId, r.toId]);
  for (const columns of [mapping, ["email", "title", null, "company"]]) {
    const result = await run("contact", columns);
    assert.equal(result?.status, "completed");
    assert.match(String(result?.detail), /0 failed/);
    assert.deepEqual(primaries(), [[person.id, prior.id], ["con_ada", company.id]]);
    assert.equal(db.rows("canonEntities").some(r => r.entityType === "account"), false);
  }
});

test("legacy mixed columns keep an existing choice, while a fresh singular Company promotes the exact matched contact's alternate", async () => {
  const { db, ctx, register, preview, run } = workspace([], "Email,Title,Company,Companies\nlee@north.test,VP,north.test,south.test");
  await handlers["associations.ts"].apply.handler(ctx, { ...scope, seed: company.id, command: { op: "link", fromId: person.id, toId: prior.id, primary: true } });
  register.contact.push({ ...person, id: "con_duplicate", values: { email: "other@north.test" }, additionalEmails: [person.values.email] });
  const selected = () => db.rows("associations").filter(r => r.active && r.primary).map(r => [r.fromId, r.toId]);
  const full = (await preview("contact")).mapping;
  const secondary = ["email", "title", null, "companies"];
  for (const mapping of [secondary, secondary, full, full]) {
    assert.match(String((await run("contact", mapping))?.detail), /0 failed/);
    assert.deepEqual(selected(), [[person.id, prior.id]]);
  }
  assert.equal(db.rows("canonExternalIds").filter(r => String(r.provider).includes(":links:")).length, 2);
  ctx.storage.get = async () => new Blob(["Email,Title,Company\nlee@north.test,VP,north.test"]);
  const result = await run("contact", ["email", "title", "company"]);
  assert.match(String(result?.detail), /0 failed/);
  assert.deepEqual(selected(), [[person.id, company.id]]);
});

test("a missing workspace fails the history check before a register read can provision an empty one", async () => {
  const { db, ctx, preview, run } = workspace([], "Email,Company\nlee@north.test,north.test");
  await db.insert("canonEntities", { orgId: scope.orgId, entityType: "contact" });
  let provisioned = false;
  Object.assign(ctx.client, createHttpRecordClient({
    baseUrl: "https://records.test", token: "test",
    fetchImpl: async url => {
      if (String(url).endsWith("/healthz")) return Response.json({ ok: true, version: "1.60.0" });
      if (String(url).endsWith("/provision")) provisioned = true;
      return new Response("workspace not provisioned", { status: 404 });
    },
  }));
  await assert.rejects(preview("contact"), /retry/);
  assert.equal((await run("contact", ["email", "company"]))?.status, "failed");
  assert.equal(provisioned, false);
  assert.equal(db.rows("canonEntities").length, 1);
});

test("pending Company writes stop before side effects on a version mismatch and retry after service upgrade", async () => {
  const { db, ctx, preview, run } = workspace([], "Email,Title,Company\nlee@north.test,VP,north.test");
  const { mapping } = await preview("contact");
  const ready = ctx.client.csvCompanyContacts;
  let calls = 0;
  ctx.client.csvCompanyContacts = async () => { calls++; throw new Error("old service"); };
  await db.patch("policy", { rules: [{ object: "contact", visibility: "own" }] });
  await assert.rejects(preview("contact"), /role/);
  assert.equal(calls, 0);
  await db.patch("policy", { rules: [] });
  await assert.rejects(preview("contact"), /1\.60\.0.*retry/);
  const job = await run("contact", mapping);
  assert.equal(job?.status, "failed");
  assert.match(String(job?.error), /1\.60\.0.*retry/);
  assert.deepEqual(db.rows("canonEntities"), []);
  assert.deepEqual(db.rows("ledgerEntries"), []);
  assert.deepEqual(db.rows("associations"), []);
  ctx.client.csvCompanyContacts = ready;
  assert.equal((await run("contact", mapping))?.status, "completed");
  assert.deepEqual(db.rows("associations").filter(r => r.primary).map(r => r.toId), [company.id]);
});

test("a mixed row preserves the existing primary and remapping only Companies can add a new alternate", async () => {
  const { db, register, preview, run } = workspace([],
    "Email,Title,Company,Companies,Alternate\nlee@north.test,VP,north.test,east.test,west.test");
  const east = { ...company, id: "acc_east", values: { name: "East", domain: "east.test" } };
  register.account.push(east, { ...company, id: "acc_west", values: { name: "West", domain: "west.test" } });
  const { mapping } = await preview("contact");
  const links = () => db.rows("associations").map(r => [r.toId, r.primary]);
  await run("contact", mapping);
  assert.deepEqual(links(), [[prior.id, true], [company.id, false], [east.id, false]]);
  register.account[2] = { ...east, values: { name: "Former", domain: "former.test" } };
  register.account.push({ ...east, id: "acc_replacement" });
  assert.equal((await run("contact", mapping))?.status, "completed");
  assert.deepEqual(links(), [[prior.id, true], [company.id, false], [east.id, false]]);
  await run("contact", ["email", "title", "company", null, "companies"]);
  assert.deepEqual(links(), [[prior.id, true], [company.id, false], [east.id, false], ["acc_west", false]]);
});

test("dropping an unresolved Companies column cannot turn the same Company into a promotion", async () => {
  const { db, ctx, run } = workspace([], "Email,Company,Companies\nlee@north.test,north.test,Missing");
  await handlers["associations.ts"].apply.handler(ctx, { ...scope, seed: company.id, command: { op: "link", fromId: person.id, toId: prior.id, primary: true } });
  const before = structuredClone(db.rows("associations"));
  assert.match(String((await run("contact", ["email", "company", "companies"], false))?.detail), /1 failed/);
  assert.equal(db.rows("canonExternalIds").some(r => String(r.provider).includes(":links:")), false);
  assert.match(String((await run("contact", ["email", "company", null], false))?.detail), /0 failed/);
  assert.deepEqual(db.rows("associations"), before);
});

test("a legacy mixed file still respects a removal when only Company is mapped on the first replay", async () => {
  const { db, ctx, run } = workspace([], "Email,Title,Company,Companies\nlee@north.test,VP,north.test,south.test");
  await handlers["associations.ts"].apply.handler(ctx, { ...scope, seed: company.id, command: { op: "link", fromId: person.id, toId: prior.id, primary: true } });
  await handlers["associations.ts"].apply.handler(ctx, { ...scope, command: { op: "unlink", fromId: person.id, toId: company.id } });
  const before = structuredClone(db.rows("associations"));
  for (const column of [null, "companies"]) {
    assert.match(String((await run("contact", ["email", "title", "company", column]))?.detail), /0 failed/);
    assert.deepEqual(db.rows("associations"), before);
  }
});

test("an accepted custom list protects a seller's removal when the same file next maps only Company", async () => {
  const { db, ctx, run } = workspace([], "Email,Title,Company,Offices\nlee@north.test,VP,north.test,south.test");
  const change = handlers["associations.ts"].apply;
  await change.handler(ctx, { ...scope, seed: company.id, command: { op: "link", fromId: person.id, toId: prior.id, primary: true } });
  await change.handler(ctx, { ...scope, command: { op: "unlink", fromId: person.id, toId: company.id } });
  const before = structuredClone(db.rows("associations"));
  for (const [single, list] of [[null, "companies"], ["company", null], ["company", "companies"]]) {
    assert.match(String((await run("contact", ["email", "title", single, list]))?.detail), /0 failed/);
    assert.deepEqual(db.rows("associations"), before);
  }
  assert.equal(db.rows("canonExternalIds").filter(r => String(r.provider).includes(":links:")).length, 2);
});

test("a successful list receipt protects a removal even after that column goes back to Title", async () => {
  const file = "Email,Company,Title\nlee@north.test,north.test,south.test";
  const { db, ctx, run } = workspace([], file);
  const change = handlers["associations.ts"].apply;
  await change.handler(ctx, { ...scope, seed: company.id, command: { op: "link", fromId: person.id, toId: prior.id, primary: true } });
  await change.handler(ctx, { ...scope, command: { op: "unlink", fromId: person.id, toId: company.id } });
  const before = structuredClone(db.rows("associations"));
  for (const mapping of [["email", null, "companies"], ["email", "company", "title"], ["email", "company", "companies"]]) {
    assert.match(String((await run("contact", mapping, false))?.detail), /0 failed/);
    assert.deepEqual(db.rows("associations"), before);
  }
  const fresh = workspace([], file);
  assert.match(String((await fresh.run("contact", ["email", "company", "title"]))?.detail), /0 failed/);
  assert.deepEqual(fresh.db.rows("associations").filter(e => e.primary).map(e => e.toId), [company.id]);
});

test("a previous multi-column list receipt still protects the primary, even with one blank column", async () => {
  const { db, ctx, run } = workspace([], "Email,Company,Title,Notes\nlee@north.test,north.test,south.test,");
  await handlers["associations.ts"].apply.handler(ctx, { ...scope, seed: company.id, command: { op: "link", fromId: person.id, toId: prior.id, primary: true } });
  const before = structuredClone(db.rows("associations"));
  const edge = before.find(e => e.toId === prior.id)!;
  // The old key included both columns mapped to Companies even though only Title had a value.
  await db.insert("canonExternalIds", { orgId: scope.orgId, provider: "csv:contact-0fa2cc5ac24a5f78:links:companies-e46b69be6e0e738c", externalId: "2", entityId: edge.streamId });
  await run("contact", ["email", "company", "title", null], false);
  assert.deepEqual(db.rows("associations"), before);
});

test("a legacy singular acceptance follows a merged contact to its survivor without changing the primary", async () => {
  const { db, ctx, register, preview, run } = workspace([], "Email,Company\nlee@north.test,north.test");
  const saved = await csv.writeBatch.handler(ctx, { ...scope, importId: "prior", object: "contact", rows: [
    { kind: "create", row: 2, key: person.values.email, values: person.values },
  ] });
  const stream = saved.streams[0].streamId;
  register.contact = [{ ...person, stream }];
  const loser = await db.insert("canonEntities", { orgId: "org", entityType: "contact", mergedInto: stream });
  await db.insert("canonExternalIds", { orgId: "org", provider: "record:contact", externalId: "con_old", entityId: loser });
  ctx.client.csvCompanyContacts = async () => ["con_old"];
  await handlers["associations.ts"].apply.handler(ctx, { ...scope, seed: company.id, command: { op: "link", fromId: person.id, toId: prior.id, primary: true } });
  const before = structuredClone(db.rows("associations"));
  const plan = await preview("contact");
  assert.match(String((await run("contact", plan.mapping))?.detail), /0 failed/);
  assert.deepEqual(db.rows("associations"), before);
  assert.equal(db.rows("canonExternalIds").some(r => String(r.provider).includes(":links:")), false);
});

test("a new person links to two new companies from one row even when the register projects the person late", async () => {
  const { db, ctx, register, preview, run } = workspace([{ object: "account", edit: false }],
    "Email,Full name,Companies\nlee@north.test,Lee,north.test;south.test");
  register.contact = register.account = [];
  let pendingCompany = true;
  let pendingContact = true;
  ctx.client.nudgeProjector = async (_org, heads) => {
    const records = db.rows("canonEntities");
    if (pendingCompany) {
      pendingCompany = false;
      return {};
    }
    if (records.filter(r => r.entityType === "account").length === 2) register.account = [company, prior].map(row => ({
      ...row, stream: records.find(r => r.label === row.values.domain)!._id,
    }));
    const stream = records.find(r => r.entityType === "contact")?._id;
    if (stream && pendingContact) {
      pendingContact = false;
      return {};
    }
    if (stream) register.contact = [{ ...person, accountId: "", stream }];
    return heads;
  };
  const plan = await preview("contact");
  const job = await run("contact", plan.mapping);
  assert.equal(job?.status, "completed");
  assert.deepEqual(db.rows("associations").map(r => [r.toId, r.primary]), [[company.id, true], [prior.id, false]]);
  assert.deepEqual(db.rows("orgOnboardingSteps").map(r => r.stepId), ["add_records"]);
});

test("additive imports preserve a seller removal even without receipts and when the targets coincide", async () => {
  const { db, ctx, run } = workspace([], "Email,Company,Companies\nlee@north.test,north.test,North;north.test");
  const change = (op: string) => handlers["associations.ts"].apply.handler(ctx, {
    ...scope, seed: prior.id, command: { op, fromId: person.id, toId: company.id },
  });
  await change("link");
  await change("unlink");
  const edges = structuredClone(db.rows("associations"));
  assert.match(String((await run("contact", ["email", "company", "companies"]))?.detail), /0 failed/);
  assert.deepEqual(db.rows("associations"), edges);
  assert.equal(db.rows("canonExternalIds").filter(r => String(r.provider).includes(":links:")).length, 2);
  ctx.storage.get = async () => new Blob(["Email,Company\nlee@north.test,north.test"]);
  await run("contact", ["email", "company"]);
  assert.deepEqual(db.rows("associations").filter(r => r.active).map(r => [r.toId, r.primary]), [[prior.id, false], [company.id, true]]);
});

test("a primary behind 200 removed edges cannot be shadowed by another primary", async () => {
  const { db, ctx } = workspace();
  await db.insert("canonEntities", { _id: "lee", orgId: "org", entityType: "contact" });
  for (let i = 0; i <= 200; i++) {
    await db.insert("associations", {
      orgId: scope.orgId, association: "contact_account", fromId: person.id, toId: i < 200 ? "acc_" + i : prior.id,
      active: i === 200, primary: i === 200, streamId: "edge" + i, createdAt: i,
    });
  }
  const before = db.checkpoint();
  const result = await csv.writeCompanyLinks.handler(ctx, { ...scope, sources, history, rows: [
    { row: 2, populated: "11", contactId: person.id, accountStreams: {}, streamId: "lee", links: [{ field: "companies", op: "add", targets: [company.id] }] },
  ] });
  assert.match(result.failed[0]?.message, /Too many/);
  assert.deepEqual(db.checkpoint(), before);
});

test("a concurrent list receipt cannot promote Company, including after a failed attempt and a retry", async () => {
  const { db, ctx } = workspace();
  const streamId = await db.insert("canonEntities", { orgId: "org", entityType: "contact" });
  const east = await db.insert("canonEntities", { orgId: "org", entityType: "account" });
  const row = { row: 2, populated: "11", contactId: person.id, accountStreams: { acc_east: east }, streamId, seed: prior.id };
  const single = { field: "company", op: "add", targets: [company.id] };
  const list = { field: "companies", op: "add", targets: ["acc_east"] };
  const write = (links: (typeof list)[]) => csv.writeCompanyLinks.handler(ctx, { ...scope, sources, history, rows: [{ ...row, links }] });
  const receipts = () => db.rows("canonExternalIds").filter(r => r.externalId === "2").map(r => r.provider);
  await write([list]);
  assert.deepEqual(receipts(), [sources.companies]);
  await db.patch(east, { mergedInto: "survivor" });
  await db.patch("policy", { rules: [lock("contact", "accountId")] });
  const before = db.checkpoint();
  assert.equal((await write([single, list])).failed.length, 1);
  assert.deepEqual(db.checkpoint(), before);
  await db.patch("policy", { rules: [] });
  assert.equal((await write([single, list])).failed.length, 0);
  assert.deepEqual(db.rows("associations").map(r => [r.toId, r.primary]), [[prior.id, true], ["acc_east", false], [company.id, false]]);
  assert.deepEqual(receipts(), [sources.companies, sources.company]);
  const after = db.checkpoint();
  await write([single, list]);
  assert.deepEqual(db.checkpoint(), after);
});

test("domain variants identify one new company and one deal per name, using the first spelling", async () => {
  const { db, ctx, register, preview, run } = workspace([], [
    "Deal name,Stage,Close date,Company",
    "Expansion,Proposal,2026-12-15,North.TEST",
    "Expansion,Proposal,2026-12-15,https://www.north.test/",
    "Renewal,Proposal,2026-12-15,north.test",
  ].join("\n"));
  register.account = [];
  ctx.client.nudgeProjector = async (_org, heads) => {
    const account = db.rows("canonEntities").find(e => e.entityType === "account");
    if (account) register.account = [{ ...company, stream: account._id }];
    return heads;
  };
  const plan = await preview("deal");
  assert.equal(plan.counts.create, 2);
  assert.equal(plan.counts.skip, 1);
  assert.match(plan.problems[0].message, /Same deal as row 2/);
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.match(String((await run("deal", plan.mapping))?.detail), /1 skipped.*0 failed/);
    assert.deepEqual(db.rows("canonEntities").filter(e => e.entityType === "account").map(e => e.label), ["North.TEST"]);
    assert.deepEqual(db.rows("deals").map(d => [d.name, d.companyId]), [["Expansion", company.id], ["Renewal", company.id]]);
  }
});

test("a stale register cannot revive an automatic company during planning or deal commit", async () => {
  for (const change of ["merge", "archive"]) {
    const { db, ctx, register, preview, run } = workspace([], "Deal name,Stage,Close date,Company\nExpansion,Proposal,2026-12-15,north.test");
    register.account = [];
    const { mapping } = await preview("deal");
    assert.match(String((await run("deal", mapping))?.detail), /1 failed/);
    const original = db.rows("canonEntities").find(e => e.entityType === "account");
    assert.ok(original);
    register.account = [{ ...company, stream: original._id }];
    assert.equal((await preview("deal")).counts.create, 1);
    const invoke = ctx.runMutation;
    ctx.runMutation = async (ref, args) => {
      if (String(ref).endsWith(".writeDeals")) {
        if (change === "merge") await db.patch(original._id, { mergedInto: "survivor" });
        else {
          const record = db.rows("recordRows").find(row => row.streamId === original._id);
          assert.ok(record);
          await db.patch(record._id, { lifecycle: { status: "deleted" } });
        }
      }
      return invoke(ref, args);
    };
    const job = await run("deal", mapping);
    assert.match(String(job?.detail), /1 failed/, change + ": " + job?.detail);
    assert.deepEqual(db.rows("deals"), []);
    assert.equal((await preview("deal")).counts.error, 1);
  }
});

test("an alias conflict on the first contact cannot release its email to a duplicate", async () => {
  const { db, register, preview, run } = workspace([], "Email,Additional Emails,Title\nlee@north.test,other@north.test,First\nLEE@north.test,,Second");
  register.contact.push({ ...person, id: "con_other", values: { email: "other@north.test" } });
  const plan = await preview("contact");
  assert.equal(plan.counts.error, 1);
  assert.equal(plan.counts.skip, 1);
  assert.match(String((await run("contact", plan.mapping))?.detail), /1 failed/);
  assert.deepEqual(db.rows("canonEntities"), []);
});

test("a company list preflights capacity and can replay 200 links with a bounded read", async () => {
  const { db, ctx } = workspace();
  const contactStream = await db.insert("canonEntities", { orgId: "org", entityType: "contact" });
  const ids = Array.from({ length: 200 }, (_, i) => "acc_" + i);
  for (const [i, toId] of ids.entries()) {
    await db.insert("associations", { orgId: scope.orgId, association: "contact_account", fromId: person.id,
      toId, active: true, primary: i === 0, streamId: "edge" + i, createdAt: i });
  }
  const query = ctx.db.query;
  let reads = 0;
  ctx.db.query = table => {
    if (table === "associations") reads++;
    return query(table);
  };
  const write = (companyIds: string[]) => csv.writeCompanyLinks.handler(ctx, {
    ...scope, sources, history, rows: [{ row: 2, populated: "11", contactId: person.id, streamId: contactStream, accountStreams: {}, links: [{ field: "companies", op: "add", targets: companyIds }] }],
  });
  assert.equal((await write(ids)).failed.length, 0);
  assert.ok(reads <= 2, String(reads));
  await db.delete(db.rows("canonExternalIds").find(r => r.provider === sources.companies)!._id);
  const before = db.checkpoint();
  assert.match((await write(["acc_new"])).failed[0].message, /Too many/);
  assert.deepEqual(db.checkpoint(), before);
  // A removed link whose company merged into another is that company's too: the row adds nothing.
  await db.patch(db.rows("associations")[199]._id, { active: false });
  const mergedInto = await db.insert("canonEntities", { orgId: "org", entityType: "account", projectionTable: "recordAccounts", projectionId: "acc_live" });
  await db.insert("canonEntities", { orgId: "org", entityType: "account", projectionId: ids[199], mergedInto });
  assert.equal((await write(["acc_live"])).failed.length, 0);
  assert.equal(db.rows("associations").filter(e => e.active).length, 199);
});

test("even a wholly failed list import protects a primary on remapping", async () => {
  const { db, run } = workspace([], "Email,Employer,Offices\nlee@north.test,north.test,Missing");
  assert.match(String((await run("contact", ["email", "company", "companies"], false))?.detail), /1 failed/);
  assert.match(String((await run("contact", ["email", "company", null], false))?.detail), /0 failed/);
  assert.deepEqual(db.rows("associations").filter(e => e.primary).map(e => e.toId), [prior.id]);
});

test("previews do not remember a list and a blank historical list permits a primary", async () => {
  const { db, run, preview } = workspace([], "Email,Company,Companies\nlee@north.test,north.test,");
  await preview("contact");
  assert.equal(db.rows("csvCompanyLists").length, 0);
  await run("contact", ["email", "company", "companies"]);
  assert.equal(db.rows("csvCompanyLists").length, 1);
  assert.equal((await csv.listColumns.handler({ db }, { orgId: "other", importId: db.rows("csvCompanyLists")[0].importId, emailColumn: 0 })).length, 0);
  assert.match(String((await run("contact", ["email", "company", null]))?.detail), /0 failed/);
  assert.deepEqual(db.rows("associations").filter(e => e.primary).map(e => e.toId), [company.id]);
});

test("a legacy link follows a merged contact before the survivor stream reaches the register", async () => {
  const { db, ctx, register, run } = workspace([], "Email,Company\nlee@north.test,Missing");
  const saved = await csv.writeBatch.handler(ctx, { ...scope, importId: "prior", object: "contact", rows: [
    { kind: "create", row: 2, key: person.values.email, values: person.values },
  ] });
  const stream = saved.streams[0].streamId;
  const loser = await db.insert("canonEntities", { orgId: "org", entityType: "contact", mergedInto: stream });
  for (const [externalId, entityId] of [["con_old", loser], [person.id, stream]]) {
    await db.insert("canonExternalIds", { orgId: "org", provider: "record:contact", externalId, entityId });
  }
  register.contact = [{ ...person, stream: null }];
  ctx.client.csvCompanyContacts = async () => ["con_old"];
  for (const create of [false, true]) {
    assert.match(String((await run("contact", ["email", "company"], create))?.detail), /0 failed/);
    assert.deepEqual(db.rows("canonEntities").filter(row => row.entityType === "account"), []);
    assert.deepEqual(db.rows("associations"), []);
  }
});

test("an additive Company receipt cannot turn a remapped alternate into the primary", async () => {
  const { db, register, run } = workspace([], "Email,Employer,Offices,Parent\nlee@north.test,north.test,east.test,east.test");
  register.account.push({ ...company, id: "acc_east", values: { name: "East", domain: "east.test" } });
  for (const mapping of [["email", "company", "companies", null], ["email", null, null, "company"]]) {
    assert.match(String((await run("contact", mapping))?.detail), /0 failed/);
    assert.deepEqual(db.rows("associations").filter(e => e.primary).map(e => e.toId), [prior.id]);
  }
});

test("a populated custom list protects a failed row when the retry drops its column", async () => {
  const { db, register, run } = workspace([], "Email,Employer,Offices\nother@north.test,north.test,south.test\nlee@north.test,north.test,Missing");
  register.contact.push({ ...person, id: "con_other", values: { email: "other@north.test" } });
  assert.match(String((await run("contact", ["email", "company", "companies"], false))?.detail), /1 failed/);
  assert.match(String((await run("contact", ["email", "company", null], false))?.detail), /0 failed/);
  assert.deepEqual(db.rows("associations").filter(e => e.fromId === person.id && e.primary).map(e => e.toId), [prior.id]);
});

test("a missing or deleted previous company is not seeded when importing a different primary", async () => {
  for (const status of ["absent", "deleted", "deleted with stream"]) {
    const { db, register, run } = workspace([], "Email,Company\nlee@north.test,North");
    register.account = [company];
    if (status !== "absent") {
      const streamId = await db.insert("canonEntities", { orgId: "org", entityType: "account", projectionId: prior.id });
      await db.insert("recordRows", { orgId: "org", object: "account", streamId, lifecycle: { status: "deleted" } });
      register.account.push({ ...prior, stream: status === "deleted" ? null : streamId });
    }
    const job = await run("contact", ["email", "company"]);
    assert.match(String(job?.detail), /0 failed/, status);
    assert.deepEqual(db.rows("associations").map(e => [e.toId, e.primary]), [[company.id, true]]);
  }
});

test("a singular Company request with no stream cannot link an archived contact or company", async () => {
  for (const object of ["account", "contact"]) for (const identity of ["projection", "record"]) {
    const { db, run } = workspace([], "Email,Company\nlee@north.test,North");
    const id = object === "account" ? company.id : person.id;
    const streamId = await db.insert("canonEntities", { orgId: "org", entityType: object, projectionId: identity === "projection" ? id : "csv:old:2" });
    if (identity === "record") await db.insert("canonExternalIds", { orgId: "org", provider: "record:" + object, externalId: id, entityId: streamId });
    await db.insert("recordRows", { orgId: "org", object, streamId, lifecycle: { status: "deleted" } });
    assert.match(String((await run("contact", ["email", "company"]))?.detail), /1 failed/, object + identity);
    assert.deepEqual(db.rows("associations"), []);
    assert.deepEqual(db.rows("ledgerEntries"), []);
    assert.ok(!db.rows("canonExternalIds").some(r => String(r.provider).includes(":links:")));
  }
});

test("an account archived after the contact update cannot become the primary through its register ID", async () => {
  const { ctx, db, run } = workspace([], "Email,Company\nlee@north.test,North");
  const streamId = await db.insert("canonEntities", { orgId: "org", entityType: "account", projectionId: company.id });
  const invoke = ctx.runMutation;
  ctx.runMutation = async (ref, args) => {
    if (String(ref).endsWith(".writeCompanyLinks")) {
      await db.insert("recordRows", { orgId: "org", object: "account", streamId, lifecycle: { status: "deleted" } });
    }
    return invoke(ref, args);
  };
  assert.match(String((await run("contact", ["email", "company"]))?.detail), /1 failed.*no longer active/);
  assert.deepEqual(db.rows("associations"), []);
  assert.ok(!db.rows("canonExternalIds").some(r => String(r.provider).includes(":links:")));
});

test("a merged former company hidden by projection still stops primary and additive writes", async () => {
  for (const field of ["company", "companies"]) {
    const { db, register, run } = workspace([], "Email,Company\nlee@north.test,North");
    register.account = [company];
    await db.insert("canonEntities", { orgId: "org", entityType: "account", projectionId: prior.id, mergedInto: "survivor" });
    assert.match(String((await run("contact", ["email", field]))?.detail), /1 failed.*merged/);
    assert.deepEqual(db.rows("associations"), []);
    assert.ok(!db.rows("canonExternalIds").some(r => String(r.provider).includes(":links:")));
  }
});

test("first Company imports can provision after unrelated deals but prior contacts require intact history", async () => {
  const { db, ctx, preview } = workspace([], "Email,Company\nlee@north.test,North");
  const modes: string[] = [];
  ctx.client.csvCompanyContacts = async (...args: unknown[]) => {
    modes.push(String(args[3]));
    if (args[3] !== "ifMissing") throw new Error("workspace not provisioned");
    return [];
  };
  await preview("contact");
  await db.insert("canonEntities", { orgId: "other", entityType: "contact" });
  await db.insert("canonEntities", { orgId: scope.orgId, entityType: "opportunity", projectionTable: "deals", projectionId: "deal" });
  await preview("contact");
  await db.insert("canonEntities", { orgId: scope.orgId, entityType: "contact" });
  await assert.rejects(preview("contact"), /previous Company links/);
  assert.deepEqual(modes, ["ifMissing", "ifMissing", "never"]);
});

test("choosing a former list as Company takes precedence over a second historical list", async () => {
  const { db, run } = workspace([], "Email,Employer,Offices\nlee@north.test,north.test,south.test");
  for (const mapping of [["email", "companies", null], ["email", null, "companies"], ["email", "company", null]]) {
    assert.match(String((await run("contact", mapping, false))?.detail), /0 failed/);
  }
  assert.deepEqual(db.rows("associations").filter(e => e.primary).map(e => e.toId), [company.id]);
});

test("a refused company link cannot set list history for later imports", async () => {
  for (const rule of [{ object: "contact", edit: false }, lock("contact", "accountId"), null]) {
    const { db, run } = workspace(rule ? [rule] : [], "Email,Employer,Offices\nlee@north.test,north.test,south.test");
    if (!rule) await db.insert("canonFieldOwnership", {
      orgId: "org", sourceKind: "import", entityType: "contact", attribute: "accountId", allowed: false,
    });
    assert.match(String((await run("contact", ["email", "company", "companies"], false))?.detail), /1 failed/);
    assert.equal(db.rows("csvCompanyLists").length, 0);
  }
});

test("choosing the existing primary in Company keeps that choice through CRM sync and replay", async () => {
  for (const existing of ["register", "crm"]) {
    const { db, ctx, run } = workspace([], "Email,Company\nlee@north.test,south.test");
    const store = (handlers["associations.ts"].edgeStore as unknown as (ctx: unknown) => EdgeStore)(ctx);
    const sync = (toId: string) => applyEdgeCommand(store, {
      orgId: scope.orgId, source: { kind: "salesforce", ref: "salesforce:lee" },
      actor: { kind: "integration", id: "salesforce" }, now: Date.now(),
    }, { op: "link", fromId: person.id, toId, primary: true });
    if (existing === "crm") await sync(prior.id);
    const upload = async () => assert.match(String((await run("contact", ["email", "company"], false))?.detail), /0 failed/);
    await upload();
    await sync(company.id);
    assert.ok(db.rows("associations").some(e => e.toId === company.id && e.active));
    const primary = () => db.rows("associations").filter(e => e.primary && e.active).map(e => e.toId);
    assert.deepEqual(primary(), [prior.id], existing);
    await upload();
    assert.deepEqual(primary(), [prior.id], existing);
  }
});

test("a domain guess made during projection is not a prior company", async () => {
  for (const start of ["new", "unlinked", "linked"]) for (const field of ["company", "companies"]) for (const interrupt of [true, false]) {
    const { db, ctx, register, run } = workspace([], "Email,Name,Employer\nlee@north.test,Lee,south.test");
    register.contact = start === "new" ? [] : [{ ...person, accountId: start === "linked" ? company.id : undefined }];
    ctx.client.nudgeProjector = async (_org, heads) => {
      const contact = db.rows("canonEntities").find(e => e.entityType === "contact");
      if (contact) register.contact = [{ ...person, stream: contact._id, accountId: company.id }];
      return heads;
    };
    const mapping = ["email", "fullName", field];
    if (interrupt) {
      const invoke = ctx.runMutation;
      ctx.runMutation = async (ref, args) => {
        if (String(ref).endsWith(".writeCompanyLinks")) throw new Error("Interrupted after projection");
        return invoke(ref, args);
      };
      assert.match(String((await run("contact", mapping, false))?.error), /Interrupted after projection/);
      assert.equal(register.contact[0].accountId, company.id);
      assert.deepEqual(db.rows("associations"), []);
      ctx.runMutation = invoke;
    }
    assert.match(String((await run("contact", mapping, false))?.detail), /0 failed/);
    const expected = start === "linked"
      ? [[company.id, field === "companies"], [prior.id, field === "company"]]
      : [[prior.id, true]];
    assert.deepEqual(db.rows("associations").map(e => [e.toId, e.primary]), expected, JSON.stringify({ start, field, interrupt }));
  }
});

test("retry after automatic company projection does not seed a domain guess from another row", async () => {
  for (const field of ["company", "companies"]) for (const email of ["lee@north.test", "lee@alias.test"]) {
    const { db, ctx, register, run } = workspace([], `Email,Name,Employer\n${email},Lee,south.test\npat@other.test,Pat,north.test`);
    register.account = [prior];
    register.contact = [{ ...person, additionalEmails: ["lee@alias.test"], accountId: undefined }];
    const invoke = ctx.runMutation;
    ctx.runMutation = async (ref, args) => {
      if (String(ref).endsWith(".writeBatch")) throw new Error("Interrupted before contact write");
      return invoke(ref, args);
    };
    ctx.client.nudgeProjector = async (_org, heads) => {
      const account = db.rows("canonEntities").find(e => e.entityType === "account");
      if (account) {
        register.account = [prior, { ...company, stream: account._id }];
        register.contact[0].accountId = company.id;
        if (db.rows("canonEntities").some(e => e.entityType === "contact")) {
          register.contact[0].values = { ...person.values, email };
        }
      }
      return heads;
    };
    const mapping = ["email", "fullName", field];
    assert.match(String((await run("contact", mapping))?.error), /Interrupted before contact write/);
    assert.equal(register.contact[0].accountId, company.id);
    assert.equal(db.rows("canonEntities").some(e => e.entityType === "contact"), false);
    ctx.runMutation = invoke;
    await run("contact", mapping);
    assert.deepEqual(db.rows("associations").filter(e => e.fromId === person.id).map(e => [e.toId, e.primary]), [[prior.id, true]]);
  }
});

test("an intervening register assignment outside the email domain survives an interrupted import", async () => {
  const { db, ctx, register, run } = workspace([], "Email,Name,Companies\nlee@north.test,Lee,north.test");
  register.contact = [{ ...person, accountId: undefined }];
  const invoke = ctx.runMutation;
  ctx.runMutation = async (ref, args) => {
    if (String(ref).endsWith(".writeCompanyLinks")) throw new Error("Interrupted before links");
    return invoke(ref, args);
  };
  const mapping = ["email", "fullName", "companies"];
  assert.match(String((await run("contact", mapping))?.error), /Interrupted before links/);
  ctx.runMutation = invoke;
  register.contact[0].accountId = prior.id;
  register.contact[0].fieldUpdatedAt = { accountId: 123 };
  assert.match(String((await run("contact", mapping))?.detail), /0 failed/);
  assert.deepEqual(db.rows("associations").map(e => [e.toId, e.primary]), [[prior.id, true], [company.id, false]]);
});

test("a register upsert assigning the email domain company before retry keeps that primary", async () => {
  const { db, ctx, register, run } = workspace([], "Email,Name,Companies\nlee@north.test,Lee,south.test");
  register.contact = [{ ...person, accountId: undefined }];
  const invoke = ctx.runMutation;
  ctx.runMutation = async (ref, args) => {
    if (String(ref).endsWith(".writeCompanyLinks")) throw new Error("Interrupted before links");
    return invoke(ref, args);
  };
  const mapping = ["email", "fullName", "companies"];
  assert.match(String((await run("contact", mapping))?.error), /Interrupted before links/);
  ctx.runMutation = invoke;
  register.contact[0].accountId = company.id;
  register.contact[0].fieldUpdatedAt = { accountId: 123 };
  assert.match(String((await run("contact", mapping))?.detail), /0 failed/);
  assert.deepEqual(db.rows("associations").map(e => [e.toId, e.primary]), [[company.id, true], [prior.id, false]]);
});

test("a stale register row with no stream cannot link an archived contact or company", async () => {
  for (const object of ["account", "contact"]) for (const identity of ["projection", "record"]) {
    const { db, run } = workspace([], "Email,Companies\nlee@north.test,North");
    const id = object === "account" ? company.id : person.id;
    const streamId = await db.insert("canonEntities", { orgId: "org", entityType: object, projectionId: identity === "projection" ? id : "csv:old:2" });
    if (identity === "record") await db.insert("canonExternalIds", { orgId: "org", provider: "record:" + object, externalId: id, entityId: streamId });
    await db.insert("recordRows", { orgId: "org", object, streamId, lifecycle: { status: "deleted" } });
    assert.match(String((await run("contact", ["email", "companies"]))?.detail), /1 failed/, object + identity);
    assert.match(JSON.stringify(db.rows("csvFailurePages")), /is archived in Canon|no longer active/, object + identity);
    assert.deepEqual(db.rows("associations"), []);
    assert.deepEqual(db.rows("ledgerEntries"), []);
  }
});

test("a deleted previous company does not block an active Companies target", async () => {
  const { db, run } = workspace([], "Email,Companies\nlee@north.test,North");
  const streamId = await db.insert("canonEntities", { orgId: "org", entityType: "account", projectionId: prior.id });
  await db.insert("recordRows", { orgId: "org", object: "account", streamId, lifecycle: { status: "deleted" } });
  assert.match(String((await run("contact", ["email", "companies"]))?.detail), /0 failed/);
  assert.deepEqual(db.rows("associations").map(e => [e.toId, e.primary]), [[company.id, true]]);
});

test("a merged register company matters only when seeding or explicitly requested", async () => {
  const { db, ctx } = workspace();
  await db.insert("canonEntities", { orgId: "org", entityType: "account", projectionId: prior.id, mergedInto: "survivor" });
  const contactStream = await db.insert("canonEntities", { orgId: "org", entityType: "contact" });
  const write = (target: string) => csv.writeCompanyLinks.handler(ctx, {
    ...scope, sources, history, rows: [{ row: 2, populated: "11", contactId: person.id, streamId: contactStream, accountStreams: {}, seed: prior.id, links: [{ field: "companies", op: "add", targets: [target] }] }],
  });
  assert.match((await write(company.id)).failed[0].message, /merged/);
  await db.insert("associations", { orgId: scope.orgId, association: "contact_account", fromId: person.id,
    toId: "acc_current", active: true, primary: true, streamId: "edge", createdAt: 1 });
  assert.match((await write(prior.id)).failed[0].message, /merged/);
  assert.equal((await write(company.id)).failed.length, 0);
  assert.deepEqual(db.rows("associations").map(e => [e.toId, e.primary]), [["acc_current", true], [company.id, false]]);
});

test("a new main company replaces the old one after its company merged into another the person is at", async () => {
  const { db, ctx } = workspace();
  const contactStream = await db.insert("canonEntities", { orgId: "org", entityType: "contact" });
  const write = (row: number, op: string, target: string) => csv.writeCompanyLinks.handler(ctx, { ...scope, sources, history, rows: [
    { row, populated: "01", contactId: person.id, streamId: contactStream, accountStreams: {}, links: [{ field: "company", op, targets: [target] }] },
  ] });
  await write(2, "promote", "acc_old");
  await write(3, "add", "acc_kept");
  const mergedInto = await db.insert("canonEntities", { orgId: "org", entityType: "account", projectionTable: "recordAccounts", projectionId: "acc_kept" });
  await db.insert("canonEntities", { orgId: "org", entityType: "account", projectionId: "acc_old", mergedInto });
  const main = () => db.rows("associations").filter(e => e.primary).map(e => e.toId);
  assert.equal((await write(4, "promote", company.id)).failed.length, 0);
  assert.deepEqual(main(), [company.id]);
  // The link made to the survivor itself, so it stays the main one when the merge is undone.
  assert.equal((await write(5, "promote", "acc_kept")).failed.length, 0);
  assert.deepEqual(main(), ["acc_kept"]);
});

test("Companies validates the original streams even when register IDs have no ledger lookup", async () => {
  for (const endpoint of ["contact", "target", "seed"]) {
    const { db, ctx, register, run } = workspace([], "Email,Companies\nlee@north.test,North");
    const entityType = endpoint === "contact" ? "contact" : "account";
    const stream = await db.insert("canonEntities", { orgId: "org", entityType, projectionId: "csv:old:2" });
    if (endpoint === "contact") register.contact = [{ ...person, stream }];
    else register.account = [company, prior].map(r => r.id === (endpoint === "seed" ? prior.id : company.id) ? { ...r, stream } : r);
    const invoke = ctx.runMutation;
    ctx.runMutation = async (ref, args) => {
      if (String(ref).endsWith(".writeCompanyLinks")) await db.patch(stream, { mergedInto: "survivor" });
      return invoke(ref, args);
    };
    const job = await run("contact", ["email", "companies"]);
    assert.match(String(job?.detail), /1 failed.*merged/, endpoint);
    assert.deepEqual(db.rows("associations"), []);
  }
});

test("Companies preserves an explicit register assignment made after planning in the same run", async () => {
  for (const previous of [undefined, "acc_before"]) {
    const { db, ctx, register, run } = workspace([], "Email,Name,Companies\nlee@north.test,Lee,south.test");
    register.contact = [{ ...person, accountId: previous }];
    register.account.push({ ...company, id: "acc_before", values: { name: "Before", domain: "before.test" } });
    const invoke = ctx.runMutation;
    ctx.runMutation = async (ref, args) => {
      const result = await invoke(ref, args);
      if (String(ref).endsWith(".writeBatch")) {
        register.contact[0].accountId = company.id;
        register.contact[0].fieldUpdatedAt = { accountId: 123 };
      }
      return result;
    };
    const job = await run("contact", ["email", "fullName", "companies"]);
    assert.match(String(job?.detail), /0 failed/);
    assert.deepEqual(db.rows("associations").map(e => [e.toId, e.primary]), [[company.id, true], [prior.id, false]]);
  }
});

test("a list remembered after planning protects populated cells even without a link receipt", async () => {
  for (const list of ["Missing", ""]) {
    const file = "Email,Employer,Offices\nlee@north.test,north.test," + list;
    const { db, ctx, run } = workspace([], file);
    const invoke = ctx.runMutation;
    ctx.runMutation = async (ref, args) => {
      if (String(ref).endsWith(".writeCompanyLinks")) {
        await csv.rememberList.handler(ctx, { ...scope, importId: importIdOf("contact", file), emailColumn: 0, column: 2 });
        assert.equal(db.rows("csvCompanyLists").length, 1);
      }
      return invoke(ref, args);
    };
    assert.match(String((await run("contact", ["email", "company", null], false))?.detail), /0 failed/);
    assert.deepEqual(db.rows("associations").filter(e => e.primary).map(e => e.toId), [list ? prior.id : company.id]);
    assert.equal(db.rows("canonExternalIds").some(e => String(e.provider).includes(":links:company-")), !list);
  }
});

test("a concurrent list completion on the same column still allows an explicit Company promotion", async () => {
  const { db, ctx, run } = workspace([], "Email,Employer\nlee@north.test,north.test");
  const invoke = ctx.runMutation;
  let resume: (() => Promise<unknown>) | undefined;
  ctx.runMutation = async (ref, args) => {
    if (String(ref).endsWith(".writeCompanyLinks")) {
      resume = () => invoke(ref, args);
      throw new Error("Pause before committing Company");
    }
    return invoke(ref, args);
  };
  await run("contact", ["email", "company"], false);
  assert.ok(resume);
  ctx.runMutation = invoke;
  assert.match(String((await run("contact", ["email", "companies"], false))?.detail), /0 failed/);
  const primary = () => db.rows("associations").filter(e => e.primary).map(e => e.toId);
  assert.deepEqual(primary(), [prior.id]);
  await db.patch(db.rows("backgroundJobs")[0]._id, { status: "processing" });
  assert.deepEqual(structuredClone(await resume()), { failed: [], linked: 1 });
  assert.deepEqual(primary(), [company.id]);
  assert.match(String((await run("contact", ["email", "company"], false))?.detail), /0 failed/);
  assert.deepEqual(primary(), [company.id]);
});

test("a late list receipt for another email column cannot veto this contact's Company", async () => {
  const { db, ctx, register, run } = workspace([], "Email,Other,Employer,Offices\nlee@north.test,sam@north.test,north.test,north.test");
  const other = { ...person, id: "con_sam", values: { fullName: "Sam", email: "sam@north.test" } };
  register.contact = [{ ...person }, other];
  for (const row of register.contact) {
    row.stream = await db.insert("canonEntities", { orgId: "org", entityType: "contact", projectionId: row.id });
  }
  const invoke = ctx.runMutation;
  let resume: (() => Promise<unknown>) | undefined;
  ctx.runMutation = async (ref, args) => {
    if (String(ref).endsWith(".writeCompanyLinks")) {
      resume = () => invoke(ref, args);
      throw new Error("Pause before committing Company");
    }
    return invoke(ref, args);
  };
  const mapping = ["email", null, "company", null];
  await run("contact", mapping, false);
  assert.ok(resume);
  ctx.runMutation = invoke;
  assert.match(String((await run("contact", [null, "email", null, "companies"], false))?.detail), /0 failed/);
  const primary = (id: string) => db.rows("associations").filter(e => e.fromId === id && e.primary).map(e => e.toId);
  assert.deepEqual(primary(other.id), [prior.id]);
  await db.patch(db.rows("backgroundJobs")[0]._id, { status: "processing" });
  assert.deepEqual(structuredClone(await resume()), { failed: [], linked: 1 });
  assert.match(String((await run("contact", mapping, false))?.detail), /0 failed/);
  assert.deepEqual(primary(other.id), [prior.id]);
  assert.deepEqual(primary(person.id), [company.id]);
});

test("concurrent Company completion during creation leaves the contact edits and Companies pending", async () => {
  for (const deferred of [false, true]) {
    const file = "Email,Title,Company,Companies\nlee@north.test,VP,Missing,north.test";
    const { ctx, db, run } = workspace([], file);
    if (deferred) ctx.client.csvCompanyContacts = async () => ["con_other"];
    await handlers["associations.ts"].apply.handler(ctx, { ...scope, seed: prior.id,
      command: { op: "link", fromId: person.id, toId: "acc_race", primary: false } });
    const edge = db.rows("associations").find(e => e.toId === "acc_race")!;
    const invoke = ctx.runMutation;
    let paused = false;
    ctx.runMutation = async (ref, args) => {
      if (!paused && String(ref).endsWith(".writeAutoCompanies")) {
        paused = true;
        assert.equal(db.rows("canonEntities").some(e => e.entityType === "contact"), deferred);
        const provider = `csv:${importIdOf("contact", file)}:links:${importIdOf("company", JSON.stringify(["email", null, "company", null]))}`;
        await db.insert("canonExternalIds", { orgId: scope.orgId, provider, externalId: "2", entityId: edge.streamId });
      }
      return invoke(ref, args);
    };
    const job = await run("contact", ["email", "title", "company", "companies"]);
    assert.ok(paused);
    assert.match(String(job?.detail), /0 failed/);
    assert.ok(db.rows("associations").some(e => e.active && e.toId === company.id));
    assert.ok(db.rows("canonEntities").some(e => e.entityType === "contact"));
    assert.ok(!db.rows("canonEntities").some(e => e.entityType === "account"));
  }
});

test("an existing list receipt from another contact on the same row cannot veto Company", async () => {
  const file = "Email,Other,Employer,Offices,Branches\nlee@north.test,sam@north.test,north.test,north.test,south.test";
  for (const last of [null, "companies"]) {
    const { db, ctx, register, run } = workspace([], file);
    const stream = await db.insert("canonEntities", { orgId: "org", entityType: "contact", projectionId: person.id });
    register.contact = [{ ...person, stream }];
    await handlers["associations.ts"].apply.handler(ctx, { ...scope, seed: prior.id,
      command: { op: "link", fromId: "con_sam", toId: company.id, primary: false } });
    const edge = db.rows("associations").find(e => e.fromId === "con_sam" && e.toId === company.id)!;
    const columns = [null, "email", null, "companies", last];
    const provider = `csv:${importIdOf("contact", file)}:links:${importIdOf("companies", JSON.stringify(columns))}`;
    await db.insert("canonExternalIds", { orgId: scope.orgId, provider, externalId: "2", entityId: edge.streamId });
    for (let attempt = 0; attempt < 2; attempt++) {
      assert.match(String((await run("contact", ["email", null, "company", null, null], false))?.detail), /0 failed/);
      const primary = (id: string) => db.rows("associations").filter(e => e.fromId === id && e.primary).map(e => e.toId);
      assert.deepEqual(primary("con_sam"), [prior.id]);
      assert.deepEqual(primary(person.id), [company.id], JSON.stringify(columns));
    }
  }
});

test("choosing a former list as Company takes precedence over other list history", async () => {
  const file = "Email,Employer,Offices\nlee@north.test,north.test,south.test";
  for (const remembered of [false, true]) {
    const { db, ctx, run, register } = workspace([], file);
    register.contact = [{ ...person, stream: null }];
    await handlers["associations.ts"].apply.handler(ctx, { ...scope, seed: prior.id,
      command: { op: "link", fromId: person.id, toId: company.id, primary: false } });
    const importId = importIdOf("contact", file);
    for (const column of [1, 2]) {
      if (column === 2 && remembered) {
        await csv.rememberList.handler(ctx, { ...scope, importId, emailColumn: 0, column });
        continue;
      }
      const mapping = column === 1 ? ["email", "companies", null] : ["email", null, "companies"];
      const provider = `csv:${importId}:links:${importIdOf("companies", JSON.stringify(mapping))}`;
      const edge = db.rows("associations").find(e => e.toId === (column === 1 ? company.id : prior.id))!;
      await db.insert("canonExternalIds", { orgId: scope.orgId, provider, externalId: "2", entityId: edge.streamId });
    }
    assert.match(String((await run("contact", ["email", "company", null], false))?.detail), /0 failed/);
    assert.deepEqual(db.rows("associations").filter(e => e.primary).map(e => e.toId), [company.id]);
  }
});

test("an archived target from a completed Company does not block creating an unfinished Companies target", async () => {
  for (const boundary of [".writeAutoCompanies", ".writeBatch"]) {
    const file = "Email,Title,Company,Companies\nlee@north.test,VP,north.test,east.test";
    const { db, ctx, run, register } = workspace([], file);
    const streamId = await db.insert("canonEntities", { orgId: "org", entityType: "account", projectionId: company.id });
    register.account = [{ ...company, stream: streamId }, prior];
    await handlers["associations.ts"].apply.handler(ctx, { ...scope, seed: prior.id,
      command: { op: "link", fromId: person.id, toId: company.id, primary: false } });
    const edge = db.rows("associations").find(e => e.toId === company.id)!;
    ctx.client.nudgeProjector = async (_org, heads) => {
      const east = db.rows("canonEntities").find(e => e.label === "east.test");
      if (east && !register.account.some(r => r.id === "acc_east")) {
        register.account.push({ ...company, id: "acc_east", values: { name: "East", domain: "east.test" }, stream: east._id });
      }
      return heads;
    };
    const invoke = ctx.runMutation;
    let paused = false;
    ctx.runMutation = async (ref, args) => {
      if (!paused && String(ref).endsWith(boundary)) {
        paused = true;
        const provider = `csv:${importIdOf("contact", file)}:links:${importIdOf("company", JSON.stringify(["email", null, "company", null]))}`;
        await db.insert("canonExternalIds", { orgId: scope.orgId, provider, externalId: "2", entityId: edge.streamId });
        await db.insert("recordRows", { orgId: "org", object: "account", streamId, lifecycle: { status: "archived" } });
        register.account = register.account.filter(r => r.id !== company.id);
      }
      return invoke(ref, args);
    };
    const job = await run("contact", ["email", "title", "company", "companies"]);
    assert.ok(paused);
    assert.match(String(job?.detail), /0 failed/, boundary + " " + job?.detail);
    assert.ok(db.rows("associations").some(e => e.active && e.toId === "acc_east"));
  }
});

test("CSV status keeps failures beyond the summary and rechecks visibility after the file is released", async () => {
  const { db, ctx, preview, run } = workspace([], ["Email,Title", ...Array.from({ length: 103 }, (_, i) => `invalid${i},CEO`)].join("\n"));
  const plan = await preview("contact");
  const job = await run("contact", plan.mapping);
  assert.equal(job?.status, "completed");
  const status = (page = 0) => csv.job.handler(ctx, { jobId: job!._id, page });
  const first = await status();
  const last = await status(first.nextPage);
  assert.equal(first.failuresIncomplete, false);
  assert.equal(last.nextPage, null);
  assert.deepEqual([...first.failures, ...last.failures].map(f => f.row), Array.from({ length: 103 }, (_, i) => i + 2));
  await db.patch("policy", { rules: [{ object: "contact", visibility: "own", unowned: false }] });
  const withheld = await status();
  assert.equal(withheld.status, "completed");
  assert.equal(withheld.done, 103);
  assert.equal(withheld.failuresWithheld, true);
  assert.equal(withheld.detail, null);
  assert.equal(withheld.failures.length, 0);
  assert.equal(withheld.nextPage, null);
  await db.patch(job!._id, { csvObject: undefined, detail: "Row 3: lee@north.test", error: "Invalid owner ada@north.test" });
  const legacy = await status();
  assert.equal(legacy.status, "completed");
  assert.equal(legacy.done, 103);
  assert.equal(legacy.failures.length, 0);
  assert.equal(legacy.failuresWithheld, true);
  assert.equal(legacy.detail, null);
  assert.equal(legacy.error, null);
  await db.patch("policy", { rules: [{ object: "deal", create: false, edit: false }] });
  const visible = await status();
  assert.equal(visible.failuresWithheld, false);
  assert.equal(visible.detail, "Row 3: lee@north.test");
  assert.equal(visible.error, "Invalid owner ada@north.test");
  assert.equal(visible.failures.length, 0);
  await db.patch(job!._id, { href: "/dashboard/deals" });
  const deal = await status();
  assert.equal(deal.failuresWithheld, true);
  assert.equal(deal.detail, null);
  assert.equal(deal.error, null);
  await db.patch(job!._id, { orgId: "other" });
  assert.equal(await status(), null);
});

test("a lost failure-page response never reopens committed CSV writes or duplicates the page", async () => {
  const { db, ctx, preview, run } = workspace([], "Email,Title\nnew@north.test,CEO\ninvalid,VP");
  const plan = await preview("contact");
  const identity = await ctx.auth.getUserIdentity();
  const caller = { ...ctx, auth: { getUserIdentity: async () => identity } };
  const invoke = ctx.runMutation;
  let duringSave: unknown;
  ctx.runMutation = async (ref, args) => {
    if (!String(ref).endsWith(".saveFailures")) return invoke(ref, args);
    // The scheduler lookup returns null, as it would after an interruption.
    const jobId = db.rows("backgroundJobs")[0]._id;
    const progress = await csv.job.handler(caller, { jobId, storageId: "file" });
    const retry = await csv.enqueue.handler(caller, { object: "contact", mapping: plan.mapping, storageId: "file" });
    duringSave = [progress.status, progress.failuresIncomplete, progress.failures.length, retry.jobId];
    await invoke(ref, args);
    await invoke(ref, args);
    throw new Error("Response lost");
  };
  const job = await run("contact", plan.mapping);
  assert.deepEqual(duringSave, ["completed", true, 0, job!._id]);
  const status = await csv.job.handler(ctx, { jobId: job!._id });
  assert.equal(status.status, "completed");
  assert.match(status.detail, /1 created/);
  assert.equal(db.rows("csvUploads").length, 0);
  assert.equal(status.failuresIncomplete, true);
  assert.equal(db.rows("csvFailurePages").length, 1);
  assert.equal(status.nextPage, null);
});

test("an import whose action dies waiting for the record lists is finished, not interrupted, and never runs twice", async () => {
  const { db, ctx, preview, run, close } = workspace([], "Email,Title\nnew@north.test,CEO\ninvalid,VP");
  const plan = await preview("contact");
  const identity = await ctx.auth.getUserIdentity();
  const caller = { ...ctx, auth: { getUserIdentity: async () => identity } };
  const job = () => db.rows("backgroundJobs")[0];
  const read = async (args = {}) => {
    const { status, sync, detail, error, failuresIncomplete } = await csv.job.handler(caller, { jobId: job()._id, ...args });
    return { status, sync, error, failuresIncomplete, behind: /No need to import again.* 1 created/.test(detail) };
  };
  let dead: unknown;
  // The scheduler lookup returns null, as it would once the action has died.
  ctx.client.nudgeProjector = async (_org, heads) => {
    const [byScheduler, waiting, stored] = [await read({ storageId: "file" }), await read(), structuredClone(job())];
    await close();
    const closed = await read();
    await db.patch(stored._id, { ...stored });
    const retry = await csv.enqueue.handler(caller, { object: "contact", mapping: plan.mapping, storageId: "file" });
    dead = { byScheduler, waiting: [waiting.status, waiting.sync], closed, retry: retry.jobId === stored._id, stored: job().status, jobs: db.rows("backgroundJobs").length };
    return heads;
  };
  // Nor does it depend on a progress update, on recording the wait at the first try, or on its own last word: the rows are
  // saved, so none of them may leave a job that a retry would run again. The row failures are kept too.
  const invoke = ctx.runMutation;
  let waits = 0;
  ctx.runMutation = async (ref, args) => {
    if (String(ref).endsWith("backgroundJobs.update") && (args as { status?: string }).status) throw new Error("Outcome lost");
    if (String(ref).endsWith(".waitForLists") && !waits++) throw new Error("Try again");
    return invoke(ref, args);
  };
  await assert.rejects(run("contact", plan.mapping), /Outcome lost/);
  const outcome = { status: "completed", sync: "failed", error: null, failuresIncomplete: true, behind: true };
  assert.deepEqual(dead, { byScheduler: outcome, waiting: ["processing", "processing"], closed: outcome, retry: true, stored: "completed", jobs: 1 });
  assert.deepEqual([job().csvFailuresIncomplete, db.rows("csvFailurePages").length, db.rows("csvUploads").length], [false, 1, 1]);
  // An import that recorded its own outcome is left alone.
  await db.patch(job()._id, { phases: [{ key: "sync", label: "Record lists", status: "completed" }] });
  await close();
  assert.deepEqual(job().phases, [{ key: "sync", label: "Record lists", status: "completed" }]);
});

test("a failed CSV import also records its outcome before publishing row failures", async () => {
  const { db, ctx, preview, run } = workspace([], "Email,Title\nnew@north.test,CEO\ninvalid,VP");
  const plan = await preview("contact");
  const invoke = ctx.runMutation;
  let duringSave: unknown;
  ctx.runMutation = async (ref, args) => {
    if (String(ref).endsWith(".writeBatch")) throw new Error("Write interrupted");
    if (String(ref).endsWith(".saveFailures")) {
      const job = db.rows("backgroundJobs")[0];
      duringSave = [job.status, job.csvFailuresIncomplete];
    }
    return invoke(ref, args);
  };
  const job = await run("contact", plan.mapping);
  assert.deepEqual(duringSave, ["failed", true]);
  assert.equal(job?.status, "failed");
  assert.equal(job?.csvFailuresIncomplete, false);
  assert.equal(db.rows("csvUploads").length, 1);
});

test("one row per contact makes one deal with every contact on it, including one with no email, and a second run adds nothing", async () => {
  const { db, register, preview, run } = workspace([], [
    "Company,Contact Name,Email,Status,Est. Value,Close date",
    'North,Lee,lee@north.test,Proposal,"$42,000",2026-12-15',
    'North,Dana,dana@north.test,Proposal,"$42,000",2026-12-15',
    'South,Ana,,Proposal,"$60,000",2026-12-15',
  ].join("\n"));
  const named = (id: string, fullName: string, accountId: string, email?: string): Row =>
    ({ id, values: { fullName, ...(email ? { email } : {}) }, stream: null, updatedAt: 1, accountId });
  register.contact = [named("con_lee", "Lee", company.id, "lee@north.test"), named("con_dana", "Dana", company.id, "dana@north.test"), named("con_ana", "Ana", prior.id)];
  const plan = await preview("deal");
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.match(String((await run("deal", plan.mapping))?.detail), /0 failed/);
    const deals = db.rows("deals");
    assert.deepEqual(deals.map(d => [d.name, d.companyId, d.amount]), [["North", company.id, 4_200_000], ["South", prior.id, 6_000_000]]);
    const onDeal = new Map<unknown, string[]>();
    for (const e of db.rows("associations").filter(e => e.association === "deal_contact")) onDeal.set(e.fromId, [...(onDeal.get(e.fromId) ?? []), String(e.toId)].sort());
    assert.deepEqual([...onDeal.values()], [["con_dana", "con_lee"], ["con_ana"]]);
  }
});

test("a deal cannot take on an archived contact found by name", async () => {
  const { db, register, preview, run } = workspace([], "Company,Contact Name,Stage,Amount,Close date\nNorth,Ana,Proposal,200,2026-12-15");
  const streamId = await db.insert("canonEntities", { orgId: "org", entityType: "contact", projectionId: "csv:old:2" });
  await db.insert("recordRows", { orgId: "org", object: "contact", streamId, lifecycle: { status: "deleted" } });
  register.contact = [{ id: "con_ana", values: { fullName: "Ana" }, stream: streamId, updatedAt: 1, accountId: company.id }];
  await run("deal", (await preview("deal")).mapping);
  assert.deepEqual(db.rows("associations").filter(e => e.association === "deal_contact"), []);
});

test("columns kept as new fields are made with the first row they fill, by an admin only, and found again by the same file", async () => {
  const file = "Email,Plan,Source,Seats\nnew@north.test,Growth,Webinar,n/a\nlee@north.test,,Referral,";
  const { db, ctx, preview, run } = workspace([lock("contact", "title")], file);
  const newFields = [{ column: 1, label: "Tier", type: "picklist" }, { column: 3, label: "Seats", type: "number" }];
  const args = { object: "contact", storageId: "file", mapping: ["email", null, null, null], newFields };
  const made = () => (db.rows("objectDefs")[0]?.customFields as { apiName: string; label: string }[] | undefined)?.map(f => f.apiName) ?? [];

  await preview("contact");
  await assert.rejects(csv.preview.handler(ctx, args), /role can't do this/);
  await assert.rejects(csv.start.handler(ctx, args), /role can't do this/);
  await db.patch("ada", { role: "admin" });
  const reviewed = await csv.preview.handler(ctx, args);
  // The value that is no number is named before anything is saved, and can be left blank.
  assert.equal(JSON.stringify(reviewed.unknownValues), JSON.stringify([{ field: "custom.seats", value: "n/a", rows: 1 }]));
  // What it hands back is what start takes.
  assert.equal(JSON.stringify(reviewed.mapping), JSON.stringify(args.mapping));
  assert.equal(db.rows("objectDefs").length, 0);

  // A batch whose only row fails leaves no field behind.
  const planned = [{ header: "plan", field: { fieldId: "custom.tier", apiName: "custom.tier", label: "Tier", type: "text" } }];
  const failing = await csv.writeBatch.handler(ctx, { ...scope, object: "contact", importId: "fails", newFields: planned, rows: [
    { kind: "update", row: 2, key: "lee@north.test", values: { "custom.tier": "Growth" }, match: { recordId: person.id, stream: "gone", snapshot: { id: person.id, ...person.values, updatedAt: 1 } } },
  ] });
  assert.equal(failing.failed.length, 1);
  assert.equal(db.rows("objectDefs").length, 0);
  assert.equal(db.rows("dataModelChanges").length, 0);

  const job = await run("contact", args.mapping, true, undefined, { newFields, valueMap: [{ field: "custom.seats", from: "n/a", to: "" }] });
  assert.equal(job?.status, "completed");
  // Seats had no value left to hold, so there is no Seats field.
  assert.equal(made().join(), "custom.tier");
  // The run remembers it, so an undo can say it stays.
  assert.equal(JSON.stringify(db.rows("csvImportRuns").map(r => r.fieldsMade)), JSON.stringify([["custom.tier"]]));
  assert.equal(db.rows("dataModelChanges").length, 1);

  const def = db.rows("objectDefs")[0];
  // Renamed since, and its old name given to another field: the file still finds the one it filled.
  await db.patch(def._id as string, { customFields: [...(def.customFields as object[]).map(f => ({ ...f, label: "Level" })), { fieldId: "custom.plan", apiName: "custom.plan", label: "Plan", type: "text" }] });
  const again = await preview("contact");
  assert.equal(JSON.stringify(again.mapping), JSON.stringify(["email", "custom.tier", null, null]));
  assert.equal(again.columns.filter((c: { unknown: boolean }) => c.unknown).map((c: { column: number }) => c.column).join(), "2,3");
});
