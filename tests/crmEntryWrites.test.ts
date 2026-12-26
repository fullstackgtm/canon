/**
 * Entries written to HubSpot and Salesforce (docs/crm-activity-writeback.md), from the mutation that saves an entry to a
 * stand-in over HTTP (packages/twins). The clock and the scheduler are the test's own.
 */
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createHubspotConnector, createSalesforceConnector } from "../engine/src/index.ts";
import { startTwins } from "../packages/twins/src/index.ts";
import { forecastCategoryOf } from "../engine/src/sync/salesforceImport/deals.ts";
import { mapEvent, mapTask } from "../engine/src/sync/salesforceImport/activities.ts";
import { mirrorDeal } from "../convex/lib/hubspotMirror.ts";
import type { HubspotSyncPage } from "../engine/src/connectors/hubspot.ts";
import { SALES_PROCESSES } from "../packages/sf-sim/src/schema.ts";
import { loadConvex, memoryDb } from "./convexHandlers.ts";

process.env.TOKEN_ENCRYPTION_KEY ??= "0".repeat(64);
const MINUTE = 60_000;
const orgId = "organizations:o";
const riley = { _id: "users:riley", orgId, role: "admin", name: "Riley", email: "morgan@fullstackgtm.demo", crmOwnerId: "101", isActive: true };
const kim = { _id: "users:kim", orgId, role: "rep", name: "Kim", email: "kim@acme.example", isActive: true };
type Kind = "call" | "note" | "meeting";
const plain = (x: unknown) => JSON.parse(JSON.stringify(x));

const SALESFORCE_ORG = "00DSm0000000042AAA";
async function world(t: TestContext, crm: "hubspot" | "salesforce" = "hubspot") {
  const portal = await startTwins({
    seed: { hubspot: {
      portalId: 42, companies: [{ id: "201", properties: { name: "Acme", domain: "acme.example" } }],
      contacts: [{ id: "301", properties: { firstname: "Ada", lastname: "Lovelace", email: "ada@acme.example" } }], deals: [{ id: "401", properties: { dealname: "Acme renewal" } }],
    }, salesforce: { accounts: 2, contacts: 2, leads: 0, opportunities: 1, users: 3, userEmails: ["api@acme.example", riley.email, kim.email], organizationId: SALESFORCE_ORG } },
  });
  t.after(() => portal.stop());
  const twin = portal.twins.hubspot;
  const org = await portal.twins.salesforce.ensureSim();
  const [[acme, other], [ada, grace], [deal]] = ["Account", "Contact", "Opportunity"].map((o) => org.records(o).map((x) => String(x.Id)));
  org.edit("Contact", ada, { AccountId: acme });
  org.edit("Contact", grace, { AccountId: acme });
  org.edit("Opportunity", deal, { AccountId: acme });
  const there = crm === "hubspot" ? { acme: "201", ada: "301", deal: "401" } : { acme, ada, deal };
  // Behind the portal's clock, which is the real one.
  let now = Date.now() - 24 * 60 * MINUTE;
  class Clock extends Date {
    constructor(...a: unknown[]) { super(...((a.length ? a : [now]) as [number])); }
    static now() { return now; }
  }
  portal.twins.salesforce.now = Clock.now;
  const party = (id: string, entityType: string, projectionId = "") => ({ _id: `canonEntities:${id}`, orgId, entityType, projectionId, ...(projectionId ? { projectionTable: "deals" } : {}) });
  const ext = (entity: string, provider: string, externalId: string) => ({ _id: `canonExternalIds:${provider}:${externalId}`, orgId, entityId: `canonEntities:${entity}`, provider, externalId });
  const rows = memoryDb({
    organizations: [{ _id: orgId }], users: [riley, kim],
    integrations: [crm === "hubspot" ? { _id: "integrations:h", orgId, provider: crm, isActive: true, externalOrgId: "42", connectedAt: 0 }
      : { _id: "integrations:s", orgId, provider: crm, isActive: true, connectedAt: 0 }], // Which organization it is, nobody asked yet.
    canonEntities: [party("acme", "account"), party("ada", "contact"), party("deal", "opportunity", "deals:1"), party("local", "account"), party("grace", "contact"), party("other", "account")],
    deals: [{ _id: "deals:1", orgId, name: "Acme renewal", crmProvider: crm, crmId: there.deal }],
    canonExternalIds: [ext("acme", `${crm}:account`, there.acme), ext("ada", "record:contact", "con_s_ada"), ext("ada", `${crm}:contact`, there.ada), ext("local", "record:account", "acc_s_local"),
      ext("grace", "record:contact", "con_s_grace"), ext("grace", "salesforce:contact", grace), ext("other", "record:account", "acc_s_other"), ext("other", "salesforce:account", other)],
  });
  // As Convex's: a row read before a write still says what it said.
  const db = { ...rows, patch: async (id: string, patch: Record<string, unknown>) => rows.replace(id, { ...await rows.get(id), ...patch }) };
  const who = { user: riley as typeof riley | typeof kim, agent: null as string | null, expired: false };
  const current = async () => who.user;
  /** What happens once between a request reaching HubSpot, a change unless `on` says which, and Canon hearing back. */
  const meanwhile: { act?: () => Promise<unknown>; on?: RegExp; after?: true } = {};
  const toTwin = async (url: string, init?: RequestInit) => {
    const answer = await fetch(String(url).replace("https://api.hubapi.com", `${portal.baseUrl}/hubspot`), init);
    const act = (meanwhile.on ?? /^PATCH/).test(`${init?.method} ${url}`) ? meanwhile.act : undefined;
    if (act) { delete meanwhile.act; delete meanwhile.on; await act(); }
    return answer;
  };
  const connector = createHubspotConnector({ getAccessToken: () => "t", fetchImpl: toTwin as typeof fetch, maxRetries: 0 });
  const toOrg = async (url: string, init?: RequestInit) => {
    // Just before the change reaches Salesforce, unless `on` says which request, and then once it answered.
    const act = (meanwhile.on ?? /^PATCH/).test(`${init?.method} ${decodeURIComponent(url)}`) ? meanwhile.act : undefined;
    if (act) { delete meanwhile.act; delete meanwhile.on; if (!meanwhile.after) await act(); }
    const answer = await fetch(String(url).replace("https://twin.my.salesforce.com", `${portal.baseUrl}/salesforce`), init);
    if (act && meanwhile.after) { delete meanwhile.after; await act(); }
    return answer;
  };
  const opportunities = createSalesforceConnector({ getConnection: () => ({ accessToken: org.token, instanceUrl: "https://twin.my.salesforce.com" }), fetchImpl: toOrg as typeof fetch });
  const files = ["activityTargets.ts", "crmDealActions.ts", "crmDealWrites.ts", "crmDeals.ts", "crmEntries.ts", "crmEntryActions.ts", "crmEntryWrites.ts", "fieldClaims.ts", "hubspot.ts", "hubspotImport.ts", "objects.ts", "salesforce.ts", "salesforceActions.ts", "salesforceImportCanon.ts"];
  const signedIn = () => ({ accessToken: org.token, instanceUrl: "https://twin.my.salesforce.com", key: true, connectedAt: db.rows("integrations").find((i) => i.provider === "salesforce")?.connectedAt });
  const modules = loadConvex(files, {
    "lib.ts": (real) => ({ ...real, getCurrentUser: current, requireUser: current, agentClientOf: async () => who.agent }),
    "hubspotActions.ts": (real) => ({ ...real, accessTokenForOrg: async () => ({ accessToken: "t" }), connectorForOrg: async () => connector }),
    "salesforceActions.ts": (real) => ({ ...real, connectorForOrg: async () => ({ connector: opportunities }), credentialsForOrg: async () => ({ ...signedIn(), ...(who.expired ? { accessToken: "expired" } : {}) }), refreshAccessToken: { handler: async () => { who.expired = false; return signedIn(); } } }),
    "lib/twins.ts": (real) => ({ ...real, twinFetch: toOrg }),
    // Only the register knows which stream a company has that a sync made and nobody edited.
    "records.ts": (real) => ({ ...real, clientFor: () => ({ listRegister: async (_org: string, _object: string, q: { filter: Array<{ value: string[] }> }) => ({ rows: q.filter[0].value.filter((id) => id === "acc_s_acme").map((id) => ({ id, stream: "canonEntities:acme" })) }) }) }),
    "lib/hubspotFixture.ts": (real) => ({ ...real, fixtureFetch: () => toTwin }),
  }, { Date: Clock });

  const jobs: Array<{ at: number; ref: string; args: unknown }> = [];
  let last: Promise<unknown> = Promise.resolve();
  const call = (ref: unknown, args: unknown, isMutation = false) => {
    const [, file, name] = String(ref).split(".");
    const run = async () => {
      const before = isMutation ? db.checkpoint() : null;
      try {
        return await modules[`${file}.ts`][name].handler(ctx, args);
      } catch (error) {
        if (before) db.rollback(before);
        throw error;
      }
    };
    // Convex runs mutations as if one after another.
    return isMutation ? (last = last.then(run, run)) : run();
  };
  const ctx = {
    db, auth: { getUserIdentity: async () => null }, runAction: (ref: unknown, args: unknown) => call(ref, args),
    scheduler: {
      runAt: async (at: number, ref: unknown, args: unknown) => { jobs.push({ at, ref: String(ref), args }); },
      runAfter: async (ms: number, ref: unknown, args: unknown) => { jobs.push({ at: now + ms, ref: String(ref), args }); },
    },
    runQuery: (ref: unknown, args: unknown) => call(ref, args), runMutation: (ref: unknown, args: unknown) => call(ref, args, true),
  };
  return {
    db, twin, org, there: { ...there, other, grace }, who, call, ctx, modules, meanwhile, now: () => now,
    fault: (status: number, more: { after?: boolean; path?: string; remaining?: number } = {}) => portal.twins.addFault({ service: "hubspot", method: "POST", path: "/crm/v3/objects/notes", status, remaining: 1, ...more }),
    faultOn: (fault: { method: string; path: string; status: number; after?: boolean; body?: unknown }) => portal.twins.addFault({ service: "hubspot", remaining: 1, ...fault }),
    /** The opportunities as a sync reads them, saved as it saves them. */
    async syncOpportunities() {
      const { rows } = await opportunities.readPage("deals", null);
      await call("internal.salesforce.upsertDeals", { orgId, instanceUrl: "https://twin.my.salesforce.com", deals: rows.map((d) => (modules["salesforceActions.ts"] as any).mirrorDeal(d, {}, "2027-01-01")) }, true);
    },
    allow: (kinds: Array<Kind | "deal">) => call("internal.crmEntryActions.save", { ...(crm === "salesforce" ? { provider: crm } : {}), kinds }),
    log: async (object: Kind, values: Record<string, unknown>, targets: Array<{ object: string; id: string }> = [{ object: "account", id: "acc_s_acme" }]): Promise<string> =>
      (await call("internal.activityTargets.logAdmitted", { object, values, targets, admitted: targets.map((x) => x.id) }, true)).streamId,
    /** Let time pass, with everything that comes due in it. */
    async pass(minutes: number) {
      const until = now + minutes * MINUTE;
      for (;;) {
        const due = jobs.filter((j) => /crm(Entry|Deal)/.test(j.ref) && j.at <= until).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        jobs.splice(jobs.indexOf(due), 1);
        now = Math.max(now, due.at);
        await call(due.ref, due.args, /crm(Entry|Deal)Writes/.test(due.ref)).catch(() => {});
      }
      now = until;
    },
    /** The next request to make a task or event in Salesforce is answered like this. */
    answer: (status: number, more: { after?: boolean; body?: unknown; method?: string; path?: string } = {}) => portal.twins.addFault({ service: "salesforce", method: "POST", path: "/services/data/v60.0/sobjects/*", status, remaining: 1, ...more }),
    posts: () => portal.twins.calls.filter((c) => c.service === "salesforce" && c.method !== "GET").length,
    /** What Canon wrote there, and the import of it. */
    written: () => [...org.records("Task"), ...org.records("Event")].filter((x) => /Logged in Canon/.test(String(x.Description))),
    readSalesforce: () => call("internal.salesforceImportCanon.upsertActivities", {
      orgId, rows: (["Task", "Event"] as const).flatMap((o) => org.records(o).filter((x) => /Logged in Canon/.test(String(x.Description))).map((x) => {
        const row = Object.fromEntries(Object.entries(x).map(([k, value]) => [k, value === null ? "" : String(value)]));
        const mapped = o === "Task" ? mapTask(row, new Map()) : mapEvent(row, new Map());
        assert.ok("ok" in mapped);
        return mapped.ok;
      })),
    }, true),
    /** Both on one clock, which moves on with each change over there. */
    oneClock: () => Object.assign(portal.twins.clock, { now: () => ++now }),
    calls: (method: string) => portal.twins.calls.filter((c) => c.service === "hubspot" && c.method === method),
    creates: () => portal.twins.calls.filter((c) => c.service === "hubspot" && c.method === "POST" && /\/objects\/(calls|notes|meetings|tasks|companies|contacts|deals)$/.test(c.path)).length,
    readBack: (kind: Kind) => {
      const object = `${kind}s` as const;
      const text = { call: "hs_call_body", note: "hs_note_body", meeting: "hs_meeting_body" }[kind];
      const rows = twin.portal.objects[object].map((r) => ({ hubspotId: r.id, object: kind, createdAt: null, targets: ["acc_s_acme"], values: { ...(kind === "note" ? { body: r.properties[text] ?? "" } : kind === "call" ? { subject: r.properties.hs_call_title!, notes: r.properties[text] ?? "" } : { title: "Demo", notes: r.properties[text] ?? "" }) } }));
      return call("internal.hubspotImport.writeActivities", { orgId, userId: riley._id, rows }, true);
    },
    /** The deals as a sync reads them, saved as it saves them. `page`: read before. */
    async sync(page?: HubspotSyncPage<"deals">) {
      const read = page ?? await connector.readPage("deals", null);
      await call("internal.hubspot.upsertDeals", { orgId, deals: read.rows.map((d) => mirrorDeal(d, { 101: riley._id }, {}, "2027-01-01")) }, true);
      return read;
    },
    status: async (id: string) => (await call("internal.crmEntries.statuses", { ids: [id] }))[0],
    entries: (kind: Kind) => db.rows("canonEntities").filter((e) => e.entityType === kind).length,
  };
}

test("only what a person logs while an admin's approval stands is written, on the records HubSpot has", async (t) => {
  const w = await world(t);
  const before = await w.log("note", { body: "Before" });
  await w.pass(60);
  assert.equal(w.creates(), 0, "off: nothing is written");
  assert.equal(await w.status(before), undefined);

  w.who.user = kim;
  await assert.rejects(w.allow(["note"]), /admin/);
  w.who.user = riley;
  w.who.agent = "claude";
  await assert.rejects(w.allow(["note"]), /admin/);
  w.who.agent = null;
  w.fault(404, { path: "/oauth/v2/private-apps/get/access-token-info" });
  await assert.rejects(w.allow(["note"]), /crm\.objects\.contacts\.write/, "a connection that may only read");
  await w.allow(["call", "note"]);

  w.who.agent = "claude";
  await w.log("note", { body: "By an agent" });
  w.who.agent = null;
  await w.log("meeting", { title: "A kind that is off", startAt: 1 });
  await w.pass(60);
  assert.equal(w.creates(), 0);

  const call = await w.log("call", { subject: "Pricing", outcome: "connected", durationSeconds: 60, notes: "a < b\nnext" }, [{ object: "account", id: "acc_s_acme" }, { object: "contact", id: "con_s_ada" }, { object: "deal", id: "canonEntities:deal" }]);
  await w.pass(4);
  assert.equal(w.creates(), 0, "there is time to correct a slip");
  assert.equal((await w.call("internal.objects.write", { object: "call", streamId: call, values: { subject: "Pricing for 40 seats" } }, true)).status, "applied");
  await w.pass(2);
  const [there] = w.twin.portal.objects.calls;
  assert.deepEqual([there.properties.hs_call_title, there.properties.hs_call_duration, there.properties.hubspot_owner_id], ["Pricing for 40 seats", "60000", "101"]);
  assert.match(there.properties.hs_call_body!, /^a &lt; b<br>next<br><br>Logged in Canon by Riley\. Ref cn[0-9a-f]{24}$/);
  assert.deepEqual(["companies", "contacts", "deals"].map((o) => w.twin.portal.associations[`calls/${o}`].map((a) => a.to)), [["201"], ["301"], ["401"]]);
  assert.deepEqual([(await w.status(call)).state, (await w.status(call)).changedSince], ["written", false]);

  // Edited and deleted here later: HubSpot keeps the entry as it was, and reading it back changes nothing here.
  await w.pass(1);
  await w.call("internal.objects.write", { object: "call", streamId: call, values: { subject: "Changed" } }, true);
  assert.equal((await w.status(call)).changedSince, true);
  await w.call("internal.objects.remove", { object: "call", streamId: call }, true);
  assert.deepEqual([(await w.readBack("call")).unchanged, w.entries("call")], [1, 1]);
  await w.pass(24 * 60);
  assert.deepEqual([w.creates(), there.properties.hs_call_title], [1, "Pricing for 40 seats"]);
  // A colleague's copy of it in HubSpot is theirs.
  w.twin.upsert("calls", [{ id: "999", properties: { hs_call_title: "Copy", hs_call_body: there.properties.hs_call_body ?? null } }]);
  assert.deepEqual([(await w.readBack("call")).created, w.entries("call")], [1, 2]);
});

test("an entry is written once: two workers, a refusal to take it, a lost answer, a dead worker", async (t) => {
  const w = await world(t);
  await w.allow(["note"]);
  const notes = () => w.twin.portal.objects.notes.length;
  const row = () => w.db.rows("crmEntryWrites").at(-1)!;

  await w.log("note", { body: "Two workers" });
  await Promise.all([1, 2].map(() => w.call("internal.crmEntryActions.send", { id: row()._id })));
  await w.pass(60);
  assert.deepEqual([w.creates(), notes(), row().state], [1, 1, "written"]);

  w.fault(429);
  await w.log("note", { body: "Too many requests" });
  await w.pass(60);
  assert.deepEqual([w.creates(), notes(), row().state], [3, 2, "written"]);

  w.fault(502, { after: true });
  await w.log("note", { body: "Done, but the answer was lost" });
  await w.pass(5);
  assert.equal(row().state, "checking");
  assert.deepEqual([(await w.readBack("note")).unchanged, row().state, w.entries("note")], [3, "written", 3], "a sync in between knows it by its ref");

  w.fault(502, { after: true });
  await w.log("note", { body: "Lost, and found by looking" });
  await w.pass(60);
  assert.deepEqual([w.creates(), notes(), row().state], [5, 4, "written"]);

  w.fault(502);
  const lost = await w.log("note", { body: "Never arrived" });
  await w.pass(24 * 60);
  assert.deepEqual([w.creates(), notes(), (await w.status(lost)).state], [6, 4, "unsure"]);
  await w.call("internal.crmEntries.tryAgain", { id: lost }, true);
  await w.pass(24 * 60);
  assert.deepEqual([w.creates(), (await w.status(lost)).state], [6, "unsure"], "trying again only looks");

  // The worker died after its claim: nobody knows whether HubSpot got it.
  await w.log("note", { body: "Dead worker" });
  assert.ok(await w.call("internal.crmEntryWrites.claim", { id: row()._id, portal: "42", ownerId: null, streams: { acc_s_acme: "canonEntities:acme" }, found: [{ object: "account", id: "201", now: "201" }] }, true));
  await w.pass(24 * 60);
  assert.deepEqual([w.creates(), row().state], [6, "unsure"]);

  w.fault(400);
  const refused = await w.log("note", { body: "Refused" });
  await w.pass(60);
  assert.deepEqual([(await w.status(refused)).state, w.creates()], ["out", 7]);
  await w.call("internal.crmEntries.tryAgain", { id: refused }, true);
  await w.pass(60);
  assert.deepEqual([(await w.status(refused)).state, w.creates(), notes()], ["written", 8, 5]);
});

test("an entry stays in Canon when someone here may not see it, HubSpot lacks its record, or the approval no longer holds", async (t) => {
  const w = await world(t);
  await w.allow(["note"]);
  const row = () => w.db.rows("crmEntryWrites").at(-1)!;
  const left = async (why: string, change: () => unknown, undo: () => unknown, targets?: Array<{ object: string; id: string }>) => {
    await w.log("note", { body: why }, targets);
    await change();
    await w.pass(10);
    assert.deepEqual([row().state, row().reason, w.creates()], ["refused", why, 0], why);
    await undo();
  };
  const patch = (id: string, on: Record<string, unknown>, off: Record<string, unknown>) => [() => w.db.patch(id, on), () => w.db.patch(id, off)] as const;
  const roles = (rules: unknown[]) => [() => w.db.insert("rolePermissions", { _id: "rolePermissions:rep", orgId, role: "rep", rules }), () => w.db.delete("rolePermissions:rep")] as const;
  const last = () => row().streamId as string;
  const grant = w.db.rows("crmEntryGrants")[0];
  const nothing = [() => {}, () => {}] as const;

  await left("no_match", ...nothing, [{ object: "account", id: "acc_s_local" }]);
  await left("no_match", () => w.twin.portal.objects.companies.splice(0), () => { w.twin.upsert("companies", [{ id: "201", properties: { name: "Other Inc" } }]); });
  // Its id is from a connection before this one, and names another company here.
  await w.db.insert("crmAccounts", { _id: "crmAccounts:1", orgId, crmId: "201", name: "Acme", domain: "acme.example" });
  await left("no_match", ...patch("integrations:h", { connectedAt: 1e6 }, { connectedAt: 0 }));
  await left("deleted", () => w.call("internal.objects.remove", { object: "note", streamId: last() }, true), () => {});
  await left("agent", () => w.db.patch(w.db.rows("ledgerEntries").filter((e) => e.streamId === last()).at(-1)!._id, { via: { client: "claude" } }), () => {});
  await left("agent", () => (w.modules["objects.ts"] as unknown as { saveAsCaller: (...a: unknown[]) => Promise<unknown> }).saveAsCaller(w.ctx, riley, "note", { op: "update", streamId: last(), values: { body: "Summary by a note taker" } }), async () => {
    await w.call("internal.crmEntries.tryAgain", { id: last() }, true);
    await w.pass(10);
    assert.deepEqual([row().reason, w.creates()], ["agent", 0], "trying again changes nothing");
  });
  await left("role", ...roles([{ object: "note", read: true, visibility: "own" }]));
  await left("role", ...roles([{ object: "account", read: true, visibility: "own" }]));
  await left("role", ...roles([{ object: "note", read: true, visibility: "all", fields: [{ apiName: "body", level: "hidden" }] }]));
  await left("approver_left", ...patch(riley._id, { role: "rep" }, { role: "admin" }));
  await left("reapprove", ...patch(grant._id, { portal: "43" }, { portal: "42" }));
  await left("reapprove", ...patch(grant._id, { kinds: ["note", "call"] }, { kinds: ["note"] }));
  await left("portal", ...patch("integrations:h", { externalOrgId: "43" }, { externalOrgId: "42" }));
  await left("portal", () => { w.twin.portalId = 43; }, () => { w.twin.portalId = 42; });
  await left("portal", ...patch("integrations:h", { connectedAt: 1e15 }, { connectedAt: 0 })); // The same account, connected again.
  await left("salesforce", () => w.db.insert("integrations", { _id: "integrations:s", orgId, provider: "salesforce", isActive: true }), () => w.db.delete("integrations:s"));
  // Off and on again: what waited meanwhile was logged under the approval that was taken back.
  await left("off", async () => { await w.call("internal.crmEntries.turnOff", {}, true); await w.allow(["note"]); }, () => {});
  await w.log("note", { body: "Another kind is added while this one waits" });
  await w.allow(["note", "call"]);
  await w.pass(10);
  assert.deepEqual([row().state, w.creates()], ["written", 1]);

  // Its company was made here, and the one HubSpot has was merged into it.
  await w.db.patch("canonEntities:acme", { mergedInto: "canonEntities:local" });
  await w.log("note", { body: "On a merged company" }, [{ object: "account", id: "acc_s_local" }]);
  await w.pass(10);
  assert.deepEqual([row().state, (row().leftOff as string[]).length, w.creates()], ["written", 0, 2]);

  // Another account's activity under the id HubSpot gave this one is not this entry.
  const mine = JSON.stringify(w.db.rows("ledgerEntries").filter((e) => e.streamId === last()));
  await w.db.patch("integrations:h", { externalOrgId: "43" });
  await w.db.patch("canonEntities:acme", { mergedInto: undefined });
  w.twin.portal.objects.notes.shift();
  Object.assign(w.twin.portal.objects.notes[0].properties, { hs_note_body: "Theirs" });
  const before = w.entries("note");
  assert.equal((await w.readBack("note")).created, 1);
  assert.equal(w.entries("note"), before + 1);
  assert.equal(JSON.stringify(w.db.rows("ledgerEntries").filter((e) => e.streamId === last())), mine);
});

const EVERYWHERE = [{ object: "account", id: "acc_s_acme" }, { object: "contact", id: "con_s_ada" }, { object: "deal", id: "canonEntities:deal" }];

test("a call, a note and a meeting are in Salesforce once an admin allowed it there, and reading them back adds nothing", async (t) => {
  const w = await world(t, "salesforce");
  // HubSpot's approval, from before the workspace moved to Salesforce, says nothing about this one.
  await w.db.insert("integrations", { _id: "integrations:h", orgId, provider: "hubspot", isActive: true, externalOrgId: "42", connectedAt: 0 });
  await assert.rejects(w.allow(["note"]), /both connected/);
  await w.db.patch("integrations:s", { isActive: false });
  await w.call("internal.crmEntryActions.save", { kinds: ["call", "note"] });
  await w.db.patch("integrations:s", { isActive: true });
  await w.db.patch("integrations:h", { isActive: false });
  await w.log("note", { body: "Only HubSpot was allowed" });
  await w.pass(60);
  assert.deepEqual([w.posts(), w.creates()], [0, 0]);

  // Salesforce leaves out of its description what the user may not set.
  const hidden = [{ name: "Subject", label: "Subject", createable: true }, { name: "Description", label: "Comments", createable: false }];
  w.answer(200, { method: "GET", path: "/services/data/v60.0/sobjects/Task/describe", body: { createable: true, fields: hidden } });
  await assert.rejects(w.allow(["note"]), /“Run As” user[^]*may not set Comments, Status, Due Date/);
  await w.allow(["call", "note", "meeting"]);
  assert.equal(w.db.rows("integrations").find((i) => i.provider === "salesforce")!.externalOrgId, SALESFORCE_ORG);

  const user = (email: string) => w.org.records("User").find((u) => u.Email === email)!.Id;
  const call = await w.log("call", { subject: "Pricing", outcome: "connected", direction: "outbound", durationSeconds: 540, callAt: w.now(), notes: "Wants a quote" }, EVERYWHERE);
  w.who.expired = true;
  await w.pass(10);
  const [task] = w.written();
  assert.deepEqual([task.TaskSubtype, task.IsClosed, task.Subject, task.CallType, task.CallDurationInSeconds, task.CallDisposition, task.IsVisibleInSelfService], ["Call", true, "Pricing", "Outbound", 540, "Connected", false]);
  assert.deepEqual([task.WhoId, task.WhatId, task.OwnerId], [w.there.ada, w.there.deal, user(riley.email)]);
  const status = await w.status(call);
  assert.deepEqual([status.crm, status.state, [...status.leftOff], [...status.notOn]], ["salesforce", "written", [], []], "the account shows it through the opportunity");

  const more = await w.log("note", { body: "Two people, and another company" }, [...EVERYWHERE, { object: "contact", id: "con_s_grace" }, { object: "account", id: "acc_s_other" }, { object: "account", id: "acc_s_local" }]);
  await w.log("meeting", { title: "Demo", startAt: w.now() + 60 * MINUTE, outcome: "completed" }, [{ object: "account", id: "acc_s_acme" }]);
  await w.pass(30);
  assert.equal(w.written().length, 2, "a planned meeting waits until it has begun");
  // What tasks need says nothing about a meeting.
  for (const s of w.org.records("TaskStatus")) w.org.edit("TaskStatus", String(s.Id), { IsClosed: false });
  await w.pass(60);
  const event = w.org.records("Event").at(-1)!;
  assert.deepEqual([event.WhatId, event.EndDateTime, String(event.Description).split("\n")[0]], [w.there.acme, event.StartDateTime, "Outcome: Completed"]);
  assert.deepEqual([[...(await w.status(more)).leftOff], [...(await w.status(more)).notOn].sort()], [["account"], ["account", "contact"]]);

  const before = [w.db.rows("canonEntities").length, w.db.rows("ledgerEntries").length, w.posts()];
  assert.deepEqual([(await w.readSalesforce()).created, w.db.rows("canonEntities").length, w.db.rows("ledgerEntries").length, w.posts()], [0, ...before]);
  await w.call("internal.objects.remove", { object: "call", streamId: call }, true);
  assert.equal((await w.readSalesforce()).created, 0, "one deleted here does not come back");
  await w.db.patch("integrations:s", { externalOrgId: undefined });
  assert.equal((await w.readSalesforce()).created, 0, "nor any while Salesforce doesn't say which organization it is");
  // The same id in another organization is somebody else's.
  await w.db.patch("integrations:s", { externalOrgId: "00DSm0000000043AAA" });
  assert.equal((await w.readSalesforce()).created, 2, "the call and the note; no company here has the meeting's id");
});

test("an entry is in Salesforce once at most, whatever its answer was, and a refusal says what to do", async (t) => {
  const w = await world(t, "salesforce");
  await w.allow(["note"]);
  const row = () => w.db.rows("crmEntryWrites").at(-1)!;
  const error = (errorCode: string, message = "", fields: string[] = []) => ({ body: [{ errorCode, message, fields }] });
  /** Logs a note, lets `minutes` pass, and says how it stands: its state, the requests made for it, and what is there of it. */
  const after = async (body: string, minutes: number) => {
    const posts = w.posts();
    const id = await w.log("note", { body });
    await w.pass(minutes);
    return { id, now: () => [row().state, w.posts() - posts, w.written().filter((x) => String(x.Description).startsWith(body)).length] };
  };

  assert.deepEqual((await after("Plain", 10)).now(), ["written", 1, 1]);
  w.answer(403, error("REQUEST_LIMIT_EXCEEDED"));
  assert.deepEqual((await after("Limit", 60)).now(), ["written", 2, 1], "nothing was made, so it is sent again");

  w.answer(502, { after: true });
  const readBack = await after("Read back", 5);
  assert.deepEqual(readBack.now(), ["checking", 1, 1]);
  await w.readSalesforce();
  assert.deepEqual(readBack.now(), ["written", 1, 1]);
  w.answer(500, { after: true, ...error("UNKNOWN_EXCEPTION") });
  assert.deepEqual((await after("Looked for", 60)).now(), ["written", 1, 1]);
  w.answer(403, { body: "<html>A proxy says no</html>" });
  const lost = await after("Never there", 24 * 60);
  assert.deepEqual(lost.now(), ["unsure", 1, 0]);
  await w.call("internal.crmEntries.tryAgain", { id: lost.id }, true);
  await w.pass(24 * 60);
  assert.deepEqual(lost.now(), ["unsure", 1, 0], "trying again only looks");

  const refused = async (body: string, answer: ReturnType<typeof error>, says: RegExp) => {
    w.answer(400, answer);
    const it = await after(body, 60);
    assert.deepEqual(it.now(), ["refused", 1, 0], body);
    assert.match((await w.status(it.id)).reason, says);
    await w.call("internal.crmEntries.tryAgain", { id: it.id }, true);
    await w.pass(10);
    assert.deepEqual(it.now(), ["written", 2, 1], body);
    assert.equal((await w.status(it.id)).reason, undefined);
  };
  await refused("A required field", error("REQUIRED_FIELD_MISSING", "Required fields are missing: [CallDisposition]", ["CallDisposition"]), /wants Call Disposition filled in/);
  await refused("A rule", error("FIELD_CUSTOM_VALIDATION_EXCEPTION", "Say what was agreed."), /a rule in Salesforce refused it: “Say what was agreed”\. Change it here/);
  await refused("No access", error("INSUFFICIENT_ACCESS_ON_CROSS_REFERENCE_ENTITY"), /may not add to or change this record/);

  const owner = String(w.org.records("User").find((u) => u.Email === riley.email)!.Id);
  await w.log("note", { body: "Given to somebody else meanwhile" });
  const seen = { id: row()._id, portal: SALESFORCE_ORG, ownerId: owner, owner: { id: "somebody else", email: riley.email }, streams: { acc_s_acme: "canonEntities:acme" }, found: [{ object: "account", id: w.there.acme, now: w.there.acme }], takes: { status: "Completed", callFields: [], portal: false, timeZone: "UTC" } };
  assert.equal(await w.call("internal.crmEntryWrites.claim", seen, true), null);
  await w.pass(30);
  assert.equal(row().state, "written", "it is read again, for the owner it has now");
  w.org.edit("User", owner, { IsActive: false });
  const inactive = await after("Inactive owner", 10);
  assert.deepEqual([inactive.now(), row().reason], [["refused", 0, 0], "owner"]);
});

/** A deal of the portal, brought in by a sync, and what happens to it on both sides. */
async function dealWorld(t: TestContext) {
  const w = await world(t);
  w.oneClock();
  const id = "402";
  w.twin.upsert("deals", [
    { id, properties: { dealname: "Globex", amount: "1000", deal_currency_code: "USD", closedate: "2027-03-01T00:00:00.000Z", pipeline: "default", dealstage: "qualifiedtobuy", hubspot_owner_id: "101" } },
    // A sync makes a stage of each id it meets.
    ...["contractsent", "presentationscheduled", "closedlost", "closedwon", "7001001"].map((dealstage, i) => ({ id: `41${i}`, properties: { dealname: `Other ${i}`, closedate: "2027-03-01T00:00:00.000Z", dealstage, pipeline: dealstage === "7001001" ? "7001" : "default" } })),
  ]);
  await w.sync();
  const deal = () => w.db.rows("deals").find((d) => d.crmId === id)! as Record<string, unknown> & { _id: string };
  const streamId = w.db.rows("canonEntities").find((e) => e.projectionId === deal()._id)!._id;
  const edit = async (values: Record<string, unknown>) => {
    const out = await w.call("internal.objects.write", { object: "deal", streamId, values }, true);
    assert.equal(out.status, "applied", JSON.stringify(out));
  };
  const patches = () => w.calls("PATCH").filter((c) => c.path.includes("/deals/"));
  return {
    ...w, id, deal, streamId, edit,
    there: () => w.twin.portal.objects.deals.find((d) => d.id === id)!.properties,
    colleague: (properties: Record<string, string>) => w.twin.upsert("deals", [{ id, properties }]),
    line: async () => plain(await w.call("internal.crmDeals.status", { streamId })),
    send: (over?: Array<{ field: string; seen: unknown }>) => w.call("internal.crmDeals.send", { streamId, ...(over ? { over } : {}) }, true),
    claims: async () => plain(await w.call("internal.fieldClaims.forRecord", { streamId })) as Array<{ id: string; field: string; value: unknown }>,
    row: () => w.db.rows("crmEntryWrites").find((r) => r.streamId === streamId) as Record<string, any> | undefined,
    /** The entries of the deal's history that a person, a webhook or a rule is shown. */
    history: () => w.db.rows("ledgerEntries").filter((e) => e.streamId === streamId && (e.body as { kind: string }).kind === "assert" && !(e.body as { sent?: true }).sent).length,
    patches,
  };
}

/** Either CRM's deal, in the CRM's own names for its stages and Canon's for the rest. */
type There = { stage?: string; amount?: number; closeDate?: string };
async function eitherWorld(t: TestContext, crm: "hubspot" | "salesforce") {
  if (crm === "salesforce") {
    const w = await opportunityWorld(t);
    return { ...w, name: "Salesforce", colleague: ({ stage, amount, closeDate }: There) => w.colleague({ ...(stage ? { StageName: stage } : {}), ...(amount ? { Amount: amount } : {}), ...(closeDate ? { CloseDate: closeDate } : {}) }) };
  }
  const w = await dealWorld(t);
  return {
    ...w, name: "HubSpot", sync: () => w.sync(),
    stages: { first: ["qualifiedtobuy", "qualifiedtobuy"], next: ["contractsent", "contractsent"], other: ["presentationscheduled", "presentationscheduled"], won: ["closed_won", "closedwon"], lost: ["closed_lost", "closedlost"] } as Stages,
    has: () => [w.there().dealstage, Number(w.there().amount), w.there().closedate!.slice(0, 10)],
    colleague: async ({ stage, amount, closeDate }: There) => { w.colleague({ ...(stage ? { dealstage: stage } : {}), ...(amount ? { amount: String(amount) } : {}), ...(closeDate ? { closedate: `${closeDate}T00:00:00.000Z` } : {}) }); },
  };
}
/** A stage in Canon, and in the CRM. */
type Stages = Record<"first" | "next" | "other" | "won" | "lost", readonly [string, string]>;

/** An opportunity of the org, brought in by a sync after its two sales processes, and what happens to it on both sides. */
async function opportunityWorld(t: TestContext) {
  const w = await world(t, "salesforce");
  const id = w.there.deal;
  // Salesforce dates a change by the second.
  const colleague = async (fields: Record<string, unknown>) => { await w.pass(0.05); w.org.edit("Opportunity", id, fields); };
  const stageOf = (s: Record<string, unknown>) => ({ name: String(s.ApiName), probability: Number(s.DefaultProbability), forecastCategory: forecastCategoryOf(String(s.ForecastCategoryName), s.IsClosed === true, s.IsWon === true) });
  const processes = SALES_PROCESSES.map((p) => ({ name: p.name, recordTypeIds: [p.recordTypeId], stages: p.stages.map((name) => stageOf(w.org.records("OpportunityStage").find((s) => s.ApiName === name)!)) }));
  const placed = await w.call("internal.salesforceImportCanon.preparePipelines", { orgId, processes }, true) as Array<{ recordTypeId: string; stageName: string; value: string }>;
  const stageIn = (process: number, name: string) => placed.find((p) => p.recordTypeId === SALES_PROCESSES[process].recordTypeId && p.stageName === name)!.value;
  await colleague({ RecordTypeId: SALES_PROCESSES[0].recordTypeId, StageName: "Prospecting", Amount: 1000, CloseDate: "2027-03-01", CurrencyIsoCode: "USD" });
  await w.syncOpportunities();
  const deal = () => w.db.rows("deals").find((d) => d.crmId === id)! as Record<string, unknown> & { _id: string };
  const streamId = w.db.rows("canonEntities").filter((e) => e.projectionId === deal()._id).at(-1)!._id;
  const edit = async (values: Record<string, unknown>) => {
    const out = await w.call("internal.objects.write", { object: "deal", streamId, values }, true);
    assert.equal(out.status, "applied", JSON.stringify(out));
  };
  const there = () => w.org.get("Opportunity", id)!;
  return {
    ...w, id, deal, streamId, edit, there, colleague, stageIn, sync: w.syncOpportunities,
    stages: Object.fromEntries(Object.entries({ first: "Prospecting", next: "Negotiation", other: "Qualification", won: "Closed Won", lost: "Closed Lost" }).map(([k, name]) => [k, [stageIn(0, name), name]])) as unknown as Stages,
    has: () => [there().StageName, there().Amount, there().CloseDate],
    line: async () => plain(await w.call("internal.crmDeals.status", { streamId })),
    send: (over?: Array<{ field: string; seen: unknown }>) => w.call("internal.crmDeals.send", { streamId, ...(over ? { over } : {}) }, true),
    claims: async () => plain(await w.call("internal.fieldClaims.forRecord", { streamId })) as Array<{ id: string; field: string; value: unknown }>,
    row: () => w.db.rows("crmEntryWrites").find((r) => r.streamId === streamId) as Record<string, any> | undefined,
    history: () => w.db.rows("ledgerEntries").filter((e) => e.streamId === streamId && (e.body as { kind: string }).kind === "assert" && !(e.body as { sent?: true }).sent).length,
    patches: () => w.org.calls().filter((c) => c.method === "PATCH"),
    /** The next change is answered like this, after it was made if `after`. */
    answerNext: (status: number, more: { after?: boolean; body?: unknown } = {}) => w.answer(status, { method: "PATCH", path: `/services/data/v60.0/sobjects/Opportunity/${id}`, ...more }),
  };
}

for (const crm of ["hubspot", "salesforce"] as const) {
test(`${crm}: a deal a person moves reaches it, follows it again, and is in the history once`, async (t) => {
  const w = await eitherWorld(t, crm);
  const { first, next, won, lost } = w.stages;
  await w.allow(["note"]);
  await w.edit({ amount: 110_000 });
  await w.pass(60);
  assert.deepEqual([w.patches().length, w.row(), await w.line()], [0, undefined, null], "allowing notes allows no deals");
  if (crm === "hubspot") {
    w.faultOn({ method: "POST", path: "/oauth/v2/private-apps/get/access-token-info", status: 200, body: { scopes: ["crm.objects.deals.read", "crm.objects.contacts.write"] } });
    await assert.rejects(w.allow(["note", "deal"]), /crm\.objects\.deals\.write to change deals\. Add it to the key/, "a key that may write notes only");
  } else {
    const stage = w.org.object("Opportunity").fields.find((f) => f.name === "StageName")!;
    stage.updateable = false;
    await assert.rejects(w.allow(["note", "deal"]), /Stage/, "a user who may not set a stage");
    stage.updateable = true;
  }
  await w.allow(["note", "deal"]);
  assert.deepEqual(await w.line(), { crm, state: "out", apart: [{ field: "amount", value: 100_000 }], replaced: [], unsent: true, choose: false, maySend: true }, "changed before it was allowed");
  await w.send([{ field: "amount", seen: 100_000 }]);
  await w.pass(1);
  assert.deepEqual(w.has(), [first[1], 1100, "2027-03-01"]);

  const edits = w.history();
  await w.edit({ stage: next[0], amount: 125_050, closeDate: "2027-02-10" });
  assert.equal((await w.line()).state, "waiting");
  await w.pass(4);
  assert.equal(w.patches().length, 1, "there is time to correct a slip");
  await w.edit({ stage: won[0] });
  await w.pass(6);
  assert.deepEqual(w.has(), [won[1], 1250.5, w.deal().closeDate], "its own stages, and the day it was won");
  if (crm === "hubspot") assert.match(String((w.there() as Record<string, unknown>).closedate), /T12:00:00/);
  assert.deepEqual([w.patches().length, await w.line()], [2, { crm, state: "in", apart: [], replaced: [], unsent: false, choose: false, maySend: false }]);

  await w.sync();
  await w.pass(60);
  assert.deepEqual([w.history(), w.patches().length, await w.claims()], [edits + 2, 2, []], "reading it back is no second change and no loop");

  await w.colleague({ stage: next[1], amount: 900, closeDate: "2027-05-01" });
  await w.sync();
  await w.pass(60);
  const { stage, amount: cents, closeDate, isWon } = w.deal();
  assert.deepEqual([stage, cents, closeDate, isWon, await w.claims(), w.patches().length], [next[0], 90_000, "2027-05-01", false, [], 2], "each follows it again");

  // Closed, and reopened before it went; then once it was there.
  await w.edit({ stage: lost[0] });
  await w.edit({ stage: next[0] });
  await w.pass(60);
  assert.equal(w.has()[0], next[1]);
  const sent = w.patches().length;
  assert.equal((await w.line()).state, "in", "changed back");
  await w.edit({ stage: lost[0] });
  await w.pass(10);
  await w.edit({ stage: next[0] });
  await w.pass(10);
  assert.deepEqual([w.patches().length - sent, w.has()[0]], [2, next[1]]);
  if (crm === "hubspot") assert.equal(sent, 2, "nothing to send");
});

test(`${crm}: a deal changed there too is not overwritten until someone chooses`, async (t) => {
  const w = await eitherWorld(t, crm);
  const { first, next, other, won, lost } = w.stages;
  await w.allow(["deal"]);
  await w.edit({ stage: next[0] });
  await w.edit({ amount: 200_000 });
  await w.colleague({ stage: other[1] });
  await w.pass(4);
  await w.edit({ stage: lost[0], closeDate: "2027-01-05" }); // Correcting it accepts nothing they haven't seen.
  await w.pass(10);
  assert.deepEqual(w.has(), [other[1], 2000, "2027-03-01"], "a loss goes whole or not at all, and the amount is its own");
  const line = await w.line();
  assert.deepEqual([line.state, line.maySend, line.apart.map((a: { field: string }) => a.field)], ["out", true, ["stage", "closeDate"]]);
  assert.match(line.reason, new RegExp(`changed it in ${w.name} too`));
  assert.deepEqual((await w.claims()).map((c) => [c.field, c.value]).sort(), [["closeDate", "2027-03-01"], ["stage", other[0]]]);
  assert.equal(w.deal().stage, lost[0], "Canon keeps the person's");

  // Again changes nothing; a choice made on what the CRM no longer says is refused.
  await w.send();
  await w.pass(10);
  assert.equal((await w.line()).state, "out");
  await assert.rejects(w.send([{ field: "stage", seen: next[0] }]), /changed since/);
  await w.send([{ field: "stage", seen: other[0] }]);
  await w.pass(1);
  assert.deepEqual([w.has()[0], w.has()[2], await w.claims(), (await w.line()).state], [lost[1], "2027-01-05", [], "in"]);

  // The other choice: the whole edit goes, not its close date alone.
  await w.edit({ stage: next[0], closeDate: "2027-06-01" });
  await w.colleague({ stage: first[1] });
  await w.pass(10);
  await w.call("internal.fieldClaims.useCrmValue", { id: (await w.claims()).find((c) => c.field === "stage")!.id }, true);
  await w.pass(60);
  assert.deepEqual([w.deal().stage, w.has()[0], w.has()[2]], [first[0], first[1], "2027-01-05"]);

  // An outcome corrected under a new approval doesn't go without the date it was set with, which waits under the old one.
  await w.edit({ stage: lost[0], closeDate: "2027-01-09" });
  await w.call("internal.crmEntries.turnOff", crm === "salesforce" ? { provider: crm } : {}, true);
  await w.allow(["deal"]);
  await w.edit({ stage: won[0] });
  await w.pass(10);
  assert.deepEqual([w.has()[0], w.has()[2]], [first[1], "2027-01-05"], "neither, and the person is asked");
  const both = await w.line();
  assert.deepEqual([both.state, both.apart.map((a: { field: string }) => a.field)], ["out", ["stage", "closeDate"]]);
});
}

test("closing an opportunity sends no close date the person didn't set", async (t) => {
  const w = await opportunityWorld(t);
  await w.edit({ stage: w.stages.lost[0], closeDate: "2027-04-15" });
  await w.allow(["deal"]);
  await w.edit({ stage: w.stages.won[0] });
  await w.pass(10);
  assert.deepEqual([w.has()[0], w.has()[2]], ["Closed Won", "2027-03-01"], "the day Salesforce has stays");
  const line = await w.line();
  assert.deepEqual([line.state, line.apart], ["out", [{ field: "closeDate", value: "2027-03-01" }]], "and the deal says they differ");
});

test("Salesforce's stages, products, rules and locks decide what an opportunity takes, and its deal says which", async (t) => {
  const w = await opportunityWorld(t);
  await w.allow(["deal"]);
  const { first, next, won, lost } = w.stages;
  const refused = async (values: Record<string, unknown>, reason: RegExp, has = w.has()) => {
    if (Object.keys(values).length) await w.edit(values); else await w.send();
    await w.pass(10);
    const line = await w.line();
    assert.match(line.reason ?? "", reason);
    assert.deepEqual([line.state, w.has()], ["out", has]);
  };
  // Another sales process's, one whose name this process has as well, and one of Canon's own.
  await refused({ stage: w.stageIn(1, "Renewal Signed") }, /can’t take the stage Renewal Signed/);
  assert.notEqual(w.stageIn(1, "Negotiation"), next[0]);
  await refused({ stage: w.stageIn(1, "Negotiation") }, /can’t take the stage/);
  assert.equal(w.patches().length, 0, "nothing is guessed");

  w.org.rules.requiredAt = { "Closed Lost": ["Competitor__c"] };
  await w.colleague({ Competitor__c: null });
  await refused({ stage: lost[0] }, /wants Competitor filled in first/);
  await w.colleague({ Competitor__c: "Price" });
  await w.send();
  await w.pass(1);
  assert.deepEqual([w.has()[0], w.has()[2], w.there().IsClosed], ["Closed Lost", w.deal().closeDate, true]);
  await w.edit({ stage: first[0] });
  await w.pass(10);
  assert.equal(w.has()[0], first[1]);

  w.org.rules.validation = (r) => (Number(r.Amount) > 5000 ? "Discounts over 5,000 need a quote." : null);
  await refused({ amount: 600_000 }, /“Discounts over 5,000 need a quote”/);
  w.org.rules.validation = undefined;
  w.org.rules.locked.add(w.id);
  await refused({}, /locked in Salesforce/);
  w.org.rules.locked.clear();
  const amount = w.org.object("Opportunity").fields.find((f) => f.name === "Amount")!;
  amount.updateable = false;
  await w.allow(["deal"]); // It may still write the others.
  await refused({}, /write the amount/);
  amount.updateable = true;
  await w.colleague({ HasOpportunityLineItem: true });
  const sends = w.patches().length;
  await refused({}, /adds this amount up from the opportunity’s products/);
  await w.colleague({ HasOpportunityLineItem: false, CurrencyIsoCode: "EUR" });
  await refused({}, /another currency in Salesforce/);
  await w.colleague({ CurrencyIsoCode: "USD" });
  assert.equal(w.patches().length, sends);
  await w.send();
  await w.pass(1);
  assert.equal(w.has()[1], 6000);

  // Someone changes it between Canon's last look and its request: Salesforce refuses that one, and both show.
  w.meanwhile.act = async () => { await w.colleague({ StageName: "Qualification" }); };
  await w.edit({ stage: won[0] });
  await w.pass(30);
  assert.deepEqual([w.has()[0], (await w.line()).choose, w.deal().stage], ["Qualification", true, won[0]]);
  assert.equal((await w.line()).apart[0].value, w.stages.other[0]);
  await w.send([{ field: "stage", seen: w.stages.other[0] }]);
  await w.pass(1);
  assert.deepEqual([w.has()[0], (await w.line()).state], ["Closed Won", "in"]);
});

test("Salesforce's answer to a deal's change can be lost: Canon looks before it sends again", async (t) => {
  const w = await opportunityWorld(t);
  await w.allow(["deal"]);
  let sends = 0;
  const since = () => { const n = w.posts() - sends; sends = w.posts(); return n; };
  since();
  w.answerNext(502, { after: true });
  await w.edit({ amount: 300_000 });
  await w.pass(10);
  assert.deepEqual([w.has()[1], since(), (await w.line()).state], [3000, 1, "in"], "it was taken");
  w.answerNext(502);
  await w.edit({ amount: 400_000 });
  await w.pass(10);
  assert.deepEqual([w.has()[1], since(), (await w.line()).state], [4000, 2, "in"], "it wasn't");
  w.answerNext(502);
  await w.edit({ amount: 500_000 });
  await w.pass(5);
  await w.colleague({ Amount: 4500 });
  await w.pass(10);
  assert.deepEqual([w.has()[1], since(), (await w.line()).choose], [4500, 1, true], "a colleague was first");
  await w.send([{ field: "amount", seen: 450_000 }]);
  await w.pass(1);

  // Connected to a copy of the org since: its ids and dates are the same, and nothing goes on an approval for the other.
  await w.edit({ amount: 510_000 });
  await w.db.patch("integrations:s", { connectedAt: w.now(), externalOrgId: undefined });
  Object.assign(w.org.records("Organization")[0], { Id: "00DSm0000000099AAA" });
  await w.pass(10);
  assert.deepEqual([w.has()[1], w.row()!.state], [5000, "refused"]);
  // Nor does what waited for the other go on, once an admin allows it here: only what a person picks after seeing this one.
  await w.sync();
  await w.allow(["deal"]);
  await w.send();
  await w.pass(10);
  const line = await w.line();
  assert.deepEqual([w.has()[1], line.unsent, line.apart], [5000, true, [{ field: "amount", value: 500_000 }]]);
  await w.send([{ field: "amount", seen: 500_000 }]);
  await w.pass(1);
  assert.deepEqual([w.has()[1], (await w.line()).state], [5100, "in"]);
});

test("a deal HubSpot refuses says why, and an unclear answer is looked at, not repeated blindly", async (t) => {
  const w = await dealWorld(t);
  await w.allow(["deal"]);
  w.twin.requiredAtStage = { closedlost: ["closed_lost_reason"] };
  await w.edit({ stage: "closed_lost" });
  await w.pass(10);
  assert.match((await w.line()).reason, /wants .*(closed_lost_reason|Closed Lost Reason).* filled in first/i);
  assert.equal(w.there().dealstage, "qualifiedtobuy");
  w.colleague({ closed_lost_reason: "Price" });
  await w.send();
  await w.pass(1);
  assert.equal(w.there().dealstage, "closedlost");

  await w.edit({ stage: "proposal" });
  await w.pass(10);
  assert.match((await w.line()).reason, /doesn’t have this stage/);
  await w.edit({ stage: "contractsent" });
  await w.pass(10);
  assert.equal(w.there().dealstage, "contractsent", "a stage it has goes");

  // Taken, but the answer is lost.
  const path = `/crm/objects/2026-09/deals/${w.id}`;
  let sends = w.patches().length;
  w.faultOn({ method: "PATCH", path, status: 502, after: true });
  await w.edit({ amount: 300_000 });
  await w.pass(10);
  assert.deepEqual([w.there().amount, w.patches().length - sends, (await w.line()).state], ["3000", 1, "in"]);
  // Not taken, and a colleague changed it before the next look.
  sends = w.patches().length;
  w.faultOn({ method: "PATCH", path, status: 502 });
  await w.edit({ amount: 400_000 });
  await w.pass(5);
  w.colleague({ amount: "3500" });
  await w.pass(10);
  assert.deepEqual([w.there().amount, w.patches().length - sends, (await w.line()).state], ["3500", 1, "out"]);
  await w.send([{ field: "amount", seen: 350_000 }]);
  w.faultOn({ method: "PATCH", path, status: 403 });
  await w.pass(1);
  assert.match((await w.line()).reason, /doesn’t let this connection write/);

  // The deal is in euros over there.
  w.colleague({ deal_currency_code: "EUR" });
  await w.send();
  await w.pass(10);
  assert.deepEqual([w.there().amount, w.row()!.reason], ["3500", "currency"]);
});

test("only what a person changes by hand goes, and nothing a role may not see or an old approval covers", async (t) => {
  const w = await dealWorld(t);
  await w.allow(["deal"]);
  w.who.agent = "claude";
  await w.edit({ amount: 200_000 });
  await assert.rejects(w.send([{ field: "amount", seen: 100_000 }]), /Only a person/);
  w.who.agent = null;
  await w.pass(10);
  assert.deepEqual([w.patches().length, w.row()], [0, undefined]);
  // An agent changes what a person left in line: it is no longer theirs.
  await w.edit({ amount: 210_000 });
  w.who.agent = "claude";
  await w.edit({ amount: 220_000 });
  w.who.agent = null;
  await w.pass(10);
  assert.deepEqual([w.patches().length, (await w.line()).unsent], [0, true]);

  const kept = async (reason: string, on: () => unknown, off: () => unknown, amount: number) => {
    await w.edit({ amount });
    await on();
    await w.pass(10);
    assert.deepEqual([w.row()!.state, w.row()!.reason, w.patches().length], ["refused", reason, 0], reason);
    await off();
  };
  await kept("role", () => w.db.insert("rolePermissions", { _id: "rolePermissions:rep", orgId, role: "rep", rules: [{ object: "deal", read: true, visibility: "all", fields: [{ apiName: "currency", level: "hidden" }] }] }), () => w.db.delete("rolePermissions:rep"), 230_000);
  await kept("off", async () => { await w.call("internal.crmEntries.turnOff", {}, true); await w.allow(["deal"]); }, () => {}, 240_000);
  await kept("mapped", () => w.db.patch("integrations:h", { fieldMappings: { deals: { amount: "arr" } } }), () => w.db.patch("integrations:h", { fieldMappings: undefined }), 250_000);
  const deal = w.twin.portal.objects.deals.find((d) => d.id === w.id)!;
  const { createdAt } = deal;
  await kept("gone", () => { deal.createdAt = new Date(5).toISOString(); }, () => { deal.createdAt = createdAt; }, 260_000);
  // Reading a page of before the write changes nothing back.
  await w.send();
  const old = await w.sync();
  await w.pass(10);
  assert.equal(w.there().amount, "2600");
  await w.sync(old);
  assert.deepEqual([w.deal().amount, (await w.line()).state], [260_000, "in"]);
});

test("what changes while a deal's change is on its way keeps its own time, its own answer and the admin's word", async (t) => {
  const w = await dealWorld(t);
  await w.allow(["deal"]);
  const there = () => [w.there().dealstage, w.there().closedate?.slice(0, 10) ?? "", w.there().amount];

  // Corrected as HubSpot takes it: five more minutes.
  w.meanwhile.act = () => w.edit({ amount: 220_000 });
  await w.edit({ amount: 210_000 });
  await w.pass(6);
  assert.deepEqual([w.patches().length, w.there().amount, (await w.line()).state], [1, "2100", "waiting"]);
  await w.pass(5);
  assert.deepEqual([w.patches().length, w.there().amount, (await w.line()).state], [2, "2200", "in"]);

  // Turned off as HubSpot takes it: what it took is settled, so the field follows HubSpot.
  w.meanwhile.act = () => w.call("internal.crmEntries.turnOff", {}, true);
  await w.edit({ amount: 230_000 });
  await w.pass(10);
  w.colleague({ amount: "2400" });
  await w.sync();
  assert.deepEqual([w.deal().amount, await w.claims()], [240_000, []]);
  await w.allow(["deal"]);

  // The same with its answer lost. Its amount was made under the approval that is gone, and a currency gives it no new one.
  w.faultOn({ method: "PATCH", path: `/crm/objects/2026-09/deals/${w.id}`, status: 502, after: true });
  w.meanwhile.act = () => w.call("internal.crmEntries.turnOff", {}, true);
  await w.edit({ amount: 241_000 });
  await w.pass(10);
  w.colleague({ amount: "2420" });
  await w.sync();
  assert.deepEqual([w.deal().amount, await w.claims()], [242_000, []]);
  await w.allow(["deal"]);
  await w.edit({ amount: 243_000, currency: "EUR" });
  await w.pass(10);
  assert.equal(w.row()!.reason, "currency");
  await w.call("internal.crmEntries.turnOff", {}, true);
  await w.allow(["deal"]);
  await w.edit({ currency: "USD" });
  await w.pass(10);
  assert.deepEqual([w.row()!.reason, w.there().amount], ["off", "2420"]);

  // A colleague changes it while Canon reads: read again, and asked about.
  const sends = w.patches().length;
  Object.assign(w.meanwhile, { on: /^POST .*\/deals\/batch\/read/, act: async () => { w.colleague({ amount: "2440" }); } });
  await w.edit({ amount: 245_000 });
  await w.pass(10);
  assert.deepEqual([w.patches().length - sends, w.there().amount, (await w.line()).choose], [0, "2440", true]);
  await w.send([{ field: "amount", seen: 244_000 }]);
  await w.pass(1);

  // An amount's answer is lost and a colleague changes it. A stage written after that says nothing of the amount.
  w.faultOn({ method: "PATCH", path: `/crm/objects/2026-09/deals/${w.id}`, status: 502 });
  await w.edit({ amount: 250_000 });
  await w.pass(5);
  w.colleague({ amount: "2600" });
  await w.edit({ stage: "contractsent" });
  await w.pass(20);
  assert.deepEqual([there(), w.deal().amount, (await w.line()).choose], [["contractsent", "2027-03-01", "2600"], 250_000, true]);
  await w.send([{ field: "amount", seen: 260_000 }]);
  await w.pass(1);
  assert.equal(w.there().amount, "2500");

  // HubSpot's own automation clears the date Canon wrote: no day is made up for it.
  w.meanwhile.act = async () => { w.colleague({ closedate: "" }); };
  await w.edit({ closeDate: "2027-04-01" });
  await w.pass(10);
  const cleared = await w.line();
  assert.deepEqual([w.deal().closeDate, cleared.state, cleared.apart], ["2027-04-01", "out", [{ field: "closeDate", value: null }]]);
  await w.send([{ field: "closeDate", seen: null }]);
  await w.pass(1);

  // Lost here and its date corrected, while a colleague moved it and cleared its date. No half of it goes, also after a choice for one.
  await w.edit({ stage: "closed_lost", closeDate: "2027-01-04" });
  await w.edit({ closeDate: "2027-01-05" });
  w.colleague({ dealstage: "presentationscheduled", closedate: "" });
  await w.pass(10);
  const line = await w.line();
  assert.deepEqual([line.choose, line.apart], [true, [{ field: "stage", value: "presentationscheduled" }, { field: "closeDate", value: null }]]);
  assert.deepEqual((await w.claims()).map((c) => c.field), ["stage"], "no day is made up");
  await w.send([{ field: "stage", seen: "presentationscheduled" }]);
  await w.pass(10);
  assert.deepEqual(there(), ["presentationscheduled", "", "2500"]);
  // A rule or an agent moves the stage: the date of the loss goes nowhere.
  w.who.agent = "claude";
  await w.edit({ stage: "contractsent" });
  w.who.agent = null;
  await w.pass(10);
  assert.deepEqual(there(), ["presentationscheduled", "", "2500"]);

  // An admin has the amount follow HubSpot before it goes, then reads the stage from another property.
  await w.edit({ amount: 270_000 });
  await w.db.insert("crmFieldFollows", { _id: "crmFieldFollows:a", orgId, provider: "hubspot", attribute: "amount" });
  await w.pass(10);
  await assert.rejects(w.send([{ field: "amount", seen: 250_000 }]), /always follow HubSpot/);
  assert.equal(w.there().amount, "2500");
  await w.db.delete("crmFieldFollows:a");
  const raw = w.deal().rawData as { properties: Record<string, unknown> };
  delete raw.properties.dealstage;
  await w.db.patch(w.deal()._id, { rawData: raw });
  await w.db.patch("integrations:h", { fieldMappings: { deals: { stage: "own_stage" } } });
  await w.edit({ amount: 280_000 });
  await w.pass(10);
  assert.equal(w.there().amount, "2800", "the other fields still go");
});

test("a stage's own forecast stays, and its history has the change once", async (t) => {
  const w = await dealWorld(t);
  await w.allow(["deal"]);
  const stage = (value: string, probability: number, forecastCategory: string) => ({ value, probability, forecastCategory });
  await w.db.insert("dealPipelines", { _id: "dealPipelines:1", orgId, name: "Sales", createdAt: 0, stages: [stage("qualifiedtobuy", 20, "pipeline"), stage("contractsent", 70, "commit")] });
  const before = w.history();
  await w.edit({ stage: "contractsent" });
  await w.pass(10);
  assert.deepEqual([w.there().dealstage, w.deal().forecastCategory, w.deal().probability, w.history()], ["contractsent", "commit", 0.7, before + 1]);
  w.colleague({ dealstage: "qualifiedtobuy" });
  await w.sync();
  assert.deepEqual([w.deal().stage, await w.claims()], ["qualifiedtobuy", []], "it follows HubSpot again");
});
