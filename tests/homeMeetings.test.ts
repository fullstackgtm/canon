import assert from "node:assert/strict";
import test from "node:test";
import { accessOf, type ObjectRule } from "../convex/lib/access.ts";
import { createFakeRecordClient, createMemoryRecordStore } from "../convex/lib/recordClient.ts";
import type { AccountRow, ContactRow } from "../convex/lib/recordContract.ts";
import { scopedRecordClient } from "../convex/lib/scopedRecordClient.ts";
import type { HomeMeetings, MeetingAbout } from "../convex/meetings.ts";
import { calendarFile, googleCalendarUrl } from "../src/lib/calendar-event.ts";
import { loadConvex } from "./convexHandlers.ts";

const HOUR = 3_600_000;

async function load(rules: ObjectRule[]) {
  const store = createMemoryRecordStore();
  await store.putAccounts("org", [{ id: "birch", name: "Birch", domain: "birch.example", ownerId: "peer", fit: 0, status: "new", segmentIds: [], source: "csv", updatedAt: 1, version: 1 } as AccountRow]);
  await store.putContacts("org", [{ id: "dana", accountId: "birch", fullName: "Dana Reyes", email: "dana@birch.example", ownerId: "peer", status: "new", updatedAt: 1 } as ContactRow]);
  const now = Date.now();
  const meeting = (id: string, startAt: number, outcome: string | null, createdAt = 1) => ({ id, version: 1, createdAt, title: "Dana Reyes and Ada",
    values: { title: "Dana Reyes and Ada", notes: "Dana wants pricing", startAt, outcome, contactId: "dana", accountId: "birch", dealId: "deal" } });
  const rows = [
    meeting("over", now - 2 * HOUR, "scheduled"), meeting("over-unsaid", now - 3 * HOUR, null), meeting("logged-after", now - 4 * HOUR, null, now), meeting("missed", now - 5 * HOUR, "no_show"),
    meeting("now", now - 60_000, "scheduled"), meeting("next", now + HOUR, "scheduled"), meeting("off", now + 2 * HOUR, "canceled"),
  ];
  const access = accessOf({ userId: "u", role: "rep", rules });
  const page = (kept: unknown[]) => ({ rows: kept, total: kept.length, nextCursor: null, projectedThrough: { 0: 7 } });
  const fake = createFakeRecordClient({ store });
  const client = scopedRecordClient({
    ...fake,
    listObjects: async () => page([{ id: "deal", version: 1, title: "Birch pilot", values: {} }]) as never,
    listBatch: async (_ws, queries) => queries.map((q) => page(rows.filter((r) => (r.values.startAt > now) === (q.body.sort?.dir === "asc")))) as never,
  }, [access], async () => null);
  const M = loadConvex(["meetings.ts"], {
    "lib.ts": (real) => ({ ...real, agentClientOf: async () => null }),
    "records.ts": (real) => ({ ...real, requireCaller: async () => ({ orgId: "org", userId: "u", access }), callerClient: () => client, clientFor: () => fake }),
  });
  return M["meetings.ts"];
}
const open = { blocked: false, reasons: [] };
const plain = (value: unknown) => JSON.parse(JSON.stringify(value));
const home = async (rules: ObjectRule[] = []): Promise<HomeMeetings | null> => plain(await (await load(rules)).forHome.handler({ runQuery: async (_ref: unknown, args: { identifiers?: unknown[] }) => (args.identifiers ?? []).map(() => ({ voice: open, email: open, linkedin: open })) }, {}));
/** What planning from Dana's page is told, when Dana is on the deal. */
const about = async (rules: ObjectRule[] = []): Promise<MeetingAbout> => plain(await (await load(rules)).about.handler({
  runQuery: async (ref: unknown) => (String(ref).endsWith("dealsOfContact") ? [{ streamId: "deal", name: "Birch pilot", outcome: "open" }] : []),
}, { object: "contact", id: "dana" }));

test("Home asks once about a meeting that is over, and lists the ones that still stand", async () => {
  const { ask, ahead } = (await home())!;
  assert.deepEqual([ask.map((m) => m.id), ahead.map((m) => [m.id, m.state])], [["over", "over-unsaid"], [["now", "now"], ["next", "ahead"]]]);
  assert.deepEqual([ahead[1].person?.name, ahead[1].company?.name, ahead[1].deal?.name, ahead[1].notes], ["Dana Reyes", "Birch", "Birch pilot", "Dana wants pricing"]);
});

test("a role that can't see the person, or meetings, doesn't learn of them from Home", async () => {
  const own = await home([{ object: "contact", visibility: "own", unowned: false }]);
  assert.equal(own!.ahead[1].title, "Meeting");
  assert.doesNotMatch(JSON.stringify(own), /Dana|dana/);
  assert.equal(await home([{ object: "meeting", read: false }]), null);
  // A company or deal the role can't see, by its record or by the meeting's link to it, is not named by the meeting's words either.
  for (const rule of [{ object: "account", visibility: "own" as const, unowned: false }, { object: "meeting", fields: [{ apiName: "dealId", level: "hidden" as const }] }]) {
    const { title, notes } = (await home([rule]))!.ahead[1];
    assert.deepEqual([title, notes], ["Meeting", null], rule.object);
  }
});

test("planning from a person's page offers their open deal, and nothing about a person the role can't see", async () => {
  const seen = await about();
  assert.deepEqual([seen.suggested, seen.company?.name, seen.deals.map((d) => d.name)], ["dana", "Birch", ["Birch pilot"]]);
  assert.deepEqual(await about([{ object: "contact", visibility: "own", unowned: false }]), { people: [], suggested: null, company: null, deals: [] });
});

test("a calendar file holds the meeting in UTC, and no name or title can add a line to it", () => {
  const meeting = { id: "m1", version: 3, title: "Demo; pricing,\r\nATTENDEE:mailto:x@evil.example", startAt: Date.UTC(2026, 11, 28, 17), endAt: Date.UTC(2026, 11, 28, 17, 30), location: null,
    guest: { name: "Dana \"D\"\r\nX-EVIL:1", email: "dana@birch.example\r\nX-EVIL:2" } };
  const file = calendarFile(meeting, { name: "Ada", email: "ada@example.com" }, 0);
  const lines = file.split("\r\n");
  assert.ok(lines.includes("DTSTART:20261228T170000Z") && lines.includes("DTEND:20261228T173000Z") && lines.includes("SEQUENCE:3"));
  assert.ok(!lines.some((l) => /^(X-EVIL|ATTENDEE:)/.test(l)));
  assert.ok(lines.every((l) => Buffer.byteLength(l) <= 75));
  assert.equal(new URL(googleCalendarUrl({ ...meeting, guest: { name: "Dana", email: "dana@birch.example" } })).searchParams.get("add"), "dana@birch.example");
});
