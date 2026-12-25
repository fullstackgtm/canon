/**
 * Entries written to HubSpot (docs/crm-activity-writeback.md), from the mutation that saves an entry to a stand-in
 * portal over HTTP (packages/twins). The clock and the scheduler are the test's own.
 */
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { startTwins } from "../packages/twins/src/index.ts";
import { loadConvex, memoryDb } from "./convexHandlers.ts";

process.env.TOKEN_ENCRYPTION_KEY ??= "0".repeat(64);
const MINUTE = 60_000;
const orgId = "organizations:o";
const riley = { _id: "users:riley", orgId, role: "admin", name: "Riley", email: "morgan@fullstackgtm.demo", crmOwnerId: "101", isActive: true };
const kim = { _id: "users:kim", orgId, role: "rep", name: "Kim", email: "kim@acme.example", isActive: true };
type Kind = "call" | "note" | "meeting";

async function world(t: TestContext) {
  const portal = await startTwins({
    seed: { hubspot: {
      portalId: 42, companies: [{ id: "201", properties: { name: "Acme", domain: "acme.example" } }],
      contacts: [{ id: "301", properties: { firstname: "Ada", lastname: "Lovelace", email: "ada@acme.example" } }], deals: [{ id: "401", properties: { dealname: "Acme renewal" } }],
    } },
  });
  t.after(() => portal.stop());
  const twin = portal.twins.hubspot;
  // Behind the portal's clock, which is the real one.
  let now = Date.now() - 24 * 60 * MINUTE;
  class Clock extends Date {
    constructor(...a: unknown[]) { super(...((a.length ? a : [now]) as [number])); }
    static now() { return now; }
  }
  const party = (id: string, entityType: string, projectionId = "") => ({ _id: `canonEntities:${id}`, orgId, entityType, projectionId });
  const ext = (entity: string, provider: string, externalId: string) => ({ _id: `canonExternalIds:${provider}:${externalId}`, orgId, entityId: `canonEntities:${entity}`, provider, externalId });
  const db = memoryDb({
    organizations: [{ _id: orgId }], users: [riley, kim],
    integrations: [{ _id: "integrations:h", orgId, provider: "hubspot", isActive: true, externalOrgId: "42", connectedAt: 0 }],
    canonEntities: [party("acme", "account"), party("ada", "contact"), party("deal", "opportunity", "deals:1"), party("local", "account")],
    deals: [{ _id: "deals:1", orgId, name: "Acme renewal", crmProvider: "hubspot", crmId: "401" }],
    canonExternalIds: [ext("acme", "hubspot:account", "201"), ext("ada", "record:contact", "con_s_ada"), ext("ada", "hubspot:contact", "301"), ext("local", "record:account", "acc_s_local")],
  });
  const who = { user: riley as typeof riley | typeof kim, agent: null as string | null };
  const current = async () => who.user;
  const files = ["activityTargets.ts", "crmEntries.ts", "crmEntryActions.ts", "crmEntryWrites.ts", "hubspotImport.ts", "objects.ts"];
  const modules = loadConvex(files, {
    "lib.ts": (real) => ({ ...real, getCurrentUser: current, requireUser: current, agentClientOf: async () => who.agent }),
    "hubspotActions.ts": (real) => ({ ...real, accessTokenForOrg: async () => ({ accessToken: "t" }) }),
    // Only the register knows which stream a company has that a sync made and nobody edited.
    "records.ts": (real) => ({ ...real, clientFor: () => ({ listRegister: async (_org: string, _object: string, q: { filter: Array<{ value: string[] }> }) => ({ rows: q.filter[0].value.filter((id) => id === "acc_s_acme").map((id) => ({ id, stream: "canonEntities:acme" })) }) }) }),
    "lib/hubspotFixture.ts": (real) => ({ ...real, fixtureFetch: () => (url: string, init?: RequestInit) => fetch(String(url).replace("https://api.hubapi.com", `${portal.baseUrl}/hubspot`), init) }),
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
    db, auth: { getUserIdentity: async () => null },
    scheduler: {
      runAt: async (at: number, ref: unknown, args: unknown) => { jobs.push({ at, ref: String(ref), args }); },
      runAfter: async (ms: number, ref: unknown, args: unknown) => { jobs.push({ at: now + ms, ref: String(ref), args }); },
    },
    runQuery: (ref: unknown, args: unknown) => call(ref, args), runMutation: (ref: unknown, args: unknown) => call(ref, args, true),
  };
  return {
    db, twin, who, call, ctx, modules,
    fault: (status: number, more: { after?: boolean; path?: string; remaining?: number } = {}) => portal.twins.addFault({ service: "hubspot", method: "POST", path: "/crm/v3/objects/notes", status, remaining: 1, ...more }),
    allow: (kinds: Kind[]) => call("internal.crmEntryActions.save", { kinds }),
    log: async (object: Kind, values: Record<string, unknown>, targets: Array<{ object: string; id: string }> = [{ object: "account", id: "acc_s_acme" }]): Promise<string> =>
      (await call("internal.activityTargets.logAdmitted", { object, values, targets, admitted: targets.map((x) => x.id) }, true)).streamId,
    /** Let time pass, with everything that comes due in it. */
    async pass(minutes: number) {
      const until = now + minutes * MINUTE;
      for (;;) {
        const due = jobs.filter((j) => j.ref.includes("crmEntry") && j.at <= until).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        jobs.splice(jobs.indexOf(due), 1);
        now = Math.max(now, due.at);
        await call(due.ref, due.args, due.ref.includes("crmEntryWrites")).catch(() => {});
      }
      now = until;
    },
    creates: () => portal.twins.calls.filter((c) => c.service === "hubspot" && c.method === "POST" && /\/objects\/(calls|notes|meetings|tasks|companies|contacts|deals)$/.test(c.path)).length,
    readBack: (kind: Kind) => {
      const object = `${kind}s` as const;
      const text = { call: "hs_call_body", note: "hs_note_body", meeting: "hs_meeting_body" }[kind];
      const rows = twin.portal.objects[object].map((r) => ({ hubspotId: r.id, object: kind, createdAt: null, targets: ["acc_s_acme"], values: { ...(kind === "note" ? { body: r.properties[text] ?? "" } : kind === "call" ? { subject: r.properties.hs_call_title!, notes: r.properties[text] ?? "" } : { title: "Demo", notes: r.properties[text] ?? "" }) } }));
      return call("internal.hubspotImport.writeActivities", { orgId, userId: riley._id, rows }, true);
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
