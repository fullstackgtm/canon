import assert from "node:assert/strict";
import test from "node:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { ConvexError } from "convex/values";
import { accessOf, ownerScope, requireRowAccess, type Visibility } from "../convex/lib/access.ts";
import { ensureEntity } from "../convex/lib/canon/ledger.ts";
import { accountExternalIds, contactExternalIds } from "../convex/lib/canon/identity.ts";
import {
  copyRegisterEmailStatus, emailStatusOn, ledgerOwnerRow, standing, streamState, writeParty, writeRecordEdit, type PartyWriteResult, type RecordPatch,
} from "../convex/lib/canon/partyLedger.ts";
import { project, type FoldState } from "../convex/lib/objects/fold.ts";
import { foldStream } from "../convex/lib/objects/write.ts";
import { EMAIL_STATUSES, STANDARD_OBJECTS } from "../convex/lib/objects/registry.ts";
import { DEFAULT_POLICY, policyFor } from "../convex/lib/canon/policy.ts";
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

test("I8: the ledger path admits an account edit exactly when records.edit admits it on the register row, with or without a hot row", async () => {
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
      // No owner on the stream: the edit goes to records.edit, which judges the register row itself.
      assert.equal(row === null, !given);
      if (row) assert.equal(verdict(access, row), verdict(access, register));
      // A role that sees every company is judged without the owner, as the row with any owner would judge it.
      else if (ownerScope(access, "account", true) === null) assert.equal(verdict(access, {}), verdict(access, register));
    }
  }, settings);
});

const statusOp = gs.record({
  kind: gs.sampledFrom(["lookup", "person", "copy", "staleCopy", "retry"] as const),
  status: gs.sampledFrom<string | null>([...EMAIL_STATUSES, null]),
  /** A lookup's or a person's ledger write failed after the record service took it: the person was told it was not saved. */
  lost: gs.booleans(),
});

test("W4: a worked contact's emailStatus is the register's once every write that failed is retried, after any backfill copies and however far apart the two clocks are", async () => {
  await hegel.testAsync(async (tc) => {
    const m = memory();
    const recordId = "con_ada";
    const streamId = await ensureEntity(m.factStore, { orgId: ORG, entityType: "contact", projectionTable: "recordContacts", projectionId: recordId, externalIds: contactExternalIds({ recordId }) });
    // The record service's clock (`service`) stamps each write of the row; Convex's runs `offset` ms from it, either way.
    const offset = tc.draw(gs.integers({ minValue: -1_000, maxValue: 1_000 }));
    let service = 10_000;
    const convex = () => service + offset;
    await writeParty(m.stores, { orgId: ORG, object: "contact", streamId, now: convex(), values: { fullName: "Ada" }, source: { kind: "import", ref: `record:contact:${recordId}`, actorId: "record-service", validFrom: service } });
    // The register row's emailStatus and when it last changed (its fieldUpdatedAt). While the record service is older than
    // 1.58.0 (HANDOVER_CONTRACT) every write reaches it before the ledger; after, the projector writes the stream's value back.
    const row: { status: string | null; at: number } = { status: null, at: service };
    const copy = (read = row) => copyRegisterEmailStatus(m.stores, { orgId: ORG, row: { recordId, streamId, emailStatus: read.status, at: read.at }, now: convex() });
    /** Writes the person was told failed, which they retry: the record service replays its first answer, the ledger lands it. */
    const failed: Array<() => Promise<void>> = [];
    const write = async (i: number, op: { kind: string; status: string | null; lost: boolean }) => {
      const at = ++service;
      if (row.status !== op.status) Object.assign(row, { status: op.status, at });
      const land = async () => {
        await writeRecordEdit(m.stores, {
          orgId: ORG, object: "contact", recordId, streamId, patch: { emailStatus: op.status }, userId: "u1", key: `k${i}`, now: convex(), keptAt: at,
          ...(op.kind === "lookup" ? { found: { provider: "treg", callId: `call${i}` } } : {}),
        });
      };
      if (op.lost) failed.push(land);
      else await land();
    };
    const agrees = async () => {
      if (failed.length) return;
      const on = emailStatusOn(await m.stores.defWith(ORG, "contact", {}), (await streamState(m.stores.objects, streamId)) as FoldState);
      assert.equal(on.resolved ? on.value : null, row.status);
    };
    const retry = async () => {
      for (const land of failed.splice(0)) await land();
    };
    for (const [i, op] of tc.draw(gs.arrays(statusOp, { maxSize: 10 })).entries()) {
      if (op.kind === "copy") await copy();
      else if (op.kind === "retry") await retry();
      else if (op.kind === "staleCopy") {
        // The backfill read the row, then a write landed on both stores, then its copy ran.
        const read = { ...row };
        await write(i, { ...op, kind: "person", lost: false });
        await copy(read);
      } else if (op.kind === "person" || op.status !== null) await write(i, op); // a lookup always has a verdict; only a person clears one
      await agrees();
      service += tc.draw(gs.integers({ minValue: 0, maxValue: 3 }));
    }
    await retry();
    await copy();
    await agrees();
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

test("I6 (W5): first edits of a row nobody worked, retried from stale reads or by either path, seed its stream once; its hot row is the fold of its stream, each field the last landed edit's or the row's, and a field the row left empty unresolved", async () => {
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
