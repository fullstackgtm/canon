import assert from "node:assert/strict";
import test from "node:test";
import {
  addPending, afterRead, needsReread, nextExpiry, PENDING_EDIT_MS, PENDING_MAX_MS, savedEventReaches, stillPending, takeSaved, withPending, withPendingFlat,
  type PendingEdit, type SavedEdit,
} from "../src/components/records/pending-edits.ts";
import { overlaidParty, type HotRow } from "../src/components/records/hot-overlay.ts";
import { editParty, type PartyEditCalls } from "../src/components/records/party-edit.ts";
import { emailLookupLabel, lookedUp, previewReveal } from "../src/lib/bulkReveal.ts";

const row = (version: number, values: Record<string, unknown>) => ({ id: "con_1", version, values });
const edit = (values: Record<string, unknown>, version: number, at = 0): PendingEdit => ({ id: "con_1", values, version, at, due: at + PENDING_EDIT_MS });

test("a confirmed edit shows over the row as read, at the version it saved, until a row reaches that version, shows its value, or passes it", () => {
  const pending = [edit({ title: "CTO" }, 4)];
  const shown = withPending(row(3, { title: "VP", email: "a@x.test" }), "con_1", pending);
  assert.deepEqual([shown.version, shown.values], [4, { title: "CTO", email: "a@x.test" }]);
  assert.deepEqual(stillPending(pending, () => row(3, { title: "VP" })), pending);
  assert.deepEqual(stillPending(pending, () => row(3, { title: "CTO" })), []);
  // A row at the saved version stands, a value the server normalized included.
  assert.deepEqual(stillPending(pending, () => row(4, { title: "Cto" })), []);
  assert.equal(withPending(row(4, { title: "Cto" }), "con_1", pending).values.title, "Cto");
  assert.deepEqual(stillPending(pending, () => row(5, { title: "COO" })), []);
  assert.deepEqual(stillPending(pending, () => undefined), pending);
});

test("an edit the register alone took (version 0) waits for its value, not for a version", () => {
  const miss = [edit({ emailStatus: "not_found" }, 0)];
  assert.deepEqual(stillPending(miss, () => row(0, {})), miss);
  assert.deepEqual(stillPending(miss, () => row(0, { emailStatus: "not_found" })), []);
  // A worked row's own version is past 0: someone's write since, so it stands.
  assert.deepEqual(stillPending(miss, () => row(3, {})), []);
});

test("a save that moved no version waits for its value: a row at that version does not show it", () => {
  // Worked con_1 at version 7 with no email on its stream; the register row gained one, and a lookup answers it at version 7.
  const held = addPending([], { id: "con_1", values: { email: "ada@atlas.example" }, version: 7, at: 0, from: 7 });
  assert.equal(held[0]!.byValue, true);
  assert.deepEqual(stillPending(held, () => row(7, {})), held);
  assert.equal(withPendingFlat({ id: "con_1", ledgerVersion: 7 } as { id: string; ledgerVersion: number; email?: string }, held).email, "ada@atlas.example");
  // A read that trails keeps it and reads again; the read that has the value retires it, and so does a newer write.
  assert.equal(afterRead(held, () => row(7, {}), PENDING_EDIT_MS).length, 1);
  assert.deepEqual(afterRead(held, () => row(7, { email: "ada@atlas.example" }), PENDING_EDIT_MS), []);
  assert.deepEqual(stillPending(held, () => row(8, {})), []);
  assert.deepEqual(afterRead(held, () => undefined, PENDING_MAX_MS), []);
  // The register alone took a worked person's status: records.edit answers the version the row was already at.
  const status = addPending([], { id: "con_1", values: { status: "working" }, version: 5, at: 0, from: 5 });
  assert.equal(withPending(row(5, { status: "new" }), "con_1", status).values.status, "working");
  assert.deepEqual(afterRead(status, () => undefined, PENDING_EDIT_MS).map((e) => e.values), [{ status: "working" }]);
  // A quick view's hand-off confirmed at the version it started from is held the same way on the list.
  const started: SavedEdit = { object: "contact", id: "con_1", values: { status: "working" }, version: 5, inFlight: true };
  const confirmed = takeSaved(takeSaved([], [started], "contact", 0), [{ ...started, inFlight: undefined }], "contact", 1);
  assert.deepEqual(confirmed.map((e) => [e.inFlight ?? false, e.byValue ?? false]), [[false, true]]);
  assert.deepEqual(stillPending(confirmed, () => row(5, { status: "new" })), confirmed);
  // A save that moved the version is still shown by a row at it, a normalized value included.
  const moved = addPending([], { id: "con_1", values: { title: "CTO" }, version: 6, at: 0, from: 5 });
  assert.equal(moved[0]!.byValue, undefined);
  assert.deepEqual(stillPending(moved, () => row(6, { title: "Cto" })), []);
});

test("an edit in flight is shown whatever the reads say, until the save answers or the hard bound", () => {
  // Worked con_1 at version 5, title VP; a save that takes longer than PENDING_EDIT_MS.
  const started: SavedEdit = { object: "contact", id: "con_1", values: { title: "CTO" }, version: 5, inFlight: true };
  const inFlight = takeSaved([], [started], "contact", 0);
  assert.equal(nextExpiry(inFlight), PENDING_MAX_MS);
  assert.deepEqual(stillPending(inFlight, () => row(5, { title: "VP" })), inFlight);
  assert.deepEqual(stillPending(inFlight, () => row(6, { title: "COO" })), inFlight);
  assert.deepEqual(afterRead(inFlight, () => row(5, { title: "VP" }), PENDING_EDIT_MS), inFlight);
  assert.equal(withPending(row(5, { title: "VP" }), "con_1", inFlight).values.title, "CTO");
  // The save answers at version 6: confirmed, the in-flight one replaced.
  const confirmed = takeSaved(inFlight, [{ ...started, version: 6, inFlight: undefined }], "contact", 7_000);
  assert.deepEqual(confirmed.map((e) => [e.version, e.inFlight ?? false, e.values]), [[6, false, { title: "CTO" }]]);
  assert.deepEqual(stillPending(confirmed, () => row(6, { title: "CTO" })), []);
  // A failed save withdraws it; another edit of the record stays.
  const other = takeSaved(inFlight, [{ object: "contact", id: "con_1", values: { phone: "1" }, version: 7 }], "contact", 1);
  const withdrawn = takeSaved(other, [{ ...started, withdrawn: true }], "contact", 2);
  assert.deepEqual(withdrawn.map((e) => e.values), [{ phone: "1" }]);
  assert.equal(withPendingFlat({ id: "con_1", title: "VP", ledgerVersion: 5 }, takeSaved(inFlight, [{ ...started, withdrawn: true }], "contact", 2)).title, "VP");
  // The hard bound retires it even in flight.
  assert.deepEqual(afterRead(inFlight, () => undefined, PENDING_MAX_MS), []);
});

test("a re-read that trails or fails keeps a confirmed edit, reads again on a backoff that never passes the hard bound, and the bound retires it", () => {
  const pending = [edit({ title: "CTO" }, 4, 1_000)];
  assert.equal(nextExpiry(pending), 1_000 + PENDING_EDIT_MS);
  assert.deepEqual(afterRead(pending, () => undefined, 1_000 + PENDING_EDIT_MS - 1), pending);
  let edits = pending;
  let now = 1_000 + PENDING_EDIT_MS;
  const reads: number[] = [];
  while (edits.length) {
    reads.push(now - 1_000);
    edits = afterRead(edits, () => row(3, { title: "VP" }), now);
    if (edits.length) {
      assert.ok(edits[0]!.due <= 1_000 + PENDING_MAX_MS, `due ${edits[0]!.due}`);
      assert.equal(withPending(row(3, { title: "VP" }), "con_1", edits).values.title, "CTO");
      now = edits[0]!.due;
    }
  }
  assert.equal(reads.at(-1), PENDING_MAX_MS);
  assert.ok(reads.every((t, i) => i === 0 || t > reads[i - 1]!), JSON.stringify(reads));
  // A failed read keeps it too; a read at the saved version retires it.
  assert.equal(afterRead(pending, () => undefined, 1_000 + PENDING_EDIT_MS).length, 1);
  assert.deepEqual(afterRead(pending, () => row(4, { title: "Cto" }), 1_000 + PENDING_EDIT_MS), []);
});

test("two saves that answer out of order: the newer version's value is the one shown", () => {
  const newer = addPending([], { id: "con_1", values: { status: "working" }, version: 6, at: 20 });
  const both = addPending(newer, { id: "con_1", values: { status: "new", ownerId: "u1" }, version: 5, at: 30 });
  assert.deepEqual(both.map((e) => [e.version, e.values]), [[6, { status: "working" }], [5, { ownerId: "u1" }]]);
  assert.equal(withPending(row(4, {}), "con_1", both).values.status, "working");
  const first = addPending([], { id: "con_1", values: { title: "CTO", phone: "1" }, version: 4, at: 0 });
  const second = addPending(first, { id: "con_1", values: { title: "COO" }, version: 5, at: 10 });
  assert.deepEqual(second.map((e) => e.values), [{ phone: "1" }, { title: "COO" }]);
});

test("a saved name is the page's title at once", () => {
  const shown = withPending({ ...row(3, { fullName: "Ada" }), title: "Ada" }, "con_1", [edit({ fullName: "Ada Lovelace" }, 4)], "fullName");
  assert.equal(shown.title, "Ada Lovelace");
  assert.equal(withPending({ ...row(3, {}), title: "Ada" }, "con_1", [edit({ title: "CTO" }, 4)], "fullName").title, "Ada");
});

test("a hand-off in flight or withdrawn reaches only a listener that takes provisional edits of its object; a confirmed save reaches every listener", () => {
  const edits: SavedEdit[] = [{ object: "contact", id: "con_1", values: { title: "CTO" }, version: 5, inFlight: true }];
  const provisional = { objects: ["contact"], edits, provisional: true };
  assert.equal(savedEventReaches(provisional, {}), false, "a list that reloads on every save");
  assert.equal(savedEventReaches(provisional, { object: "contact" }), false);
  assert.equal(savedEventReaches(provisional, { provisionalFor: "account" }), false);
  assert.equal(savedEventReaches(provisional, { provisionalFor: "contact" }), true);
  assert.equal(savedEventReaches({ ...provisional, edits: [{ ...edits[0]!, withdrawn: true }] }, { provisionalFor: "contact" }), true);
  // An account's quick-view hand-off does not reach the people list.
  assert.equal(savedEventReaches({ objects: ["account"], edits: [{ ...edits[0]!, object: "account" }], provisional: true }, { provisionalFor: "contact" }), false);
  const confirmed = { objects: ["contact"], edits: [{ ...edits[0]!, inFlight: undefined }] };
  assert.equal(savedEventReaches(confirmed, {}), true);
  assert.equal(savedEventReaches(confirmed, { object: "contact" }), true);
  assert.equal(savedEventReaches(confirmed, { object: "account" }), false);
  assert.equal(savedEventReaches({}, { object: "account" }), true, "an older caller that names nothing");
});

test("a list reads its rows again after a confirmed edit only when the edit's values cannot show what the server now lists", () => {
  assert.equal(needsReread([{ values: { title: "CTO" } }], { searching: false }), false);
  assert.equal(needsReread([{ values: { title: "CTO" } }], { searching: true }), true);
  assert.equal(needsReread([{ values: { phone: "1" } }], { searching: true }), false);
  assert.equal(needsReread([{ values: { accountId: "acc_2" } }], { searching: false }), true);
  assert.equal(needsReread([{ values: { ownerId: "users:ben" } }], { searching: false }), true);
});

test("an edit a quick view hands the list shows on the list's row from the next paint, before any read has it", () => {
  const listed = { id: "con_1", fullName: "Ada", title: "Finance Director", stream: "s1", ledgerVersion: 5 };
  const pending = takeSaved([], [{ object: "contact", id: "con_1", values: { title: "Controller" }, version: 5, inFlight: true }], "contact", 0);
  assert.equal(withPendingFlat(overlaidParty(listed, undefined), pending).title, "Controller");
  const hot: HotRow = { streamId: "s1", version: 6, title: "", values: { title: "Controller" }, updatedAt: 1, lifecycle: { status: "active" } };
  assert.equal(withPendingFlat(overlaidParty(listed, hot), pending).title, "Controller");
});

test("a people list row takes a newer live row, then a lookup that has not reached either", () => {
  const listed = { id: "con_1", fullName: "Ada", title: "VP", stream: "s1", ledgerVersion: 3 };
  const hot: HotRow = { streamId: "s1", version: 4, title: "", values: { title: "CTO", email: null }, updatedAt: 1, lifecycle: { status: "active" } };
  const live = overlaidParty(listed, hot);
  assert.deepEqual([live.title, live.ledgerVersion], ["CTO", 4]);
  const shown = withPendingFlat(live, [edit({ email: "ada@x.test" }, 5)]);
  assert.deepEqual([shown.title, (shown as { email?: string }).email, shown.ledgerVersion], ["CTO", "ada@x.test", 5]);
  assert.equal(withPendingFlat(live, []), live);
});

test("one rule says a person was already looked up, for the list and a bulk run alike: a paid miss is, not_checked is not", () => {
  for (const emailStatus of ["not_found", "invalid", "catch_all"]) assert.equal(lookedUp({ email: null, emailStatus }), true, emailStatus);
  assert.equal(lookedUp({ email: null, emailStatus: "not_checked" }), false);
  assert.equal(lookedUp({ email: null, emailStatus: null }), false);
  assert.equal(lookedUp({ email: "a@x.test", emailStatus: "valid" }), false);
  assert.deepEqual(["not_found", "invalid", "catch_all"].map(emailLookupLabel), ["not found", "not found", "catch-all, not found"]);
  const preview = previewReveal([{ id: "a", accountId: "x", emailStatus: "invalid" }, { id: "b", accountId: "x" }, { id: "c", accountId: "x", emailStatus: "not_checked" }], 5);
  assert.deepEqual([preview.recentlyLookedUp, preview.lookups.map((c) => c.id)], [1, ["b", "c"]]);
});

test("the dashboard writes a person in one transaction first, and through records.edit when the write says it must", async () => {
  const calls: string[] = [];
  const worked: PartyEditCalls = {
    write: async (args) => { calls.push(`write:${args.object}:${args.id}`); return { status: "applied", version: 7, shard: 1, seq: 9 }; },
    edit: async () => { calls.push("edit"); return { version: 0 }; },
  };
  const out = await editParty(worked, { object: "contact", id: "con_1", values: { title: "CTO" }, idempotencyKey: "k" });
  assert.deepEqual([calls, out], [["write:contact:con_1"], { status: "applied", version: 7, saves: [{ shard: 1, seq: 9 }], settled: false }]);
  calls.length = 0;
  const unworked: PartyEditCalls = {
    write: async () => { calls.push("write"); throw Object.assign(new Error("promotion"), { data: { code: "promotion_required", id: "con_1" } }); },
    edit: async (args) => { calls.push(`edit:${args.object}:${args.id}:${JSON.stringify(args.patch)}`); return { version: 1 }; },
  };
  const settled = await editParty(unworked, { object: "contact", id: "s1", values: { status: "working" }, idempotencyKey: "k" });
  assert.deepEqual([calls, settled], [["write", "edit:contact:con_1:{\"status\":\"working\"}"], { status: "applied", version: 1, saves: [], settled: true }]);
});
