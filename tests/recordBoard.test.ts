/**
 * A board on any object (docs/core-crm-parity.md, "Group-by and views on any object"): its columns, and moving a
 * card, which is the record page's own edit (src/components/records/board-move.ts).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { loadConvex, memoryDb } from "./convexHandlers.ts";
import { boardColumns } from "../convex/lib/objects/views.ts";
import type { ListRow } from "../convex/lib/objects/listSpec.ts";
import { moveRecord, type MoveCalls } from "../src/components/records/board-move.ts";
import { applyAnswer, beginMove, cardsIn, columnShows, countsShow, headerShift, liveCardOf, markSent, moveFrom, nextRetirement, nextSends, overtaken, owedBeyond, owedSaves, RETIRE_AFTER_MS, sendUnsent, shifted, stillPending, type Counts, type LiveCard, type PendingMove, type Read, type SaveOutcome } from "../src/components/records/board-pending.ts";

const ORG = "organizations:org";
const ADMIN = { _id: "users:ada", orgId: ORG, role: "admin", name: "Ada", isActive: true };
const REP = { _id: "users:avery", orgId: ORG, role: "rep", name: "Avery", isActive: true };
let user: typeof ADMIN = ADMIN;
const M = loadConvex(["objects.ts", "dataModel.ts", "pipelines.ts"], {
  "lib.ts": (real) => ({ ...real, getCurrentUser: async () => user, requireUser: async () => user, requireAdmin: async () => user }),
});
const plain = <T,>(value: T): T => JSON.parse(JSON.stringify(value ?? null));

function workspace() {
  const db = memoryDb({
    organizations: [{ _id: ORG }],
    users: [ADMIN, REP],
    // A rep sees only their own leads, and may not change a lead's source.
    rolePermissions: [{ _id: "rolePermissions:rep", orgId: ORG, role: "rep", rules: [{ object: "lead", visibility: "own", unowned: false, fields: [{ apiName: "leadSource", level: "readOnly" }] }] }],
  });
  const ctx = { db, auth: { getUserIdentity: async () => null }, scheduler: { runAfter: async () => {} } };
  const call = async (file: string, name: string, args: unknown) => {
    const checkpoint = db.checkpoint();
    try { return plain(await M[file]![name]!.handler(ctx as never, args as never)); } catch (error) { db.rollback(checkpoint); throw error; }
  };
  const calls: MoveCalls = { write: (args) => call("objects.ts", "write", args) };
  return { call, calls };
}

const move = (calls: MoveCalls, field: string, row: { id: string; version: number }, key: string | null) =>
  moveRecord(calls, { object: "lead", register: false, field }, row, key, "move-1");

test("a moved card is the mover's edit of that field, in the record's history", async () => {
  const { call, calls } = workspace();
  user = ADMIN;
  const created = await call("objects.ts", "write", { object: "lead", values: { lastName: "Lovelace", status: "new", ownerId: REP._id } });
  user = REP;
  const before = await call("objects.ts", "get", { streamId: created.streamId });
  const out = await move(calls, "status", { id: created.streamId, version: before.version }, "working");
  assert.equal(out.problem, null);
  assert.equal(out.saves.length, 1);
  assert.equal((await call("objects.ts", "get", { streamId: created.streamId })).values.status, "working");
  const history = await call("objects.ts", "history", { streamId: created.streamId, paginationOpts: { numItems: 10, cursor: null } });
  assert.deepEqual(history.page.map((e: { actor: { id: string }; body: { assertions: unknown[] } }) => [e.actor.id, e.body.assertions]), [
    [REP._id, [{ fieldId: "status", value: "working" }]],
    [ADMIN._id, [{ fieldId: "lastName", value: "Lovelace" }, { fieldId: "status", value: "new" }, { fieldId: "ownerId", value: REP._id }]],
  ]);
});

test("a refused move says why and changes nothing: a required field, a field the role can't write, a record the caller can't edit", async () => {
  const { call, calls } = workspace();
  user = ADMIN;
  const tier = await call("dataModel.ts", "createField", { object: "lead", label: "Tier", type: "picklist", options: [{ label: "Gold" }, { label: "Silver" }] });
  await call("dataModel.ts", "updateFieldDef", { object: "lead", fieldId: tier.fieldId, required: true });
  const desc = await call("objects.ts", "describe", { object: "lead" });
  const gold = desc.fields.find((f: { apiName: string }) => f.apiName === tier.apiName).options[0].value;
  const mine = await call("objects.ts", "write", { object: "lead", values: { lastName: "Mine", [tier.apiName]: gold, leadSource: "web", ownerId: REP._id } });
  const theirs = await call("objects.ts", "write", { object: "lead", values: { lastName: "Theirs", [tier.apiName]: gold, status: "new" } });
  const snapshot = async () => [await call("objects.ts", "get", { streamId: mine.streamId }), await call("objects.ts", "get", { streamId: theirs.streamId })];
  const versionOf = async (streamId: string) => (await call("objects.ts", "get", { streamId })).version;

  user = REP;
  const start = await snapshot();
  // Into "No tier" on a required field; into another source, which the rep's role keeps read-only; another rep's lead.
  const refusals = [
    await move(calls, tier.apiName, { id: mine.streamId, version: await versionOf(mine.streamId) }, null),
    await move(calls, "leadSource", { id: mine.streamId, version: await versionOf(mine.streamId) }, "event"),
    await move(calls, "status", { id: theirs.streamId, version: start[1] === null ? 1 : start[1].version }, "working"),
  ];
  // Each for its own reason, not one shared failure.
  refusals.forEach((r, i) => {
    assert.match(r.problem ?? "", [/required/, /read-only/, /not found/][i]!);
    assert.deepEqual(r.saves, []);
  });
  assert.deepEqual(await snapshot(), start);
  user = ADMIN;
  assert.equal((await call("objects.ts", "get", { streamId: theirs.streamId })).values.status, "new");
});

test("columns follow the field's order with a No value column; empty, inactive and former values keep a column", () => {
  const status = { type: "picklist", label: "Status", options: [{ value: "new", label: "New", active: true }, { value: "old", label: "Old", active: false }, { value: "won", label: "Won", active: true }] };
  // "lost" was an option once: its records keep a column, which takes no cards.
  assert.deepEqual(boardColumns(status, [], ["won", null, "lost"]), [
    { key: "new", label: "New", accepts: true },
    { key: "old", label: "Old (inactive)", accepts: false },
    { key: "won", label: "Won", accepts: true },
    { key: "lost", label: "lost", accepts: false },
    { key: null, label: "No status", accepts: true },
  ]);
  const members = [{ _id: "users:ada", name: "Ada" }, { _id: "users:bo", name: "Bo", isActive: false }, { _id: "users:cy", name: "Cy" }];
  assert.deepEqual(boardColumns({ type: "user", label: "Owner" }, members, ["users:bo", "users:gone"]).map((c) => [c.key, c.label, c.accepts]), [
    ["users:ada", "Ada", true], ["users:cy", "Cy", true], ["users:bo", "Bo (inactive)", false], ["users:gone", "Former member", false], [null, "No owner", true],
  ]);
  assert.deepEqual(boardColumns({ type: "checkbox", label: "Do not call" }, []).map((c) => c.label), ["Yes", "No", "Not set"]);
});

test("a stale board card cannot overwrite a newer ledger edit", async () => {
  user = ADMIN;
  const { call, calls } = workspace();
  const created = await call("objects.ts", "write", { object: "lead", values: { lastName: "Stale", status: "new" } });
  const before = await call("objects.ts", "get", { streamId: created.streamId });
  assert.equal((await move(calls, "status", { id: created.streamId, version: before.version }, "working")).problem, null);
  const refused = await move(calls, "status", { id: created.streamId, version: before.version }, "new");
  assert.match(refused.problem ?? "", /changed/);
  assert.equal((await call("objects.ts", "get", { streamId: created.streamId })).values.status, "working");
});

test("a company card the one transaction refuses shows the refusal on the card, and the move is sent nowhere else", async () => {
  // W6: records.edit is gone; what objects.writeScoped refuses stays refused, named on the card.
  const writes: unknown[] = [];
  const calls: MoveCalls = {
    write: async (args) => { writes.push(args); throw Object.assign(new Error("refused"), { data: "Your role may not edit this company" }); },
  };
  const out = await moveRecord(calls, { object: "account", register: true, field: "status" }, { id: "acc_1", version: 0 }, "working", "move-1");
  assert.deepEqual(out, { saves: [], problem: "Your role may not edit this company" });
  assert.deepEqual(writes, [{ object: "account", id: "acc_1", values: { status: "working" }, idempotencyKey: "move-1", expectedVersion: 0 }]);
});

test("a company card listed with no stream moves in the one transaction, which starts its stream, and answers its save", async () => {
  // W5b: objects.writeScoped promotes a row nobody worked (W5a), so a card with no stream no longer goes to records.edit first.
  const writes: unknown[] = [];
  const calls: MoveCalls = {
    write: async (args) => { writes.push(args); return { status: "applied", id: "acc_1", streamId: "s1", version: 2, shard: 3, seq: 9 }; },
  };
  const out = await moveRecord(calls, { object: "account", register: true, field: "status" }, { id: "acc_1", version: 0, stream: null }, "working", "move-2");
  assert.deepEqual(out, { saves: [{ shard: 3, seq: 9 }], problem: null, version: 2 });
  assert.deepEqual(writes, [{ object: "account", id: "acc_1", values: { status: "working" }, idempotencyKey: "move-2", expectedVersion: 0 }]);
});

test("pipeline totals distinguish mixed, unpriced and zero deals and respect hidden price fields and stage", async () => {
  user = REP;
  const totals = async (hidden?: string) => {
    const fields = hidden ? [{ apiName: hidden, level: "hidden" }] : [];
    const db = memoryDb({
      users: [REP], organizations: [{ _id: ORG }],
      rolePermissions: [{ _id: "rolePermissions:rep", orgId: ORG, role: "rep", rules: [{ object: "deal", fields }] }],
      deals: [
        { stage: "a", amount: 12300, currency: "USD" }, { stage: "a", amount: 48765, currency: "CAD" },
        { stage: "b", amount: 0, currency: "CAD" }, { stage: "c", currency: "USD" }, { stage: "d", amount: 48765, currency: "CAD" },
      ].map((d, i) => ({ ...d, _id: `deals:${i}`, orgId: ORG })),
    });
    return plain(await M["pipelines.ts"]!.totals!.handler({ db } as never, {} as never));
  };
  const visible = await totals();
  const byStage = (stages: Array<{ stage: string; count: number; amount: number | null; currency: string | null }>) =>
    Object.fromEntries(stages.map((s) => [s.stage, [s.count, s.amount, s.currency]]));
  assert.deepEqual(byStage(visible.stages), { a: [2, null, null], b: [1, 0, "CAD"], c: [1, null, null], d: [1, 48765, "CAD"] });
  for (const field of ["amount", "currency"]) {
    const hidden = byStage((await totals(field)).stages);
    assert.deepEqual([hidden.b, hidden.d], [[1, null, null], [1, null, null]]);
  }
  assert.equal(await totals("stage"), null);
});

// A deal pipeline as BoardView runs it, through the functions it calls: a move begins from where the card is drawn,
// saves go out through nextSends, answers through applyAnswer, the headers are the live totals shifted by headerShift,
// and moves retire through stillPending. `live` is each card's live row: where the live totals count it.
const deal = (id: string, stage: string, version = 3): ListRow => ({ id, object: "deal", version, status: "active", title: id, createdAt: 0, updatedAt: 0, deletedAt: null, values: { stage, amount: 500 } }) as ListRow;
const col = (stage: string) => JSON.stringify(stage);
function pipeline(totals: Record<string, number>) {
  let moves: PendingMove[] = [];
  let n = 0;
  const live = new Map<string, LiveCard>();
  const counts: Counts = { live: (id) => live.get(id) };
  const reads = new Map<string, Read>();
  const sent: Array<{ id: string; version: number; to: string }> = [];
  return {
    live, totals, reads, sent,
    get moves() { return moves; },
    move(row: ListRow, drawnIn: string, to: string) { moves = beginMove(moves, ++n, row, col(drawnIn), col(to), "stage"); },
    send() {
      for (const s of nextSends(moves, (id) => live.get(id) !== undefined)) {
        if (s.skip) { moves = moves.filter((m) => m.n !== s.move.n); continue; }
        moves = markSent(moves, s.move.n, s.version);
        sent.push({ id: s.move.id, version: s.version, to: s.move.to });
      }
    },
    answer(id: string, out: SaveOutcome, at: number) {
      const m = moves.find((x) => x.id === id && x.sent !== null && x.answered === null)!;
      moves = applyAnswer(moves, m.n, out, at);
    },
    headers() {
      const shift = headerShift(moves, counts);
      return Object.fromEntries(Object.entries(totals).map(([stage, count]) => [stage, shifted({ count, sum: count * 500 }, shift.get(col(stage))).count]));
    },
    retire(now = 0) {
      moves = stillPending(moves, (c, m) => columnShows(totals[JSON.parse(c) as string], reads.get(c), m), (m) => countsShow(moves, m, counts), now);
    },
  };
}

test("a pending move shifts counts and waits for authoritative money, even when another move cancels its count", () => {
  const a = { count: 2, sum: 12300, currency: "USD" };
  const b = { count: 1, sum: 48765, currency: "CAD" };
  const board = pipeline({ a: 2, b: 1 });
  board.move({ ...deal("usd", "a"), values: { stage: "a", amount: 12300, currency: "USD" } }, "a", "b");
  const pending = headerShift(board.moves, { read: null });
  assert.deepEqual(shifted(b, pending.get(col("b"))), { count: 2, sum: null });
  assert.deepEqual(shifted({ count: 1, sum: null }, pending.get(col("b"))), { count: 2, sum: null });
  board.move({ ...deal("cad", "b"), values: { stage: "b", amount: 48765, currency: "CAD" } }, "b", "a");
  const both = headerShift(board.moves, { live: (id) => board.live.get(id) });
  assert.deepEqual(shifted(a, both.get(col("a"))), { count: 2, sum: null });
  assert.deepEqual(shifted(b, both.get(col("b"))), { count: 1, sum: null });
  board.live.set("usd", { column: col("b"), version: 4 });
  board.live.set("cad", { column: col("a"), version: 4 });
  const fresh = headerShift(board.moves, { live: (id) => board.live.get(id) });
  const settled = { count: 1, sum: 12300, currency: "USD" };
  assert.deepEqual(shifted(settled, fresh.get(col("b"))), settled);
});

test("a save that answers unchanged, the board's row having been stale, leaves the headers as the totals have them and retires", () => {
  // The ledger already has the deal in B; A's list still draws it, with its live overlay saying B.
  const b = pipeline({ a: 1, b: 1 });
  b.move(deal("d", "b", 4), "a", "b");
  assert.deepEqual(b.moves[0]!.from, col("a"));
  assert.deepEqual(b.headers(), { a: 1, b: 1 });
  b.live.set("d", { column: col("b"), version: 4 });
  assert.deepEqual(b.headers(), { a: 1, b: 1 });
  b.send();
  b.answer("d", { problem: null, saves: [], version: 4 }, 10);
  for (const c of ["a", "b"]) b.reads.set(col(c), { at: 11, through: {} });
  b.retire();
  assert.deepEqual(b.moves, []);
  assert.deepEqual(b.headers(), { a: 1, b: 1 });
});

test("a deal the caller can no longer read shifts no header and its move retires", () => {
  const b = pipeline({ a: 1, b: 0 });
  b.live.set("d", null);
  b.move(deal("d", "a"), "a", "b");
  assert.deepEqual(b.headers(), { a: 1, b: 0 });
  b.send();
  b.answer("d", { problem: null, saves: [{ shard: 0, seq: 5 }], version: 4 }, 10);
  b.reads.set(col("a"), { at: 11, through: { "0": 5 } });
  b.retire();
  assert.deepEqual(b.moves, []);
});

test("a teammate's edit of another field while the save is in flight keeps the headers shifted until the stage arrives", () => {
  const b = pipeline({ a: 1, b: 0 });
  b.live.set("d", { column: col("a"), version: 3 });
  b.move(deal("d", "a"), "a", "b");
  b.send();
  // A teammate's edit of another field bumps the live row's version, but its stage is still A, where the totals count it.
  assert.deepEqual(b.headers(), { a: 0, b: 1 });
  // The save commits: the totals and the live row move together.
  Object.assign(b.totals, { a: 0, b: 1 });
  b.live.set("d", { column: col("b"), version: 4 });
  assert.deepEqual(b.headers(), { a: 0, b: 1 });
});

test("a live board sends no save before the card's live row has loaded, so the totals can't count a save it can't see", () => {
  const b = pipeline({ a: 1, b: 0 });
  b.move(deal("d", "a"), "a", "b");
  b.send();
  assert.deepEqual(b.sent, []);
  // Until then nothing has been sent, so the totals count the deal where its move started.
  assert.deepEqual(b.headers(), { a: 0, b: 1 });
  b.live.set("d", { column: col("a"), version: 3 });
  b.send();
  assert.deepEqual(b.sent, [{ id: "d", version: 3, to: col("b") }]);
});

test("A to B to A to C: each move starts where the one before put the card, which is drawn with its newest stage, and the headers follow its live row", () => {
  const b = pipeline({ a: 1, b: 0, c: 0 });
  b.live.set("d", { column: col("a"), version: 3 });
  b.move(deal("d", "a"), "a", "b");
  b.send();
  // Drawn in B, moved back to A before the first save answers.
  b.move(b.moves[0]!.row, "b", "a");
  assert.deepEqual(b.moves.map((m) => [m.from, m.to]), [[col("a"), col("b")], [col("b"), col("a")]]);
  // The first save commits and answers: A's live overlay now has the deal at version 4 in B, but its newest move is to A.
  Object.assign(b.totals, { a: 0, b: 1 });
  b.live.set("d", { column: col("b"), version: 4 });
  b.answer("d", { problem: null, saves: [{ shard: 0, seq: 5 }], version: 4 }, 10);
  const inA = cardsIn(col("a"), [deal("d", "b", 4)], b.moves);
  assert.deepEqual(inA.map((r) => r.values.stage), ["a"]);
  assert.deepEqual(b.headers(), { a: 1, b: 0, c: 0 });
  b.send();
  assert.deepEqual(b.sent.at(-1), { id: "d", version: 4, to: col("a") });
  // Then to C, from A where the card now is.
  b.move(inA[0]!, "a", "c");
  assert.deepEqual(b.moves.at(-1)!.from, col("a"));
  assert.deepEqual(b.headers(), { a: 0, b: 0, c: 1 });
});

test("a refused or failed save hands its start to the card's next move, which sends nothing when that leaves it home", () => {
  const b = pipeline({ a: 1, b: 0, c: 0 });
  b.live.set("d", { column: col("a"), version: 3 });
  b.move(deal("d", "a"), "a", "b");
  b.send();
  b.move(b.moves[0]!.row, "b", "c");
  b.answer("d", { problem: "Someone else changed this record", saves: [] }, 10);
  assert.deepEqual(b.moves.map((m) => [m.from, m.to]), [[col("a"), col("c")]]);
  assert.deepEqual(b.headers(), { a: 0, b: 0, c: 1 });
  b.send();
  assert.deepEqual(b.sent.at(-1), { id: "d", version: 3, to: col("c") });

  const back = pipeline({ a: 1, b: 0 });
  back.live.set("d", { column: col("a"), version: 3 });
  back.move(deal("d", "a"), "a", "b");
  back.send();
  back.move(back.moves[0]!.row, "b", "a");
  back.answer("d", { problem: "Network down", saves: [] }, 10);
  back.send();
  assert.deepEqual(back.moves, []);
  assert.equal(back.sent.length, 1);
  assert.deepEqual(back.headers(), { a: 1, b: 0 });
});

test("someone else's stage change after my save answered retires my move: the totals and the live row already agree", () => {
  const b = pipeline({ a: 1, b: 0, c: 0 });
  b.live.set("d", { column: col("a"), version: 3 });
  b.move(deal("d", "a"), "a", "b");
  b.send();
  b.answer("d", { problem: null, saves: [{ shard: 0, seq: 5 }], version: 4 }, 10);
  // Before any read passes the save, a teammate moves the deal on to C.
  Object.assign(b.totals, { a: 0, b: 0, c: 1 });
  b.live.set("d", { column: col("c"), version: 5 });
  assert.deepEqual(b.headers(), { a: 0, b: 0, c: 1 });
  const drawn = overtaken(b.moves, { live: (id) => b.live.get(id) }, "stage");
  assert.deepEqual(["a", "b", "c"].map((c) => cardsIn(col(c), [], drawn).map((r) => r.id)), [[], [], ["d"]]);
  b.retire();
  assert.deepEqual(b.moves, []);
});

test("a card someone else moved on is moved again from where the board draws it, at its live version", () => {
  const b = pipeline({ a: 1, b: 0, c: 0 });
  b.live.set("d", { column: col("a"), version: 3 });
  b.move(deal("d", "a"), "a", "b");
  b.send();
  b.answer("d", { problem: null, saves: [{ shard: 0, seq: 5 }], version: 4 }, 10);
  Object.assign(b.totals, { a: 0, b: 0, c: 1 });
  b.live.set("d", { column: col("c"), version: 5 });
  const counts: Counts = { live: (id) => b.live.get(id) };
  const drawn = overtaken(b.moves, counts, "stage");
  const card = cardsIn(col("c"), [], drawn)[0]!;
  assert.equal(card.version, 5);
  // Back to B, where my own earlier move had put it: a real move, from C, expecting the live version.
  assert.equal(moveFrom(drawn, "d", col("c")), col("c"));
  const next = beginMove(b.moves, 2, card, col("c"), col("b"), "stage", drawn);
  assert.equal(next.length, b.moves.length + 1);
  const mine = next.at(-1)!;
  assert.deepEqual([mine.from, mine.to, mine.row.version], [col("c"), col("b"), 5]);
  assert.deepEqual(nextSends(next, () => true).map((s) => [s.move.n, s.version]), [[2, 5]]);
  // Judged from my stale move instead, the same click went nowhere and nothing was sent.
  assert.equal(beginMove(b.moves, 2, card, col("c"), col("b"), "stage").length, b.moves.length);
});

test("someone else's stage change while my save is in flight keeps my move and its shift", () => {
  const b = pipeline({ a: 1, b: 0, c: 0 });
  b.live.set("d", { column: col("a"), version: 3 });
  b.move(deal("d", "a"), "a", "b");
  b.send();
  Object.assign(b.totals, { a: 0, b: 0, c: 1 });
  b.live.set("d", { column: col("c"), version: 4 });
  assert.deepEqual(b.headers(), { a: 0, b: 1, c: 0 });
  b.retire(60_000);
  assert.equal(b.moves.length, 1);
});

test("an answered move retires at the time bound with no read showing it; one still in flight never does", () => {
  const b = pipeline({ a: 1, b: 0 });
  b.live.set("d", { column: col("a"), version: 3 });
  b.move(deal("d", "a"), "a", "b");
  b.send();
  b.retire(1_000_000);
  assert.equal(b.moves.length, 1);
  b.answer("d", { problem: null, saves: [{ shard: 0, seq: 5 }], version: 4 }, 10);
  b.retire(10 + RETIRE_AFTER_MS - 1);
  assert.equal(b.moves.length, 1);
  assert.equal(nextRetirement(b.moves), 10 + RETIRE_AFTER_MS);
  b.retire(10 + RETIRE_AFTER_MS);
  assert.deepEqual(b.moves, []);
});

test("an archived deal's live row shifts no header: the pipeline totals don't count it", () => {
  const b = pipeline({ a: 1, b: 0 });
  b.live.set("d", liveCardOf({ version: 3, values: { stage: "a", amount: 500 }, lifecycle: { status: "deleted" } }, "stage"));
  b.move(deal("d", "a"), "a", "b");
  assert.deepEqual(b.headers(), { a: 1, b: 0 });
  assert.deepEqual(liveCardOf({ version: 3, values: { stage: "a", amount: 500 }, lifecycle: { status: "active" } }, "stage"), { column: col("a"), version: 3 });
});

test("a board that leaves the screen sends every unsent move, in order, after the save in flight, reporting a refusal", async () => {
  const b = pipeline({ a: 1, b: 0, c: 0, e: 0 });
  b.live.set("d", { column: col("a"), version: 3 });
  b.move(deal("d", "a"), "a", "b");
  b.send();
  b.move(b.moves.at(-1)!.row, "b", "c");
  b.move(b.moves.at(-1)!.row, "c", "e");
  const sent: Array<[string, number]> = [];
  const replies: SaveOutcome[] = [{ problem: "Invalid value", saves: [] }, { problem: null, saves: [], version: 5 }];
  const outcomes = await sendUnsent(b.moves, Promise.resolve({ problem: null, saves: [], version: 4 }), async (m, version) => {
    sent.push([`${m.from}>${m.to}`, version]);
    return replies.shift()!;
  });
  // B to C is refused at version 4; C to E then starts from B and expects the same version.
  assert.deepEqual(sent, [[`${col("b")}>${col("c")}`, 4], [`${col("b")}>${col("e")}`, 4]]);
  assert.deepEqual(outcomes.map((o) => o.problem), ["Invalid value", null]);
});

test("a column reads past the saves of the moves it shows, and a retired move asks for no read", () => {
  const moves = beginMove([], 1, deal("d", "a"), col("a"), col("c"), "stage");
  const answered = applyAnswer(markSent(moves, 1, 3), 1, { problem: null, saves: [{ shard: 0, seq: 5 }], version: 4 }, 10);
  assert.deepEqual(owedSaves(answered, [], col("c")), [{ shard: 0, seq: 5 }]);
  const seen = owedBeyond([], owedSaves(answered, [], col("c")));
  assert.equal(owedBeyond(seen, owedSaves([], [])), seen);
});
