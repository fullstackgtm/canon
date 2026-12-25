import assert from "node:assert/strict";
import { test } from "node:test";
import { recordViewer } from "./helpers/record-viewer.ts";
import { drawn, landed, lineOf, saveEdit } from "../src/components/records/record-edits.ts";
import { PENDING_MAX_MS, type ShownRow } from "../src/components/records/pending-edits.ts";

/** One record on a server that refuses a stale version, each write answering only when the test lets it. */
function record(version = 1) {
  const server = { version, values: { city: "Paris", phone: "1" } as Record<string, unknown> };
  const sent: Array<{ expectedVersion?: number; values: Record<string, unknown> }> = [];
  const waiting: Array<() => void> = [];
  const { session } = recordViewer<{ expectedVersion?: number; values: Record<string, unknown> }>(async (_ref, args) => {
    sent.push(args);
    await new Promise<void>((resolve) => waiting.push(resolve));
    if (args.values.city === "lost") throw new Error("Connection lost");
    if (args.expectedVersion !== undefined && args.expectedVersion !== server.version) return { status: "conflict", version: server.version };
    // A first write of a row nobody worked also starts its stream.
    server.version += server.version ? 1 : 3;
    Object.assign(server.values, args.values);
    return { status: "applied", version: server.version };
  });
  let keys = 0;
  // The page's reads trail its saves: it still shows the record as loaded.
  const loaded: ShownRow = { version, values: { ...server.values } };
  const line = lineOf(session, "account", "a");
  const shown = (row = loaded) => drawn(line, row, "a", line.edits);
  const edit = (values: Record<string, unknown>, startedAt = shown().version) =>
    saveEdit<{ status: string; version: number }>(session, line, { id: "a", key: `k${keys++}`, values, shownAt: shown().version, startedAt },
      (client, expectedVersion) => client.action("objects:writeScoped" as never, { values, expectedVersion } as never) as never);
  /** A header's picker, which stands over a change it did not see. */
  const pick = (values: Record<string, unknown>) =>
    saveEdit<{ status: string; version: number }>(session, line, { id: "a", key: `k${keys++}`, values, shownAt: shown().version },
      (client, expectedVersion) => client.action("objects:writeScoped" as never, { values, expectedVersion } as never) as never);
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
  const answer = async () => { await settle(); waiting.shift()!(); await settle(); };
  return { server, sent, shown, edit, pick, answer, settle };
}

test("two quick edits to one field end with the second, sent in order at the version the first saved", async () => {
  const { server, sent, shown, edit, answer, settle } = record();
  const first = edit({ city: "Rome" });
  assert.equal(shown().values.city, "Rome", "shown before anything answers");
  const second = edit({ city: "Oslo" });
  await settle();
  assert.equal(sent.length, 1, "the second waits for the first");
  await answer();
  assert.ok(landed((await first)!));
  assert.equal(shown().values.city, "Oslo", "the first's answer never covers the second");
  await answer();
  assert.ok(landed((await second)!));
  assert.deepEqual(sent.map((s) => s.expectedVersion), [1, 2]);
  assert.deepEqual([server.values.city, server.version, shown().values.city], ["Oslo", 3, "Oslo"]);
});

test("a refused or failed edit puts the old value back and leaves the person's other edits, and somebody else's change is still a conflict", async () => {
  const { server, sent, shown, edit, answer } = record();
  const failed = edit({ city: "lost" });
  const kept = edit({ phone: "2" });
  await answer();
  assert.equal((await failed)!.status, "failed");
  assert.deepEqual(shown().values, { city: "Paris", phone: "2" });
  await answer();
  assert.ok(landed((await kept)!));

  // Another person saves between two edits this one began from the version they both saw.
  const mine = edit({ phone: "3" }), stale = edit({ city: "Rome" });
  await answer();
  assert.ok(landed((await mine)!));
  server.version++;
  server.values.city = "Theirs";
  await answer();
  assert.equal((await stale)!.status, "conflict");
  assert.equal(sent.at(-1)!.expectedVersion, 3, "sent at this person's own last save, not at the newer version");
  assert.deepEqual([shown().values.city, server.values.city], ["Paris", "Theirs"]);
});

test("an edit after the person's own header pick is no conflict, and one after a pick that stepped over somebody's change is", async () => {
  const own = record(0);
  const status = own.pick({ status: "open" }), city = own.edit({ city: "Rome" }, 0);
  await own.answer();
  assert.ok(landed((await status)!));
  await own.answer();
  assert.ok(landed((await city)!));
  assert.deepEqual(own.sent.map((s) => s.expectedVersion), [0, 3]);

  const other = record();
  other.server.version = 2;
  other.server.values.city = "Theirs";
  const over = other.pick({ status: "open" });
  await other.answer();
  await other.answer();
  assert.ok(landed((await over)!), "the pick stands");
  assert.equal(other.shown().version, 1, "the page has not read the change the pick stepped over");
  const stale = other.edit({ city: "Rome" });
  await other.answer();
  assert.equal((await stale)!.status, "conflict");
  assert.equal(other.server.values.city, "Theirs");
});

test("an edit made in one view never tells another it has read a teammate's change", async () => {
  const { server, sent, shown, edit, answer } = record(2);
  server.values.city = "Theirs";
  // A block on the page still shows the record as it was at version 1; the quick view over it has read version 2.
  const block = () => shown({ version: 1, values: { city: "Paris", phone: "1" } });
  const phone = edit({ phone: "2" });
  assert.deepEqual([block().version, block().values], [1, { city: "Paris", phone: "2" }]);
  const stale = edit({ city: "Rome" }, block().version);
  await answer();
  assert.ok(landed((await phone)!));
  assert.equal(block().version, 1);
  await answer();
  assert.equal((await stale)!.status, "conflict");
  assert.deepEqual([sent.map((s) => s.expectedVersion), server.values.city], [[2, 1], "Theirs"]);
});

test("a save with no answer ends after a minute, and its late answer never puts it over the next one", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { server, sent, shown, pick, answer, settle } = record();
  const older = pick({ status: "open" }), newer = pick({ status: "won" });
  await settle();
  t.mock.timers.tick(PENDING_MAX_MS);
  assert.equal((await older)!.status, "failed");
  await settle();
  assert.equal(shown().values.status, "won");
  // The newer pick answers first; the older one then reaches the server at a version that has moved.
  server.version = 2;
  await answer();
  await answer();
  await answer();
  assert.ok(landed((await newer)!));
  assert.deepEqual([sent.map((s) => [s.values.status, s.expectedVersion]), server.values.status], [[["open", 1], ["won", 1], ["won", undefined]], "won"]);
});
