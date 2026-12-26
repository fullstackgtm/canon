import assert from "node:assert/strict";
import test from "node:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { defaultPicks, mergeParties, unmergeParties, type MergeStores, type MergeUndo } from "../convex/lib/canon/partyMerge.ts";
import { ensureEntity, type FieldStateRow, type LedgerStore, type StoredFact } from "../convex/lib/canon/ledger.ts";
import { accountExternalIds, contactExternalIds } from "../convex/lib/canon/identity.ts";
import { promoteRecord, streamState, writeParty, type PartyObject } from "../convex/lib/canon/partyLedger.ts";
import { isPersonFact, winningFact } from "../convex/lib/canon/personHold.ts";
import { applyEdgeCommand, repointEdges, restoreEdges, type EdgeRow, type TouchedEdge } from "../convex/lib/objects/associations.ts";
import { project, type FoldState } from "../convex/lib/objects/fold.ts";
import { resolveObjectDef, STANDARD_OBJECTS } from "../convex/lib/objects/registry.ts";
import { appendHistory, save, type StoredEntry } from "../convex/lib/objects/write.ts";

const ORG = "org1";

/** In-memory stores with the semantics of convex/recordMerges.ts mergeStores: identity lookups follow mergedInto. */
function memory() {
  let n = 0;
  const id = (p: string) => `${p}${++n}`;
  const entities = new Map<string, { orgId: string; entityType: string; projectionId: string; mergedInto?: string }>();
  const ext: Array<{ orgId: string; entityId: string; provider: string; externalId: string }> = [];
  const raw = (provider: string, externalId: string) => ext.find((x) => x.provider === provider && x.externalId === externalId)?.entityId ?? null;
  const survivor = (e: string | null): string | null => {
    let cur = e;
    while (cur && entities.get(cur)?.mergedInto) cur = entities.get(cur)!.mergedInto!;
    return cur;
  };
  const facts: StoredFact[] = [];
  const fieldState = new Map<string, FieldStateRow>();
  const entries: StoredEntry[] = [];
  const hot = new Map<string, FoldState>();
  const edges = new Map<string, EdgeRow>();
  const deals = new Map<string, string>([["deal_a", "acc_a"], ["deal_b", "acc_b"]]);
  const facts_: LedgerStore = {
    async findEntityByExternalId(_o, provider, externalId) { return survivor(raw(provider, externalId)); },
    async findEntityByProjection(_o, projectionId) { return survivor([...entities].find(([, e]) => e.projectionId === projectionId)?.[0] ?? null); },
    async createEntity(e) { const _id = id("ent"); entities.set(_id, { orgId: e.orgId, entityType: e.entityType, projectionId: e.projectionId }); return _id; },
    async addExternalId(e) { ext.push(e); },
    async hasStream(entityId) { return entries.some((e) => e.streamId === entityId); },
    async latestBySourceRef(_o, sourceRef) { return facts.filter((f) => f.sourceRef === sourceRef).at(-1) ?? null; },
    async insertFact(f) { const _id = id("fact"); facts.push({ ...f, _id }); return _id; },
    async confirmFact() {},
    async getFact(factId) { return facts.find((f) => f._id === factId) ?? null; },
    async decideFact() {},
    async setLedgerFactId() {},
    async factsFor(entityId, attribute) { return facts.filter((f) => f.entityId === entityId && f.attribute === attribute).reverse(); },
    async upsertFieldState(row) { fieldState.set(`${row.entityId}:${row.attribute}`, row); },
    async recordShadowOutbound() {},
  };
  const s: MergeStores = {
    facts: facts_,
    objects: {
      async getStream(streamId) { const e = entities.get(streamId); return e ? { orgId: e.orgId, object: e.entityType } : null; },
      async getHotRow(streamId) { return hot.get(streamId) ?? null; },
      async readEntries(streamId, after, limit) { return entries.filter((e) => e.streamId === streamId && e.version > after).slice(0, limit); },
      async createStream(orgId, object) { const _id = id("edge"); entities.set(_id, { orgId, entityType: object, projectionId: _id }); return _id; },
      async findByExternalId(_o, provider, externalId) { return raw(provider, externalId); },
      async addExternalId(orgId, entityId, provider, externalId) { ext.push({ orgId, entityId, provider, externalId }); },
      async removeExternalId(_o, entityId, provider, externalId) {
        const i = ext.findIndex((x) => x.entityId === entityId && x.provider === provider && x.externalId === externalId);
        if (i >= 0) ext.splice(i, 1);
      },
      async externalIdsOf(entityId) { return ext.filter((x) => x.entityId === entityId); },
      async nextSeq() { return entries.length + 1; },
      async appendEntry(_o, e) { entries.push(e); },
      async putHotRow(_o, _d, state) { hot.set(state.streamId, state); },
      async addProposal() {},
      async removeProposal() {},
      async survivorOf(streamId) { return entities.get(streamId)?.mergedInto ?? null; },
    },
    async factAttributes() { return []; },
    async defWith(_o, object) { return resolveObjectDef(STANDARD_OBJECTS[object]); },
    async ownership() { return []; },
    async firstUnder(_o, provider) { const x = ext.find((r) => r.provider === provider); return x ? { entityId: survivor(x.entityId)!, externalId: x.externalId } : null; },
    edges: undefined as never,
    async setMergedInto(entityId, into) {
      const e = entities.get(entityId)!;
      if (into) e.mergedInto = into;
      else delete e.mergedInto;
    },
    async dealsOfCompany(_o, companyId) { return [...deals].filter(([, c]) => c === companyId).map(([d]) => d); },
    async setDealCompany(dealId, from, to) {
      if (deals.get(dealId) !== from) return null;
      deals.set(dealId, to);
      return `company:${dealId}`;
    },
    async supersedeFact(factId) { facts.find((f) => f._id === factId)!.status = "superseded"; },
  };
  const range = (pick: (e: EdgeRow) => boolean, limit: number) => [...edges.values()].filter(pick).sort((a, b) => a.createdAt - b.createdAt).slice(0, limit);
  s.edges = {
    ...s.objects,
    async findEdge(_o, association, fromId, toId) { return [...edges.values()].find((e) => e.association === association && e.fromId === fromId && e.toId === toId) ?? null; },
    async edgesFrom(_o, association, fromId, limit) { return range((e) => e.association === association && e.fromId === fromId, limit); },
    async edgesTo(_o, association, toId, limit) { return range((e) => e.association === association && e.toId === toId, limit); },
    async putEdge(_o, row) { edges.set(row.streamId, row); },
    async lastLifecycle(id) { return (await s.objects.readEntries(id, 0, 1000)).reverse().find((e) => e.body.kind === "lifecycle" || e.version === 1) ?? null; },
  };
  const account = resolveObjectDef(STANDARD_OBJECTS.account);
  /** What a person sees: each company's values and lifecycle, the active edges with their primary flags, the deals' companies. */
  const view = (streams: readonly string[]) => ({
    records: streams.map((st) => {
      const row = project(account, hot.get(st)!);
      return { values: row.values, deletedAt: row.deletedAt === null ? null : "deleted" };
    }),
    edges: [...edges.values()].filter((e) => e.active).map((e) => `${e.association}:${e.fromId}->${e.toId}${e.primary ? "*" : ""}`).sort(),
    deals: Object.fromEntries(deals),
    fieldState: [...fieldState.values()].filter((r) => r.attribute === "name").map((r) => [r.entityId, r.value]).sort(),
  });
  return { s, view, entities, edges };
}

const user = (now: number) => ({ orgId: ORG, source: { kind: "user" as const, ref: "user:u1" }, actor: { kind: "user" as const, id: "u1" }, now });
const snapshot = (id: string, domain: string, name: string, industry: string) => ({ id, domain, name, industry, updatedAt: 100 });
const merge = (m: ReturnType<typeof memory>, object: PartyObject = "account") => mergeParties(m.s, {
  orgId: ORG, object, userId: "u1", now: 1_000, mergeId: "m1",
  survivor: { recordId: "acc_a", snapshot: snapshot("acc_a", "acme.com", "Acme", "Software") },
  losers: [{ recordId: "acc_b", snapshot: { ...snapshot("acc_b", "acme.io", "Acme Inc.", "Computer Software"), country: "united states" } }],
  picks: { name: "acc_b", industry: "acc_a", country: "acc_b" },
  // con_2 at the loser was never worked: the register lists acc_b as its company.
  seeds: [{ contactId: "con_2", accountId: "acc_b" }],
  activityIds: [],
});

test("a company merge leaves person links alone, moves children, activities and deals, and undo puts both companies back exactly", async () => {
  const m = memory();
  // Before: con_1 works at acc_a (worked) and at acc_b as its primary; acc_child's parent is acc_b; a note is about acc_b.
  await applyEdgeCommand(m.s.edges, user(10), { op: "link", fromId: "con_1", toId: "acc_b" });
  await applyEdgeCommand(m.s.edges, user(11), { op: "link", fromId: "con_1", toId: "acc_a" });
  await applyEdgeCommand(m.s.edges, user(12), { op: "setParent", accountId: "acc_child", parentId: "acc_b" });
  await applyEdgeCommand(m.s.edges, user(13), { op: "target", activityId: "note_1", toIds: ["acc_b"] });
  // The survivor is already on the ledger (a person named it); the loser is an unworked TAM row, promoted by the merge.
  const a = await ensureEntity(m.s.facts, { orgId: ORG, entityType: "account", projectionTable: "recordAccounts", projectionId: "acc_a", externalIds: accountExternalIds({ domain: "acme.com", recordId: "acc_a" }) });
  await writeParty(m.s, { orgId: ORG, object: "account", streamId: a, now: 50, values: { name: "Acme", domain: "acme.com", industry: "Software" }, source: { kind: "user", userId: "u1", key: "k0" } });

  const before = m.view([a]);

  const undo: MergeUndo = await merge(m);
  const [sa, sb] = [undo.survivor.streamId, undo.losers[0].streamId];
  assert.equal(sa, a);
  const merged = m.view([sa, sb]);
  assert.deepEqual([merged.records[0].values.name, merged.records[0].values.domain, merged.records[0].values.industry], ["Acme Inc.", "acme.com", "Software"]);
  assert.equal(merged.records[1].deletedAt, "deleted");
  assert.deepEqual(merged.edges, [
    "account_parent:acc_child->acc_a",
    "activity_target:note_1->acc_a",
    "activity_target:note_1->acc_b",
    "contact_account:con_1->acc_a",
    "contact_account:con_1->acc_b*",
  ]);
  assert.deepEqual(merged.deals, { deal_a: "acc_a", deal_b: "acc_a" });
  // The loser's values stay in the survivor's history, with their sources.
  const absorb = (await m.s.objects.readEntries(sa, 0, 50)).map((e) => e.body).find((b) => b.kind === "lifecycle" && b.op === "absorb");
  assert.deepEqual(absorb?.kind === "lifecycle" && absorb.op === "absorb" && absorb.from[0].values.find((x) => x.fieldId === "name"), { fieldId: "name", value: "Acme Inc.", sourceKind: "import" });

  await unmergeParties(m.s, { orgId: ORG, userId: "u1", now: 2_000, mergeId: "m1", undo });
  const after = m.view([sa, sb]);
  // The survivor reads exactly as before, in the projection and in the facts mirror; the loser is live with its own values.
  assert.deepEqual(after.records[0], before.records[0]);
  // A field the survivor had no value for is empty again as a resolved value, so the register clears what the merge wrote there.
  assert.equal(merged.records[0].values.country, "united states");
  assert.notEqual(project(resolveObjectDef(STANDARD_OBJECTS.account), (await m.s.objects.getHotRow(sa))!).meta.country.factId, null);
  assert.deepEqual(after.fieldState.find(([e]) => e === sa), before.fieldState.find(([e]) => e === sa));
  assert.deepEqual([after.records[1].values.name, after.records[1].values.domain, after.records[1].deletedAt], ["Acme Inc.", "acme.io", null]);
  assert.deepEqual(after.edges, before.edges);
  assert.deepEqual(after.deals, before.deals);
});

test("after a merge the loser's domain routes to the survivor, whose own domain a later import never changes", async () => {
  const m = memory();
  const undo = await merge(m);
  const [sa, sb] = [undo.survivor.streamId, undo.losers[0].streamId];
  // A CSV row or CRM sync with the loser's domain finds its record by identity, as convex/canon.ts saveParty does.
  const found = await ensureEntity(m.s.facts, { orgId: ORG, entityType: "account", projectionTable: "recordAccounts", projectionId: "csv:1:2", externalIds: accountExternalIds({ domain: "ACME.io" }) });
  assert.equal(found, sa);
  const out = await writeParty(m.s, { orgId: ORG, object: "account", streamId: found, now: 1_500, values: { name: "Acme Inc.", domain: "acme.io", employees: 120 }, source: { kind: "import", ref: "csv:1:2", actorId: "u1" } });
  assert.deepEqual(out.rejected, []);
  const row = project(resolveObjectDef(STANDARD_OBJECTS.account), (await m.s.objects.getHotRow(sa))!);
  assert.deepEqual([row.values.domain, row.values.employees], ["acme.com", 120]);

  await unmergeParties(m.s, { orgId: ORG, userId: "u1", now: 2_000, mergeId: "m1", undo });
  // Undone, the domain is the loser's own again.
  assert.equal(await ensureEntity(m.s.facts, { orgId: ORG, entityType: "account", projectionTable: "recordAccounts", projectionId: "csv:1:3", externalIds: accountExternalIds({ domain: "acme.io" }) }), sb);
});

test("an account domain without a page editor never blocks undo", async () => {
  const m = memory();
  const undo = await merge(m);
  const streamId = undo.survivor.streamId;
  const edit = (domain: string, now: number) => writeParty(m.s, {
    orgId: ORG, object: "account", streamId, now, values: { domain }, source: { kind: "user", personal: true, userId: "u1" },
  });
  const restore = () => unmergeParties(m.s, { orgId: ORG, userId: "u1", now: 2_000, mergeId: "m1", undo });
  assert.deepEqual((await edit("acme.io", 1500)).rejected, []);
  assert.equal(m.view([streamId]).records[0].values.domain, "acme.io");
  await restore();
  assert.deepEqual(m.view([streamId, undo.losers[0].streamId]).records.map(r => r.values.domain), ["acme.io", "acme.io"]);
});

test("undo keeps a contact's companies as someone changed them after the merge, never with two primaries", async () => {
  const m = memory();
  await applyEdgeCommand(m.s.edges, user(10), { op: "link", fromId: "con_1", toId: "acc_b" });
  const undo = await merge(m);
  // The primary at acc_b shows at acc_a until a person makes a third company primary.
  await applyEdgeCommand(m.s.edges, user(1_500), { op: "link", fromId: "con_1", toId: "acc_c", primary: true });
  await unmergeParties(m.s, { orgId: ORG, userId: "u1", now: 2_000, mergeId: "m1", undo });
  const con1 = m.view([]).edges.filter((e) => e.startsWith("contact_account:con_1"));
  assert.deepEqual(con1, ["contact_account:con_1->acc_b", "contact_account:con_1->acc_c*"]);
});

test("each field keeps its most recent value by default, but never an agent's over a person's, a CRM's or an import's", () => {
  const cell = (value: string | null, sourceKind: string, at: number) => ({ value, sourceKind, at });
  assert.deepEqual(defaultPicks(["name", "industry", "title"], [
    { id: "a", cells: { name: cell("Acme", "hubspot", 10), industry: cell("Software", "import", 10), title: cell(null, "import", 10) } },
    { id: "b", cells: { name: cell("Acme Inc.", "user", 20), industry: cell("SaaS", "agent_run", 30), title: cell("CTO", "agent_run", 5) } },
  ]), { name: "b", industry: "a", title: "b" });
});

test("undo restores converted histories that already shared an email at the merge", async () => {
  const m = memory();
  const def = resolveObjectDef(STANDARD_OBJECTS.contact);
  const records = ["con_a", "con_b"].map(recordId => ({ recordId, snapshot: { id: recordId, fullName: "Ada", updatedAt: 100 } }));
  for (const { recordId } of records) {
    const streamId = await ensureEntity(m.s.facts, { orgId: ORG, entityType: "contact", projectionTable: "recordContacts", projectionId: recordId, externalIds: contactExternalIds({ recordId }) });
    await appendHistory(m.s.objects, { orgId: ORG, def, now: 100 }, streamId, Array.from({ length: recordId === "con_a" ? 1001 : 1 }, (_, i) => ({
      streamId, version: i + 1, observedAt: 100, source: { kind: "import", ref: recordId }, actor: { kind: "integration", id: "import" },
      body: { kind: "assert", status: "accepted", assertions: [{ fieldId: def.byApiName.get("email")!.fieldId, value: "ada@example.test" }] },
    })));
  }
  const undo = await mergeParties(m.s, { orgId: ORG, object: "contact", userId: "u1", now: 1000, mergeId: "m",
    survivor: records[0], losers: records.slice(1), picks: {}, seeds: [], activityIds: [] });
  await unmergeParties(m.s, { orgId: ORG, userId: "u1", now: 2000, mergeId: "m", undo });
  for (const { streamId } of [undo.survivor, ...undo.losers]) {
    const row = project(def, (await m.s.objects.getHotRow(streamId))!);
    assert.deepEqual([row.deletedAt, row.values.email], [null, "ada@example.test"]);
  }
});

test("a merged person keeps the survivor's emailStatus until their address changes, and undoing an old merge that picked one leaves it unchecked", async () => {
  const m = memory();
  const person = (recordId: string) => ensureEntity(m.s.facts, { orgId: ORG, entityType: "contact", projectionTable: "recordContacts", projectionId: recordId, externalIds: contactExternalIds({ recordId }) });
  const [a, b] = [await person("con_a"), await person("con_b")];
  // The survivor's status was copied from its register row, dated on the record service's clock, ahead of Convex's.
  await writeParty(m.s, { orgId: ORG, object: "contact", streamId: a, now: 40, values: { fullName: "Ada", emailStatus: "invalid" }, source: { kind: "import", ref: "register:contact:con_a", actorId: "record-service", validFrom: 5_000 } });
  await writeParty(m.s, { orgId: ORG, object: "contact", streamId: b, now: 50, values: { fullName: "Ada L.", emailStatus: "valid", email: "ada@example.test" }, source: { kind: "user", userId: "u1", key: "k0" } });
  const undo = await mergeParties(m.s, {
    orgId: ORG, object: "contact", userId: "u1", now: 1_000, mergeId: "m2",
    survivor: { recordId: "con_a", snapshot: { id: "con_a", fullName: "Ada", updatedAt: 100 } },
    losers: [{ recordId: "con_b", snapshot: { id: "con_b", fullName: "Ada L.", updatedAt: 100 } }],
    picks: {}, seeds: [], activityIds: [],
  });
  const def = resolveObjectDef(STANDARD_OBJECTS.contact);
  const state = (await m.s.objects.getHotRow(a))!;
  assert.equal(project(def, state).values.emailStatus, "invalid");

  await writeParty(m.s, {
    orgId: ORG, object: "contact", streamId: a, now: 5_500, values: { email: "ada@example.test", emailStatus: "valid" },
    source: { kind: "enrichment", lookup: { provider: "test", callId: "auto" }, userId: "u1", automation: { ruleId: "rule", depth: 1 } },
  });
  assert.equal(project(def, (await m.s.objects.getHotRow(a))!).values.email ?? null, null);
  assert.equal(project(def, (await m.s.objects.getHotRow(a))!).values.emailStatus, "invalid");
  const found = await writeParty(m.s, {
    orgId: ORG, object: "contact", streamId: a, now: 6_000, values: { email: "ada@example.test" },
    source: { kind: "enrichment", personal: true, lookup: { provider: "test", callId: "lookup" }, userId: "u1" },
  });
  assert.deepEqual(found.rejected, []);
  const moved = (await m.s.objects.getHotRow(a))!;
  assert.deepEqual([project(def, moved).values.email, project(def, moved).values.emailStatus], ["ada@example.test", null]);
  const restore = () => unmergeParties(m.s, { orgId: ORG, userId: "u1", now: 8_000, mergeId: "m2", undo });
  await assert.rejects(restore());
  delete undo.priorClaims; // A merge from before the snapshot included unique keys.
  await assert.rejects(restore());
  await writeParty(m.s, { orgId: ORG, object: "contact", streamId: a, now: 7_000, values: { email: null }, source: { kind: "user", userId: "u1" } });
  // Merges made before a status stayed with its address stored the survivor's old one to put back.
  undo.fields.push({ fieldId: "emailStatus", before: state.fields.emailStatus!, after: (await m.s.objects.getHotRow(a))!.fields.emailStatus! });
  assert.deepEqual((await restore()).kept, []);
  assert.equal(project(def, (await m.s.objects.getHotRow(a))!).values.emailStatus, null);
});


test("an integration acting as a user cannot take a merged alias", async () => {
  const m = memory();
  const undo = await merge(m);
  const streamId = undo.survivor.streamId;
  await writeParty(m.s, { orgId: ORG, object: "account", streamId, now: 1500, values: { domain: "acme.io" }, source: { kind: "user", userId: "u1", key: "module:run" } });
  assert.equal(m.view([streamId]).records[0].values.domain, "acme.com");
});

const crm = (now: number) => ({ orgId: ORG, now, source: { kind: "hubspot" as const, ref: "hubspot:42" }, actor: { kind: "integration" as const, id: "hubspot" } });
const undoMerge = (m: ReturnType<typeof memory>, undo: MergeUndo) => unmergeParties(m.s, { orgId: ORG, userId: "u1", now: 2000, mergeId: "m1", undo });

test("undo leaves an unowned field open even to a dated CRM snapshot", async () => {
  const m = memory();
  const undo = await merge(m);
  await undoMerge(m, undo);
  const streamId = undo.survivor.streamId;
  await writeParty(m.s, { orgId: ORG, object: "account", streamId, now: 3000, values: { country: "canada" }, source: { kind: "hubspot", crmId: "42" }, validFromOf: { country: 1500 } });
  assert.equal(m.view([streamId]).records[0].values.country, "canada");
});

test("an oversized link range stops the merge before promoting either company", async () => {
  const m = memory();
  for (let i = 0; i < 201; i++) await applyEdgeCommand(m.s.edges, user(i), { op: "target", activityId: `note_${i}`, toIds: ["acc_b"] });
  const before = m.entities.size;
  await assert.rejects(merge(m), { name: "MergeError" });
  assert.equal(m.entities.size, before);
});

test("a fill cannot put a transferred LinkedIn profile back on the old job", async () => {
  const m = memory();
  const streamId = await ensureEntity(m.s.facts, { orgId: ORG, entityType: "contact", projectionTable: "recordContacts", projectionId: "con_old" });
  const target = { orgId: ORG, object: "contact" as const, streamId };
  const linkedinUrl = "https://linkedin.com/in/ada";
  await writeParty(m.s, { ...target, now: 10, source: { kind: "hubspot", crmId: "123" }, values: { fullName: "Ada", linkedinUrl } });
  await writeParty(m.s, { ...target, now: 20, source: { kind: "user", userId: "u1", key: "job-transfer:linkedin.com/in/ada:abc" }, values: { linkedinUrl: null } });
  await writeParty(m.s, { ...target, now: 30, source: { kind: "enrichment", userId: "u1", lookup: { provider: "test", callId: "1" } }, values: { linkedinUrl } });
  const profile = async () => project(resolveObjectDef(STANDARD_OBJECTS.contact), (await m.s.objects.getHotRow(streamId))!).values.linkedinUrl;
  assert.equal(await profile(), null);
  const other = "https://linkedin.com/in/grace";
  await writeParty(m.s, { ...target, now: 40, source: { kind: "hubspot", crmId: "123" }, values: { linkedinUrl: other } });
  assert.equal(await profile(), other);
});

test("an old snapshot restores the original field even after a thousand edits to other fields", async () => {
  const m = memory();
  const undo = await merge(m);
  const def = resolveObjectDef(STANDARD_OBJECTS.account);
  for (let i = 1; i <= 1001; i++) {
    await save(m.s.objects, { ...user(1000 + i), def }, { op: "update", streamId: undo.survivor.streamId, values: { industry: "sector " + i } });
  }
  assert.ok((await m.s.objects.getHotRow(undo.survivor.streamId))!.version > 1000);
  await undoMerge(m, { ...undo, version: 1 });
  assert.equal(m.view([undo.survivor.streamId]).records[0].values.name, "Acme");
});

test("an old contact merge keeps the survivor's seeded company and drops the added one", async () => {
  const m = memory();
  const person = (id: string) => ({ recordId: id, snapshot: { id, fullName: id, updatedAt: 1 } });
  const undo = await mergeParties(m.s, { orgId: ORG, object: "contact", userId: "u1", now: 1000, mergeId: "m1",
    survivor: person("con_a"), losers: [person("con_b")], picks: {}, activityIds: [],
    seeds: [{ contactId: "con_a", accountId: "acc_a" }, { contactId: "con_b", accountId: "acc_b" }],
  });
  const flags = (e: { active: boolean; primary: boolean }) => ({ active: e.active, primary: e.primary });
  await undoMerge(m, { ...undo, version: 1, edges: undo.edges.map((e) => ({
    streamId: e.streamId, before: e.before && flags(e.before), after: flags(e.after!),
  })) });
  assert.deepEqual(m.view([]).edges, ["contact_account:con_a->acc_a*", "contact_account:con_b->acc_b*"]);
});

test("undo keeps a child's newer parent without restoring a second one", async () => {
  const m = memory();
  m.s.edges.disagreements = { of: async () => [], put: async () => {}, remove: async () => {} };
  const parent = (now: number, parentId: string) => applyEdgeCommand(m.s.edges, crm(now), { op: "setParent", accountId: "child", parentId });
  await parent(10, "acc_b");
  const undo = await merge(m);
  await parent(1200, "acc_c");
  const { kept } = await undoMerge(m, undo);
  assert.deepEqual(m.view([]).edges.filter((e) => e.startsWith("account_parent")), ["account_parent:child->acc_c"]);
  assert.equal(kept.length, 2);
});

test("a field a person emptied stays emptied on a survivor that never had one", async () => {
  const m = memory();
  const person = (id: string, title?: string) => ({ recordId: id, snapshot: { id, fullName: id, updatedAt: 1, ...(title ? { title } : {}) } });
  const { entityId } = await promoteRecord(m.s, { orgId: ORG, object: "contact", now: 10, ...person("con_b", "Buyer") });
  await writeParty(m.s, { orgId: ORG, object: "contact", streamId: entityId, now: 20, values: { title: null }, source: { kind: "user", userId: "u1" } });
  const undo = await mergeParties(m.s, { orgId: ORG, object: "contact", userId: "u1", now: 1000, mergeId: "m1",
    survivor: person("con_a"), losers: [person("con_b", "Buyer")], picks: { title: "con_b" }, activityIds: [], seeds: [] });
  const state = (await streamState(m.s.objects, undo.survivor.streamId)) as FoldState;
  const title = winningFact(state.fields[resolveObjectDef(STANDARD_OBJECTS.contact).byApiName.get("title")!.fieldId]?.candidates ?? []);
  assert.ok(title && title.value === null && isPersonFact(title));
});

test("undo removes a copied deal link without blanking its role", async () => {
  const m = memory();
  const person = (id: string) => ({ recordId: id, snapshot: { id, fullName: id, updatedAt: 1 } });
  await applyEdgeCommand(m.s.edges, user(1), { op: "setRole", dealId: "d", contactId: "con_b", role: "involved", reason: "intro" });
  const undo = await mergeParties(m.s, { orgId: ORG, object: "contact", userId: "u1", now: 1000, mergeId: "m1",
    survivor: person("con_a"), losers: [person("con_b")], picks: {}, activityIds: [], seeds: [],
  });
  await undoMerge(m, undo);
  const role = [...m.edges.values()].find(e => e.toId === "con_a");
  assert.deepEqual([role?.active, role?.label, role?.reason], [false, "involved", "intro"]);
});

test("CRM and person edits, merges and out-of-order undos preserve a single main company and parent", async () => {
  const action = gs.record({
    op: gs.sampledFrom(["link", "unlink", "parent", "merge", "contact", "undo"] as const),
    company: gs.sampledFrom(["a", "b", "c", "d"]),
    other: gs.sampledFrom(["a", "b", "c", "d"]),
    human: gs.booleans(),
  });
  await hegel.testAsync(async (tc) => {
    const { s, edges } = memory();
    s.edges.disagreements = { of: async () => [], put: async () => {}, remove: async () => {} };
    const pending: Array<{ id: number; changes: TouchedEdge[] }> = [];
    await applyEdgeCommand(s.edges, crm(1), { op: "link", fromId: "person", toId: "a" });
    await applyEdgeCommand(s.edges, crm(2), { op: "setParent", accountId: "child", parentId: "a" });
    await applyEdgeCommand(s.edges, crm(2), { op: "link", fromId: "other", toId: "b" });
    let now = 2;
    for (const { op, company, other, human } of tc.draw(gs.arrays(action, { minSize: 2, maxSize: 20 }))) {
      const ctx = (human ? user : crm)(++now);
      if (op === "contact" || (op === "merge" && company !== other)) {
        const changes = await repointEdges(s.edges, { ...user(now), source: { kind: "user", ref: "user:u1:merge:" + now } },
          op === "contact" ? { object: "contact", survivorId: "person", loserIds: ["other"], seeds: [], activityIds: [] }
            : { object: "account", survivorId: other, loserIds: [company], seeds: [], activityIds: [] });
        pending.push({ id: now, changes });
      } else if (op === "undo" && pending.length) {
        const [{ id, changes }] = pending.splice(company.charCodeAt(0) % pending.length, 1);
        await restoreEdges(s.edges, { ...user(now), source: { kind: "user", ref: "user:u1:unmerge:" + id } }, changes);
      } else if (op === "parent") {
        await applyEdgeCommand(s.edges, ctx, { op: "setParent", accountId: "child", parentId: company === other ? null : company });
      } else if (op === "link" || op === "unlink") {
        await applyEdgeCommand(s.edges, ctx, { op, fromId: "person", toId: company, primary: true });
      }
      const unique = new Set<string>();
      for (const e of edges.values()) if (e.active && (e.primary || e.association === "account_parent")) {
        const key = e.association + ":" + e.fromId;
        assert.ok(!unique.has(key), key);
        unique.add(key);
      }
    }
  }, { profile: "ci", testCases: Number(process.env.CANONCRM_HEGEL_CASES ?? 100), seed: 42 });
});

test("a child company moved from the survivor to its duplicate keeps a parent through merge and undo", async () => {
  const m = memory();
  await applyEdgeCommand(m.s.edges, user(10), { op: "setParent", accountId: "kid", parentId: "acc_a" });
  await applyEdgeCommand(m.s.edges, user(11), { op: "setParent", accountId: "kid", parentId: "acc_b" });
  const parents = () => m.view([]).edges.filter((e) => e.startsWith("account_parent"));
  const before = parents();
  const undo = await merge(m);
  assert.deepEqual(parents(), ["account_parent:kid->acc_a"]);
  await unmergeParties(m.s, { orgId: ORG, userId: "u1", now: 2_000, mergeId: "m1", undo });
  assert.deepEqual(parents(), before);
});

test("a deal joined, taken apart and joined again gets the other's people each time, in no role someone there holds", async () => {
  const m = memory();
  m.s.edges.disagreements = { of: async () => [], put: async () => {}, remove: async () => {} };
  await applyEdgeCommand(m.s.edges, user(1), { op: "setRole", dealId: "own", contactId: "con_a", role: "champion" });
  await applyEdgeCommand(m.s.edges, crm(2), { op: "setRole", dealId: "twin", contactId: "con_b", role: "champion" });
  await applyEdgeCommand(m.s.edges, crm(3), { op: "setRole", dealId: "twin", contactId: "con_c", role: "signer" });
  const at = (now: number, what: string) => ({ ...user(now), source: { kind: "import" as const, ref: `user:u1:${what}:m${now}` } });
  const join = (now: number) => repointEdges(m.s.edges, at(now, "merge"), { object: "deal", survivorId: "own", loserIds: ["twin"], seeds: [], activityIds: [] });
  const people = () => [...m.edges.values()].filter((e) => e.active && e.fromId === "own").map((e) => `${e.toId}:${e.label}`).sort();
  const first = await join(1000);
  assert.deepEqual(people(), ["con_a:champion", "con_b:involved", "con_c:signer"]);
  assert.deepEqual(await restoreEdges(m.s.edges, at(2000, "unmerge"), first), []);
  assert.deepEqual(people(), ["con_a:champion"]);
  const second = await join(3000);
  assert.deepEqual(people(), ["con_a:champion", "con_b:involved", "con_c:signer"]);
  await restoreEdges(m.s.edges, at(4000, "unmerge"), second);
  assert.deepEqual(people(), ["con_a:champion"]);
});
