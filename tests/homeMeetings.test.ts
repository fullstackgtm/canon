import assert from "node:assert/strict";
import test from "node:test";
import { accessOf, type ObjectRule } from "../convex/lib/access.ts";
import { createFakeRecordClient, createMemoryRecordStore } from "../convex/lib/recordClient.ts";
import type { AccountRow, ContactRow } from "../convex/lib/recordContract.ts";
import { scopedRecordClient } from "../convex/lib/scopedRecordClient.ts";
import type { HomeMeetings, MeetingAbout } from "../convex/meetings.ts";
import { calendarFile, googleCalendarUrl } from "../convex/lib/calendar/file.ts";
import { accepts, invitationDue, saysOnlyAccepted, type Guest, type InvitedMeeting, type SentInvitation } from "../convex/lib/calendar/invitations.ts";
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
  const M = loadConvex(["meetings.ts", "meetingInvitations.ts"], {
    "lib.ts": (real) => ({ ...real, agentClientOf: async () => null }),
    "records.ts": (real) => ({ ...real, requireCaller: async () => ({ orgId: "org", userId: "u", access }), callerClient: () => client, clientFor: () => fake }),
  });
  return { forHome: M["meetings.ts"].forHome, about: M["meetings.ts"].about, look: M["meetingInvitations.ts"].look };
}
const open = { blocked: false, reasons: [] };
const plain = (value: unknown) => JSON.parse(JSON.stringify(value));
const home = async (rules: ObjectRule[] = []): Promise<HomeMeetings | null> => plain(await (await load(rules)).forHome.handler({ runQuery: async (ref: unknown, args: { identifiers?: unknown[]; meetingIds?: string[] }) => String(ref).endsWith("told") ? { sent: args.meetingIds!.map(() => []), accounts: [] } : args.meetingIds ? [] : (args.identifiers ?? []).map(() => ({ voice: open, email: open, linkedin: open })) }, {}));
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

test("an invitation, its change and its cancellation are one event to a calendar, and each is due until it went", () => {
  const start = Date.UTC(2026, 11, 28, 17), guest = { contactId: "dana", email: "Dana@birch.example" };
  const meeting: InvitedMeeting = { version: 1, title: "Dana and Ada", startAt: start, endAt: start + HOUR / 2, location: null, on: true };
  const sent: SentInvitation[] = [];
  const due = (m = meeting, to: Guest = guest) => invitationDue(m, to, sent, start - 5 * HOUR);
  /** The email that is due goes out, and what it carries. */
  const send = (m = meeting, state: SentInvitation["state"] = "sent", to: Guest = guest) => {
    const [step] = due(m, to).due;
    const method = step.kind === "cancel" ? "CANCEL" as const : "REQUEST" as const;
    sent.push({ sendId: `s${sent.length}`, contactId: step.contactId, to: step.to, userId: "u", from: "ada@example.com", subject: "", at: sent.length, state,
      invitation: { meetingId: "m", method, sequence: step.sequence, title: m.title, startAt: m.startAt, endAt: m.endAt } });
    const file = calendarFile({ id: "m", ...m, version: step.sequence, guest: { name: "Dana", email: step.to } }, { name: "Ada", email: "ada@example.com" }, 0, method);
    return [step.kind, ...file.replace(/\r\n /g, "").split("\r\n").filter((l) => /^(METHOD|UID|SEQUENCE|STATUS|ORGANIZER|ATTENDEE)/.test(l))];
  };
  const [, , uid] = send();
  // RFC 5546 3.2.2 and 3.2.5: the same UID, organizer and attendee throughout, and a higher SEQUENCE each time.
  const who = ['ORGANIZER;CN="Ada":mailto:ada@example.com', 'ATTENDEE;CN="Dana";ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:dana@birch.example'];
  assert.deepEqual(due().due, []);
  // Not knowing who it is with is no reason to call it off; that it is with nobody is.
  assert.deepEqual([due(meeting, "unknown").due, due(meeting, "nobody").due.map((d) => d.kind)], [[], ["cancel"]]);
  // Moved without the record's version saying so: the last email's number still counts.
  const moved = { ...meeting, startAt: start + HOUR, endAt: start + 1.5 * HOUR };
  assert.deepEqual(send(moved), ["update", "METHOD:REQUEST", uid, "SEQUENCE:2", "STATUS:CONFIRMED", ...who]);
  const off = { ...moved, version: 7, on: false };
  // An email nobody confirmed stops the next until someone says whether it went.
  send(off, "unknown");
  assert.deepEqual([due(off).due, due(off).unsettled?.sendId], [[], "s2"]);
  sent.pop();
  assert.deepEqual(send(off), ["cancel", "METHOD:CANCEL", uid, "SEQUENCE:7", "STATUS:CANCELLED", ...who]);
  assert.deepEqual([due(off).due, due(off).held, due(off).off.length], [[], [], 1]);
  // Over with is not called off. Put back on, only the mailbox that told them can change their event.
  assert.deepEqual([due({ ...moved, on: null }).due, due({ ...off, version: 8, on: true }).due[0].last?.from], [[], "ada@example.com"]);
  // Put back on, and then with someone else: the first is told it is off, the new one is invited.
  assert.deepEqual(send({ ...off, version: 8, on: true })[0], "invite");
  assert.deepEqual(due({ ...off, version: 9, on: true }, { contactId: "sam", email: "sam@birch.example" }).due.map((d) => [d.kind, d.to]), [["cancel", "dana@birch.example"], ["invite", "sam@birch.example"]]);
});

test("who a meeting's invitation goes to is shown only to someone who sees that person and their address", async () => {
  const row = { object: "meeting", version: 1, createdAt: 1, values: { title: "Dana Reyes and Ada", startAt: Date.now() + HOUR, outcome: "scheduled", contactId: "dana" } };
  const look = async (rules: ObjectRule[] = [], sent: SentInvitation[] = [], inCalendar: string[] = []) => plain(await (await load(rules)).look.handler({
    runQuery: async (ref: unknown) => String(ref).endsWith("told") ? { sent: [sent], accounts: [{ id: "mail", address: "ada@example.com", ok: true, name: "Ada", signature: null }], me: "Ada" } : String(ref).endsWith("inCalendar") ? inCalendar : String(ref).endsWith("theirZone") ? null : row,
  }, { meetingId: "next", zone: "UTC" }));
  assert.deepEqual((await look()).steps.map((s: { kind: string; to: string; from: { address: string } }) => [s.kind, s.to, s.from.address]), [["invite", "dana@birch.example", "ada@example.com"]]);
  for (const rule of [{ object: "contact", visibility: "own" as const, unowned: false }, { object: "contact", fields: [{ apiName: "email", level: "hidden" as const }] }]) await assert.rejects(look([rule]), /doesn't show you everyone/);
  // Canon invited them, and then the meeting also came up in the member's own calendar: moved, it is changed and not called off.
  const told = (contactId: string, to: string): SentInvitation => ({ sendId: "s", contactId, to, userId: "u", from: "ada@example.com", subject: "", at: 1, state: "sent", invitation: { meetingId: "next", method: "REQUEST", sequence: 1, title: "Dana Reyes and Ada", startAt: row.values.startAt + HOUR, endAt: row.values.startAt + 2 * HOUR } });
  const kinds = async (...args: Parameters<typeof look>) => (await look(...args)).steps.map((s: { kind: string; to: string }) => [s.kind, s.to]);
  assert.deepEqual([await kinds([], [told("dana", "dana@birch.example")], ["next"]), await kinds([], [], ["next"])], [[["update", "dana@birch.example"]], []]);
  // Someone archived since doesn't stand in the way of whoever the meeting is with now.
  assert.deepEqual(await kinds([], [told("gone", "gone@birch.example")]), [["cancel", "gone@birch.example"], ["invite", "dana@birch.example"]]);
});

test("a calendar's acceptance is known by its invitation, and hides nothing the buyer wrote", () => {
  const invited = { subject: "Invitation: Demo", title: "Demo" };
  assert.deepEqual(["Accepted: Demo @ Mon Dec 28, 2026", "Accepted: Invitation: Demo", "Accepted: Demo terms", "Demo"].map((s) => accepts(s, invited)), [true, true, false, false]);
  assert.deepEqual(["", "Dana Reyes has accepted this invitation.", "Dana Reyes has accepted this invitation.\n\nCan we push 15 minutes?", "Dana has accepted this invitation, but please stop emailing us"].map(saysOnlyAccepted), [true, true, false, false]);
});
