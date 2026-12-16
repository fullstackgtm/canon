import assert from "node:assert/strict";
import test from "node:test";
import { importIdOf } from "../convex/lib/objects/csvImport.ts";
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
    { row: 2, contactId: person.id, contactStream: "lee", companyStreams: [], seed: prior.id, companyIds: [company.id, "acc_old"] },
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
    writeCompanyLinks: { ...scope, rows: [{ row: 2, contactId: person.id, contactStream: "lee", companyStreams: [], companyIds: [company.id] }] },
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
    cell, origin: { object: "contact", targets: [], needsDomain: false,
      input: { kind: "create", row, key: values.email, values } },
  });
  const deal = (row: number, cell: string, amount?: number) => ({
    cell, origin: { object: "deal", input: { kind: "create", row, companyId: null, hasMembers: false,
      values: { name: cell, stage: "proposal", closeDate: "2026-12-15", ...(amount ? { amount } : {}) } } },
  });
  const result = await csv.writeAutoCompanies.handler(ctx, { ...scope, importId: "mixed", cells: [
    contact(2, "First", { email: "first@example.test", title: "VP" }),
    deal(3, "Second"),
    deal(4, "Third", 100),
    contact(5, "Fourth", { email: "fourth@example.test" }),
  ] });
  assert.deepEqual([...result.failed].map(f => f.row), [0, 2]);
  assert.deepEqual([...result.streams].map(s => s.row), [1, 3]);
  assert.deepEqual(db.rows("canonEntities").map(e => e.label), ["Second", "Fourth"]);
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
  await db.insert("canonEntities", { _id: "lee", orgId: "org", entityType: "contact" });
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
    ...scope, rows: [{ row: 2, contactId: person.id, contactStream: "lee", companyStreams: [], companyIds }],
  });
  const before = db.checkpoint();
  assert.equal((await write(ids)).failed.length, 0);
  assert.ok(reads <= 2, String(reads));
  assert.match((await write(["acc_new"])).failed[0].message, /Too many/);
  assert.deepEqual(db.checkpoint(), before);
});

test("even a wholly failed list import protects a primary on remapping", async () => {
  const { db, run } = workspace([], "Email,Employer,Offices\nlee@north.test,north.test,Missing");
  assert.match(String((await run("contact", ["email", "company", "companies"], false))?.detail), /1 failed/);
  assert.match(String((await run("contact", ["email", "company", null], false))?.detail), /0 failed/);
  assert.deepEqual(db.rows("associations").filter(e => e.primary).map(e => e.toId), [prior.id]);
});

test("previews do not remember a list and a blank historical list permits a primary", async () => {
  const { db, ctx, run, preview } = workspace([], "Email,Company,Companies\nlee@north.test,north.test,");
  const requested: string[] = [];
  Object.assign(ctx.client, { upsertContacts: async (_org: string, batch: { records: { accountId: string }[] }) => {
    requested.push(...batch.records.map(row => row.accountId));
  } });
  await preview("contact");
  assert.equal(db.rows("csvCompanyLists").length, 0);
  await run("contact", ["email", "company", "companies"]);
  assert.equal(db.rows("csvCompanyLists").length, 1);
  assert.equal((await csv.listColumns.handler({ db }, { orgId: "other", importId: db.rows("csvCompanyLists")[0].importId, emailColumn: 0 })).length, 0);
  assert.match(String((await run("contact", ["email", "company", null]))?.detail), /0 failed/);
  assert.deepEqual(requested, [company.id, company.id]);
});

test("explicitly choosing a former list as Company overrides other historical lists", async () => {
  const { ctx, run } = workspace([], "Email,Employer,Offices\nlee@north.test,north.test,south.test");
  const requested: string[] = [];
  Object.assign(ctx.client, { upsertContacts: async (_org: string, batch: { records: { accountId: string }[] }) => {
    requested.push(...batch.records.map(row => row.accountId));
  } });
  for (const mapping of [["email", "companies", null], ["email", null, "companies"], ["email", "company", "companies"], ["email", "company", null]]) {
    assert.match(String((await run("contact", mapping, false))?.detail), /0 failed/);
  }
  assert.deepEqual(requested, [company.id]);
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

test("a stale register row with no stream cannot link an archived contact or company", async () => {
  for (const object of ["account", "contact"]) for (const identity of ["projection", "record"]) {
    const { db, run } = workspace([], "Email,Companies\nlee@north.test,North");
    const id = object === "account" ? company.id : person.id;
    const streamId = await db.insert("canonEntities", { orgId: "org", entityType: object, projectionId: identity === "projection" ? id : "csv:old:2" });
    if (identity === "record") await db.insert("canonExternalIds", { orgId: "org", provider: "record:" + object, externalId: id, entityId: streamId });
    await db.insert("recordRows", { orgId: "org", object, streamId, lifecycle: { status: "deleted" } });
    assert.match(String((await run("contact", ["email", "companies"]))?.detail), /1 failed.*no longer active/, object + identity);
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
  await db.insert("canonEntities", { _id: "lee", orgId: "org", entityType: "contact" });
  const write = (target: string) => csv.writeCompanyLinks.handler(ctx, {
    ...scope, rows: [{ row: 2, contactId: person.id, contactStream: "lee", companyStreams: [], seed: prior.id, companyIds: [target] }],
  });
  assert.match((await write(company.id)).failed[0].message, /merged/);
  await db.insert("associations", { orgId: scope.orgId, association: "contact_account", fromId: person.id,
    toId: "acc_current", active: true, primary: true, streamId: "edge", createdAt: 1 });
  assert.match((await write(prior.id)).failed[0].message, /merged/);
  assert.equal((await write(company.id)).failed.length, 0);
  assert.deepEqual(db.rows("associations").map(e => [e.toId, e.primary]), [["acc_current", true], [company.id, false]]);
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
