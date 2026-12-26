// One register of accounts and contacts (docs/cp0-object-layer.md, "One register";
// src/register.ts): rows linked to a ledger stream take their registry fields from
// the projector's write-back, and nothing else writes those fields.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { fold, type FoldState, type LedgerEntry } from "../src/core/objects/fold.ts";
import { resolveObjectDef, STANDARD_OBJECTS } from "../src/core/objects/registry.ts";
import { all, REAPPLY_ASSOCIATIONS } from "../src/db.ts";
import { writeBackRegister } from "../src/register.ts";
import { accountIdFor, contactIdFor } from "../src/upsert.ts";
import { shardOf, FakeLedger } from "./ledgerFake.ts";
import { startApp } from "./helpers.ts";

describe("one register of accounts and contacts", () => {
  const ledger = new FakeLedger();
  let ctx: Awaited<ReturnType<typeof startApp>>;

  before(async () => {
    const sourceUrl = await ledger.listen();
    ctx = await startApp({ projector: { sourceUrl, pollMs: 0, pageSize: 50, rebuildChunk: 2 } });
  });
  after(async () => {
    await ctx.app.shutdown();
    await ledger.close();
  });

  const ws = (id: string) => ctx.client.ws(id);
  const nudge = (id: string) => ws(id).post("projector/nudge", { wait: true });
  const sql = (id: string, q: string) => ctx.app.registry.with(id, (w) => w.read((c) => all(c, q)));
  const account = async (id: string, accountId: string) => (await ws(id).post("accounts/get", { id: accountId })).json.account;
  const provisioned = new Set<string>();
  const upsert = async (id: string, records: unknown[], key: string, extra: Record<string, unknown> = {}) => {
    if (!provisioned.has(id)) (provisioned.add(id), await ws(id).post("provision"));
    return ws(id).post("accounts/upsert", { records, source: "pdl", idempotencyKey: key, followMerged: true, ...extra });
  };
  const listedVersion = async (id: string, accountId: string) =>
    (await ws(id).post("register/account/list", { filter: [{ field: "id", op: "eq", value: accountId }], limit: 1 })).json.rows[0].version;
  const changes = async (id: string) => (await ws(id).get("changes?after=0&limit=500")).json.changes as Array<{ id: string; op: string; origin: string; fields: unknown }>;

  it("links a stream seeded from a TAM row and writes the ledger's values back, with history and an outbox row", async () => {
    const w = "r1";
    const up = await upsert(w, [{ domain: "Atlas.example", name: "Atlas", industry: "Retail", employees: 40 }], "u1");
    assert.equal(up.status, 200, JSON.stringify(up.json));
    const [id] = up.json.ids;
    assert.equal((await ws(w).post("rescore", { icp: { industries: { software: 30 } } })).status, 200);
    const before = await account(w, id);
    assert.equal(before.fit, 0);
    assert.equal(await listedVersion(w, id), 0, "a row with no stream lists version 0, whatever the service wrote to it");

    // Promoted by a person's edit: the stream starts from the row (record:account:<id>), then the edit.
    ledger.set(w, "account", "s-atlas", { name: "Atlas", domain: "atlas.example", industry: "Retail", employees: 40 }, 1000, { kind: "import", ref: `record:account:${id}` });
    ledger.set(w, "account", "s-atlas", { industry: "Software", status: "working" }, 1100, { kind: "user", ref: "user:u1:s-atlas:k1" });
    assert.equal((await nudge(w)).status, 200);

    const after = await account(w, id);
    assert.deepEqual([after.stream, after.ledgerVersion, after.industry, after.status, after.version], ["s-atlas", 2, "Software", "working", before.version + 1]);
    assert.equal(await listedVersion(w, id), 2, "a linked row lists its stream's version");
    assert.equal(after.fit, 30, "fit follows the written-back industry");
    assert.equal(after.source, "ledger:user");
    const history = await sql(w, `SELECT field, oldValue, newValue, actorId FROM field_history WHERE id = '${id}' AND source = 'ledger:user' ORDER BY field`);
    assert.deepEqual(history.map((h) => [h.field, h.oldValue, h.newValue, h.actorId]), [["industry", "Retail", "Software", "u1"], ["status", "new", "working", "u1"]]);
    const edit = (await changes(w)).filter((c) => c.id === id && c.op === "edit").at(-1)!;
    assert.equal(edit.origin, "user", "the outbox names the ledger entry's source, so the Salesforce sync pushes a person's edit and skips its own");
    assert.equal(after.fieldUpdatedAt.industry, 1100, "fieldUpdatedAt is when the value became true at its source, not when it was written back");

    // Two people's edits applied together: each field's history names whoever set it.
    ledger.set(w, "account", "s-atlas", { city: "Oslo" }, 1150, { kind: "user", ref: "user:alice:s-atlas:k3" });
    ledger.set(w, "account", "s-atlas", { phone: "+47 1" }, 1160, { kind: "user", ref: "user:bob:s-atlas:k4" });
    assert.equal((await nudge(w)).status, 200);
    const who = await sql(w, `SELECT field, actorId FROM field_history WHERE id = '${id}' AND field IN ('city', 'phone') ORDER BY field`);
    assert.deepEqual(who.map((h) => [h.field, h.actorId]), [["city", "alice"], ["phone", "bob"]]);

    // A Salesforce change and a person's change applied together: each field's outbox row names its own source.
    ledger.set(w, "account", "s-atlas", { country: "US" }, 1200, { kind: "user", ref: "user:u1:s-atlas:k2" });
    ledger.set(w, "account", "s-atlas", { employees: 55 }, 1300, { kind: "salesforce", ref: "salesforce:account:001" });
    assert.equal((await nudge(w)).status, 200);
    const latest = (await changes(w)).filter((c) => c.id === id && c.op === "edit").slice(-2);
    const names = (f: unknown) => (Array.isArray(f) ? f : Object.keys(f as object));
    assert.deepEqual(latest.map((c) => [c.origin, names(c.fields)]).sort(), [["salesforce", ["employees"]], ["user", ["country"]]]);

    // A blank Canon filled from a free dataset or a Salesforce lead is op `fill`, which the Salesforce sync skips; a person's later value is an edit it pushes.
    ledger.set(w, "account", "s-atlas", { linkedinUrl: "linkedin.com/company/a" }, 1400, { kind: "enrichment", ref: "people-data-labs:atlas.example" });
    assert.equal((await nudge(w)).status, 200);
    ledger.set(w, "account", "s-atlas", { linkedinUrl: "linkedin.com/company/l" }, 1450, { kind: "import", ref: "salesforce:lead:00Q000000000001EAA" });
    assert.equal((await nudge(w)).status, 200);
    ledger.set(w, "account", "s-atlas", { linkedinUrl: "linkedin.com/company/b" }, 1500, { kind: "user", ref: "user:u1:s-atlas:k5" });
    assert.equal((await nudge(w)).status, 200);
    assert.deepEqual((await changes(w)).filter((c) => c.id === id && names(c.fields).includes("linkedinUrl")).map((c) => c.op), ["fill", "fill", "edit"]);

    // Applying the same entries again changes nothing.
    const settled = (await account(w, id)).version;
    await ctx.app.registry.with(w, (x) => x.write((c) => c.run("DELETE FROM projector_cursor"), "exclusive"));
    assert.equal((await nudge(w)).status, 200);
    assert.equal((await account(w, id)).version, settled);
  });

  for (const reversed of [false, true]) it("leaves every identity with its original row through import and undo, reversed=" + reversed, async () => {
    const w = "owners-" + reversed;
    const rows = ["a", "b"].map(name => ({ name, domain: name + ".example" }));
    const [a, b] = (await upsert(w, rows, "seed")).json.ids;
    const people = async (records: unknown[], idempotencyKey: string, followMerged = true) =>
      (await ws(w).post("contacts/upsert", { records, source: "import", idempotencyKey, followMerged })).json;
    const contacts = rows.map(r => ({ accountId: b, email: "person@" + r.domain, fullName: "Ada Lee" }));
    const [x, y] = (await people(contacts, "seed")).ids;
    const run = (query: string) => ctx.app.registry.with(w, (db) => db.write((conn) => conn.run(query), "exclusive"));
    await run(`UPDATE accounts SET stream=id; UPDATE contacts SET stream=id;
      UPDATE accounts SET deletedAt=1, mergedInto='${b}' WHERE id='${a}';
      UPDATE contacts SET deletedAt=1, mergedInto='${y}' WHERE id='${x}'`);
    const order = <T>(xs: T[]) => reversed ? [...xs].reverse() : xs;
    const accounts = order(rows.map((r, i) => ({ ...r, sfId: "00100000000000" + (i+1) + "AAA" })));
    const persons = order(contacts.map((r, i) => ({ ...r, sfId: "00300000000000" + (i+1) + "AAA", linkedinUrl: "https://linkedin.com/in/" + i })));
    for (const merged of [true, false]) {
      if (!merged) {
        assert.deepEqual((await upsert(w, accounts, "importtrue")).json.landed, order([a,b]));
        assert.deepEqual((await people(persons, "importtrue")).landed, order([x,y]));
      }
      const key = "import" + merged;
      const companies = (await upsert(w, accounts, key, { followMerged: true })).json;
      const imported = await people(persons, key);
      assert.deepEqual([companies.rejected, imported.rejected], [[], []]);
      assert.deepEqual([companies.merged, imported.merged], [1, 1]);
      assert.deepEqual(companies.originals ?? companies.landed, order([a, b]));
      assert.deepEqual(imported.originals ?? imported.landed, order([x, y]));
      assert.deepEqual(companies.landed, merged ? [b,b] : order([a,b]));
      assert.deepEqual(imported.landed, merged ? [y,y] : order([x,y]));
      assert.equal((await account(w, b)).sfId, "001000000000002AAA");
      assert.deepEqual(await sql(w, `SELECT sfId, linkedinUrl FROM contacts WHERE id='${y}'`), [{ sfId: "003000000000002AAA", linkedinUrl: null }]);
      await run("UPDATE accounts SET mergedInto=NULL,deletedAt=NULL; UPDATE contacts SET mergedInto=NULL,deletedAt=NULL");
    }
  });

  it("keeps old deployments on their own rows and matches archived people by name at a merged company", async () => {
    const w = "compat";
    const rows = ["a", "b"].map(name => ({ name, domain: name + ".example" }));
    const [a,b] = (await upsert(w, rows, "seed")).json.ids;
    const person = { fullName: "Ann", accountDomain: rows[0].domain };
    const add = async (key: string, followMerged?: boolean) => (await ws(w).post("contacts/upsert", { source: "import", records: [person], idempotencyKey: key, followMerged })).json;
    const [ann] = (await add("before")).ids;
    await ctx.app.registry.with(w, db => db.write(c => c.run(`UPDATE contacts SET deletedAt = 1;
      UPDATE accounts SET stream=id; UPDATE accounts SET deletedAt=1, mergedInto='${b}' WHERE id='${a}'`), "exclusive"));
    assert.deepEqual((await add("archived", true)).ids, [ann]);
    assert.deepEqual((await upsert(w, rows.slice(0,1), "legacy", { followMerged: undefined })).json.ids, [a]);
  });

  it("admits records created in this approval only, including repeats within a page", async () => {
    const w = "approval";
    const scope = { field: "ownerId", owners: ["u"], unowned: false };
    const account = { name: "New", domain: "new.example" };
    const accounts = (await upsert(w, [account, account], "a", { followMerged: true, accountScope: scope, approvalId: "first" })).json;
    const person = { accountDomain: account.domain, fullName: "Ann" };
    const add = async (approvalId: string) => (await ws(w).post("contacts/upsert", { source: "import", records: [person, person],
      idempotencyKey: approvalId, accountScope: scope, contactScope: scope, followMerged: true, approvalId })).json;
    const people = await add("first");
    assert.deepEqual([accounts.created, people.created, accounts.rejected, people.rejected], [1, 1, [], []]);
    assert.equal((await add("second")).rejected.length, 2);
  });

  it("refuses only the unresolved row, even for a cycle, and replays the original counts", async () => {
    const w = "loop";
    const records = Array.from({ length: 12 }, (_, i) => ({ domain: `site${i}.example`, name: "Company" }));
    const ids = (await upsert(w, records, "seed")).json.ids;
    await ctx.app.registry.with(w, db => db.write(conn => conn.run(`UPDATE accounts SET stream = domain, mergedInto =
      CASE domain WHEN 'site11.example' THEN domain WHEN 'site10.example' THEN NULL
        ELSE 'site'||(regexp_extract(domain, '[0-9]+')::INT+1)||'.example' END`), "exclusive"));
    const res = (await upsert(w, [records[11], records[0]], "cycle")).json;
    assert.deepEqual(res.ids, [ids[10]]);
    assert.deepEqual(res.rejected.map((r: { index: number }) => r.index), [0]);
    const replay = (await upsert(w, records, "seed")).json;
    assert.deepEqual([replay.ids, replay.created, replay.upserted], [[ids[10]], 12, 12]);
  });

  for (const first of ["a", "b"]) it(`returns people through a merge chain when undoing ${first} first`, async () => {
    const w = "chain-" + first;
    const [a, b, c] = (await upsert(w, ["a", "b", "c"].map(name => ({ domain: name + ".example", name, industry: "Retail" })), "companies")).json.ids;
    const add = async (email: string, accountId: string, key = email) => (await ws(w).post("contacts/upsert", {
      source: "import", followMerged: true, idempotencyKey: key, records: [{ accountId, email, fullName: "Ann" }],
    })).json.ids[0];
    const ann = await add("ann@a.example", a);
    const linked = await add("link@a.example", a);
    const moved = await add("moved@a.example", a);
    const legacy = await add("legacy@a.example", a);
    const sa = streamAt("a-", 0), sb = streamAt("b-", 15), sc = streamAt("c-", 10);
    const seed = (name: string, stream: string) => ledger.set(w, "account", stream, { name, domain: name + ".example", industry: "Retail" }, 1000);
    seed("a", sa);
    await nudge(w);
    ledger.append(w, "account", sa, { kind: "lifecycle", op: "merge", into: sb }, 1100);
    seed("b", sb);
    const company = async (id: string) => (await sql(w, `SELECT accountId FROM contacts WHERE id = '${id}'`))[0].accountId;
    assert.equal((await nudge(w)).status, 200);
    assert.equal(await company(ann), b);
    assert.equal((await changes(w)).filter(r => r.id === ann && r.op === "merge").length, 1);
    const late = await add("late@a.example", a);
    // A later merge seeds the original company even though the register displays its survivor.
    const primary = (toId: string, value: boolean, at: number) => ledger.set(w, "association", "at-" + toId,
      { association: "contact_account", fromId: late, toId, primary: value }, at, { kind: "user", ref: "user:u:merge:bc" });
    primary(a, true, 1190);
    ledger.set(w, "association", "edge", { association: "contact_account", fromId: linked, toId: a, primary: true }, 1150);
    seed("c", sc);
    ledger.append(w, "account", sb, { kind: "lifecycle", op: "merge", into: sc }, 1200);
    await nudge(w);
    await add("moved@a.example", c, "explicit");
    // The previous service changes only accountId on an explicit move.
    await ctx.app.registry.with(w, db => db.write(conn => conn.run(`UPDATE contacts SET accountId='${b}' WHERE id='${legacy}'`), "exclusive"));
    const at = () => Promise.all([ann, linked, late, moved].map(company));
    assert.deepEqual(await at(), [c, c, c, c]);
    await ws(w).post("rescore", { icp: { industries: { retail: 30 } } });
    for (const stream of first === "a" ? [sa, sb] : [sb, sa]) {
      ledger.append(w, "account", stream, { kind: "lifecycle", op: "restore" }, 1300);
      assert.equal((await nudge(w)).status, 200);
      const expected = stream === sa || first === "a" ? a : b;
      assert.deepEqual(await at(), [expected, expected, expected, c]);
    }
    assert.equal(await company(legacy), b);
    assert.equal((await account(w, a)).fit, 30);
    assert.equal((await sql(w, `SELECT count(*) n FROM field_history WHERE id = '${ann}' AND field = 'accountId'`))[0].n, first === "a" ? 3 : 4);
  });

  it("keeps each person's chosen company through generated merge, undo, import and move sequences", async () => {
    const w = "link-property";
    const names = ["one", "two", "three", "four", "five"];
    const companies = names.map(name => ({ name, domain: name + ".example" }));
    const ids: string[] = (await upsert(w, companies, "seed")).json.ids;
    companies.forEach(row => ledger.set(w, "account", row.name, row, 100));
    await nudge(w);
    const parent = new Map<string, string>();
    const home = new Map<string, string>();
    const contact = new Map<string, string>();
    const hidden = new Set<string>();
    const worked = new Set<string>();
    const survivor = (id: string): string => parent.has(id) ? survivor(parent.get(id)!) : id;
    let seed = 1729;
    const pick = (items: string[]) => items[(seed = Math.imul(seed, 1664525) + 1013904223 >>> 0) % items.length];
    let step = 0;
    const check = async () => {
      const rows = await sql(w, "SELECT email, accountId FROM contacts WHERE deletedAt IS NULL");
      assert.equal(rows.length, home.size - hidden.size);
      for (const row of rows) assert.equal(row.accountId, survivor(home.get(String(row.email))!), `step ${step}, ${row.email}`);
    };
    const change = async (from: string, into?: string) => {
      if (into) parent.set(from, into);
      else parent.delete(from);
      ledger.append(w, "account", names[ids.indexOf(from)], into
        ? { kind: "lifecycle", op: "merge", into: names[ids.indexOf(into)] }
        : { kind: "lifecycle", op: "restore" }, 200 + ++step);
      assert.equal((await nudge(w)).status, 200);
    };
    for (let i = 0; i < 72; i++) {
      const roots = ids.filter(id => !parent.has(id));
      const live = [...home.keys()].filter(email => !hidden.has(email));
      const op = pick(["merge", "merge", "undo", "import", "move", "fill", "import", "edge", "archive", "person", "restore"]);
      if (op === "merge" && roots.length > 1) {
        const from = pick(roots);
        await change(from, pick(roots.filter(id => id !== from)));
      } else if (op === "undo" && parent.size) {
        await change(pick([...parent.keys()]));
      } else if (op === "edge" && live.length) {
        const email = pick(live);
        const toId = pick(ids);
        const fromId = contact.get(email)!;
        if (worked.has(email)) ledger.set(w, "association", "link-" + fromId + home.get(email),
          { primary: false }, 200 + ++step);
        ledger.set(w, "association", "link-" + fromId + toId, { association: "contact_account", fromId, toId, primary: true }, 200 + ++step);
        worked.add(email);
        home.set(email, toId);
        await nudge(w);
      } else if ((op === "person" || op === "archive") && live.length > 1) {
        const email = pick(live);
        const other = pick(live.filter(e => e !== email));
        ledger.append(w, "contact", email, op === "archive" ? { kind: "lifecycle", op: "delete" }
          : { kind: "lifecycle", op: "merge", into: other }, 200 + ++step);
        hidden.add(email);
        await nudge(w);
      } else if (op === "restore" && hidden.size) {
        const email = pick([...hidden]);
        ledger.append(w, "contact", email, { kind: "lifecycle", op: "restore" }, 200 + ++step);
        hidden.delete(email);
        await nudge(w);
      } else {
        const email = live.length && (op === "move" || op === "fill") ? pick(live) : `p${i}@test.example`;
        const accountId = pick(ids);
        const fill = op === "fill" ? "missing" : "all";
        const result = await ws(w).post("contacts/upsert", { source: "import", followMerged: true, idempotencyKey: "add" + ++step,
          records: [{ email, accountId, fullName: email }], fill });
        assert.deepEqual(result.json.rejected, []);
        if (!contact.has(email)) {
          contact.set(email, result.json.ids[0]);
          ledger.set(w, "contact", email, { fullName: email, email }, 200 + ++step, {kind: "import", ref: "record:contact:" + result.json.ids[0]});
          await nudge(w);
        }
        if (!worked.has(email) && (fill === "all" || !home.has(email))) home.set(email, accountId);
      }
      await check();
    }
    for (const email of hidden) ledger.append(w, "contact", email, { kind: "lifecycle", op: "restore" }, 200 + ++step);
    hidden.clear();
    await nudge(w);
    await check();
    while (parent.size) {
      await change(pick([...parent.keys()]));
      await check();
    }
  });

  it("routes imports through merges without giving a reused mailbox to the survivor", async () => {
    const w = "merged-import";
    const sfId = "001000000000001AAA";
    const personSf = "003000000000001AAA";
    const old = { domain: "old.example", name: "Old", sfId };
    const [a, b, c] = (await upsert(w, [old, { domain: "mid.example", name: "Mid" }, { domain: "live.example", name: "Live", sfId: "001000000000002AAA" }], "seed")).json.ids;
    const people = async (records: unknown[], idempotencyKey: string) =>
      (await ws(w).post("contacts/upsert", { records, source: "import", followMerged: true, idempotencyKey })).json;
    const person = { accountId: c, fullName: "Eve Lee", email: "eve@old.example", sfId: personSf };
    const [x, y] = (await people([person, { accountId: c, fullName: "Eve Lee", email: "eve@live.example" }], "people")).ids;
    const run = (query: string) => ctx.app.registry.with(w, (db) => db.write((conn) => conn.run(query), "exclusive"));
    await run(`UPDATE accounts SET stream = id, deletedAt = 1, mergedInto = CASE id WHEN '${a}' THEN '${b}' ELSE '${c}' END WHERE id <> '${c}';
      UPDATE accounts SET stream = id WHERE id = '${c}';
      UPDATE contacts SET stream = id;
      UPDATE contacts SET deletedAt = 1, mergedInto = '${y}', additionalEmails = ['alias@old.example'], linkedinUrl = 'https://linkedin.com/in/eve' WHERE id = '${x}'`);
    assert.deepEqual((await people([person], "people")).ids, [y]);
    const scope = { field: "ownerId", owners: ["someone"], unowned: false };
    const restricted = await upsert(w, [old], "scoped", { accountScope: scope });
    assert.deepEqual([restricted.json.ids, restricted.json.rejected.length], [[], 1]);
    const company = await upsert(w, [{ ...old, segmentIds: ["import"] }, { domain: old.domain, name: "Old" }], "update");
    assert.deepEqual(company.json.ids, [c]);
    assert.deepEqual((await account(w, c)).segmentIds, ["import"]);
    assert.equal((await account(w, c)).domain, "live.example");
    const batch = [
      { ...person, status: "working" },
      { fullName: "Eve Lee", accountDomain: old.domain, email: "alias@old.example" },
      { fullName: "New Person", accountSfId: sfId },
      { fullName: "Another Person", accountId: a },
    ];
    const landed = await people(batch, "batch");
    assert.deepEqual([landed.ids[0], landed.upserted, landed.created, landed.rejected], [y, 3, 2, []]);
    assert.deepEqual((await people(batch, "again")).ids, landed.ids);
    assert.deepEqual(await sql(w, "SELECT DISTINCT accountId FROM contacts WHERE deletedAt IS NULL"), [{ accountId: c }]);
    assert.deepEqual(await sql(w, `SELECT email, status, sfId FROM contacts WHERE id = '${y}'`), [{ email: "eve@live.example", status: "working", sfId: null }]);
    const replacement = [{ ...person, fullName: "New Employee", sfId: "003000000000002AAA" }];
    const fresh = await people(replacement, "new");
    assert.deepEqual([fresh.created, fresh.ids, fresh.rejected.length], [0, [], 1]);
    const profile = await people([{ ...replacement[0], email: undefined, linkedinUrl: "https://linkedin.com/in/eve" }], "profile");
    assert.deepEqual([profile.created, profile.rejected.length], [0, 1]);
    assert.deepEqual(landed.landed, [y, y, ...landed.ids.slice(1)]);
    assert.deepEqual(await sql(w, `SELECT id FROM field_history WHERE id IN ('${a}', '${b}', '${x}')`), []);
    const clash = await upsert(w, [{ ...old, name: "Different", sfId: "001000000000003AAA" }], "clash");
    assert.deepEqual([clash.json.ids, clash.json.merged], [[c], 0]);
    const match = await people([{ ...person, fullName: "EVE M. LEE", sfId: "003000000000003AAA" }], "matching");
    assert.deepEqual([match.ids, match.merged], [[y], 0]);
    assert.equal((await account(w, c)).sfId, "001000000000002AAA");
    await run(`UPDATE accounts SET mergedInto = NULL WHERE id = '${a}'`);
    assert.deepEqual((await upsert(w, [old], "deleted")).json.ids, [a]);
    await run(`UPDATE contacts SET mergedInto = NULL WHERE id = '${x}'`);
    assert.deepEqual((await people([{ ...person, accountId: a, status: "qualified" }], "deleted")).ids, [x]);
    assert.deepEqual(await sql(w, `SELECT accountId, status, deletedAt FROM contacts WHERE id = '${x}'`), [{ accountId: a, status: "qualified", deletedAt: 1 }]);
  });

  it("keeps a merge local: its picked values and its undo go to the outbox as op merge, and a merged row leaves the recycle bin (1.23.0)", async () => {
    const w = "r-merge";
    const up = await upsert(w, [{ domain: "keep.example", name: "Keep", industry: "Retail" }, { domain: "gone.example", name: "Gone", industry: "Software" }], "u1");
    const [keep, gone] = up.json.ids;
    ledger.set(w, "account", "s-keep", { name: "Keep", domain: "keep.example", industry: "Retail" }, 1000, { kind: "import", ref: `record:account:${keep}` });
    ledger.set(w, "account", "s-gone", { name: "Gone", domain: "gone.example", industry: "Software" }, 1000, { kind: "import", ref: `record:account:${gone}` });
    assert.equal((await nudge(w)).status, 200);

    // The merge: the survivor takes the loser's industry as a person's pick, and the loser is merged into it.
    ledger.set(w, "account", "s-keep", { industry: "Software" }, 1100, { kind: "user", ref: "user:u1:s-keep:merge:m1" });
    ledger.append(w, "account", "s-gone", { kind: "lifecycle", op: "merge", into: "s-keep" }, 1100);
    assert.equal((await nudge(w)).status, 200);
    const outOf = async (id: string) => (await changes(w)).filter((c) => c.id === id && (c.op === "edit" || c.op === "merge")).map((c) => c.op);
    assert.deepEqual(await outOf(keep), ["merge"], "a merged-in value is never an edit the Salesforce sync would push");
    assert.deepEqual((await sql(w, `SELECT mergedInto FROM accounts WHERE id = '${gone}'`))[0].mergedInto, "s-keep");
    const bin = (await ws(w).post("register/account/list", { deleted: true })).json.rows.map((r: { id: string }) => r.id);
    assert.equal(bin.includes(gone), false);

    // The undo puts the survivor's import fact back: that change is the merge's too, not an edit to push.
    ledger.set(w, "account", "s-keep", { name: "New name" }, 1199, { kind: "user", ref: "user:u1" });
    const fact = { factId: "s-keep@1#2", fieldId: "industry", value: "Retail", sourceKind: "import", sourceRef: `record:account:${keep}`, observedAt: 1000, confidence: 1 };
    ledger.append(w, "account", "s-keep", { kind: "revert", mergeId: "m1", fields: [{ fieldId: "industry", fold: { candidates: [fact], pending: [], observed: [] } }] } as never, 1200);
    assert.equal((await nudge(w)).status, 200);
    assert.equal((await sql(w, `SELECT industry FROM accounts WHERE id = '${keep}'`))[0].industry, "Retail");
    assert.deepEqual(await outOf(keep), ["merge", "edit", "merge"]);

    ledger.set(w, "account", "s-keep", { domain: "gone.example" }, 1250);
    ledger.set(w, "contact", "s-person", { fullName: "Pat Lee", email: "pat@unrelated.example" }, 1250);
    assert.equal((await nudge(w)).status, 200);
    assert.equal((await account(w, keep)).domain, "gone.example");
    const fromId = contactIdFor("", { fullName: "Pat Lee", email: "pat@unrelated.example" });
    ledger.set(w, "association", "late-link", { association: "contact_account", fromId, toId: gone, primary: true }, 1260);
    assert.equal((await nudge(w)).status, 200);
    assert.deepEqual(await sql(w, `SELECT accountId FROM contacts WHERE id = '${fromId}'`), [{ accountId: keep }]);
  });

  it("sends a transferred LinkedIn clear as a person’s edit", async () => {
    const w = "r-profile";
    const [acc] = (await upsert(w, [{ domain: "company.example", name: "Co" }], "u1")).json.ids;
    const linkedinUrl = "https://linkedin.com/in/sam-lee";
    const [id] = (await ws(w).post("contacts/upsert", { records: [{ accountId: acc, fullName: "Sam Lee", linkedinUrl }], source: "pipe0", idempotencyKey: "p1" })).json.ids;
    ledger.set(w, "contact", "sam", { fullName: "Sam Lee", linkedinUrl }, 1000, { kind: "import", ref: `record:contact:${id}` });
    await nudge(w);
    const clear = { factId: "sam@2#0", fieldId: "linkedinUrl", value: null, sourceKind: "user", sourceRef: "user:u1", observedAt: 1100, confidence: 1 };
    ledger.set(w, "contact", "sam", { linkedinUrl: null }, 1100, { kind: "user", ref: "user:u1" });
    ledger.append(w, "contact", "sam", { kind: "revert", mergeId: "job-transfer:sam", fields: [{ fieldId: "linkedinUrl", fold: { candidates: [clear], pending: [], observed: [] } }] } as never, 1100);
    assert.equal((await nudge(w)).status, 200);
    assert.equal((await changes(w)).filter((c) => c.id === id).at(-1)?.op, "edit");
  });

  it("links a CRM stream to the unworked TAM row with its domain, and inserts a row for a company only the CRM knows", async () => {
    const w = "r2";
    const [tamId] = (await upsert(w, [{ domain: "northstar.example", name: "Northstar" }], "u1")).json.ids;
    ledger.set(w, "account", "s-north", { name: "Northstar Data", domain: "https://www.Northstar.example/" }, 1000, { kind: "hubspot", ref: "hubspot:account:1" });
    ledger.set(w, "account", "s-crm", { name: "Brightline", domain: "brightline.example", country: "US" }, 1000, { kind: "hubspot", ref: "hubspot:account:2" });
    assert.equal((await nudge(w)).status, 200);

    const north = await account(w, tamId);
    assert.deepEqual([north.stream, north.name, north.domain], ["s-north", "Northstar Data", "northstar.example"]);
    const rows = await sql(w, `SELECT id, stream, name, domain, country, status FROM accounts WHERE stream = 's-crm'`);
    assert.equal(rows.length, 1);
    assert.deepEqual([rows[0].name, rows[0].domain, rows[0].country, rows[0].status], ["Brightline", "brightline.example", "US", "new"]);

    // A later TAM upsert of that company finds the same row by domain: it fills TAM-only columns and leaves the ledger's fields.
    const again = await upsert(w, [{ domain: "brightline.example", name: "Brightline Robotics Inc", country: "DE", segmentIds: ["seg1"] }], "u2");
    assert.deepEqual(again.json.ids, [rows[0].id]);
    const crm = await account(w, String(rows[0].id));
    assert.deepEqual([crm.name, crm.country, crm.segmentIds], ["Brightline", "US", ["seg1"]]);
  });

  it("refuses records/edit of a ledger field on a linked row, and still takes the fields only the service keeps", async () => {
    const w = "r3";
    const [acc] = (await upsert(w, [{ domain: "cara.example", name: "Cara Co" }], "u1")).json.ids;
    const people = await ws(w).post("contacts/upsert", { records: [{ accountId: acc, fullName: "Cara Quill", email: "cara@cara.example" }], source: "pipe0", idempotencyKey: "p1" });
    const [con] = people.json.ids;
    ledger.set(w, "contact", "s-cara", { fullName: "Cara Quill", email: "cara@cara.example" }, 1000, { kind: "import", ref: `record:contact:${con}` });
    ledger.set(w, "contact", "s-cara", { title: "COO" }, 1100);
    assert.equal((await nudge(w)).status, 200);
    const contact = (await ws(w).post("contacts/get", { id: con })).json.contact;
    assert.deepEqual([contact.stream, contact.title], ["s-cara", "COO"]);

    const owned = await ws(w).post("records/edit", { object: "contact", id: con, patch: { title: "CEO" }, actorId: "u1", idempotencyKey: "e1" });
    assert.equal(owned.status, 409);
    assert.match(owned.json.error, /belong to its ledger record/);
    // A contact's emailStatus is the ledger's since 1.58.0; its triage status stays the service's.
    const status = await ws(w).post("records/edit", { object: "contact", id: con, patch: { emailStatus: "found" }, actorId: "u1", idempotencyKey: "e2" });
    assert.equal(status.status, 409);
    const own = await ws(w).post("records/edit", { object: "contact", id: con, patch: { status: "working" }, actorId: "u1", idempotencyKey: "e2b" });
    assert.equal(own.status, 200, JSON.stringify(own.json));
    await ws(w).post("contacts/upsert", { records: [{ accountId: acc, fullName: "Cara Quill", email: "cara@cara.example", emailStatus: "catch_all" }], source: "pipe0", idempotencyKey: "p1b", fill: "missing" });
    const after = (await ws(w).post("contacts/get", { id: con })).json.contact;
    assert.deepEqual([after.title, after.emailStatus ?? null, after.status], ["COO", null, "working"], "an upsert leaves a linked row's emailStatus alone");

    // The projector writes the stream's emailStatus back, cleared included, dated when the winning value became true.
    for (const [at, values] of [[1200, { emailStatus: "invalid", title: "CTO", lastContactedOn: "2026-11-20" }], [1300, { emailStatus: null, title: "CFO", lastContactedOn: null }]] as const) {
      ledger.set(w, "contact", "s-cara", values, at);
      assert.equal((await nudge(w)).status, 200);
      const kept = (await ws(w).post("contacts/get", { id: con })).json.contact;
      assert.deepEqual([kept.title, kept.emailStatus ?? null, kept.fieldUpdatedAt.emailStatus, kept.lastContactedOn ?? null], [values.title, values.emailStatus, at, values.lastContactedOn]);
      const listed = (await ws(w).post("register/contact/list", { filter: [{ field: "lastContactedOn", op: "lte", value: "2026-12-01" }], sort: { field: "lastContactedOn", dir: "asc" } })).json.rows.map((r: { values: Record<string, unknown> }) => r.values.lastContactedOn);
      assert.deepEqual(listed, values.lastContactedOn ? [values.lastContactedOn] : []);
    }

    // A lookup's verdict outranks a copy of the field whatever their times (CHECK_VERDICT_POLICY, the service's fold).
    ledger.set(w, "contact", "s-cara", { emailStatus: "valid" }, 1400, { kind: "import", ref: "register:contact:" + con });
    ledger.set(w, "contact", "s-cara", { emailStatus: "catch_all" }, 1350, { kind: "enrichment", ref: "treg:hunter:call_1" });
    assert.equal((await nudge(w)).status, 200);
    assert.equal((await ws(w).post("contacts/get", { id: con })).json.contact.emailStatus, "catch_all");

    // An unlinked row is edited as before, its emailStatus included.
    const [other] = (await ws(w).post("contacts/upsert", { records: [{ accountId: acc, fullName: "Dan Moss" }], source: "pipe0", idempotencyKey: "p2" })).json.ids;
    assert.equal((await ws(w).post("records/edit", { object: "contact", id: other, patch: { title: "CFO", emailStatus: "not_found" }, actorId: "u1", idempotencyKey: "e3" })).status, 200);
  });

  it("a contact's emailStatus stays with the address it was given for: upserts, edits and the projector's write-back", async () => {
    const w = "r3v";
    const [acc] = (await upsert(w, [{ domain: "vera.example", name: "Vera Co" }], "u1")).json.ids;
    let n = 0;
    const [id] = (await ws(w).post("contacts/upsert", { records: [{ accountId: acc, fullName: "Vera Lind", linkedinUrl: "https://linkedin.com/in/vera", email: "vera@vera.example", emailStatus: "valid" }], source: "pipe0", idempotencyKey: "v0" })).json.ids;
    const shown = async () => { const c = (await ws(w).post("contacts/get", { id })).json.contact; return [c.email ?? null, c.emailStatus ?? null]; };
    const edit = (patch: Record<string, unknown>) => ws(w).post("records/edit", { object: "contact", id, patch, actorId: "u1", idempotencyKey: `e${++n}` });

    const upsertBy = async (record: Record<string, unknown>, fill?: "missing") => {
      const out = await ws(w).post("contacts/upsert", { records: [{ accountId: acc, fullName: "Vera Lind", linkedinUrl: "https://linkedin.com/in/vera", ...record }], source: "pipe0", idempotencyKey: `v${++n}`, merge: { matchBy: ["linkedinUrl"] }, ...(fill ? { fill } : {}) });
      assert.deepEqual(out.json.ids, [id], JSON.stringify(out.json));
    };
    await upsertBy({ email: "lind@vera.example" });
    assert.deepEqual(await shown(), ["lind@vera.example", null], "an upsert's new address has no status");
    await upsertBy({ email: "other@vera.example", emailStatus: "invalid" }, "missing");
    assert.deepEqual(await shown(), ["lind@vera.example", null], "nor takes the status of one it did not take");
    await edit({ emailStatus: "valid" });
    await edit({ email: "LIND@vera.example" });
    assert.deepEqual(await shown(), ["LIND@vera.example", "valid"], "one address, spelled another way");
    await edit({ email: "v@vera.example" });
    assert.deepEqual(await shown(), ["v@vera.example", null]);
    await edit({ emailStatus: "valid" });
    await edit({ email: "vl@vera.example", emailStatus: "valid" });
    assert.deepEqual(await shown(), ["vl@vera.example", null], "a whole row sent back repeats the old address's status");
    await edit({ email: null, emailStatus: "not_found" });
    await upsertBy({ email: "found@vera.example", emailStatus: "valid" }, "missing");
    assert.deepEqual(await shown(), ["found@vera.example", "valid"], "a filled address brings its own");

    // The ledger holds another address and no status: the row's is not its.
    ledger.set(w, "contact", "s-vera", { fullName: "Vera Lind", email: "ledger@vera.example" }, 1000, { kind: "import", ref: `record:contact:${id}` });
    assert.equal((await nudge(w)).status, 200);
    assert.deepEqual(await shown(), ["ledger@vera.example", null]);
  });

  it("claims an edit's key for its whole operation with an empty patch: a missing record is a 404, a different operation a 409", async () => {
    const w = "r8";
    const [id] = (await upsert(w, [{ domain: "claim.example", name: "Claim" }], "u1")).json.ids;
    const claim = (key: string, payload: string, recordId = id) =>
      ws(w).post("records/edit", { object: "account", id: recordId, patch: {}, actorId: "u1", idempotencyKey: key, payload });
    assert.equal((await claim("k1", "digest-a")).status, 200);
    assert.equal((await claim("k1", "digest-a")).status, 200, "a replay");
    assert.equal((await claim("k1", "digest-b")).status, 409, "the same key for another operation");
    assert.equal((await claim("k2", "digest-a", "acc_missing")).status, 404);
    assert.equal((await ws(w).post("records/edit", { object: "account", id, patch: {}, actorId: "u1", idempotencyKey: "k3" })).status, 400, "an empty patch needs a payload");
    assert.equal((await account(w, id)).version, 1, "a claim changes nothing");
  });

  it("clears a value the ledger cleared, storing a column that cannot be null in its empty form", async () => {
    const w = "r9";
    const [id] = (await upsert(w, [{ domain: "clear.example", name: "Clear", industry: "Retail" }], "u1")).json.ids;
    ledger.set(w, "account", "s-clear", { name: "Clear", domain: "clear.example", industry: "Retail" }, 1000, { kind: "import", ref: `record:account:${id}` });
    ledger.set(w, "account", "s-clear", { industry: null, domain: null }, 1100);
    assert.equal((await nudge(w)).status, 200);
    const row = await account(w, id);
    assert.deepEqual([row.industry, row.domain], [undefined, ""]);
    // The released domain identifies nothing: a later upsert of it is a new company.
    const again = await upsert(w, [{ domain: "clear.example", name: "Someone Else" }], "u2");
    assert.notDeepEqual(again.json.ids, [id]);
  });

  it("links a Salesforce stream to the imported row its Salesforce id names, even a contact with no email; a cleared domain matches no other row", async () => {
    const w = "r10";
    const [acc] = (await upsert(w, [{ domain: "sf.example", name: "SF Co" }], "u1")).json.ids;
    const [con] = (await ws(w).post("contacts/upsert", { records: [{ accountId: acc, fullName: "Nora Field", sfId: "003000000000001AAA" }], source: "salesforce", idempotencyKey: "p1", merge: { matchBy: ["sfId"] } })).json.ids;
    ledger.set(w, "contact", "s-nora", { fullName: "Nora Field", title: "Buyer" }, 1000, { kind: "salesforce", ref: "salesforce:contact:003000000000001AAA" });
    assert.equal((await nudge(w)).status, 200);
    const rows = await sql(w, `SELECT id, stream, title FROM contacts WHERE fullName = 'Nora Field'`);
    assert.deepEqual(rows.map((r) => [r.id, r.stream, r.title]), [[con, "s-nora", "Buyer"]]);

    // An import once gave a row its lead's id: the contact that lead became takes the row over, and its id.
    const [was] = (await ws(w).post("contacts/upsert", { records: [{ accountId: acc, fullName: "Lee Marsh", email: "lee@sf.example", sfId: "00Q000000000001EAA" }], source: "salesforce", idempotencyKey: "p2", merge: { matchBy: ["sfId"] } })).json.ids;
    ledger.set(w, "contact", "s-lee", { fullName: "Lee Marsh", email: "lee@sf.example" }, 1000, { kind: "salesforce", ref: "salesforce:contact:003000000000002AAA" });
    assert.equal((await nudge(w)).status, 200);
    assert.deepEqual(await sql(w, `SELECT id, stream, sfId FROM contacts WHERE fullName = 'Lee Marsh'`), [{ id: was, stream: "s-lee", sfId: "003000000000002AAA" }]);

    // A stream for one Salesforce account never takes over a row another Salesforce account holds, even with its domain.
    const [other] = (await upsert(w, [{ domain: "shared.example", name: "Holder Co", sfId: "001000000000009AAA" }], "u3")).json.ids;
    ledger.set(w, "account", "s-intruder", { name: "Intruder", domain: "shared.example" }, 1000, { kind: "salesforce", ref: "salesforce:account:001000000000008AAA" });
    assert.equal((await nudge(w)).status, 200);
    const holder = await account(w, other);
    assert.deepEqual([holder.name, holder.stream], ["Holder Co", undefined]);

    // A Salesforce stream linked to a TAM row by domain gives that row its Salesforce id.
    const [tam] = (await upsert(w, [{ domain: "tam-only.example", name: "TAM Only" }], "u4")).json.ids;
    ledger.set(w, "account", "s-sf2", { name: "TAM Only", domain: "tam-only.example" }, 1000, { kind: "salesforce", ref: "salesforce:account:001000000000007AAA" });
    assert.equal((await nudge(w)).status, 200);
    assert.deepEqual([(await account(w, tam)).stream, (await account(w, tam)).sfId], ["s-sf2", "001000000000007AAA"]);

    // Two domainless accounts: clearing one's domain neither folds nor is blocked by the other.
    ledger.set(w, "account", "s-blank", { name: "Blank" }, 1000, { kind: "hubspot", ref: "hubspot:account:9" });
    ledger.set(w, "account", "s-sf", { name: "SF Co", domain: "sf.example" }, 1000, { kind: "import", ref: `record:account:${acc}` });
    ledger.set(w, "account", "s-sf", { domain: null }, 1100);
    assert.equal((await nudge(w)).status, 200);
    const accounts = await sql(w, `SELECT stream, domain FROM accounts WHERE stream IN ('s-blank', 's-sf') ORDER BY stream`);
    assert.deepEqual(accounts.map((r) => [r.stream, r.domain]), [["s-blank", ""], ["s-sf", ""]]);
    // A stream names its row whatever key it lost or never had; an unknown one is left out (1.67.0).
    assert.deepEqual((await ws(w).post("register/account/ids", { streams: ["s-sf", "s-sf2", "s-nobody"] })).json, { ids: { "s-sf": acc, "s-sf2": tam } });
    assert.deepEqual((await ws(w).post("register/contact/ids", { streams: ["s-nora"] })).json, { ids: { "s-nora": con } });
  });

  it("leaves the row's value for a field the stream never asserted", async () => {
    const w = "r11";
    const [id] = (await upsert(w, [{ domain: "keep.example", name: "Keep", country: "US", industry: "Retail" }], "u1")).json.ids;
    ledger.set(w, "account", "s-keep", { name: "Keep Inc", domain: "keep.example" }, 1000, { kind: "hubspot", ref: "hubspot:account:5" });
    assert.equal((await nudge(w)).status, 200);
    const row = await account(w, id);
    assert.deepEqual([row.stream, row.name, row.country, row.industry], ["s-keep", "Keep Inc", "US", "Retail"]);
    assert.equal((await changes(w)).some((c) => c.id === id && c.op === "edit" && (Array.isArray(c.fields) ? c.fields : Object.keys(c.fields as object)).includes("country")), false);
  });

  it("never folds a row another Salesforce record holds into a stream that names a different Salesforce record", async () => {
    const w = "r12";
    const [mine, theirs] = (await upsert(w, [{ domain: "mine.example", name: "Mine" }, { domain: "theirs.example", name: "Theirs", sfId: "001000000000005AAA" }], "u1")).json.ids;
    ledger.set(w, "account", "s-mine", { name: "Mine", domain: "mine.example" }, 1000, { kind: "import", ref: `record:account:${mine}` });
    ledger.set(w, "account", "s-mine", { name: "Mine" }, 1050, { kind: "salesforce", ref: "salesforce:account:001000000000004AAA" });
    ledger.set(w, "account", "s-mine", { domain: "theirs.example" }, 1100);
    assert.equal((await nudge(w)).status, 200);
    assert.equal((await account(w, theirs)).sfId, "001000000000005AAA", "the other record's row is still there");
    assert.equal((await account(w, mine)).domain, "mine.example");
  });

  it("lands a domain once the record that held it releases it, whatever order the projector applied them in", async () => {
    const w = "r13";
    const [a, b] = (await upsert(w, [{ domain: "x.example", name: "A" }, { domain: "b.example", name: "B" }], "u1")).json.ids;
    ledger.set(w, "account", "s-a", { name: "A", domain: "x.example" }, 1000, { kind: "import", ref: `record:account:${a}` });
    ledger.set(w, "account", "s-b", { name: "B", domain: "b.example" }, 1000, { kind: "import", ref: `record:account:${b}` });
    assert.equal((await nudge(w)).status, 200);
    // B's claim is applied before A's release.
    ledger.set(w, "account", "s-b", { domain: "x.example" }, 1200);
    assert.equal((await nudge(w)).status, 200);
    assert.equal((await account(w, b)).domain, "b.example", "blocked while A holds it");
    ledger.set(w, "account", "s-a", { domain: "a.example" }, 1100);
    assert.equal((await nudge(w)).status, 200);
    assert.deepEqual([(await account(w, a)).domain, (await account(w, b)).domain], ["a.example", "x.example"]);

    // A wait the ledger moved on from never lands: B waits for a.example, then wants c.example instead.
    ledger.set(w, "account", "s-b", { domain: "a.example" }, 1300);
    assert.equal((await nudge(w)).status, 200);
    ledger.set(w, "account", "s-b", { domain: "c.example" }, 1400);
    ledger.set(w, "account", "s-a", { domain: "z.example" }, 1500);
    assert.equal((await nudge(w)).status, 200);
    assert.deepEqual([(await account(w, a)).domain, (await account(w, b)).domain], ["z.example", "c.example"]);
  });

  it("lands one pending claimant, keeps the loser's dependents blocked and links waiting contacts", async () => {
    const w = "contested";
    await ws(w).post("provision");
    for (const stream of ["a", "b", "c", "d", "holder"]) {
      ledger.set(w, "account", stream, { name: stream, domain: `${stream}.example` }, 1000);
    }
    assert.equal((await nudge(w)).status, 200);
    for (const stream of ["a", "c", "b"]) ledger.set(w, "account", stream, { domain: "holder.example" }, stream === "a" ? 1200 : 1100);
    ledger.set(w, "account", "d", { domain: "c.example" }, 1300);
    assert.equal((await nudge(w)).status, 200);
    await ctx.app.registry.with(w, (db) => db.write((c) => c.run(`INSERT INTO contacts (id, accountId, fullName, email, source, updatedAt)
      VALUES ('waiting', '', 'Waiting', 'person@holder.example', 'fixture', 1)`)));
    ledger.set(w, "account", "holder", { domain: "released.example" }, 1400);
    assert.equal((await nudge(w)).status, 200);
    assert.deepEqual(await sql(w, "SELECT stream FROM accounts WHERE domain = 'holder.example'"), [{ stream: "b" }]);
    assert.deepEqual(await sql(w, "SELECT stream FROM register_pending ORDER BY stream"), [{ stream: "a" }, { stream: "c" }, { stream: "d" }]);
    assert.deepEqual(await sql(w, "SELECT a.stream FROM contacts c JOIN accounts a ON c.accountId = a.id WHERE c.id = 'waiting'"), [{ stream: "b" }]);
  });

  it("lets a swap free both domains even when an older outside claimant wants one", async () => {
    const w = "contested-swap";
    await ws(w).post("provision");
    for (const stream of ["a", "b", "c"]) ledger.set(w, "account", stream, { name: stream, domain: `${stream}.example` }, 0);
    assert.equal((await nudge(w)).status, 200);
    ledger.set(w, "account", "c", { domain: "b.example" }, 1);
    ledger.set(w, "account", "a", { domain: "b.example" }, 2);
    assert.equal((await nudge(w)).status, 200);
    ledger.set(w, "account", "b", { domain: "a.example" }, 3);
    assert.equal((await nudge(w)).status, 200);
    assert.deepEqual(await sql(w, "SELECT stream, domain FROM accounts ORDER BY stream"), [
      { stream: "a", domain: "b.example" }, { stream: "b", domain: "a.example" }, { stream: "c", domain: "c.example" },
    ]);
    assert.deepEqual(await sql(w, "SELECT stream, domain FROM register_pending"), [{ stream: "c", domain: "b.example" }]);
  });

  it("swaps two accounts' domains when the ledger swapped them before the projector caught up", async () => {
    const w = "r15";
    const [p, q] = (await upsert(w, [{ domain: "p.example", name: "P" }, { domain: "q.example", name: "Q" }], "u1")).json.ids;
    ledger.set(w, "account", "s-p", { name: "P", domain: "p.example" }, 1000, { kind: "import", ref: `record:account:${p}` });
    ledger.set(w, "account", "s-q", { name: "Q", domain: "q.example" }, 1000, { kind: "import", ref: `record:account:${q}` });
    assert.equal((await nudge(w)).status, 200);
    ledger.set(w, "account", "s-p", { domain: "tmp.example" }, 1100);
    ledger.set(w, "account", "s-q", { domain: "p.example" }, 1200);
    ledger.set(w, "account", "s-p", { domain: "q.example" }, 1300);
    assert.equal((await nudge(w)).status, 200);
    assert.deepEqual([(await account(w, p)).domain, (await account(w, q)).domain], ["q.example", "p.example"]);
  });

  it("keeps fieldUpdatedAt at the winning value's time even when the value did not change", async () => {
    const w = "r14";
    const [id] = (await upsert(w, [{ domain: "same.example", name: "Same", industry: "Retail" }], "u1")).json.ids;
    ledger.set(w, "account", "s-same", { name: "Same", domain: "same.example", industry: "Retail" }, 1000, { kind: "import", ref: `record:account:${id}` });
    ledger.set(w, "account", "s-same", { industry: "Retail" }, 5000, { kind: "salesforce", ref: "salesforce:account:001000000000006AAA" });
    assert.equal((await nudge(w)).status, 200);
    assert.equal((await account(w, id)).fieldUpdatedAt.industry, 5000);
  });

  it("clears every value the ledger erased from the row", async () => {
    const w = "r16";
    const [acc] = (await upsert(w, [{ domain: "erase.example", name: "Erase Co" }], "u1")).json.ids;
    const [con] = (await ws(w).post("contacts/upsert", { records: [{ accountId: acc, fullName: "Ivy Gone", email: "ivy@erase.example" }], source: "pipe0", idempotencyKey: "p1" })).json.ids;
    ledger.set(w, "contact", "s-ivy", { fullName: "Ivy Gone", email: "ivy@erase.example", phone: "+1 555" }, 1000, { kind: "import", ref: `record:contact:${con}` });
    assert.equal((await nudge(w)).status, 200);
    ledger.append(w, "contact", "s-ivy", { kind: "lifecycle", op: "erase" }, 1100);
    assert.equal((await nudge(w)).status, 200);
    const [row] = await sql(w, `SELECT fullName, email, phone, deletedAt FROM contacts WHERE id = '${con}'`);
    assert.deepEqual([row.fullName, row.email, row.phone, row.deletedAt != null], ["", null, null, true]);
  });

  it("drops a record deleted on the ledger from lists, counts and facets, and brings it back on restore", async () => {
    const w = "r4";
    const [id] = (await upsert(w, [{ domain: "gone.example", name: "Gone", industry: "Retail" }, { domain: "kept.example", name: "Kept", industry: "Retail" }], "u1")).json.ids;
    ledger.set(w, "account", "s-gone", { name: "Gone", domain: "gone.example" }, 1000, { kind: "import", ref: `record:account:${id}` });
    ledger.append(w, "account", "s-gone", { kind: "lifecycle", op: "delete" }, 1100);
    assert.equal((await nudge(w)).status, 200);
    const names = async () => (await ws(w).post("accounts/list", {})).json.rows.map((r: { name: string }) => r.name);
    assert.deepEqual(await names(), ["Kept"]);
    assert.equal((await ws(w).post("segments/count", { filter: {} })).json.total, 1);
    assert.equal((await ws(w).post("accounts/facets", { groupBy: "industry" })).json.total, 1);
    assert.deepEqual((await ws(w).post("register/account/ids", { streams: ["s-gone"] })).json, { ids: { "s-gone": id } });

    ledger.append(w, "account", "s-gone", { kind: "lifecycle", op: "restore" }, 1200);
    assert.equal((await nudge(w)).status, 200);
    assert.deepEqual((await names()).sort(), ["Gone", "Kept"]);
  });

  it("lists worked and unworked rows through register/<object>/list with the generic list request, leaving out rows deleted on the ledger", async () => {
    const w = "r4l";
    const [worked, gone] = (await upsert(w, [
      { domain: "worked.example", name: "Worked", industry: "Retail", employees: 50, segmentIds: ["s1"] },
      { domain: "gone.example", name: "Gone", industry: "Retail", employees: 60 },
      { domain: "tam1.example", name: "Tam One", industry: "Retail", employees: 70 },
      { domain: "tam2.example", name: "Tam Two", industry: "", employees: 80 },
    ], "u1")).json.ids;
    ledger.set(w, "account", "s-worked", { name: "Worked", domain: "worked.example", industry: "Software" }, 1000, { kind: "import", ref: `record:account:${worked}` });
    ledger.set(w, "account", "s-gone", { name: "Gone", domain: "gone.example" }, 1000, { kind: "import", ref: `record:account:${gone}` });
    ledger.append(w, "account", "s-gone", { kind: "lifecycle", op: "delete" }, 1100);
    assert.equal((await nudge(w)).status, 200);

    const list = async (body: unknown) => (await ws(w).post("register/account/list", body)).json;
    const page1 = await list({ sort: { field: "employees", dir: "asc" }, limit: 2 });
    assert.equal(page1.total, 3);
    assert.deepEqual(page1.rows.map((r: { title: string; stream: string | null }) => [r.title, r.stream]), [["Worked", "s-worked"], ["Tam One", null]]);
    assert.deepEqual([page1.rows[0].values.industry, page1.rows[0].values.segmentIds], ["Software", ["s1"]]);
    const page2 = await list({ sort: { field: "employees", dir: "asc" }, limit: 2, cursor: page1.nextCursor });
    assert.deepEqual([page2.rows.map((r: { title: string }) => r.title), page2.nextCursor], [["Tam Two"], null]);
    // Empty text reads as empty, as the fake reads it.
    assert.deepEqual((await list({ filter: [{ field: "industry", op: "empty" }] })).rows.map((r: { title: string }) => r.title), ["Tam Two"]);
    assert.equal((await ws(w).post("register/account/list", { filter: [{ field: "nope", op: "empty" }] })).status, 400);
  });

  it("lists, filters and sorts on the workspace's custom fields, keeps a multi-value field's order, and leaves archived fields out (1.22.0)", async () => {
    const w = "r4c";
    const [a, b] = (await upsert(w, [{ domain: "a.example", name: "A" }, { domain: "b.example", name: "B" }, { domain: "c.example", name: "C" }], "u1")).json.ids;
    const field = (slug: string, rest: Record<string, unknown>) => ({ fieldId: `custom.${slug}`, apiName: `custom.${slug}`, label: slug, ...rest });
    ledger.extensions.set(w, {
      account: {
        registryVersion: 1,
        customFields: [
          field("renewal_risk", { type: "picklist", options: [{ value: "high", label: "High", active: true }, { value: "low", label: "Low", active: true }] }),
          field("seats", { type: "number" }),
          field("emails", { type: "emails" }),
          field("old", { type: "text", archivedAt: 1 }),
        ],
      } as never,
    });
    ledger.set(w, "account", "s-a", { name: "A", domain: "a.example", "custom.renewal_risk": "high", "custom.seats": 120, "custom.emails": ["z@a.example", "b@a.example"], "custom.old": "x" }, 1000, { kind: "import", ref: `record:account:${a}` });
    ledger.set(w, "account", "s-b", { name: "B", domain: "b.example", "custom.renewal_risk": "low", "custom.seats": 9 }, 1000, { kind: "import", ref: `record:account:${b}` });
    assert.equal((await nudge(w)).status, 200);

    const list = async (body: unknown) => (await ws(w).post("register/account/list", body)).json;
    const titles = (page: { rows: Array<{ title: string }> }) => page.rows.map((r) => r.title);
    const high = await list({ filter: [{ field: "custom.renewal_risk", op: "eq", value: "high" }] });
    assert.deepEqual(titles(high), ["A"]);
    await ws(w).post("contacts/upsert", { records: [{ accountId: a, fullName: "At A" }, { accountId: b, fullName: "At B" }], source: "test", idempotencyKey: "company-contacts" });
    const company = { fields: [], filter: [{ field: "custom.seats", op: "gte", value: 100 }] };
    const people = await ws(w).post("register/contact/list", { company });
    assert.equal(people.status, 200);
    assert.deepEqual(titles(people.json), ["At A"]);
    assert.equal((await ws(w).post("register/contact/list", { company: { ...company, filter: [{ field: "custom.old", op: "empty" }] } })).status, 400);
    assert.deepEqual(high.rows[0].values["custom.emails"], ["z@a.example", "b@a.example"], "the primary stays first");
    assert.equal("custom.old" in high.rows[0].values, false);
    assert.deepEqual(titles(await list({ sort: { field: "custom.seats", dir: "asc" } })), ["B", "A", "C"], "empty sorts last");
    assert.deepEqual(titles(await list({ filter: [{ field: "custom.emails", op: "hasAny", value: ["b@a.example"] }] })), ["A"]);
    assert.equal((await ws(w).post("register/account/list", { filter: [{ field: "custom.old", op: "empty" }] })).status, 400);
  });

  it("folds an unlinked row into the linked one when the ledger moves the company to that row's domain, keeping its Salesforce id and segments", async () => {
    const w = "r5";
    const [oldId, dupId] = (await upsert(w, [{ domain: "old.example", name: "Acme", segmentIds: ["s1"] }, { domain: "acme.example", name: "Acme (TAM)", sfId: "001000000000001AAA", segmentIds: ["s2"] }], "u1")).json.ids;
    await ws(w).post("accounts/annotate", { records: [{ id: dupId, revenue: 5_000_000, revenueSource: "estimate", traits: { model: "b2b" } }] });
    await ws(w).post("contacts/upsert", { records: [{ accountId: dupId, fullName: "Eve Stone" }], source: "pipe0", idempotencyKey: "p1" });
    ledger.set(w, "account", "s-acme", { name: "Acme", domain: "old.example" }, 1000, { kind: "import", ref: `record:account:${oldId}` });
    ledger.set(w, "account", "s-acme", { domain: "acme.example" }, 1100);
    assert.equal((await nudge(w)).status, 200);
    const rows = await sql(w, `SELECT id, domain, stream FROM accounts ORDER BY id`);
    assert.deepEqual(rows.map((r) => [r.id, r.domain, r.stream]), [[oldId, "acme.example", "s-acme"]]);
    const eve = await sql(w, `SELECT accountId FROM contacts WHERE fullName = 'Eve Stone'`);
    assert.deepEqual(eve.map((r) => r.accountId), [oldId], "the folded row's contacts move to the company's row");
    const merged = await account(w, oldId);
    assert.deepEqual([merged.sfId, merged.segmentIds.sort(), merged.revenue, merged.traits], ["001000000000001AAA", ["s1", "s2"], 5_000_000, { model: "b2b" }]);
  });

  it("does not fold two companies Salesforce knows as different records: the row keeps its domain", async () => {
    const w = "r7";
    const [a, b] = (await upsert(w, [{ domain: "one.example", name: "One", sfId: "001000000000002AAA" }, { domain: "two.example", name: "Two", sfId: "001000000000003AAA" }], "u1")).json.ids;
    ledger.set(w, "account", "s-one", { name: "One", domain: "one.example" }, 1000, { kind: "import", ref: `record:account:${a}` });
    ledger.set(w, "account", "s-one", { domain: "two.example" }, 1100);
    assert.equal((await nudge(w)).status, 200);
    assert.deepEqual([(await account(w, a)).domain, (await account(w, b)).domain], ["one.example", "two.example"]);
  });

  it("a rebuild links and writes back streams that were projected before the register existed", async () => {
    const w = "r6";
    const [id] = (await upsert(w, [{ domain: "late.example", name: "Late Co" }], "u1")).json.ids;
    ledger.set(w, "account", "s-late", { name: "Late Co", domain: "late.example", industry: "Software" }, 1000, { kind: "import", ref: `record:account:${id}` });
    assert.equal((await nudge(w)).status, 200);
    // As before migration 6: no link, no written-back values.
    await ctx.app.registry.with(w, (x) => x.write((c) => c.run(`UPDATE accounts SET stream = NULL, ledgerVersion = NULL, industry = NULL`), "exclusive"));
    const rebuilt = await ws(w).post("projector/rebuild", { object: "account" });
    assert.equal(rebuilt.status, 200, JSON.stringify(rebuilt.json));
    const row = await account(w, id);
    assert.deepEqual([row.stream, row.ledgerVersion, row.industry], ["s-late", 1, "Software"]);
  });

  it("search finds register accounts and contacts, worked or not, by name, domain or email, by record id and with a detail", async () => {
    const w = "r-search";
    const [zenith] = (await upsert(w, [{ domain: "zenith.example", name: "Zenith Labs" }, { domain: "zenpeak.example", name: "Peak" }, { domain: "nope.example", name: "Nope" }], "u1")).json.ids;
    const added = await ws(w).post("contacts/upsert", { records: [{ accountId: zenith, fullName: "Zoe Lane", email: "zoe@zenith.example" }], source: "pipe0", idempotencyKey: "c1" });
    assert.equal(added.json.upserted, 1, JSON.stringify(added.json));
    ledger.set(w, "account", "s-zen", { name: "Zenith Labs", domain: "zenith.example" }, 1000, { kind: "import", ref: `record:account:${zenith}` });
    ledger.set(w, "deal", "s-deal", { name: "Zenith expansion", amount: 5000, currency: "USD", stage: "proposal" }, 1001);
    assert.equal((await nudge(w)).status, 200);
    const [{ id: zoe }] = await sql(w, `SELECT id FROM contacts`);
    const [{ id: peak }] = await sql(w, `SELECT id FROM accounts WHERE name = 'Peak'`);

    type Hit = { object: string; id: string; title: string; detail?: unknown };
    const hits = ((await ws(w).post("p/search", { q: "ZEN" })).json.hits as Hit[]).map((h) => [h.object, h.id, h.title, h.detail]);
    assert.deepEqual(hits.sort((a, b) => `${a[0]}${a[2]}`.localeCompare(`${b[0]}${b[2]}`)), [
      ["account", peak, "Peak", { domain: "zenpeak.example" }],
      ["account", zenith, "Zenith Labs", { domain: "zenith.example" }],
      ["contact", zoe, "Zoe Lane", { email: "zoe@zenith.example", company: "Zenith Labs" }],
      ["deal", "s-deal", "Zenith expansion", { amount: 5000, currency: "USD", stage: "proposal" }],
    ]);
    const bounded = (await ws(w).post("p/search", { q: "zen", perObject: 1, objects: ["account"] })).json.hits as Hit[];
    assert.deepEqual(bounded.map((h) => h.id), [zenith], "one per object, the title that starts with the query first");
  });

  it("fills search limits with prefix hits before ranked substring fallbacks", async () => {
    const w = "r-search-bounds";
    const ids = (await upsert(w, [
      { domain: "prefix-old.example", name: "Nova Older", ownerId: "rep-a" },
      { domain: "prefix-new.example", name: "Nova Newer", ownerId: "rep-b" },
      { domain: "nova-domain.example", name: "Domain only", ownerId: "rep-b" },
      { domain: "interior.example", name: "Supernova", ownerId: "rep-a" },
    ], "seed")).json.ids;
    await sql(w, `UPDATE accounts SET updatedAt = CASE name WHEN 'Nova Older' THEN 100 WHEN 'Nova Newer' THEN 200 WHEN 'Domain only' THEN 500 ELSE 400 END`);
    const people = await ws(w).post("contacts/upsert", { records: ids.map((accountId: string, i: number) => ({ accountId,
      fullName: ["Nova Older", "Nova Newer", "Domain only", "Supernova"][i],
      email: `person@${["prefix-old.example", "prefix-new.example", "nova-domain.example", "interior.example"][i]}`,
    })), source: "seed", idempotencyKey: "people" });
    assert.equal(people.status, 200);
    await sql(w, `UPDATE contacts SET updatedAt = a.updatedAt, ownerId = a.ownerId FROM accounts a WHERE a.id = contacts.accountId`);
    const search = async (object: string, q: string, perObject: number, scopes?: Record<string, unknown>) => {
      const result = await ws(w).post("p/search", { q, objects: [object], limit: 50, perObject, ...(scopes ? { scopes } : {}) });
      assert.equal(result.status, 200);
      return result.json.hits.map((h: { id: string }) => h.id);
    };
    for (const [object, records] of [["account", ids], ["contact", people.json.ids]] as const) {
      for (const [limit, indices] of [[1, [1]], [3, [1, 0, 2]], [4, [1, 0, 2, 3]]] as const) {
        assert.deepEqual(await search(object, "NOVA", limit), indices.map((i) => records[i]));
      }
      assert.deepEqual(await search(object, "ova", 3), [records[2], records[3], records[1]]);
      assert.deepEqual(await search(object, "nova", 2, { [object]: { field: "ownerId", owners: ["rep-a"], unowned: false } }), [records[0], records[3]]);
      assert.deepEqual(await search(object, "never-present", 3), []);
    }
    await sql(w, `UPDATE accounts SET deletedAt = 1 WHERE name IN ('Nova Older', 'Nova Newer')`);
    await sql(w, `UPDATE contacts SET deletedAt = 1 WHERE fullName IN ('Nova Older', 'Nova Newer')`);
    for (const [object, records] of [["account", ids], ["contact", people.json.ids]] as const) {
      assert.deepEqual(await search(object, "nova", 1), [records[2]], "inactive prefixes cannot prove a prefix-only result is sufficient");
    }
  });

  it("matches the baseline search when the best rows follow the sample and tie at the cutoff", async () => {
    const w = "r-search-adversarial";
    assert.equal((await ws(w).post("provision")).status, 200);
    await ctx.app.registry.with(w, (workspace) => workspace.write(async (c) => {
      // The first 4096 rows fill the sample; its inactive rows must not qualify.
      await c.run(`INSERT INTO accounts (id, domain, name, source, updatedAt, deletedAt)
        SELECT 'acc_' || lpad(i::VARCHAR, 20, '0'), 'early-' || i || '.example', 'Nova Zulu stale ' || i,
          'fixture', CASE WHEN i IN (10, 11) THEN 9999 ELSE 1 END, CASE WHEN i IN (10, 11) THEN i ELSE NULL END
        FROM range(4096) t(i)`);
      await c.run(`INSERT INTO contacts (id, accountId, fullName, email, source, updatedAt, deletedAt)
        SELECT 'con_' || lpad(i::VARCHAR, 20, '0'), 'acc_00000000000000000000', 'Nova Zulu stale ' || i,
          'early-' || i || '@adversarial.example', 'fixture', CASE WHEN i IN (10, 11) THEN 9999 ELSE 1 END,
          CASE WHEN i IN (10, 11) THEN i ELSE NULL END FROM range(4096) t(i)`);
      for (const [i, label] of [[9003, "Middle"], [9001, "Zulu"], [9002, "Alpha"]] as const) {
        await c.run(`INSERT INTO accounts (id, domain, name, source, updatedAt)
          VALUES ('acc_' || lpad('${i}', 20, '0'), 'best-${i}.example', 'Nova Alpha best ${label}', 'fixture', 1000)`);
        await c.run(`INSERT INTO contacts (id, accountId, fullName, email, source, updatedAt)
          VALUES ('con_' || lpad('${i}', 20, '0'), 'acc_00000000000000000000', 'Nova Alpha best ${label}',
            'best-${i}@adversarial.example', 'fixture', 1000)`);
      }
    }));
    for (const [table, title] of [["accounts", "name"], ["contacts", "fullName"]]) {
      const [sample] = await sql(w, `SELECT count(*) AS n, count(*) FILTER (WHERE deletedAt IS NOT NULL) AS inactive,
        count(*) FILTER (WHERE starts_with(${title}, 'Nova Alpha')) AS best
        FROM (SELECT ${title}, deletedAt FROM ${table} LIMIT 4096) sampled`);
      assert.deepEqual([sample.n, sample.inactive, sample.best], [4096, 2, 0]);
    }
    const baseline: Record<string, string> = {
      account: `SELECT 'account' AS object, id, name AS title, updatedAt AS updated_at, domain,
        NULL::VARCHAR AS email, NULL::VARCHAR AS company FROM accounts WHERE deletedAt IS NULL
        AND (contains(lower(name), 'nova') OR contains(lower(domain), 'nova'))
        ORDER BY starts_with(lower(name), 'nova') DESC, updatedAt DESC, id LIMIT 2`,
      contact: `SELECT 'contact' AS object, p.id, p.fullName AS title, p.updatedAt AS updated_at,
        NULL::VARCHAR AS domain, nullif(p.email, '') AS email, a.name AS company
        FROM contacts p LEFT JOIN accounts a ON a.id = p.accountId WHERE p.deletedAt IS NULL
        AND (contains(lower(p.fullName), 'nova') OR contains(lower(p.email), 'nova')
          OR contains(array_to_string(coalesce(p.additionalEmails, []::VARCHAR[]), ' '), 'nova'))
        ORDER BY starts_with(lower(p.fullName), 'nova') DESC, p.updatedAt DESC, p.id LIMIT 2`,
    };
    for (const objects of [["account"], ["contact"], ["account", "contact"]]) {
      const expected = (await sql(w, `SELECT * FROM (${objects.map((o) => `(${baseline[o]})`).join(" UNION ALL ")}) hits
        ORDER BY starts_with(lower(title), 'nova') DESC, updated_at DESC, id LIMIT 3`)).map((r) => ({
        object: r.object, id: r.id, title: r.title, updatedAt: Number(r.updated_at),
        detail: r.object === "account" ? { domain: r.domain } : { email: r.email, company: r.company },
      }));
      const result = await ws(w).post("p/search", { q: "nova", objects, perObject: 2, limit: 3 });
      assert.equal(result.status, 200);
      assert.deepEqual(result.json.hits, expected);
      const prefix = objects[0] === "account" ? "acc" : "con";
      assert.deepEqual(result.json.hits.map((h: { id: string }) => h.id), objects.length === 1
        ? [9001, 9002].map((i) => `${prefix}_${String(i).padStart(20, "0")}`)
        : ["acc_00000000000000009001", "acc_00000000000000009002", "con_00000000000000009001"]);
    }
  });

  it("links a ledger contact to the account its email's domain names, whichever arrives first, never by a personal domain (1.16.0)", async () => {
    const w = "r21";
    const [acme] = (await upsert(w, [{ domain: "acme.example", name: "Acme", industry: "Software" }], "u21")).json.ids;
    ledger.set(w, "contact", "s-ann", { fullName: "Ann Acme", email: "Ann@Acme.example" }, 1000, { kind: "hubspot", ref: "hubspot:contact:8" });
    ledger.set(w, "contact", "s-bo", { fullName: "Bo Free", email: "bo@gmail.com" }, 1000, { kind: "hubspot", ref: "hubspot:contact:9" });
    ledger.set(w, "contact", "s-cy", { fullName: "Cy Later", email: "cy@later.example" }, 1000, { kind: "hubspot", ref: "hubspot:contact:10" });
    assert.equal((await nudge(w)).status, 200);
    // The company Cy works at arrives after Cy.
    const [later] = (await upsert(w, [{ domain: "later.example", name: "Later" }], "u21b")).json.ids;
    await upsert(w, [{ domain: "gmail.com", name: "Google Mail" }], "u21c");
    const gate = { id: "sw", base: 10, max: 50, industries: { software: 40 }, countries: {}, employees: [], excludeIndustries: [], excludeCountries: [], custom: [] };
    assert.equal((await ws(w).post("rescore", { icp: {}, gates: [gate] })).status, 200);
    const rows = (await ws(w).post("register/contact/list", { sort: { field: "fullName", dir: "asc" } })).json.rows as Array<{ title: string; accountId: string; values: Record<string, unknown> }>;
    assert.deepEqual(rows.map((r) => [r.title, r.accountId, r.values.accountIcpIds]), [["Ann Acme", acme, ["sw"]], ["Bo Free", "", null], ["Cy Later", later, null]]);
    const history = await sql(w, `SELECT id, field, newValue, source FROM field_history WHERE field = 'accountId' ORDER BY newValue`);
    assert.deepEqual(history.map((h) => [h.field, h.newValue, h.source]), [["accountId", acme, "link:domain"], ["accountId", later, "link:domain"]].sort((a, b) => String(a[1]).localeCompare(String(b[1]))));
  });

  it("links by domain without an association build and preserves the link when that build arrives", async () => {
    const w = "domain-no-edges";
    const [company] = (await upsert(w, [{ domain: "a.example", name: "A" }], "company")).json.ids;
    ledger.set(w, "contact", "ann", { fullName: "Ann", email: "ann@a.example" }, 1000);
    const defs = ledger.defs.bind(ledger);
    ledger.defs = (org) => defs(org).filter((d) => org !== w || d.apiName !== "association");
    try {
      await ctx.app.projector.catchUp(w);
      assert.deepEqual(await sql(w, "SELECT accountId FROM contacts"), [{ accountId: company }]);
    } finally {
      ledger.defs = defs;
    }
    await ctx.app.projector.catchUp(w);
    assert.deepEqual(await sql(w, "SELECT accountId FROM contacts WHERE accountLedger IS NOT TRUE"), [{ accountId: company }]);
  });

  it("records an explicit confirmation of a domain match exactly once without emitting a move", async () => {
    const w = "confirmed-domain";
    const [accountId] = (await upsert(w, [{ domain: "north.test", name: "North" }], "north")).json.ids;
    const person = { fullName: "Lee", email: "lee@north.test" };
    ledger.set(w, "contact", "lee", person, 1000);
    assert.equal((await nudge(w)).status, 200);
    const [row] = (await ws(w).post("register/contact/list", { limit: 1 })).json.rows;
    assert.equal(row.accountId, accountId);
    const read = async () => (await ws(w).post("contacts/get", { id: row.id })).json.contact.fieldUpdatedAt.accountId;
    const assign = async (idempotencyKey: string, fill: "all" | "missing") => {
      const result = await ws(w).post("contacts/upsert", { records: [{ ...person, accountId }], source: "csv", idempotencyKey, fill });
      assert.deepEqual(result.json.ids, [row.id]);
    };
    const before = await changes(w);
    assert.equal(await read(), undefined);
    await assign("fill", "missing");
    assert.equal(await read(), undefined);
    await assign("confirm", "all");
    const confirmed = await read();
    assert.equal(typeof confirmed, "number");
    await assign("repeat", "all");
    assert.equal(await read(), confirmed);
    assert.deepEqual(await changes(w), before);
  });

  const streamAt = (prefix: string, shard: number) => {
    for (let i = 0; ; i++) if (shardOf(`${prefix}${i}`) === shard) return `${prefix}${i}`;
  };

  it("applies primary company edges before domain guesses regardless of projection order, including rebuilds", async () => {
    for (const [mode, contactShard, edgeShard, edgeFirst] of [
      ["edge-shard-first", 1, 0, true], ["contact-shard-first", 0, 1, false],
      ["edge-batch-first", 0, 0, true], ["contact-batch-first", 0, 0, false],
      ["rebuild", 1, 0, true], ["contact-before-delete", 0, 1, false],
    ] as const) {
      const w = `edge-order-${mode}`;
      const [company] = (await upsert(w, [{ domain: "chosen.example", name: "Chosen" }, { domain: "guess.example", name: "Guess" }], "companies")).json.ids;
      const email = "ann@guess.example";
      const contactId = contactIdFor("", { fullName: "Ann", email });
      const contactStream = streamAt("person-", contactShard);
      const edgeStream = streamAt("edge-", edgeShard);
      const contact = () => ledger.set(w, "contact", contactStream, { fullName: "Ann", email }, 1000);
      const edge = () => ledger.set(w, "association", edgeStream, { association: "contact_account", fromId: contactId, toId: company, primary: true }, 1000);
      if (edgeFirst) { edge(); contact(); } else { contact(); edge(); }
      const deleted = mode === "contact-before-delete";
      if (deleted) ledger.append(w, "association", edgeStream, { kind: "lifecycle", op: "delete" }, 1100);
      if (mode === "rebuild") {
        const defs = ledger.defs.bind(ledger);
        ledger.defs = (org) => defs(org).filter((d) => org !== w || d.apiName !== "contact");
        assert.equal((await nudge(w)).status, 200);
        ledger.defs = defs;
      }
      assert.equal((await nudge(w)).status, 200);
      assert.deepEqual((await sql(w, `SELECT accountId, accountLedger FROM contacts WHERE id = '${contactId}'`)).map((r) => [r.accountId, r.accountLedger]), [[deleted ? "" : company, true]], mode);
      assert.deepEqual(await sql(w, `SELECT oldValue, newValue FROM field_history WHERE id = '${contactId}' AND field = 'accountId'`),
        deleted ? [] : [{ oldValue: "", newValue: company }], mode);
      assert.deepEqual((await changes(w)).filter((r) => r.id === contactId && r.op === "edit").map((r) => r.origin),
        deleted ? [] : ["user"], mode);
    }
  });

  it("restores a company link an earlier service dropped, once the association build is marked stale", async () => {
    const w = "edge-heal";
    const [company] = (await upsert(w, [{ domain: "chosen.example", name: "Chosen" }, { domain: "guess.example", name: "Guess" }], "companies")).json.ids;
    const contactId = contactIdFor("", { fullName: "Ann", email: "ann@guess.example" });
    ledger.set(w, "contact", "person-heal", { fullName: "Ann", email: "ann@guess.example" }, 1000);
    ledger.set(w, "association", "edge-heal", { association: "contact_account", fromId: contactId, toId: company, primary: true }, 1000);
    assert.equal((await nudge(w)).status, 200);
    // What a service before #1414 left behind when the edge was projected first: no ledger link on the contact.
    const run = (q: string) => ctx.app.registry.with(w, (db) => db.write((c) => c.run(q), "exclusive"));
    await run(`UPDATE contacts SET accountId = '', accountLedger = NULL WHERE id = '${contactId}'`);
    await run(REAPPLY_ASSOCIATIONS);
    assert.equal((await nudge(w)).status, 200);
    assert.deepEqual((await sql(w, `SELECT accountId, accountLedger FROM contacts WHERE id = '${contactId}'`)).map((r) => [r.accountId, r.accountLedger]), [[company, true]]);
  });

  it("keeps the new primary when a contact edit projects between promotion and demotion", async () => {
    const w = "edge-interleaved";
    const [a, b] = (await upsert(w, [{ domain: "a.example", name: "A" }, { domain: "b.example", name: "B" }], "companies")).json.ids;
    const email = "ann@a.example";
    const id = contactIdFor("", { fullName: "Ann", email });
    const contact = streamAt("contact-", 1), old = streamAt("old-", 15), next = streamAt("next-", 0);
    ledger.set(w, "contact", contact, { fullName: "Ann", email }, 1000);
    ledger.set(w, "association", old, { association: "contact_account", fromId: id, toId: a, primary: true }, 1000);
    assert.equal((await nudge(w)).status, 200);
    ledger.set(w, "association", next, { association: "contact_account", fromId: id, toId: b, primary: true }, 1100);
    ledger.set(w, "contact", contact, { title: "CEO" }, 1100);
    ledger.set(w, "association", old, { primary: false }, 1100);
    assert.equal((await nudge(w)).status, 200);
    assert.equal((await sql(w, `SELECT accountId FROM contacts WHERE id = '${id}'`))[0].accountId, b);
  });

  it("recovers the newest primary when the contact first projects between promotion and demotion", async () => {
    const w = "edge-first-interleaved";
    const [a, b] = (await upsert(w, [{ domain: "a.example", name: "A" }, { domain: "b.example", name: "B" }], "companies")).json.ids;
    const email = "ann@a.example", id = contactIdFor("", { fullName: "Ann", email });
    const contact = streamAt("person-", 1), old = streamAt("old-", 15), next = streamAt("next-", 0);
    const edge = ledger.set(w, "association", old, { association: "contact_account", fromId: id, toId: a, primary: true }, 1000);
    assert.equal((await ws(w).post("projector/nudge", { wait: true, heads: { [edge.shard]: edge.seq } })).status, 200);
    assert.equal((await sql(w, `SELECT id FROM contacts WHERE id = '${id}'`)).length, 0);
    ledger.set(w, "contact", contact, { fullName: "Ann", email }, 1000);
    ledger.set(w, "association", next, { association: "contact_account", fromId: id, toId: b, primary: true }, 1100);
    ledger.set(w, "association", old, { primary: false }, 1100);
    assert.equal((await nudge(w)).status, 200);
    assert.deepEqual((await sql(w, `SELECT accountId, accountLedger FROM contacts WHERE id = '${id}'`)).map((r) => [r.accountId, r.accountLedger]), [[b, true]]);
  });

  it("settles tied primaries once after a page boundary splits seed and demotion", async () => {
    const w = "edge-tied";
    const person = { fullName: "Ann", email: "ann@a.example" };
    const id = contactIdFor("", person);
    const old = streamAt("a-", 0), next = streamAt("b-", 2);
    const edge = { association: "contact_account", fromId: id, primary: true };
    ledger.set(w, "association", old, { ...edge, toId: "A" }, 1000, { kind: "import", ref: `record:contact:${id}` });
    ledger.set(w, "contact", streamAt("person-", 1), person, 1000);
    ledger.set(w, "association", next, { ...edge, toId: "B" }, 1000);
    ledger.set(w, "association", old, { primary: false }, 1000);
    ledger.tailCap = 1;
    try {
      assert.equal((await nudge(w)).status, 200);
    } finally {
      ledger.tailCap = Infinity;
    }
    assert.deepEqual(await sql(w, "SELECT accountId FROM contacts"), [{ accountId: "B" }]);
    assert.deepEqual(await sql(w, "SELECT oldValue, newValue FROM field_history WHERE field = 'accountId'"), [{ oldValue: "", newValue: "B" }]);
    assert.deepEqual((await changes(w)).filter((r) => r.op === "edit").map((r) => r.fields), [["accountId"]]);
  });

  it("pulls the replacement primary outside a partial nudge before publishing a deletion", async () => {
    const w = "edge-partial";
    const person = { fullName: "Ann", email: "ann@a.example" };
    const edge = { association: "contact_account", fromId: contactIdFor("", person), primary: true };
    const old = streamAt("a-", 0);
    ledger.set(w, "contact", "person", person, 900);
    ledger.set(w, "association", old, { ...edge, toId: "A" }, 900);
    assert.equal((await nudge(w)).status, 200);
    ledger.set(w, "association", streamAt("b-", 2), { ...edge, toId: "B" }, 1000, { kind: "user", ref: "user:u1:edge:merge:m1" });
    const deletion = ledger.append(w, "association", old, { kind: "lifecycle", op: "delete" }, 1100);
    await ctx.app.projector.catchUp(w, { [deletion.shard]: deletion.seq });
    assert.deepEqual(await sql(w, "SELECT accountId FROM contacts"), [{ accountId: "B" }]);
    assert.deepEqual((await changes(w)).filter((r) => r.op === "edit" || r.op === "merge").map((r) => [r.op, r.fields]),
      [["edit", ["accountId"]], ["merge", ["accountId"]]]);
  });

  it("reconciles both contacts when an edge changes owner", async () => {
    const w = "edge-reassigned";
    const ann = { fullName: "Ann", email: "ann@a.example" };
    const bob = { fullName: "Bob", email: "bob@a.example" };
    ledger.set(w, "contact", "ann", ann, 900);
    ledger.set(w, "contact", "bob", bob, 900);
    ledger.set(w, "association", "edge", { association: "contact_account", fromId: contactIdFor("", ann), toId: "A", primary: true }, 1000);
    await ctx.app.projector.catchUp(w);
    ledger.set(w, "association", "edge", { fromId: contactIdFor("", bob) }, 1100);
    await ctx.app.projector.catchUp(w);
    assert.deepEqual(await sql(w, "SELECT accountId FROM contacts ORDER BY email"), [{ accountId: "" }, { accountId: "A" }]);
  });

  it("blocks domain guesses for a deleted edge before or during contact arrival", async () => {
    for (const earlier of [false, true]) {
      const w = `edge-tombstone-${earlier}`;
      const [company] = (await upsert(w, [{ domain: "a.example", name: "A" }], "companies")).json.ids;
      const person = { fullName: "Ann", email: "ann@a.example" };
      const id = contactIdFor("", person), old = streamAt("old-", 0);
      ledger.set(w, "association", old, { association: "contact_account", fromId: id, toId: company, primary: true }, 1000);
      ledger.append(w, "association", old, { kind: "lifecycle", op: "delete" }, 1100);
      if (earlier) assert.equal((await nudge(w)).status, 200);
      ledger.set(w, "contact", streamAt("person-", 1), person, 1200);
      ledger.set(w, "contact", streamAt("other-", 2), { fullName: "Bob", email: "bob@a.example" }, 1200);
      ledger.tailCap = 1;
      try {
        assert.equal((await nudge(w)).status, 200);
      } finally {
        ledger.tailCap = Infinity;
      }
      assert.deepEqual((await sql(w, "SELECT accountId, accountLedger FROM contacts ORDER BY email")).map((r) => [r.accountId, !!r.accountLedger]), [["", true], [company, false]]);
      assert.deepEqual(await sql(w, `SELECT * FROM field_history WHERE id = '${id}' AND field = 'accountId'`), []);
      assert.deepEqual((await changes(w)).filter((r) => r.id === id && r.op === "edit"), []);
    }
  });

  it("rebuilds competing primaries by primary fact time, then stable stream ID, without transient company moves", async () => {
    for (const [oldFirst, split, primaryAt] of [[true, false, 1100], [true, true, 1100], [false, true, 1100], [false, true, 1000]] as const) {
      const w = `edge-competing-rebuild-${oldFirst}-${split}-${primaryAt}`;
      const [a, b] = (await upsert(w, [{ domain: "a.example", name: "A" }, { domain: "b.example", name: "B" }], "companies")).json.ids;
      const [id] = (await ws(w).post("contacts/upsert", { records: [{ accountId: a, fullName: "Ann", email: "ann@a.example" }], source: "csv", idempotencyKey: "contact" })).json.ids;
      const old = oldFirst ? "a-old" : "z-old", next = oldFirst ? "z-new" : "a-new";
      ledger.set(w, "association", old, { association: "contact_account", fromId: id, toId: a, primary: true }, 1000);
      ledger.set(w, "association", next, { association: "contact_account", fromId: id, toId: b, primary: true }, primaryAt);
      if (split) ledger.set(w, "association", "m-other", { association: "contact_account", fromId: "other", toId: a, primary: false }, 1000);
      assert.equal((await nudge(w)).status, 200);
      assert.equal((await sql(w, `SELECT accountId FROM contacts WHERE id = '${id}'`))[0].accountId, b);
      ledger.set(w, "association", old, { toId: a }, 1200);
      assert.equal((await nudge(w)).status, 200);
      assert.equal((await sql(w, `SELECT accountId FROM contacts WHERE id = '${id}'`))[0].accountId, b);
      const before = (await changes(w)).length;
      await ctx.app.registry.with(w, (db) => db.write((c) => c.run(`UPDATE contacts SET accountId = '', accountLedger = NULL WHERE id = '${id}'`), "exclusive"));
      assert.equal((await ws(w).post("projector/rebuild", { object: "association" })).status, 200);
      assert.deepEqual((await sql(w, `SELECT accountId, accountLedger FROM contacts WHERE id = '${id}'`)).map((r) => [r.accountId, r.accountLedger]), [[b, true]], `oldFirst=${oldFirst}`);
      assert.deepEqual((await changes(w)).slice(before).filter((c) => c.id === id).map((c) => [c.op, c.origin]), [["edit", "user"]]);
    }
  });

  it("writes a contact's accountId from its primary edge, which upserts and domain linking then leave alone (1.20.0)", async () => {
    const w = "r22";
    const [acme, beta] = (await upsert(w, [{ domain: "acme.example", name: "Acme" }, { domain: "beta.example", name: "Beta" }], "u22")).json.ids;
    const addAnn = (key: string) => ws(w).post("contacts/upsert", { records: [{ fullName: "Ann", email: "ann@acme.example", accountId: acme }], source: "csv", idempotencyKey: key });
    const [ann] = (await addAnn("c22")).json.ids;
    const accountOf = async () => (await sql(w, `SELECT accountId, accountLedger FROM contacts WHERE id = '${ann}'`)).map((r) => [r.accountId, r.accountLedger])[0];

    ledger.set(w, "association", "s-e1", { association: "contact_account", fromId: ann, toId: acme, primary: true }, 1000, { kind: "import", ref: `record:contact:${ann}` });
    ledger.set(w, "association", "s-e2", { association: "contact_account", fromId: ann, toId: beta, primary: false }, 1001);
    assert.equal((await nudge(w)).status, 200);
    assert.deepEqual(await accountOf(), [acme, true]);

    // Make Beta primary: both edges change in one Convex transaction.
    ledger.set(w, "association", "s-e1", { primary: false }, 1100);
    ledger.set(w, "association", "s-e2", { primary: true }, 1100);
    assert.equal((await nudge(w)).status, 200);
    assert.deepEqual(await accountOf(), [beta, true]);
    const history = await sql(w, `SELECT oldValue, newValue, actorId, source FROM field_history WHERE id = '${ann}' AND source LIKE 'ledger:%'`);
    assert.deepEqual(history.map((h) => [h.oldValue, h.newValue, h.actorId, h.source]), [[acme, beta, "u1", "ledger:user"]], "one change, by the person who moved the primary");

    // A CSV that names Acme does not move her back.
    assert.equal((await addAnn("c22b")).status, 200);
    assert.deepEqual(await accountOf(), [beta, true]);

    ledger.append(w, "association", "s-e1", { kind: "lifecycle", op: "delete" }, 1150);
    ledger.set(w, "association", "s-e2", { primary: false }, 1200);
    assert.equal((await nudge(w)).status, 200);
    assert.deepEqual(await accountOf(), [beta, true], "demotion alone does not unlink the company");

    // Removing her only company leaves her with none: her email's domain does not link her again.
    ledger.append(w, "association", "s-e2", { kind: "lifecycle", op: "delete" }, 1200);
    assert.equal((await nudge(w)).status, 200);
    assert.equal((await addAnn("c22c")).status, 200);
    assert.deepEqual(await accountOf(), ["", true]);
  });

  it("upserts a person named by their stream onto their own row whatever email comes with them, and never onto someone else's (1.70.0)", async () => {
    const w = "named-stream";
    await upsert(w, [{ domain: "one.example", name: "One" }, { domain: "two.example", name: "Two" }], "a");
    ledger.set(w, "contact", "s-ann", { fullName: "Ann", email: "ann@one.example" }, 1000);
    ledger.set(w, "contact", "s-bob", { fullName: "Bob", email: "bob@one.example" }, 1000);
    await nudge(w);
    const people = () => sql(w, `SELECT c.stream, c.email, a.domain FROM contacts c JOIN accounts a ON a.id = c.accountId ORDER BY c.stream NULLS LAST`);
    const link = async (key: string, ...records: unknown[]) => (await ws(w).post("contacts/upsert", { source: "salesforce", idempotencyKey: key, records, followMerged: true })).json;

    // The CRM's emails were swapped, and the ledger kept its own: each person moves by who they are, not by the email sent.
    await link("swap", { stream: "s-ann", accountDomain: "one.example", fullName: "Ann", email: "bob@one.example" }, { stream: "s-bob", accountDomain: "two.example", fullName: "Bob", email: "ann@one.example" });
    const linked = [{ stream: "s-ann", email: "ann@one.example", domain: "one.example" }, { stream: "s-bob", email: "bob@one.example", domain: "two.example" }];
    assert.deepEqual(await people(), linked);
    await link("new-email", { stream: "s-ann", accountDomain: "one.example", fullName: "Ann", email: "ann@new.example", status: "working" });
    assert.deepEqual(await people(), linked, "an email the register does not have adds nobody");
    assert.deepEqual(await sql(w, `SELECT DISTINCT status FROM contacts`), [{ status: "new" }], "only their company changes");
    ledger.append(w, "contact", "s-bob", { kind: "lifecycle", op: "delete" }, 2000);
    await nudge(w);
    assert.equal((await link("archived", { stream: "s-bob", accountDomain: "one.example", fullName: "Bob", email: "bob@new.example" })).created ?? 0, 0);
    assert.equal((await people()).length, 2);

    // Not projected yet: a new person is added by email, and an email someone else's row holds is refused.
    const out = await link("unknown", { stream: "s-cy", accountDomain: "one.example", fullName: "Cy", email: "cy@one.example" }, { stream: "s-di", accountDomain: "two.example", fullName: "Di", email: "ann@one.example" });
    assert.deepEqual([out.upserted, out.rejected.map((x: { index: number }) => x.index)], [1, [1]]);
  });

  it("finds a contact by email whatever the case it was written in", async () => {
    const w = "r20";
    await ws(w).post("provision");
    ledger.set(w, "contact", "s-jane", { fullName: "Jane Roe", email: "Jane@X.com" }, 1000, { kind: "hubspot", ref: "hubspot:contact:7" });
    assert.equal((await nudge(w)).status, 200);
    const list = async (op: string, value: unknown) => (await ws(w).post("register/contact/list", { filter: [{ field: "email", op, value }] })).json.rows.map((r: { values: { email: string } }) => r.values.email);
    assert.deepEqual(await list("in", ["jane@x.com"]), ["Jane@X.com"]);
    assert.deepEqual(await list("eq", "JANE@x.com"), ["Jane@X.com"]);
  });

  it("writes a person's other emails back as a list, finds them by any email, and leaves a row from before with none (1.28.0)", async () => {
    const w = "r-emails";
    const [acc] = (await upsert(w, [{ domain: "lane.example", name: "Lane" }], "u1")).json.ids;
    const [con] = (await ws(w).post("contacts/upsert", { records: [{ accountId: acc, fullName: "Lou Lane", email: "lou@lane.example" }], source: "pipe0", idempotencyKey: "p1" })).json.ids;
    const [old] = (await ws(w).post("contacts/upsert", { records: [{ accountId: acc, fullName: "Old Row", email: "old@lane.example" }], source: "pipe0", idempotencyKey: "p2" })).json.ids;
    ledger.set(w, "contact", "s-lou", { fullName: "Lou Lane", email: "lou@lane.example" }, 1000, { kind: "import", ref: `record:contact:${con}` });
    ledger.set(w, "contact", "s-lou", { additionalEmails: ["lou@home.example", "l.lane@lane.example"], additionalPhones: ["+1 555 0199"] }, 1100);
    assert.equal((await nudge(w)).status, 200);
    const list = async (op: string, value: unknown) =>
      (await ws(w).post("register/contact/list", { filter: [{ field: "email", op, value }] })).json.rows.map((r: { id: string }) => r.id).sort();
    assert.deepEqual(await list("eq", "LOU@home.example"), [con]);
    assert.deepEqual(await list("in", ["l.lane@lane.example", "old@lane.example"]), [con, old].sort());
    assert.deepEqual(await list("contains", "home"), [con]);
    const rows = (await ws(w).post("register/contact/list", { filter: [{ field: "id", op: "in", value: [con, old] }] })).json.rows as Array<{ id: string; values: Record<string, unknown> }>;
    const byId = Object.fromEntries(rows.map((r) => [r.id, [r.values.additionalEmails, r.values.additionalPhones]]));
    assert.deepEqual(byId[con], [["lou@home.example", "l.lane@lane.example"], ["+1 555 0199"]], "the order holds");
    assert.deepEqual(byId[old], [null, null], "a row from before reads as its single email");
    // A TAM upsert naming the second email is the same person, not a new row.
    const again = await ws(w).post("contacts/upsert", { records: [{ accountId: acc, fullName: "Lou Lane", email: "lou@home.example" }], source: "pdl", idempotencyKey: "p3" });
    assert.deepEqual(again.json.ids, [con]);
  });

  it("matches an import to the live company with the lowest id when two hold its domain, whichever was written last", async () => {
    const w = "r-tie";
    await ws(w).post("provision");
    for (const s of ["s-1", "s-2"]) ledger.set(w, "account", s, { name: s, domain: "twin.example" }, 1000, { kind: "hubspot", ref: `hubspot:account:${s}` });
    await nudge(w);
    const [first, second] = (await sql(w, `SELECT id, stream FROM accounts ORDER BY id`)) as Array<{ id: string; stream: string }>;
    for (const [i, s] of ["s-1", "s-2"].entries()) {
      ledger.set(w, "account", s, { industry: "Retail" }, 1100 + i, { kind: "hubspot", ref: `hubspot:account:${s}` });
      await nudge(w);
      assert.deepEqual((await upsert(w, [{ domain: "twin.example", name: "Twin" }], `t${i}`)).json.ids, [first.id]);
    }
    ledger.append(w, "account", first.stream, { kind: "lifecycle", op: "delete" }, 1200);
    await nudge(w);
    assert.deepEqual((await upsert(w, [{ domain: "twin.example", name: "Twin" }], "t2")).json.ids, [second.id], "never the archived one");
  });

  // Deciding a page from rows read once must land what deciding one record at a time lands. Few domains, emails and
  // Salesforce ids for many records, so records claim, contest, swap, fold and release the same rows within a page.
  it("writes a page of generated records as it would write them one at a time", async () => {
    const defs = { account: resolveObjectDef(STANDARD_OBJECTS.account), contact: resolveObjectDef(STANDARD_OBJECTS.contact) };
    let seed = 18; // reaches every way a record in a page changes what a later one may take
    const n = (k: number) => (seed = (seed * 48271) % 2147483647) % k;
    const mail = () => [`p${n(20)}@d${n(5)}.test`, `P${n(20)}@D${n(5)}.test`, null][n(3)];
    const pages = Array.from({ length: 24 }, (_, page) => {
      const object = n(3) ? "account" as const : "contact" as const;
      return { object, entries: Array.from({ length: 1 + n(60) }, (_, i) => {
        const account = object === "account", streamId = `${object}-${n(80)}`;
        const values: Record<string, unknown> = account
          ? { ...(n(3) ? { domain: n(6) ? `d${n(46)}.test` : null } : {}), ...(n(2) ? { industry: ["Retail", "Software", null][n(3)] } : {}), name: `Co ${n(9)}` }
          : { ...(n(3) ? { email: mail() } : {}), ...(n(4) ? {} : { additionalEmails: [`alt${n(4)}@d0.test`] }), fullName: `Pat ${n(9)}` };
        const source = [
          { kind: "user", ref: `user:u${n(2)}:${streamId}:k` }, { kind: "hubspot", ref: `hubspot:${object}:${n(5)}` },
          { kind: "salesforce", ref: `salesforce:${object}:00${account ? 1 : 3}00000000000${n(10)}AAA` }, { kind: "import", ref: `record:${object}:${account ? accountIdFor(`d${n(40)}.test`) : `contact-row-${n(40)}`}` },
        ][n(4)];
        const body = n(12) ? { kind: "assert", status: "accepted", assertions: Object.entries(values).map(([fieldId, value]) => ({ fieldId, value })) } : { kind: "lifecycle", op: n(2) ? "delete" : "restore" };
        return { streamId, object, source, actor: { kind: "unrecorded" }, body, observedAt: 1000 + (page * 60 + i) * 10 - n(3000) };
      }) };
    });
    const run = async (id: string, slice?: number) => {
      await ws(id).post("provision");
      const states = new Map<string, FoldState>();
      await ctx.app.registry.with(id, async (w) => {
        await w.write(async (c) => {
          for (let i = 0; i < 40; i++) {
            await c.run(`INSERT INTO accounts (id, domain, name, fit, status, segmentIds, source, updatedAt, version, fieldUpdatedAt, sfId) VALUES ($id, $d, 'Row', 0, 'new', [$d], 'pdl', 1, 1, '{"city":5}', $sf)`,
              { id: accountIdFor(`d${i}.test`), d: `d${i}.test`, sf: i % 4 ? null : `00100000000000${i % 10}AAA` });
            await c.run(`INSERT INTO contacts (id, accountId, fullName, email, status, source, updatedAt, version) VALUES ($id, $a, 'Row', $e, 'new', 'pdl', 1, 1)`, { id: `contact-row-${i}`, a: accountIdFor(`d${i}.test`), e: `P${i % 20}@d${i % 5}.test` });
          }
        }, "exclusive");
        for (const [at, page] of pages.entries()) {
          const touched = new Map<string, FoldState>();
          for (const e of page.entries) {
            const st = fold(states.get(e.streamId) ?? null, { ...e, version: (states.get(e.streamId)?.version ?? 0) + 1 } as LedgerEntry);
            states.set(e.streamId, st);
            touched.set(e.streamId, st);
          }
          await w.write((c) => writeBackRegister(c, page.object, defs[page.object], [...touched.values()], 10_000 + at, undefined, slice), "exclusive");
        }
      });
      const tables: Record<string, string[]> = {};
      for (const t of ["accounts", "contacts", "register_pending"]) tables[t] = (await sql(id, `SELECT * FROM ${t}`)).map((r) => JSON.stringify(r)).sort();
      // Each record's log in its own order. A link by domain numbers different people's rows in table order, which the writes above may change.
      for (const t of ["changes", "field_history"]) tables[t] = (await sql(id, `SELECT * EXCLUDE (seq) FROM ${t} ORDER BY object, id, seq`)).map((r) => JSON.stringify(r));
      return tables;
    };
    const single = await run("r-singly", 1);
    assert.deepEqual(await run("r-paged"), single);
    assert.ok(single.changes.filter((r) => r.includes('"op":"delete"')).length > 3 && single.register_pending.length > 0, "the pages folded companies together and left domains contested");
  });
});
