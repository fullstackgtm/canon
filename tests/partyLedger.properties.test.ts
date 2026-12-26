import assert from "node:assert/strict";
import test from "node:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { ConvexError } from "convex/values";
import { accessOf, ownerScope, requireRowAccess, type Visibility } from "../convex/lib/access.ts";
import { ensureEntity } from "../convex/lib/canon/ledger.ts";
import { accountExternalIds, contactExternalIds } from "../convex/lib/canon/identity.ts";
import {
  copyRegisterEmailStatus, emailStatusOn, fillBlanks, ledgerOwnerRow, standing, streamState, writeParty, writeRecordEdit, type PartyWriteResult, type RecordPatch,
} from "../convex/lib/canon/partyLedger.ts";
import { project, type FoldState } from "../convex/lib/objects/fold.ts";
import { foldStream, save } from "../convex/lib/objects/write.ts";
import { EMAIL_STATUSES, resolveObjectDef, STANDARD_OBJECTS } from "../convex/lib/objects/registry.ts";
import { DEFAULT_POLICY, policyFor } from "../convex/lib/canon/policy.ts";
import { leadFill, leadRef } from "../convex/lib/salesforceLeads.ts";
import { memory, ORG, type Memory } from "./support/partyMemory.ts";

// Appendix C of docs/object-contract.md: I2 to I5 and I8, over the account edit both write paths make (writeRecordEdit).
const settings = { profile: "ci", testCases: Number(process.env.CANONCRM_HEGEL_CASES ?? 100), seed: 42 };
const RECORD = "acc_atlas";

/** A worked account: its stream starts from its register row, with or without an owner the row gave it. */
async function worked(m: Memory, ownerFromRow: boolean): Promise<string> {
  const streamId = await ensureEntity(m.factStore, {
    orgId: ORG, entityType: "account", projectionTable: "recordAccounts", projectionId: RECORD, externalIds: accountExternalIds({ domain: "atlas.example", recordId: RECORD }),
  });
  await writeParty(m.stores, {
    orgId: ORG, object: "account", streamId, now: 100, source: { kind: "import", ref: `record:account:${RECORD}`, actorId: "record-service", validFrom: 100 },
    values: { name: "Atlas", domain: "atlas.example", ...(ownerFromRow ? { ownerId: null } : {}) },
  });
  return streamId;
}

type Edit = { patch: RecordPatch; key: string; expectation: "none" | "current" | "behind" | "ahead" };

const editGen = gs.record({
  patch: gs.oneOf<RecordPatch>(
    gs.record({ industry: gs.sampledFrom(["Fintech", "Biotech"]) }),
    gs.record({ status: gs.sampledFrom(["working", "qualified"]) }),
    gs.record({ ownerId: gs.sampledFrom<string | null>(["avery", "blake", null]) }),
  ),
  key: gs.sampledFrom(["k0", "k1", "k2", "k3"]),
  expectation: gs.sampledFrom(["none", "current", "behind", "ahead"] as const),
});

type Call = { edit: Edit; before: { version: number; entries: number }; expectedVersion?: number; out: PartyWriteResult; entries: number };

/** Run `edits` against one worked account, recording each call with the stream as it stood before it. */
async function runEdits(edits: readonly Edit[]): Promise<Call[]> {
  const m = memory();
  const streamId = await worked(m, false);
  const calls: Call[] = [];
  let now = 1_000;
  for (const edit of edits) {
    const version = m.hotRows.get(streamId)!.state.version;
    const before = { version, entries: m.entries.length };
    const expectedVersion = { none: undefined, current: version, behind: version - 1, ahead: version + 1 }[edit.expectation];
    const out = await writeRecordEdit(m.stores, {
      orgId: ORG, object: "account", recordId: RECORD, patch: edit.patch, userId: "u1", key: edit.key, now: ++now, streamId,
      ...(expectedVersion !== undefined ? { expectedVersion } : {}),
    });
    calls.push({ edit, before, ...(expectedVersion !== undefined ? { expectedVersion } : {}), out, entries: m.entries.length });
  }
  return calls;
}

/** Each call with the call that first claimed its key, if an earlier one did. */
function withClaims(calls: readonly Call[]) {
  const claims = new Map<string, Call>();
  return calls.map((call) => {
    const claim = claims.get(call.edit.key);
    const status = call.out.result.status;
    if (!claim && (status === "applied" || status === "unchanged")) claims.set(call.edit.key, call);
    return { call, claim };
  });
}

const sameRequest = (a: Edit, b: Edit) => JSON.stringify(a.patch) === JSON.stringify(b.patch);

test("I2: a refused, invalid or conflicting edit appends no ledger entry", async () => {
  await hegel.testAsync(async (tc) => {
    for (const call of await runEdits(tc.draw(gs.arrays(editGen, { minSize: 1, maxSize: 8 })))) {
      if (call.out.result.status === "invalid" || call.out.result.status === "conflict" || call.out.rejected.length) assert.equal(call.entries, call.before.entries);
    }
  }, settings);
});

test("I3: a stale expectedVersion on a new operation answers conflict with the stream's current version", async () => {
  await hegel.testAsync(async (tc) => {
    for (const { call, claim } of withClaims(await runEdits(tc.draw(gs.arrays(editGen, { minSize: 1, maxSize: 8 }))))) {
      if (claim || call.expectedVersion === undefined || call.expectedVersion === call.before.version) continue;
      assert.deepEqual(call.out.result, { status: "conflict", streamId: (call.out.result as { streamId: string }).streamId, version: call.before.version, expectedVersion: call.expectedVersion });
    }
  }, settings);
});

test("I4: a key's same request answers as its first call did and appends nothing more; another request under it is refused", async () => {
  await hegel.testAsync(async (tc) => {
    for (const { call, claim } of withClaims(await runEdits(tc.draw(gs.arrays(editGen, { minSize: 1, maxSize: 8 }))))) {
      if (!claim) continue;
      assert.equal(call.entries, call.before.entries);
      if (sameRequest(call.edit, claim.edit)) assert.deepEqual(call.out.result, claim.out.result);
      else assert.deepEqual([call.out.result.status, call.out.rejected.map((e) => e.field)], ["invalid", ["idempotencyKey"]]);
    }
  }, settings);
});

test("I5: a new operation that appends answers a version above the one before it, and one that changes nothing answers the same version", async () => {
  await hegel.testAsync(async (tc) => {
    for (const { call, claim } of withClaims(await runEdits(tc.draw(gs.arrays(editGen, { minSize: 1, maxSize: 8 }))))) {
      if (claim) continue;
      const result = call.out.result;
      if (result.status === "applied") assert.ok(result.version > call.before.version && call.entries > call.before.entries);
      if (result.status === "unchanged") assert.deepEqual([result.version, call.entries], [call.before.version, call.before.entries]);
    }
  }, settings);
});

/** requireRowAccess's verdict: admitted, or the message it refused with. */
function verdict(access: ReturnType<typeof accessOf>, row: { ownerId?: string }): string {
  try {
    requireRowAccess(access, "account", "edit", row);
    return "admitted";
  } catch (error) {
    if (error instanceof ConvexError) return String(error.data);
    throw error;
  }
}

test("I8: the one path admits an account edit exactly when the register row's owner would admit it, with or without a hot row", async () => {
  await hegel.testAsync(async (tc) => {
    const m = memory();
    const ownerFromRow = tc.draw(gs.booleans());
    const streamId = await worked(m, ownerFromRow);
    const owners = tc.draw(gs.arrays(gs.sampledFrom(["avery", "blake", "casey", null]), { maxSize: 4 }));
    for (const [i, ownerId] of owners.entries()) {
      await writeRecordEdit(m.stores, { orgId: ORG, object: "account", recordId: RECORD, patch: { ownerId }, userId: "u1", key: `o${i}`, now: 1_000 + i, streamId });
    }
    // The register row as the projector writes it back: the stream's owner once any source gave one, else the row's own.
    const given = ownerFromRow || owners.length > 0;
    const register = given ? { ownerId: owners.at(-1) ?? undefined } : { ownerId: tc.draw(gs.sampledFrom(["avery", "casey", undefined])) };
    const access = accessOf({
      userId: "avery", role: "rep", teams: [{ memberIds: ["avery", "blake"] }],
      rules: [{ object: "account", visibility: tc.draw(gs.sampledFrom<Visibility>(["all", "team", "own"])), unowned: tc.draw(gs.booleans()), read: true, edit: tc.draw(gs.booleans()) }],
    });
    const hot = await standing(m.stores, ORG, "account", streamId);
    m.hotRows.delete(streamId);
    const folded = await standing(m.stores, ORG, "account", streamId);
    for (const now of [hot, folded]) {
      const row = ledgerOwnerRow(now);
      // No owner on the stream: the edit reads the register row first (objects.ts registerRowNeeded) and is judged by it.
      assert.equal(row === null, !given);
      if (row) assert.equal(verdict(access, row), verdict(access, register));
      // A role that sees every company is judged without the owner, as the row with any owner would judge it.
      else if (ownerScope(access, "account", true) === null) assert.equal(verdict(access, {}), verdict(access, register));
    }
  }, settings);
});

const statusOp = gs.record({
  kind: gs.sampledFrom(["lookup", "person", "copy", "staleCopy"] as const),
  status: gs.sampledFrom<string | null>([...EMAIL_STATUSES, null]),
});

test("W6: every person's edit and lookup of a worked contact's emailStatus lands as the newest write on the ledger alone, which the register then shows; a backfill copy never takes it back, however far apart the two clocks are", async () => {
  await hegel.testAsync(async (tc) => {
    const m = memory();
    const recordId = "con_ada";
    const streamId = await ensureEntity(m.factStore, { orgId: ORG, entityType: "contact", projectionTable: "recordContacts", projectionId: recordId, externalIds: contactExternalIds({ recordId }) });
    // The record service's clock (`service`) stamps each write of the row; Convex's runs `offset` ms from it, either way.
    // Up to a day apart either way: no window of skew is assumed anywhere.
    const offset = tc.draw(gs.integers({ minValue: -86_400_000, maxValue: 86_400_000 }));
    let service = 100_000_000;
    const convex = () => service + offset;
    await writeParty(m.stores, { orgId: ORG, object: "contact", streamId, now: convex(), values: { fullName: "Ada" }, source: { kind: "import", ref: `record:contact:${recordId}`, actorId: "record-service", validFrom: service } });
    const def = await m.stores.defWith(ORG, "contact", {});
    const onStream = async () => {
      const on = emailStatusOn(def, (await streamState(m.stores.objects, streamId)) as FoldState);
      return on.resolved ? on.value : null;
    };
    // The register row's emailStatus and when it last changed: since W6 only the projector writes it, from the stream.
    const row: { status: string | null; at: number } = { status: null, at: service };
    const project = async () => {
      const status = await onStream();
      if (status !== row.status) Object.assign(row, { status, at: ++service });
    };
    const copy = (read = row) => copyRegisterEmailStatus(m.stores, { orgId: ORG, row: { recordId, streamId, emailStatus: read.status, at: read.at }, now: convex() });
    // objects.writeParty's write (no record-service commit dates it: handedOverDates), then the projector's write-back.
    const write = async (i: number, op: { kind: string; status: string | null }) => {
      await writeRecordEdit(m.stores, {
        orgId: ORG, object: "contact", recordId, streamId, patch: { emailStatus: op.status }, userId: "u1", key: `k${i}`, now: convex(),
        ...(op.kind === "lookup" ? { found: { provider: "treg", callId: `call${i}` } } : {}),
      });
      assert.equal(await onStream(), op.status, "the newest write wins, whatever the clocks");
      await project();
    };
    for (const [i, op] of tc.draw(gs.arrays(statusOp, { maxSize: 10 })).entries()) {
      if (op.kind === "copy") await copy();
      else if (op.kind === "staleCopy") {
        // The backfill read the row, then a write landed, then its copy ran: the copy never takes the field back.
        const read = { ...row };
        await write(i, { ...op, kind: "person" });
        await copy(read);
      } else if (op.kind === "person" || op.status !== null) await write(i, op); // a lookup always has a verdict; only a person clears one
      assert.equal(await onStream(), row.status, "the register shows the stream");
      service += tc.draw(gs.integers({ minValue: 0, maxValue: 3 }));
    }
    await copy();
    assert.equal(await onStream(), row.status);
  }, settings);
});

const factOp = gs.record({
  kind: gs.sampledFrom(["person", "lookup", "seed", "copy"] as const),
  status: gs.sampledFrom<string | null>([...EMAIL_STATUSES, null]),
  /** Valid time, in any order: a copy is dated at its row's change, which can be older than what the stream holds. */
  at: gs.integers({ minValue: 0, maxValue: 20 }),
});

test("W4: a contact's emailStatus is a person's edit while it is the newest fact, else the newest lookup's verdict, else the newest copy; with no lookup it resolves as every other field does", async () => {
  await hegel.testAsync(async (tc) => {
    const m = memory();
    const recordId = "con_ada";
    const streamId = await ensureEntity(m.factStore, { orgId: ORG, entityType: "contact", projectionTable: "recordContacts", projectionId: recordId, externalIds: contactExternalIds({ recordId }) });
    await writeParty(m.stores, { orgId: ORG, object: "contact", streamId, now: 1, values: { fullName: "Ada" }, source: { kind: "import", ref: "csv:seed", actorId: "u1", validFrom: 0 } });
    const facts: Array<{ kind: "person" | "lookup" | "seed" | "copy"; status: string | null; at: number; seen: number }> = [];
    let now = 1;
    let seeded = false;
    for (const [i, op] of tc.draw(gs.arrays(factOp, { minSize: 1, maxSize: 8 })).entries()) {
      // A lookup always has a verdict, and a stream is seeded from its row once.
      if ((op.kind === "lookup" && op.status === null) || (op.kind === "seed" && seeded)) continue;
      seeded ||= op.kind === "seed";
      const values = { emailStatus: op.status };
      const source = op.kind === "person" ? { kind: "user" as const, userId: "u1", key: `p${i}`, at: op.at }
        : op.kind === "lookup" ? { kind: "enrichment" as const, lookup: { provider: "treg", callId: `call${i}` }, userId: "u1", key: `l${i}`, at: op.at }
          : { kind: "import" as const, ref: op.kind === "seed" ? `record:contact:${recordId}` : `register:contact:${recordId}`, actorId: "record-service", validFrom: op.at };
      await writeParty(m.stores, { orgId: ORG, object: "contact", streamId, now: ++now, values, source, partial: true, reassert: true });
      facts.push({ ...op, seen: now });
    }
    const newer = (a: { at: number; seen: number }, b: { at: number; seen: number }) => a.at - b.at || a.seen - b.seen;
    const newest = (kinds: readonly string[]) => facts.filter((f) => kinds.includes(f.kind)).sort((a, b) => newer(b, a))[0];
    const top = newest(["person", "lookup", "seed", "copy"]);
    const expected = !top ? null : top.kind === "person" ? top.status : (newest(["lookup"]) ?? newest(["seed", "copy"]))!.status;
    const state = (await streamState(m.stores.objects, streamId)) as FoldState;
    const def = await m.stores.defWith(ORG, "contact", {});
    const on = emailStatusOn(def, state);
    assert.equal(on.resolved ? on.value : null, expected);
    // With no lookup on the stream, the field resolves exactly as it does under the default policy, as on main.
    if (!facts.some((f) => f.kind === "lookup")) {
      // The same fold under another object's name takes the default policy for every field.
      assert.equal(project({ ...def, apiName: "anyOther" }, state).values.emailStatus, on.value);
    }
  }, settings);
});

test("only a contact's emailStatus resolves by a policy of its own", () => {
  for (const [object, def] of Object.entries(STANDARD_OBJECTS)) {
    for (const f of def.fields) assert.equal(policyFor(object, f.apiName) === DEFAULT_POLICY, !(object === "contact" && f.apiName === "emailStatus"), `${object}.${f.apiName}`);
  }
});

/** One write about a row nobody had worked: a first edit made from the row as read (`promote`), or an edit of the stream. */
const promotionOp = gs.record({
  promote: gs.booleans(),
  patch: gs.oneOf<RecordPatch>(
    gs.record({ industry: gs.sampledFrom(["Fintech", "Biotech"]) }),
    gs.record({ status: gs.sampledFrom(["working", "qualified"]) }),
    gs.record({ country: gs.sampledFrom(["US", "DE"]) }),
  ),
  key: gs.sampledFrom(["k0", "k1", "k2"]),
});

test("I6 (W5, W6): first edits of a row nobody worked, retried from stale reads or sent twice, seed its stream once; its hot row is the fold of its stream, each field the last landed edit's or the row's, and a field the row left empty unresolved", async () => {
  await hegel.testAsync(async (tc) => {
    const m = memory();
    // The row as the action read it, last changed on the record service's clock, which may run far ahead of Convex's.
    const snapshot = {
      id: RECORD, domain: "atlas.example", name: "Atlas", updatedAt: tc.draw(gs.integers({ minValue: 0, maxValue: 2_000_000 })),
      ...(tc.draw(gs.booleans()) ? { industry: "Retail" } : {}), ...(tc.draw(gs.booleans()) ? { status: "new" } : {}),
    };
    const model: Record<string, unknown> = { name: "Atlas", ...("industry" in snapshot ? { industry: snapshot.industry } : {}), ...("status" in snapshot ? { status: snapshot.status } : {}) };
    const claims = new Map<string, string>();
    let now = 1_000;
    let streamId: string | undefined;
    for (const op of tc.draw(gs.arrays(promotionOp, { minSize: 1, maxSize: 8 }))) {
      const out = await writeRecordEdit(m.stores, {
        orgId: ORG, object: "account", recordId: RECORD, patch: op.patch, userId: "u1", key: op.key, now: ++now,
        ...(op.promote || !streamId ? { snapshot } : { streamId }),
      });
      streamId = out.entityId;
      const request = JSON.stringify(op.patch);
      if (!claims.has(op.key) && (out.result.status === "applied" || out.result.status === "unchanged")) {
        claims.set(op.key, request);
        Object.assign(model, op.patch);
      }
    }
    const entries = m.entries.filter((e) => e.streamId === streamId);
    assert.equal(entries.filter((e) => e.source.kind === "import").length, 2, "the seed: the stream's creation and the row's values, once");
    const hot = m.hotRows.get(streamId!)!;
    const fold = (await foldStream(m.stores.objects, streamId!))!;
    const def = await m.stores.defWith(ORG, "account", {});
    assert.equal(hot.state.version, fold.version);
    assert.deepEqual(project(def, hot.state).values, project(def, fold).values);
    const row = project(def, fold);
    for (const field of ["name", "industry", "status", "country", "ownerId"]) {
      if (field in model) assert.equal(row.values[field], model[field], field);
      else assert.equal(row.meta[field]?.factId ?? null, null, `${field} stays the register's`);
    }
  }, settings);
});

const HELD_EMAIL = "taken@atlas.example";
const contactOp = gs.record({
  kind: gs.sampledFrom(["person", "lookup", "import", "hubspot", "propose", "accept", "reject"] as const),
  /** undefined: the write says nothing of the field. A person and an import may also empty the email. */
  email: gs.sampledFrom<string | null | undefined>(["ada@atlas.example", "ADA@atlas.example", "ada@beacon.example", "lovelace@atlas.example", HELD_EMAIL, null, undefined]),
  /** `same`: the status shown now, as a client that sends the whole record back does. */
  status: gs.sampledFrom<string | null | undefined>(["valid", "invalid", "same", null, undefined, undefined]),
  at: gs.integers({ minValue: 0, maxValue: 200 }),
});

test("a contact's emailStatus is only ever about the address it was given for, whoever writes either, in any order", async () => {
  await hegel.testAsync(async (tc) => {
    const m = memory();
    const def = await m.stores.defWith(ORG, "contact", {});
    const contact = (recordId: string) => ensureEntity(m.factStore, { orgId: ORG, entityType: "contact", projectionTable: "recordContacts", projectionId: recordId, externalIds: contactExternalIds({ recordId }) });
    const seed = async (streamId: string, values: Record<string, string>) =>
      writeParty(m.stores, { orgId: ORG, object: "contact", streamId, now: 1, values, source: { kind: "import", ref: "csv:seed", actorId: "u1", validFrom: 0 } });
    await seed(await contact("con_bob"), { fullName: "Bob", email: HELD_EMAIL });
    const recordId = "con_ada";
    const streamId = await contact(recordId);
    await seed(streamId, { fullName: "Ada" });
    const shown = async () => project(def, (await streamState(m.stores.objects, streamId)) as FoldState);
    const address = (v: unknown) => (typeof v === "string" ? v.toLowerCase() : null);
    /** The address each entry's status was given for, by the entry's version. */
    const givenFor = new Map<number, string | null>();
    let now = 100;
    for (const [i, op] of tc.draw(gs.arrays(contactOp, { minSize: 1, maxSize: 10 })).entries()) {
      const before = (await shown()).values;
      const status = op.kind === "hubspot" ? undefined : op.status === "same" ? (before.emailStatus as string | null) ?? undefined : op.status;
      const values = { ...(op.email !== undefined ? { email: op.email } : {}), ...(status !== undefined ? { emailStatus: status } : {}) };
      now += 10;
      if (op.kind === "propose" || op.kind === "accept" || op.kind === "reject") {
        const pending = ((await streamState(m.stores.objects, streamId)) as FoldState).fields.email?.pending[0];
        if (op.kind === "propose" ? !op.email : !pending) continue;
        await save(m.stores.objects, op.kind === "propose"
          ? { orgId: ORG, def, now, source: { kind: "agent_run", ref: `agent_run:${i}` }, actor: { kind: "agent", id: "a1" }, confidence: 0.9 }
          : { orgId: ORG, def, now, source: { kind: "user", ref: `decide:${i}` }, actor: { kind: "user", id: "u1" } },
        op.kind === "propose" ? { op: "update", streamId, values: { email: op.email } } : { op: "decide", streamId, decisions: [{ status: op.kind === "accept" ? "accepted" : "rejected", fact: pending! }] });
      } else if (!Object.keys(values).length || (op.kind === "lookup" && (!op.email || !status))) continue;
      const out = op.kind === "propose" || op.kind === "accept" || op.kind === "reject" ? null : op.kind === "person" || op.kind === "lookup"
        ? await writeRecordEdit(m.stores, { orgId: ORG, object: "contact", recordId, streamId, patch: values, userId: "u1", key: `k${i}`, now, ...(op.kind === "lookup" ? { found: { provider: "treg", callId: `call${i}` } } : {}) })
        : await writeParty(m.stores, {
          orgId: ORG, object: "contact", streamId, now, values, partial: true,
          source: op.kind === "import" ? { kind: "import", ref: `csv:${i}`, actorId: "u1", validFrom: op.at } : { kind: "hubspot", crmId: "1" },
        });
      const landed = out?.result.status === "applied";
      if (landed && status !== undefined) givenFor.set((out!.result as { version: number }).version, "email" in values ? address(values.email) : address(before.email));
      const { values: after, meta } = await shown();
      const moved = address(after.email) !== null && address(after.email) !== address(before.email);
      if (landed) assert.equal((await streamState(m.stores.objects, streamId) as FoldState).version, (out!.result as { version: number }).version, "the caller's entry is the last one");
      if ((after.emailStatus ?? null) !== null && address(after.email) !== null) {
        const version = Number(/@(\d+)#/.exec(String(meta.emailStatus!.factId))![1]);
        assert.equal(givenFor.get(version), address(after.email), JSON.stringify({ op, before, after }));
        if (moved && op.kind !== "lookup") assert.notEqual(after.emailStatus, before.emailStatus, "a repeat of the old address's status is no new check");
      }
      // A lookup that landed keeps its verdict whenever its address is the one shown, even the same verdict as before.
      if (landed && op.kind === "lookup" && address(after.email) === address(op.email)) assert.equal(after.emailStatus, status);
    }
  }, settings);
});

// A fill from the free company data (fillBlanks) only ever fills a blank nobody emptied, and gives way to whatever comes after it.
type Before = { by: "user" | "import"; field: "industry" | "country"; value: string | null };
const beforeGen = gs.record({
  by: gs.sampledFrom(["user", "import"] as const), field: gs.sampledFrom(["industry", "country"] as const), value: gs.sampledFrom<string | null>(["Fintech", "Peru", null]),
});

test("a free-data fill never replaces a value or fills what a person emptied, and any later value replaces it", async () => {
  await hegel.testAsync(async (tc) => {
    const history = tc.draw(gs.arrays(beforeGen, { maxSize: 6 })) as Before[];
    const m = memory();
    const streamId = await worked(m, false);
    let now = 1_000;
    const put = (w: Before) => writeParty(m.stores, {
      orgId: ORG, object: "account", streamId, now: ++now, values: { [w.field]: w.value },
      source: w.by === "user" ? { kind: "user", userId: "u1" } : { kind: "import", ref: `file:${now}`, actorId: "u2", validFrom: now },
    });
    for (const w of history) await put(w);
    const shown = async (field: string) => project(resolveObjectDef(STANDARD_OBJECTS.account), (await streamState(m.stores.objects, streamId)) as FoldState).values[field] ?? null;
    const before = { industry: await shown("industry"), country: await shown("country") };
    const { filled } = await fillBlanks(m.stores, {
      orgId: ORG, recordId: RECORD, streamId, name: "Atlas", domain: "atlas.example", values: { industry: "Mining", country: "Chile" }, evidence: "free data", dataset: "people-data-labs", now: ++now, may: () => true,
    });
    for (const field of ["industry", "country"] as const) {
      const emptied = history.filter((w) => w.by === "user" && w.field === field).at(-1)?.value === null;
      const expected = before[field] === null && !emptied ? { industry: "Mining", country: "Chile" }[field] : before[field];
      assert.equal(await shown(field), expected, `${field} after ${JSON.stringify(history)}`);
      assert.equal(filled.includes(field), before[field] === null && !emptied);
      await put({ by: "import", field, value: "Later" });
      if (filled.includes(field)) assert.equal(await shown(field), "Later", `${field}: a later import wins`);
    }
  }, settings);
});

test("a Salesforce lead shows only where nobody else said anything, and sending it again changes nothing", async () => {
  const value = gs.sampledFrom<string | null>(["Buyer", "Owner", null]);
  const writeGen = gs.record({ by: gs.sampledFrom(["user", "hubspot", "lead", "lead"] as const), title: value, phone: gs.sampledFrom<string | null>(["+1 415 555 0101", "+1 415 555 0102", null]) });
  const def = resolveObjectDef(STANDARD_OBJECTS.contact);
  await hegel.testAsync(async (tc) => {
    const writes = tc.draw(gs.arrays(writeGen, { minSize: 1, maxSize: 7 })) as Array<{ by: "user" | "hubspot" | "lead"; title: string | null; phone: string | null }>;
    const m = memory();
    const streamId = await ensureEntity(m.factStore, { orgId: ORG, entityType: "contact", projectionTable: "crmContacts", projectionId: "salesforce:lead:1", externalIds: [] });
    const state = async () => (await streamState(m.stores.objects, streamId)) as FoldState | null;
    const shown = async (field: string) => { const s = await state(); return s ? project(def, s).values[field] ?? null : null; };
    let now = 1_000;
    const send = async (w: { title: string | null; phone: string | null }, at: number, unread?: string[]) => {
      const lead = { sfId: "1", fullName: "Ada Fields", ...(w.title ? { title: w.title } : {}), ...(w.phone ? { phone: w.phone } : {}), ...(unread ? { unread } : {}), modifiedAt: at };
      const { values, undated } = leadFill(def, await state(), lead);
      if (Object.keys(values).length) await writeParty(m.stores, {
        orgId: ORG, object: "contact", streamId, now: ++now, values, partial: true, source: { kind: "import", ref: leadRef("1"), actorId: "salesforce", validFrom: at },
        ...(undated.length ? { validFromOf: Object.fromEntries(undated.map((f) => [f, now])), reassert: true as const } : {}),
      });
    };
    for (const [i, w] of writes.entries()) {
      const before = { title: await shown("title"), phone: await shown("phone") };
      if (w.by !== "lead") {
        await writeParty(m.stores, {
          orgId: ORG, object: "contact", streamId, now: ++now, values: { title: w.title, phone: w.phone },
          source: w.by === "user" ? { kind: "user", userId: "u1" } : { kind: "hubspot", crmId: "1", rawData: { properties: { hs_lastmodifieddate: new Date(now).toISOString() } } },
        });
        continue;
      }
      await send(w, ++now);
      const earlier = writes.slice(0, i);
      for (const field of ["title", "phone"] as const) {
        // A person's word stands, an emptied field too. A CRM's stands while it says something.
        const others = earlier.filter((o) => o.by !== "lead"), said = others.findLast((o) => o.by === "user") ?? others.at(-1);
        const stands = said && (said.by === "user" || said[field] !== null);
        assert.equal(await shown(field), stands ? before[field] : w[field], `${field} after ${JSON.stringify(writes.slice(0, i + 1))}`);
      }
      const after = { title: await shown("title"), phone: await shown("phone") };
      await send(w, now);
      assert.deepEqual({ title: await shown("title"), phone: await shown("phone") }, after);
    }
    const last = { title: await shown("title"), phone: await shown("phone") };
    await send({ title: null, phone: null }, ++now, ["Title", "Phone", "MobilePhone"]);
    assert.deepEqual({ title: await shown("title"), phone: await shown("phone") }, last, "fields the connected user can no longer read keep what they said");
  }, settings);
});
