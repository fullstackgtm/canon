// register/{account,contact}/duplicates (contract 1.24.0): candidate groups over the live register.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { startApp } from "./helpers.ts";

describe("duplicate candidates over the register", () => {
  let ctx: Awaited<ReturnType<typeof startApp>>;
  before(async () => {
    ctx = await startApp();
  });
  after(async () => {
    await ctx.app.shutdown();
  });

  it("matches incoming profiles against canonical stored keys and unambiguous names in the same account", async () => {
    const ws = ctx.client.ws("paid-profiles");
    await ws.post("provision");
    const added = await ws.post("accounts/upsert", { records: [{ domain: "buyer.example", name: "Buyer" }], source: "pdl", idempotencyKey: "a" });
    await ws.post("contacts/upsert", { records: [
      { accountDomain: "buyer.example", fullName: "José Lee", linkedinUrl: "https://uk.linkedin.com/in/jos%C3%A9/?ref=crm" },
      { accountDomain: "buyer.example", fullName: "Old Buyer" },
    ], source: "pdl", idempotencyKey: "c" });
    const [accountId] = added.json.ids;
    const result = await ws.post("register/contact/duplicates", { profiles: [
      { key: "linkedin.com/in/josé", fullName: "J Lee" },
      { key: "linkedin.com/in/old", fullName: "OLD BUYER", accountId },
      { key: "linkedin.com/in/new", fullName: "Old Buyer", accountId: "another" },
    ] });
    assert.deepEqual(result.json.sort(), ["linkedin.com/in/josé", "linkedin.com/in/old"]);
    const holders = async () => (await ws.post("register/contact/duplicates", { holders: ["linkedin.com/in/josé", "linkedin.com/in/new"] })).json;
    const [first] = await holders();
    assert.deepEqual([(await holders()).length, first.key, first.people], [1, "linkedin.com/in/josé", 1]);
    await ws.post("contacts/upsert", { records: [{ accountDomain: "buyer.example", fullName: "J. Lee", email: "j@buyer.example", linkedinUrl: "http://linkedin.com/in/José" }], source: "pdl", idempotencyKey: "c2" });
    assert.equal((await holders())[0].people, 2);
  });

  it("returns companies and people that share a name, LinkedIn URL or name at one company, with a total", async () => {
    const ws = ctx.client.ws("d1");
    await ws.post("provision");
    await ws.post("accounts/upsert", {
      records: [
        { domain: "northwind-traders.example", name: "Northwind Traders Inc" },
        { domain: "northwindtraders.example", name: "Northwind Traders, LLC" },
        { domain: "other.example", name: "Other" },
      ], source: "pdl", idempotencyKey: "a",
    });
    await ws.post("contacts/upsert", {
      records: [
        { accountDomain: "other.example", fullName: "Dana Whitfield", email: "dana@other.example", linkedinUrl: "https://www.linkedin.com/in/dana" },
        { accountDomain: "northwind-traders.example", fullName: "Dana W", email: "dw@northwind-traders.example", linkedinUrl: "linkedin.com/in/dana/" },
      ], source: "pdl", idempotencyKey: "c",
    });
    const accounts = (await ws.post("register/account/duplicates", { limit: 10 })).json;
    assert.equal(accounts.total, 1);
    assert.deepEqual(accounts.groups[0].matches, [{ reason: "name", value: "northwind traders" }]);
    assert.deepEqual(accounts.groups[0].members.map((m: { name: string }) => m.name), ["Northwind Traders Inc", "Northwind Traders, LLC"].sort());
    const people = (await ws.post("register/contact/duplicates", { limit: 10 })).json;
    assert.deepEqual(people.groups[0].matches, [{ reason: "linkedin", value: "linkedin.com/in/dana" }]);

    const automatic = async (ids?: string[]) => (await ws.post("register/contact/duplicates", { automatic: { mode: "scan", ids } })).json;
    const scan = await automatic();
    const ids = scan.groups[0].rows.map((r: { id: string }) => r.id);
    await ctx.app.registry.with("d1", w => w.write(async c => {
      await c.run("INSERT INTO custom_records (id, object, fields, fieldUpdatedAt, source, updatedAt) VALUES ('one', 'visit', $fields, '{}', 'import', 1)",
        { fields: JSON.stringify({ guests: [ids[0], ids[1] + "extra"] }) });
    }));
    assert.deepEqual((await automatic(ids)).groups[0].linked, [ids[0]]);
    await ctx.app.registry.with("d1", w => w.write(async c => {
      await c.run("UPDATE contacts SET stream = 'stream_b' WHERE id = $id", { id: ids[1] });
      await c.run("UPDATE custom_records SET fields = $fields", { fields: JSON.stringify({ stream_b: true }) });
    }));
    assert.deepEqual((await automatic(ids)).groups[0].linked, [ids[1]]);
    await ctx.app.registry.with("d1", w => w.write(async c => {
      await c.run("UPDATE custom_records SET fields = '{}'");
      await c.run("UPDATE contacts SET custom = $custom WHERE id = $id", { custom: JSON.stringify({ coworker: ids[1] }), id: ids[0] });
    }));
    assert.deepEqual((await automatic(ids)).groups[0].linked, [ids[1]]);
    await ctx.app.registry.with("d1", w => w.write(async c => { await c.run("UPDATE contacts SET linkedinUrl = NULL"); }));
    assert.deepEqual((await automatic(ids)).groups, []);
  });
});

it("keeps Unicode, domain families, secondary emails and same-company names without hidden or deleted links", async (t) => {
  const { app, client } = await startApp();
  t.after(() => app.shutdown());
  const ws = client.ws("keys");
  await ws.post("provision");
  await app.registry.with("keys", (w) => w.write(async (c) => {
    await c.run(`INSERT INTO accounts(id, name, domain, source, updatedAt) VALUES
      ('a','Straße & İnc LLC Ltd','acme.co.uk','test',1),
      ('b','Straße Shop','shop.acme.co.uk','test',1),
      ('c','STRAẞE and i nc','elsewhere.test','test',1)`);
    await c.run(`INSERT INTO contacts(id, accountId, fullName, email, additionalEmails, ownerId, deletedAt, source, updatedAt) VALUES
      ('p','a','José-Díaz','p@test',[' Extra@test '],'u',NULL,'test',1),
      ('q','a','JOSÉ DÍAZ',NULL,NULL,'u',NULL,'test',1),
      ('r','b','Another','extra@TEST',NULL,'u',NULL,'test',1),
      ('s','b','Hidden','extra@test',NULL,'peer',NULL,'test',1),
      ('t','b','Deleted','extra@test',NULL,'u',1,'test',1)`);
  }));
  const companies = await ws.post("register/account/duplicates", { limit: 10 });
  // The family is a group of its own: who shares a name with one of its companies is not one of it.
  assert.deepEqual(companies.json.groups.map((g: { members: Array<{ id: string }>; matches: unknown }) => [g.members.map((m) => m.id), g.matches]), [
    [["a", "c"], [{ reason: "name", value: "straße and i nc" }]],
    [["a", "b"], [{ reason: "domain_family", value: "acme" }]],
  ]);
  const contacts = await ws.post("register/contact/duplicates", { limit: 10, scope: { field: "ownerId", owners: ["u"], unowned: false } });
  assert.equal(contacts.status, 200, JSON.stringify(contacts.json));
  assert.deepEqual(contacts.json.groups[0].members.map((m: { id: string }) => m.id), ["p", "q", "r"]);
});

it("returns later groups and can find a listed group outside the current page", async t => {
  const { app, client } = await startApp();
  t.after(() => app.shutdown());
  const ws = client.ws("nightly");
  await ws.post("provision");
  await app.registry.with("nightly", w => w.write(c => c.run(`INSERT INTO contacts(id, accountId, fullName, email, source, updatedAt)
    SELECT 'con_' || (1000+i), 'a', 'Person ' || (i//2), (i//2) || '@example.org', 'test', 1 FROM range(402) AS r(i)`)));
  const scan = async (page: object) => {
    const response = await ws.post("register/contact/duplicates", { automatic: { mode: "scan", ...page } });
    assert.equal(response.status, 200);
    return response.json;
  };
  const first = await scan({});
  assert.equal(first.groups.length, 200);
  const last = await scan({ offset: 200 });
  assert.equal(last.total, 201);
  assert.equal(last.groups.length, 1);
  assert.equal(last.groups[0].rows[0].id, "con_1400");
  const listed = await scan({ listed: ["con_1401"] });
  assert.deepEqual(listed.groups, last.groups);
});
