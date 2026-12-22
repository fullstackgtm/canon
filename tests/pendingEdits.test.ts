import assert from "node:assert/strict";
import test from "node:test";
import {
  addPending, addRereads, adoptStreams, afterRead, afterRelatedRead, afterReread, changesStillPending, confirmChange, needsReread, nextExpiry, PENDING_EDIT_MS, PENDING_MAX_MS,
  addedTo, releaseTagged, removedFrom, removedNow, restoredNow, REREAD_FIRST_MS, settleRereads, savedEventReaches, startChange, stillPending, streamOfRow, takeSaved, withChanges, withdrawChange, withPending, withPendingFlat,
  type PendingEdit, type RelatedChange, type SavedEdit,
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

test("the dashboard writes a person in one transaction, and a refusal of it is shown, never sent anywhere else", async () => {
  const calls: string[] = [];
  const worked: PartyEditCalls = {
    write: async (args) => { calls.push(`write:${args.object}:${args.id}`); return { status: "applied", version: 7, shard: 1, seq: 9, streamId: "s1" }; },
  };
  const out = await editParty(worked, { object: "contact", id: "con_1", values: { title: "CTO" }, idempotencyKey: "k" });
  assert.deepEqual([calls, out], [["write:contact:con_1"], { status: "applied", version: 7, saves: [{ shard: 1, seq: 9 }], stream: "s1" }]);
  calls.length = 0;
  // W6: what the one transaction refuses (here a field nobody edits) answers as such; there is no second path to try.
  const refused: PartyEditCalls = {
    write: async () => { calls.push("write"); return { status: "invalid", errors: [{ field: "status", message: "A person's status is not edited; set leadStatus instead" }] }; },
  };
  const answer = await editParty(refused, { object: "contact", id: "con_1", values: { status: "working" }, idempotencyKey: "k" });
  assert.deepEqual([calls, answer], [["write"], { status: "invalid", errors: [{ field: "status", message: "A person's status is not edited; set leadStatus instead" }] }]);
  calls.length = 0;
  const thrown: PartyEditCalls = { write: async () => { calls.push("write"); throw new Error("Save this person with objects.writeScoped, which reads its register row first; nothing was written"); } };
  await assert.rejects(editParty(thrown, { object: "contact", id: "con_1", values: { title: "CTO" }, idempotencyKey: "k" }), /nothing was written/);
  assert.deepEqual(calls, ["write"]);
});

// W5b: links, parents and merges answer at commit, so a page shows them until its reads do.
type Co = { id: string; name: string; primary: boolean };
const co = (id: string, primary = false): Co => ({ id, name: id, primary });
const ids = (list: readonly Co[]) => list.map((c) => `${c.id}${c.primary ? "*" : ""}`);

test("a link, a new primary, an unlink and a parent show from the click, in flight whatever the reads say, until their action answers", () => {
  const read = [co("acc_a", true), co("acc_b")];
  let changes: RelatedChange<Co>[] = [];
  changes = startChange(changes, { key: "link", list: "companies", add: co("acc_c") }, 0);
  changes = startChange(changes, { key: "primary", list: "companies", primary: "acc_b" }, 1);
  // Two quick actions on one list compose, in the order they were made.
  assert.deepEqual(ids(withChanges(read, "companies", changes)), ["acc_b*", "acc_a", "acc_c"]);
  // A read never retires a change in flight, even one that already shows it; nor does time, short of the hard bound.
  const shown = [co("acc_b", true), co("acc_a"), co("acc_c")];
  assert.equal(changesStillPending(changes, () => shown).length, 2);
  assert.equal(afterRelatedRead(changes, () => shown, PENDING_EDIT_MS * 3).length, 2);
  assert.equal(afterRelatedRead(changes, () => shown, 1 + PENDING_MAX_MS).length, 0);
  // Removing the primary names the next one, as the server picks it: the oldest remaining.
  const unlink = startChange<Co>([], { key: "unlink", list: "companies", remove: "acc_a", primary: "acc_b" }, 0);
  assert.deepEqual(ids(withChanges(read, "companies", unlink)), ["acc_b*"]);
  // A parent is one company or none.
  const parent = startChange<Co>([], { key: "parent", list: "parent", replace: true, add: co("acc_p") }, 0);
  assert.deepEqual(ids(withChanges([co("acc_old")], "parent", parent)), ["acc_p"]);
  assert.deepEqual(ids(withChanges([co("acc_old")], "parent", startChange<Co>([], { key: "clear", list: "parent", replace: true }, 0))), []);
  // Another list is untouched.
  assert.deepEqual(ids(withChanges(read, "children", parent)), ["acc_a*", "acc_b"]);
});

test("a confirmed link change holds over a read that trails it, is read again on a backoff, and retires by value once a read shows it", () => {
  const before = [co("acc_a", true)];
  let changes = confirmChange(startChange<Co>([], { key: "k", list: "companies", add: co("acc_c") }, 0), "k", 100);
  assert.equal(changes[0]!.inFlight, undefined);
  assert.equal(changes[0]!.due, 100 + PENDING_EDIT_MS);
  // The read right after the action came before the record service had it, or the edges did not show it yet.
  assert.equal(changesStillPending(changes, () => before).length, 1);
  assert.deepEqual(ids(withChanges(before, "companies", changes)), ["acc_a*", "acc_c"]);
  changes = afterRelatedRead(changes, () => before, 100 + PENDING_EDIT_MS);
  assert.equal(changes.length, 1);
  assert.ok(changes[0]!.due > 100 + PENDING_EDIT_MS);
  // A failed read keeps it too.
  assert.equal(afterRelatedRead(changes, null, changes[0]!.due).length, 1);
  // A read with the company retires it; one with no version in it, by its values.
  assert.deepEqual(changesStillPending(changes, () => [co("acc_a", true), co("acc_c")]), []);
  // Laid over a read that already shows it, a change moves nothing the read placed.
  const read = [co("acc_c"), co("acc_a", true)];
  assert.deepEqual(withChanges(read, "companies", changes), read);
});

test("a failed or refused link change is withdrawn, and only it", () => {
  let changes = startChange<Co>([], { key: "a", list: "people", remove: "con_1" }, 0);
  changes = startChange(changes, { key: "b", list: "people", remove: "con_2" }, 1);
  changes = withdrawChange(changes, "a");
  assert.deepEqual(changes.map((c) => c.key), ["b"]);
  assert.deepEqual(ids(withChanges([co("con_1"), co("con_2")], "people", changes)), ["con_1"]);
});

test("a merge's losers leave a list at once and its total with them, until a read no longer lists them", () => {
  const rows = [co("acc_keep"), co("acc_dup"), co("acc_other")];
  const held = removedNow<Co>([], "rows", ["acc_dup"], 0);
  assert.equal(held[0]!.inFlight, undefined);
  assert.deepEqual(ids(withChanges(rows, "rows", held)), ["acc_keep", "acc_other"]);
  assert.equal(removedFrom(rows, "rows", held), 1);
  assert.equal(changesStillPending(held, () => rows).length, 1);
  const read = [co("acc_keep"), co("acc_other")];
  assert.deepEqual(changesStillPending(held, () => read), []);
  assert.equal(removedFrom(read, "rows", held), 0);
});

test("a merge's values held on the survivor's page retire by value or a newer write, and its undo releases them; an edit in flight stays", () => {
  // The survivor nobody worked: listed at version 0, its row trails the merge.
  const merged = addPending([], { id: "acc_keep", values: { industry: "Fintech", country: "US" }, version: 0, at: 0, from: 0, tag: "merge" });
  assert.equal(withPending({ version: 0, values: { industry: "Retail" } }, "acc_keep", merged).values.industry, "Fintech");
  assert.deepEqual(stillPending(merged, () => ({ version: 0, values: { industry: "Retail" } })), merged);
  assert.deepEqual(stillPending(merged, () => ({ version: 3, values: { industry: "Fintech" } })), []);
  // A worked survivor: held at its version by value, so the merge's own write (a newer version) retires it at once.
  const worked = addPending([], { id: "acc_keep", values: { industry: "Fintech" }, version: 4, at: 0, from: 4 });
  assert.equal(worked[0]!.byValue, true);
  assert.deepEqual(stillPending(worked, () => ({ version: 5, values: {} })), []);
  // Undone: what the merge held goes, though a later save took one of its fields; a save still in flight stays.
  const later = addPending(merged, { id: "acc_keep", values: { country: "FR" }, version: 1, at: 1 });
  const inFlight = addPending(later, { id: "acc_keep", values: { name: "Keep" }, version: 1, at: 2, inFlight: true });
  assert.deepEqual(inFlight.map((e) => [Object.keys(e.values), e.tag ?? null]), [[["industry"], "merge"], [["country"], null], [["name"], null]]);
  assert.deepEqual(releaseTagged(inFlight, "merge").map((e) => Object.keys(e.values)), [["country"], ["name"]]);
});

test("a searched list reads again until the register has the save at its version or no longer lists the row", () => {
  let rereads = addRereads([], [{ id: "con_1", version: 4 }, { id: "con_2", version: 0 }], 0);
  // A save the register alone took (version 0) needs no re-read.
  assert.deepEqual(rereads.map((r) => [r.id, r.due]), [["con_1", REREAD_FIRST_MS]]);
  assert.equal(nextExpiry(rereads), REREAD_FIRST_MS);
  // The register still lists the row at the old version: read again, later.
  rereads = afterReread(rereads, (id) => (id === "con_1" ? { version: 3 } : undefined), REREAD_FIRST_MS);
  assert.equal(rereads.length, 1);
  assert.ok(rereads[0]!.due >= 2 * REREAD_FIRST_MS);
  // A failed read retires nothing.
  assert.equal(afterReread(rereads, null, rereads[0]!.due).length, 1);
  // The row left the search, or reached the version: done.
  assert.deepEqual(afterReread(rereads, () => undefined, rereads[0]!.due), []);
  assert.deepEqual(afterReread(rereads, () => ({ version: 4 }), rereads[0]!.due), []);
  // Nothing outlives the hard bound.
  assert.deepEqual(afterReread(rereads, () => ({ version: 3 }), PENDING_MAX_MS), []);
});

test("a first edit of a row listed with no stream names the stream it started, which the list follows from the save's answer", () => {
  const saved: SavedEdit[] = [
    { object: "account", id: "acc_mkt", values: { industry: "Fintech" }, version: 0, inFlight: true },
    { object: "account", id: "acc_mkt", values: { industry: "Fintech" }, version: 2, stream: "s_mkt" },
    { object: "contact", id: "con_1", values: { title: "CFO" }, version: 2, stream: "s_con" },
  ];
  const adopted = adoptStreams(new Map(), saved, "account");
  assert.deepEqual([...adopted], [["acc_mkt", "s_mkt"]]);
  assert.equal(streamOfRow({ id: "acc_mkt", stream: null }, adopted), "s_mkt");
  // A row the register already links keeps its own.
  assert.equal(streamOfRow({ id: "acc_mkt", stream: "s_own" }, adopted), "s_own");
  // Nothing new: the same map, so a list does not re-render.
  assert.equal(adoptStreams(adopted, saved, "account"), adopted);
  // The confirmed save carries no stream into the pending edit: the edit retires on its own rules.
  assert.equal(takeSaved([], saved, "account", 0).length, 1);
});

// B2 (W5b review): a second action on a list, once confirmed, outranks what an older confirmed change said, so a read
// that shows the second never leaves the first laying the old state back over it.
const confirmed = (changes: RelatedChange<Co>[], change: Omit<RelatedChange<Co>, "at" | "due" | "inFlight">, at: number) =>
  confirmChange(startChange(changes, change, at), change.key, at);

test("a link then an unlink of the same company: once the unlink is confirmed, the link no longer brings it back", () => {
  let changes = confirmed([], { key: "link", list: "companies", add: co("acc_x") }, 0);
  // The link's own read failed: it is held. The unlink is made and confirmed; its read is the server's state.
  changes = confirmed(changes, { key: "unlink", list: "companies", remove: "acc_x" }, 10);
  const read = [co("acc_a", true)];
  assert.deepEqual(changesStillPending(changes, () => read), []);
  assert.deepEqual(ids(withChanges(read, "companies", changes)), ["acc_a*"]);
});

test("a new primary then another: the later one outranks the earlier, which never flips the badge back", () => {
  let changes = confirmed([], { key: "a", list: "companies", primary: "acc_a" }, 0);
  changes = confirmed(changes, { key: "b", list: "companies", primary: "acc_b" }, 10);
  assert.deepEqual(changes.map((c) => c.key), ["b"]);
  const read = [co("acc_b", true), co("acc_a")];
  assert.deepEqual(changesStillPending(changes, () => read), []);
  assert.deepEqual(ids(withChanges(read, "companies", changes)), ["acc_b*", "acc_a"]);
});

test("a parent set then cleared or replaced: the later answer stands alone", () => {
  for (const second of [{ key: "clear", list: "parent", replace: true as const }, { key: "p2", list: "parent", replace: true as const, add: co("acc_p2") }]) {
    let changes = confirmed([], { key: "p1", list: "parent", replace: true, add: co("acc_p1") }, 0);
    changes = confirmed(changes, second, 10);
    assert.deepEqual(changes.map((c) => c.key), [second.key]);
    const read = second.add ? [second.add] : [];
    assert.deepEqual(ids(withChanges(read, "parent", changes)), ids(read));
  }
});

test("a second action that is refused leaves the first one held, and one in flight outranks nothing until it answers", () => {
  let changes = confirmed([], { key: "link", list: "companies", add: co("acc_x") }, 0);
  changes = startChange(changes, { key: "unlink", list: "companies", remove: "acc_x" }, 10);
  assert.deepEqual(changes.map((c) => c.key), ["link", "unlink"]);
  changes = withdrawChange(changes, "unlink");
  assert.deepEqual(ids(withChanges([co("acc_a", true)], "companies", changes)), ["acc_a*", "acc_x"]);
  // An add after a remove of the same company outranks the remove; other lists are untouched.
  let other = confirmed([], { key: "rm", list: "companies", remove: "acc_x", primary: "acc_a" }, 0);
  other = confirmed(other, { key: "child", list: "children", remove: "acc_x" }, 5);
  other = confirmed(other, { key: "add", list: "companies", add: co("acc_x") }, 10);
  assert.deepEqual(other.map((c) => [c.key, c.remove ?? null, c.primary ?? null]), [["rm", null, "acc_a"], ["child", "acc_x", null], ["add", null, null]]);
});

test("a reload that already shows a save retires its re-read before it is due, and one that trails it keeps it", () => {
  const rereads = addRereads([], [{ id: "acc_1", version: 5 }, { id: "acc_2", version: 3 }], 0);
  const left = settleRereads(rereads, (id) => (id === "acc_1" ? { version: 5 } : { version: 2 }));
  assert.deepEqual(left.map((r) => r.id), ["acc_2"]);
  // A row the reload no longer lists left the filter: nothing to read again for it.
  assert.deepEqual(settleRereads(rereads, () => undefined), []);
  // A save that changes a count is not settled by a page that does not list its row, and a later save keeps that.
  const counted = addRereads(addRereads([], [{ id: "con_9", version: 2 }], 0, () => true), [{ id: "con_9", version: 3 }], 0);
  assert.equal(settleRereads(counted, () => undefined), counted);
  assert.equal(afterReread(counted, () => undefined, REREAD_FIRST_MS).length, 1);
  assert.deepEqual(settleRereads(counted, () => ({ version: 3 })), []);
  assert.deepEqual(afterReread(counted, () => undefined, PENDING_MAX_MS), []);
  // A reload that shows none of them leaves the same array, so the list does not render again for nothing.
  assert.equal(settleRereads(rereads, () => ({ version: 0 })), rereads);
});

test("an undone merge's loser is put back where it stood, counted, until a read lists it again; one a read still lists just stops being held off", () => {
  const rows = [co("acc_keep"), co("acc_next")];
  let changes = removedNow<Co>([], "rows", ["acc_dup", "acc_still"], 0);
  changes = restoredNow(changes, "rows", ["acc_dup", "acc_still"], [{ item: co("acc_dup"), after: "acc_keep" }], 10);
  assert.deepEqual(changes.map((c) => c.remove ?? c.add?.id), ["acc_dup"]);
  assert.deepEqual(ids(withChanges(rows, "rows", changes)), ["acc_keep", "acc_dup", "acc_next"]);
  assert.equal(addedTo(rows, "rows", changes), 1);
  assert.equal(removedFrom(rows, "rows", changes), 0);
  // A read that lists it retires the change, and nothing is counted twice.
  const read = [co("acc_keep"), co("acc_dup"), co("acc_next")];
  assert.deepEqual(changesStillPending(changes, () => read), []);
  assert.equal(addedTo(read, "rows", changes), 0);
});

test("a restored row whose neighbour the list as read no longer has (a sort moved it, a page dropped it) is not put in nor counted: the read places it", () => {
  const read = [co("acc_b"), co("acc_c")];
  const changes = restoredNow<Co>([], "rows", ["acc_x"], [{ item: co("acc_x"), after: "acc_gone" }], 0);
  assert.deepEqual(ids(withChanges(read, "rows", changes)), ["acc_b", "acc_c"]);
  assert.equal(addedTo(read, "rows", changes), 0);
  // Once at the top, it goes back at the top.
  const first = restoredNow<Co>([], "rows", ["acc_x"], [{ item: co("acc_x"), after: null }], 0);
  assert.deepEqual(ids(withChanges(read, "rows", first)), ["acc_x", "acc_b", "acc_c"]);
});

test("a confirmed change leaves older ones it does not contradict: two different adds, a primary after an unrelated add, a parent after a child", () => {
  let changes = confirmed([], { key: "x", list: "companies", add: co("acc_x") }, 0);
  changes = confirmed(changes, { key: "y", list: "companies", add: co("acc_y") }, 1);
  changes = confirmed(changes, { key: "p", list: "companies", primary: "acc_a" }, 2);
  assert.deepEqual(changes.map((c) => c.key), ["x", "y", "p"]);
  assert.deepEqual(ids(withChanges([co("acc_a")], "companies", changes)), ["acc_a*", "acc_x", "acc_y"]);
  let family = confirmed([], { key: "child", list: "children", add: co("acc_c") }, 0);
  family = confirmed(family, { key: "parent", list: "parent", replace: true, add: co("acc_p") }, 1);
  assert.deepEqual(family.map((c) => c.key), ["child", "parent"]);
});
