// Record visibility (CP14, contract 1.29.0): a scope keeps another owner's
// records out of every read the service answers: lists, the register, search,
// reports and the legacy account and contact lists.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { FakeLedger } from "./ledgerFake.ts";
import { startApp } from "./helpers.ts";

describe("record visibility scopes", () => {
  const ledger = new FakeLedger();
  let ctx: Awaited<ReturnType<typeof startApp>>;
  const w = "cp14";
  const mine = { field: "ownerId", owners: ["u_avery"], unowned: false };

  before(async () => {
    const sourceUrl = await ledger.listen();
    ctx = await startApp({ projector: { sourceUrl, pollMs: 0, pageSize: 50, rebuildChunk: 50 } });
    const ws = ctx.client.ws(w);
    await ws.post("provision");
    const up = await ws.post("accounts/upsert", {
      records: [{ domain: "atlas.example", name: "Atlas" }, { domain: "boreal.example", name: "Boreal" }, { domain: "cove.example", name: "Cove" }],
      source: "pdl", idempotencyKey: "v1",
    });
    const [atlas, boreal] = up.json.ids as string[];
    await ws.post("records/edit", { object: "account", id: atlas, patch: { ownerId: "u_avery" }, actorId: "u", idempotencyKey: "e1" });
    await ws.post("records/edit", { object: "account", id: boreal, patch: { ownerId: "u_jordan" }, actorId: "u", idempotencyKey: "e2" });
    const deal = { currency: "USD", dealType: "new_business", isWon: false, isClosed: false, stage: "proposal", closeDate: "2026-11-01" };
    ledger.set(w, "deal", "d_avery", { ...deal, name: "Atlas expansion", amount: 100, ownerId: "u_avery" }, 1000);
    ledger.set(w, "deal", "d_jordan", { ...deal, name: "Atlas add-on", amount: 900, ownerId: "u_jordan" }, 1001);
    ledger.set(w, "deal", "d_none", { ...deal, name: "Atlas pilot", amount: 50 }, 1002);
    assert.equal((await ws.post("projector/nudge", { wait: true })).status, 200);
  });
  after(async () => {
    await ctx.app.shutdown();
    await ledger.close();
  });

  const post = async (path: string, body: unknown) => {
    const r = await ctx.client.ws(w).post(path, body);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.json;
  };
  const titles = (rows: Array<{ title?: string; name?: string }>) => rows.map((r) => r.title ?? r.name).sort();

  it("lists only the scope's records, with totals to match, on projections, the register and the legacy lists", async () => {
    assert.deepEqual(titles((await post("p/deal/list", { scope: mine })).rows), ["Atlas expansion"]);
    assert.equal((await post("p/deal/list", { scope: mine })).total, 1);
    assert.deepEqual(titles((await post("p/deal/list", { scope: { ...mine, unowned: true } })).rows), ["Atlas expansion", "Atlas pilot"]);
    // An id scope names the records themselves (a deal's owner lives on its Convex row).
    assert.deepEqual(titles((await post("p/deal/list", { scope: { field: "id", owners: ["d_jordan"], unowned: false } })).rows), ["Atlas add-on"]);
    assert.deepEqual(titles((await post("register/account/list", { scope: mine })).rows), ["Atlas"]);
    assert.deepEqual(titles((await post("accounts/list", { filter: { scope: mine } })).rows), ["Atlas"]);
    assert.deepEqual(titles((await post("p/deal/list", { scope: { ...mine, owners: [] } })).rows), [], "no owners and no unowned: nothing");
  });

  it("finds only the scope's records in search, other objects untouched", async () => {
    const hits = (await post("p/search", { q: "atlas", scopes: { deal: mine, account: { ...mine, owners: ["u_jordan"] } } })).hits as Array<{ object: string; title: string }>;
    assert.deepEqual(hits.map((h) => `${h.object}:${h.title}`).sort(), ["deal:Atlas expansion"]);
  });

  it("counts only the scope's records in a report", async () => {
    const r = await post("p/deal/aggregate", { measures: [{ fn: "count" }, { fn: "sum", field: "amount" }], scope: mine });
    assert.deepEqual(r.total, [1, 100]);
  });

  it("finds duplicates only among the scope's records, so a group never names a hidden one", async () => {
    const ws = ctx.client.ws(w);
    const li = "https://www.linkedin.com/company/delta";
    const up = await ws.post("accounts/upsert", { records: [{ domain: "delta.example", name: "Delta", linkedinUrl: li }, { domain: "deltahq.example", name: "Delta HQ", linkedinUrl: li }], source: "pdl", idempotencyKey: "v2" });
    const [mineId, theirsId] = up.json.ids as string[];
    await ws.post("records/edit", { object: "account", id: mineId, patch: { ownerId: "u_avery" }, actorId: "u", idempotencyKey: "e3" });
    await ws.post("records/edit", { object: "account", id: theirsId, patch: { ownerId: "u_jordan" }, actorId: "u", idempotencyKey: "e4" });
    assert.equal((await post("register/account/duplicates", {})).total, 1);
    assert.equal((await post("register/account/duplicates", { scope: mine })).total, 0);
  });

  it("refuses a scope an older client could misread", async () => {
    assert.equal((await ctx.client.ws(w).post("p/deal/list", { scope: { field: "ownerId", owners: ["u"] } })).status, 400);
    assert.equal((await ctx.client.ws(w).post("accounts/list", { filter: { scope: { field: "name", owners: ["u"], unowned: false } } })).status, 400);
  });
});

describe("search by remembered words", () => {
  const ledger = new FakeLedger();
  let ctx: Awaited<ReturnType<typeof startApp>>;
  let atlas: string, boreal: string, ada: string;
  const w = "words";
  const nudge = async () => assert.equal((await ctx.client.ws(w).post("projector/nudge", { wait: true })).status, 200);
  const mine = { field: "ownerId", owners: ["u_avery"], unowned: false };
  const find = async (q: string, more: Record<string, unknown> = {}) => {
    const r = await ctx.client.ws(w).post("p/search-text", { q, ...more });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.json.hits as Array<{ object: string; id: string; title: string; detail: { person: string | null; company: string | null }; match: { object: string; id: string; field: string; text: string; at: number } }>;
  };
  const entries = async (q: string, more?: Record<string, unknown>) => (await find(q, more)).map((h) => `${h.object}:${h.id} by ${h.match.id}`);
  const target = (from: string, to: string, at: number) => ledger.set(w, "association", `${from}>${to}`, { fromId: from, toId: to, association: "activity_target" }, at);

  before(async () => {
    ctx = await startApp({ projector: { sourceUrl: await ledger.listen(), pollMs: 0 } });
    const ws = ctx.client.ws(w);
    await ws.post("provision");
    [atlas, boreal] = (await ws.post("accounts/upsert", { records: [{ domain: "atlas.example", name: "Atlas" }, { domain: "boreal.example", name: "Boreal" }], source: "pdl", idempotencyKey: "a" })).json.ids;
    [ada] = (await ws.post("contacts/upsert", { records: [{ accountId: atlas, fullName: "Ada Byron", email: "ada@atlas.example" }], source: "pdl", idempotencyKey: "c" })).json.ids;
    await ws.post("records/edit", { object: "account", id: atlas, patch: { ownerId: "u_avery" }, actorId: "u", idempotencyKey: "e1" });
    await ws.post("records/edit", { object: "account", id: boreal, patch: { ownerId: "u_jordan" }, actorId: "u", idempotencyKey: "e2" });
    const deal = { currency: "USD", dealType: "new_business", isWon: false, isClosed: false, stage: "proposal", closeDate: "2026-11-01" };
    ledger.set(w, "deal", "d_atlas", { ...deal, name: "Atlas renewal", ownerId: "u_avery", companyId: atlas, description: "She wants a call before Friday, then legal." }, 1000);
    ledger.set(w, "deal", "d_boreal", { ...deal, name: "Boreal pilot", ownerId: "u_jordan", companyId: boreal, nextStep: "Friday: send the SSO answers before noon" }, 1001);
    // By its lookup, by an edge alone, and about nothing.
    ledger.set(w, "call", "c_ada", { subject: "Intro", notes: "Asked about SSO and SCIM.", callAt: 500, contactId: ada, accountId: atlas }, 2000);
    ledger.set(w, "meeting", "m_boreal", { title: "Security review", notes: "They need SSO before they sign.", startAt: 900 }, 2001);
    ledger.set(w, "note", "n_loose", { body: "Read up on sso vendors" }, 2002);
    target("m_boreal", "d_boreal", 2003);
    for (const to of [ada, atlas]) target("c_ada", to, 2004);
    await nudge();
  });
  after(async () => { await ctx.app.shutdown(); await ledger.close(); });

  it("opens the deal or person the words were about, with the words, who, which company and when", async () => {
    // Words side by side come first; the other has both, apart.
    assert.deepEqual(await entries("before friday"), ["deal:d_atlas by d_atlas", "deal:d_boreal by d_boreal"]);
    const [call] = await find("SCIM");
    assert.deepEqual([call.object, call.id, call.title, call.detail], ["contact", ada, "Ada Byron", { person: "Ada Byron", company: "Atlas" }]);
    assert.deepEqual(call.match, { object: "call", id: "c_ada", field: "notes", text: "Asked about SSO and SCIM.", at: 500 });
    const [meeting] = await find("need sso");
    assert.deepEqual([meeting.object, meeting.id, meeting.detail.company, meeting.match.object], ["deal", "d_boreal", "Boreal", "meeting"]);
    assert.deepEqual(await entries("riday"), [], "a word matches from its start");
  });

  it("neither shows nor counts what the caller may not read", async () => {
    const all = await entries("sso");
    assert.equal(all.length, 4);
    // A note with no visibility rule of its own, about a deal outside the scope, stays out, and before the limit.
    const scopes = { deal: mine, account: mine, contact: mine };
    assert.deepEqual(await entries("sso", { scopes: { deal: mine, account: mine }, limit: 2 }), ["note:n_loose by n_loose", `contact:${ada} by c_ada`]);
    assert.deepEqual(await entries("sso", { scopes }), ["note:n_loose by n_loose", `account:${atlas} by c_ada`], "a call about a person and company, only the company of which is seen, opens the company");
    assert.deepEqual(await entries("sso", { hidden: { call: ["notes"], meeting: ["notes"], deal: ["nextStep"] } }), ["note:n_loose by n_loose"]);
    assert.deepEqual((await find("scim", { hidden: { call: ["callAt"] } })).map((h) => h.match.at), [2000], "a hidden time is not told: the entry is dated by when it was logged");
    assert.deepEqual((await find("scim", { hidden: { contact: ["accountId"], call: ["accountId"] } }))[0].detail, { person: "Ada Byron", company: null });
  });

  it("does not find what was said about an archived object's records, beside a deal the caller does not see", async () => {
    const meta = { label: "Trial", pluralLabel: "Trials", icon: "box", titleField: "ownerId" };
    ledger.extensions.set(w, { custom_trial: { registryVersion: 1, object: meta, customFields: [] } });
    ledger.set(w, "custom_trial", "t_one", { ownerId: "u_avery" }, 2500);
    ledger.set(w, "note", "n_trial", { body: "Bakeoff went well" }, 2501);
    for (const to of ["t_one", "d_boreal"]) target("n_trial", to, 2502);
    await nudge();
    assert.deepEqual(await entries("bakeoff", { scopes: { deal: mine } }), ["note:n_trial by n_trial"]);
    ledger.extensions.set(w, { custom_trial: { registryVersion: 2, object: { ...meta, archivedAt: 2600 }, customFields: [] } });
    await nudge();
    assert.deepEqual(await entries("bakeoff", { scopes: { deal: mine } }), []);
    assert.deepEqual(await entries("bakeoff"), ["deal:d_boreal by n_trial"]);
  });

  it("answers the same whatever a hidden link holds", async () => {
    ledger.set(w, "call", "c_link", { subject: "Zebra pricing" }, 2700);
    const hidden = { hidden: { call: ["dealId"] }, scopes: { deal: mine } };
    const answers = [];
    for (const dealId of [null, "d_atlas", "d_boreal"]) {
      ledger.set(w, "call", "c_link", { dealId }, 2701 + answers.length);
      await nudge();
      answers.push(await entries("zebra", hidden));
    }
    assert.deepEqual(answers, [[], [], []]);
    ledger.set(w, "call", "c_link", { contactId: ada }, 2710);
    await nudge();
    assert.deepEqual(await entries("zebra", hidden), [`contact:${ada} by c_link`]);
  });

  it("keeps the objects asked for before the limit, and opens the one asked for", async () => {
    assert.deepEqual(await entries("sso", { objects: ["contact"], limit: 1 }), [`contact:${ada} by c_ada`]);
    assert.deepEqual(await entries("sso", { objects: ["account"], limit: 1 }), [`account:${atlas} by c_ada`]);
    assert.deepEqual(await entries("sso", { objects: ["contact"], hidden: { call: ["contactId"] } }), [], "a hidden link is not told by what opens");
    assert.deepEqual(await entries("sso", { objects: ["note"] }), ["note:n_loose by n_loose"]);
  });

  it("finds new and edited text, and stops finding edited and deleted text", async () => {
    ledger.set(w, "note", "n_new", { body: "Budget sits with procurement", dealId: "d_atlas" }, 3000);
    await nudge();
    assert.deepEqual(await entries("procurement"), ["deal:d_atlas by n_new"]);
    ledger.set(w, "note", "n_new", { body: "Budget sits with finance" }, 3001);
    await nudge();
    assert.deepEqual([await entries("procurement"), await entries("sits with finance")], [[], ["deal:d_atlas by n_new"]]);
    ledger.append(w, "note", "n_new", { kind: "lifecycle", op: "delete" }, 3002);
    ledger.append(w, "deal", "d_boreal", { kind: "lifecycle", op: "delete" }, 3003);
    await nudge();
    assert.deepEqual(await entries("sits with finance"), []);
    assert.ok(!(await entries("sso")).some((e) => e.includes("boreal")), "neither the deleted deal nor what was said about it");
  });
});
