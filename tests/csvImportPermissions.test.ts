import assert from "node:assert/strict";
import test from "node:test";
import type { ObjectRule } from "../convex/lib/access.ts";
import { loadConvex, memoryDb } from "./convexHandlers.ts";

const handlers = loadConvex(["csvImports.ts", "backgroundJobs.ts", "ledgerFeed.ts", "permissions.ts", "associations.ts"], {
  "records.ts": real => ({ ...real, clientFor: ({ client }: { client: unknown }) => client }),
}, { process: { env: {} } });
const csv = handlers["csvImports.ts"];
const scope = { orgId: "org", userId: "ada" };
const company = { id: "acc_north", values: { name: "North", domain: "north.test" }, stream: null, updatedAt: 1 };
const prior = { id: "acc_south", values: { name: "South", domain: "south.test" }, stream: null, updatedAt: 1 };
const person = { id: "con_lee", values: { fullName: "Lee", email: "lee@north.test" }, stream: null, updatedAt: 1, accountId: prior.id };
const lock = (object: string, apiName: string): ObjectRule => ({ object, fields: [{ apiName, level: "readOnly" }] });
type Row = { id: string; values: Record<string, string>; additionalEmails?: string[]; stream: string | null; updatedAt: number; accountId?: string };

function workspace(rules: ObjectRule[] = [], file = "") {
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
  let background = false;
  const invoke = async (ref: unknown, args: unknown) => {
    const [, module, name] = String(ref).split(".");
    return handlers[module + ".ts"][name].handler(ctx, args);
  };
  const ctx = {
    db: { ...db, system: { get: async () => null } }, runQuery: invoke, runMutation: invoke,
    auth: { getUserIdentity: async () => background ? null : { subject: "caller", tokenIdentifier: "caller" } },
    storage: { get: async () => new Blob([file]), delete: async () => {} },
    scheduler: { runAfter: async (_delay: number, _ref: unknown, args: unknown) => { scheduled = args; return "scheduled"; } },
    client: {
      mode: "http",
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
  const run = async (object: string, mapping: (string | null)[], createCompanies = true, addOwners?: string[]) => {
    await upload();
    const { jobId } = await csv.start.handler(ctx, { object, mapping, storageId: "file", createCompanies, addOwners });
    background = true;
    await csv.run.handler(ctx, scheduled);
    background = false;
    return db.get(jobId);
  };
  return { db, ctx, preview, run, register };
}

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
    const businessRows = () => db.checkpoint().entries.filter(([, e]) => e.table !== "backgroundJobs" && e.table !== "csvUploads");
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
  const write = () => csv.writeCompanyLinks.handler(ctx, { ...scope, rows: [
    { row: 2, contactId: person.id, seed: prior.id, companyIds: [company.id, "acc_old"] },
  ] });
  assert.match((await write()).failed[0].message, /accountId/);
  await db.patch("policy", { rules: [] });
  await db.insert("canonEntities", { orgId: "org", entityType: "account", projectionId: "acc_old", mergedInto: "survivor" });
  assert.match((await write()).failed[0].message, /merged/);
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
    writeAutoCompanies: { ...scope, importId: "demo", cells: [] },
    writeCompanyLinks: { ...scope, rows: [{ row: 2, contactId: person.id, companyIds: [company.id] }] },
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
