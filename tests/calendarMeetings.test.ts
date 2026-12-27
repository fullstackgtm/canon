import assert from "node:assert/strict";
import test from "node:test";
import { teamOf } from "../convex/lib/calls/suggestions.ts";
import { bounded } from "../convex/lib/calendar/bounded.ts";
import { decideEvent, type CalendarEvent } from "../convex/lib/calendar/events.ts";
import { busyIn, freeTimes } from "../convex/lib/calendar/free.ts";
import { readCalendar } from "../convex/lib/calendar/ics.ts";
import { offerLines, timesIn, withTimes, zoneOfNumbers } from "../convex/lib/calendar/offers.ts";
import { copyDue, TOLD_MAX, type SentEntry } from "../convex/lib/calendar/ownCopy.ts";
import { plannedUid } from "../convex/lib/calendar/uid.ts";
import { loadConvex, memoryDb } from "./convexHandlers.ts";

const NOW = Date.UTC(2026, 10, 10, 12);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const plain = (value: unknown) => JSON.parse(JSON.stringify(value));

const event = (extra: Partial<CalendarEvent> = {}): CalendarEvent => ({
  icalUid: "uid-1", instanceStart: NOW + DAY, title: "Pilot review", startAt: NOW + DAY, endAt: NOW + DAY + HOUR, allDay: false, cancelled: false,
  visibility: "default", eventType: "default",
  attendees: [{ email: "ada@example.com", response: "accepted" }, { email: "grace@example.org", name: "Grace Hopper", response: "accepted" }],
  ...extra,
});
const ctx = {
  member: "ada@example.com", team: teamOf(["ada@example.com", "bob@example.com"], []), now: NOW,
  contacts: new Map([["grace@example.org", "contact-grace"]]), accounts: new Map([["example.org", "acc-example-org"], ["example.net", "acc-example-net"]]),
};
const why = (e: CalendarEvent) => { const d = decideEvent(e, ctx); return d.log ? "log" : d.reason; };

test("a calendar event is a meeting only when someone from outside the team on it is in Canon", () => {
  const people = (...emails: string[]) => [{ email: "ada@example.com", response: "accepted" as const }, ...emails.map((email) => ({ email, response: "pending" as const }))];
  assert.deepEqual(plain(decideEvent(event({ attendees: [...people("grace@example.org", "alan@example.org", "pat@gmail.com"), { email: "bob@example.com", response: "accepted" }] }), ctx)), {
    log: true, contactIds: ["contact-grace"], accountIds: ["acc-example-org"],
    outside: [{ email: "grace@example.org", response: "pending" }, { email: "alan@example.org", response: "pending" }, { email: "pat@gmail.com", response: "pending" }],
    unknown: [{ email: "alan@example.org", response: "pending" }, { email: "pat@gmail.com", response: "pending" }],
  });
  const cases: Array<[string, Partial<CalendarEvent>]> = [
    ["log", { attendees: people("someone@example.net") }],
    ["private", { visibility: "private" }],
    ["private", { visibility: "confidential" }],
    ["all_day", { allDay: true }],
    ["time_block", { eventType: "outOfOffice" }],
    ["time_block", { eventType: "focusTime" }],
    ["time_block", { eventType: "workingLocation" }],
    ["too_many", { attendees: people(...Array.from({ length: 25 }, (_, i) => `p${i}@example.org`)) }],
    ["declined", { attendees: [{ email: "ADA@example.com", response: "declined" }, { email: "grace@example.org", response: "accepted" }] }],
    ["internal", { attendees: people("bob@example.com") }],
    ["no_match", { attendees: people("stranger@example.edu", "friend@gmail.com") }],
  ];
  assert.deepEqual(cases.map(([, e]) => why(event(e))), cases.map(([want]) => want));
});

test("only instances first scheduled from 90 days back to 30 days ahead are logged", () => {
  const at = (days: number) => why(event({ instanceStart: NOW + days * DAY, startAt: NOW + days * DAY }));
  assert.deepEqual([-91, -89, 0, 29, 31].map(at), ["outside_window", "log", "log", "log", "outside_window"]);
});

function harness() {
  const db = memoryDb({ users: [{ _id: "users:ada", orgId: "organizations:o", email: "ada@example.com", name: "Ada", role: "rep", isActive: true }] });
  const writes: Array<{ op: string; streamId: string; values: Record<string, unknown> }> = [];
  let made = 0;
  /** The member's meetings as lists show them. */
  const held: Array<{ id: string; values: Record<string, unknown> }> = [];
  /** What the meetings on file say. */
  const onFile: Record<string, Record<string, unknown>> = {};
  const M = loadConvex(["calendarEvents.ts", "granola.ts", "callSuggestions.ts", "lib/calendar/links.ts"], {
    "objects.ts": (real) => ({
      ...real,
      saveAsCaller: async (_c: unknown, _u: unknown, object: string, cmd: { op: string; streamId?: string; values: Record<string, unknown> }) => {
        const streamId = cmd.op === "create" ? `meeting-${++made}` : cmd.streamId!;
        if (object === "meeting") writes.push({ op: cmd.op, streamId, values: cmd.values });
        onFile[streamId] = { ...onFile[streamId], ...cmd.values };
        return { status: "applied", streamId };
      },
      view: async (_c: unknown, _o: unknown, id: string) => ({ values: onFile[id] ?? {} }),
    }),
    "activityTargets.ts": (real) => ({ ...real, attachTargets: async () => {} }),
    "permissions.ts": (real) => ({ ...real, accessFor: async () => ({ userId: "users:ada", role: "rep" }) }),
    "records.ts": (real) => ({
      ...real,
      principalClient: () => ({
        listRegister: async (_o: string, object: string) => ({ rows: object === "contact" ? [{ id: "contact-grace", values: { email: "grace@example.org" } }] : [{ id: "acc-example-org", values: { domain: "example.org" } }] }),
        listObjects: async () => ({ rows: held }),
      }),
    }),
  });
  const mctx = { db, scheduler: { runAfter: async () => {} } };
  const run = async (ref: unknown, args: Record<string, unknown>) => {
    const [, file, fn] = String(ref).split(".");
    if (file === "dealPlays") return { access: {} };
    if (file === "conversations") return { memberEmails: ["ada@example.com"], ourTeam: [] };
    return M[`${file}.ts`][fn].handler(mctx, args);
  };
  const log = (e: CalendarEvent) => M["calendarEvents.ts"].logEvent.handler(mctx, { orgId: "organizations:o", userId: "users:ada", event: e, contactIds: ["contact-grace"], companies: [{ id: "acc-example-org", domain: "example.org" }] });
  const ingest = (events: CalendarEvent[]) => M["calendarEvents.ts"].ingest.handler({ runQuery: run, runMutation: run, runAction: run }, { orgId: "organizations:o", userId: "users:ada", memberEmail: "ada@example.com", events });
  return { db, M, mctx, writes, onFile, held, log, ingest };
}

test("an update moves the meeting's start and a cancellation cancels it; a cancellation Canon never logged stores nothing", async () => {
  const h = harness();
  assert.equal((await h.log(event({ icalUid: "gone", cancelled: true }))).status, "skipped");
  assert.equal((await h.log(event())).status, "logged");
  assert.equal((await h.log(event())).status, "skipped");
  assert.equal((await h.log(event({ startAt: NOW + DAY + HOUR, endAt: NOW + DAY + 2 * HOUR }))).status, "updated");
  assert.equal((await h.log(event({ startAt: NOW + DAY + HOUR, cancelled: true }))).status, "updated");
  assert.deepEqual(plain(h.writes.map((w) => [w.op, w.streamId, w.values.startAt ?? null, w.values.outcome ?? null])), [
    ["create", "meeting-1", NOW + DAY, "scheduled"],
    ["update", "meeting-1", NOW + DAY + HOUR, null],
    ["update", "meeting-1", null, "canceled"],
  ]);
  assert.equal(h.db.rows("calendarEventLinks").length, 1);
});

test("a calendar event and its Granola note are one meeting, whichever arrives first", async () => {
  const note = async (h: ReturnType<typeof harness>, callId: string, meetingStreamId?: string) => {
    await h.db.insert("callRecordings", {
      // Recording began 25 minutes after the scheduled start: the scheduled start is what matches.
      _id: callId, orgId: "organizations:o", provider: "granola", ownerId: "users:ada", title: "Pilot review", callDate: new Date(NOW + DAY + 25 * 60_000).toISOString(),
      sourceMetadata: { provider: "granola", ...(meetingStreamId ? { meetingStreamId, contactIds: ["contact-grace"] } : {}) }, createdAt: 0, updatedAt: 0,
    });
    const [call] = h.db.rows("callRecordings").filter((c) => c.title === "Pilot review").slice(-1);
    return call._id as string;
  };
  const granola = (h: ReturnType<typeof harness>, callId: string) => h.M["granola.ts"].logMeeting.handler(h.mctx, {
    orgId: "organizations:o", userId: "users:ada", callId, title: "Pilot review", startAt: NOW + DAY + 25 * 60_000, scheduledStartAt: NOW + DAY,
    notes: "Budget approved.", contactIds: ["contact-grace"], companies: [],
  });

  const eventFirst = harness();
  await eventFirst.log(event());
  assert.equal((await granola(eventFirst, await note(eventFirst, "callRecordings:c1"))).status, "updated");
  assert.deepEqual(plain(eventFirst.writes.map((w) => [w.op, w.streamId, w.values.outcome])), [["create", "meeting-1", "scheduled"], ["update", "meeting-1", "completed"]]);

  const notesFirst = harness();
  const callId = await note(notesFirst, "callRecordings:c2");
  assert.equal((await granola(notesFirst, callId)).status, "logged");
  assert.equal((await notesFirst.log(event())).status, "linked");
  assert.deepEqual(plain(notesFirst.writes.map((w) => [w.op, w.streamId])), [["create", "meeting-1"]]);
  assert.deepEqual(plain(notesFirst.db.rows("calendarEventLinks").map((l) => l.meetingStreamId)), ["meeting-1"]);
});

test("a meeting planned in Canon is the one its Granola note and calendar event update, also after it moved", async () => {
  const h = harness();
  const { linkPlanned, syncPlanned } = h.M["lib/calendar/links.ts"] as unknown as Record<string, (...args: unknown[]) => Promise<void>>;
  await linkPlanned(h.mctx, "organizations:o", "users:ada", "planned-1", NOW, ["contact-grace"]);
  await syncPlanned(h.mctx, "organizations:o", "planned-1", { deleted: false, startAt: NOW + DAY });
  // The calendar still says the first time: it doesn't take the move made in Canon back.
  const file = { icalUid: plannedUid("planned-1"), instanceStart: NOW };
  assert.equal((await h.log(event({ ...file, startAt: NOW }))).status, "skipped");
  // A calendar's own event for it, then the same event moved there.
  assert.deepEqual(plain(await h.log(event())), { status: "linked", meetingStreamId: "planned-1" });
  assert.equal((await h.log(event({ startAt: NOW + 2 * DAY, endAt: null }))).meetingStreamId, "planned-1");
  // The event made from Canon's calendar file keeps its UID wherever it was moved.
  assert.equal((await h.log(event({ icalUid: plannedUid("planned-1"), instanceStart: NOW + 5 * DAY, startAt: NOW + 5 * DAY }))).meetingStreamId, "planned-1");
  assert.deepEqual(h.writes.map((w) => w.op), ["update", "update"]);

  // Its note says how it went, and leaves the person, company and deal chosen for it.
  const chosen = harness();
  const meetingId = await chosen.db.insert("canonEntities", { orgId: "organizations:o", entityType: "meeting" });
  await linkPlanned(chosen.mctx, "organizations:o", "users:ada", meetingId, NOW + DAY, ["contact-alan"]);
  chosen.onFile[meetingId] = { contactId: "contact-alan", accountId: "acc-chosen", dealId: "deal-chosen", notes: "Ask about budget" };
  const callId = await chosen.db.insert("callRecordings", { orgId: "organizations:o", provider: "granola", sourceMetadata: {}, createdAt: 0, updatedAt: 0 });
  await chosen.M["granola.ts"].logMeeting.handler(chosen.mctx, {
    orgId: "organizations:o", userId: "users:ada", callId, title: "Pilot review", startAt: NOW + DAY, notes: "Budget approved.",
    contactIds: ["contact-grace", "contact-alan"], companies: [{ id: "acc-example-org", domain: "example.org" }],
  });
  assert.deepEqual(plain(chosen.writes), [{ op: "update", streamId: meetingId, values: { title: "Pilot review", startAt: NOW + DAY, outcome: "completed", notes: "Ask about budget\n\nBudget approved." } }]);

  // Deleted, it no longer takes the note of a real meeting.
  const gone = harness();
  await linkPlanned(gone.mctx, "organizations:o", "users:ada", "planned-1", NOW + DAY, ["contact-grace"]);
  await syncPlanned(gone.mctx, "organizations:o", "planned-1", { deleted: true });
  assert.equal((await gone.log(event())).status, "logged");

  // A deleted meeting keeps its calendar link: a call brought in since goes past it to the one that stands.
  const { calendarMeetingFor, meetingOnDay } = h.M["lib/calendar/links.ts"] as unknown as Record<string, (...args: unknown[]) => Promise<string | null>>;
  for (const [id, updatedAt] of [["stands", 1], ["deleted", 2]]) await gone.db.insert("calendarEventLinks", { orgId: "organizations:o", ownerUserId: "users:ada", icalUid: id, instanceStart: NOW, meetingStreamId: id, startAt: NOW, contactIds: ["contact-alan"], updatedAt });
  const stands = async (id: string) => id === "stands";
  assert.deepEqual([await calendarMeetingFor(gone.mctx, "organizations:o", "users:ada", NOW, ["contact-alan"], false, stands), await meetingOnDay(gone.mctx, "organizations:o", "users:ada", NOW - HOUR, ["contact-alan"], stands)], ["stands", "stands"]);
});

test("whatever becomes of a planned meeting, its owner's calendar ends with one event as the meeting is", () => {
  let seed = 7;
  const pick = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  for (let run = 0; run < 400; run++) {
    const meeting = { version: 1, startAt: NOW + DAY, endAt: NOW + DAY + HOUR, digest: "a", on: true, theirs: true };
    let told: SentEntry[] = [];
    /** What the calendar holds: the highest sequence that reached it, as RFC 5546 has it. */
    let event: { sequence: number; startAt: number; digest: string; on: boolean } | null = null;
    for (let step = 0; step < 12; step++) {
      const change = pick(6);
      if (change === 0) Object.assign(meeting, { startAt: NOW + (1 + pick(4)) * DAY });
      if (change === 1) meeting.on = !meeting.on;
      if (change === 2) meeting.theirs = !meeting.theirs;
      if (change === 3) meeting.digest = "ab"[pick(2)];
      meeting.endAt = meeting.startAt + HOUR;
      // Two changes can go out as one, and the version may not have moved for a change of owner's access.
      meeting.version += pick(2);
      const lost = pick(5) === 0;
      for (let tries = 0; tries < 2; tries++) {
        const due = copyDue(meeting, told, NOW + step);
        if (!due) break;
        const failed = lost && tries === 0;
        told = [...told, { ...due, at: NOW + step, state: failed ? "failed" as const : "sent" as const }].slice(-TOLD_MAX);
        if (failed) continue;
        assert.ok(due.sequence > (event?.sequence ?? -1), "a calendar ignores what isn't newer");
        event = { sequence: due.sequence, startAt: due.startAt, digest: due.digest, on: due.method === "REQUEST" };
      }
      assert.equal(copyDue(meeting, told, NOW + step), null, "nothing is sent twice");
      const stands = meeting.on && meeting.theirs;
      assert.deepEqual(event && event.on ? [event.startAt, event.digest] : null, stands ? [meeting.startAt, meeting.digest] : null);
    }
  }
});

test("an old time a calendar still shows takes no move made in Canon back, and a time its owner gives it there does move the meeting", async () => {
  const h = harness(), uid = { icalUid: plannedUid("planned-1") };
  const { linkPlanned, syncPlanned } = h.M["lib/calendar/links.ts"] as unknown as Record<string, (...args: unknown[]) => Promise<void>>;
  const [first, second, third, theirs] = [1, 2, 3, 5].map((days) => NOW + days * DAY);
  await linkPlanned(h.mctx, "organizations:o", "users:ada", "planned-1", first, ["contact-grace"]);
  const entry = (startAt: number, sequence: number) => ({ method: "REQUEST", sequence, startAt, endAt: startAt + HOUR, digest: "a", at: Date.now() });
  await h.db.insert("calendarCopies", { orgId: "organizations:o", userId: "users:ada", meetingId: "planned-1", told: [entry(first, 1), entry(second, 2), entry(third, 3)] });
  h.onFile["planned-1"] = { startAt: third, endAt: third + HOUR, outcome: "scheduled" };
  await syncPlanned(h.mctx, "organizations:o", "planned-1", { deleted: false, startAt: third });
  const shows = (startAt: number) => h.log(event({ ...uid, instanceStart: startAt, startAt, endAt: startAt + HOUR }));
  // A private link can also show an old copy once more after the new one.
  for (const at of [first, second, third, first, third]) assert.equal((await shows(at)).status, "skipped");
  assert.equal(h.onFile["planned-1"].startAt, third);
  assert.equal((await shows(theirs)).status, "updated");
  assert.equal(h.onFile["planned-1"].startAt, theirs);
  assert.equal((await shows(third)).status, "skipped");
  assert.equal(h.onFile["planned-1"].startAt, theirs);
  const { told } = h.db.rows("calendarCopies")[0] as unknown as { told: SentEntry[] };
  assert.deepEqual(plain([told.length, told.at(-1)!.startAt, told.at(-1)!.sequence]), [4, theirs, 4]);
  // So the calendar is not sent its own change.
  assert.equal(copyDue({ version: 4, startAt: theirs, endAt: theirs + HOUR, digest: "a", on: true, theirs: true }, told.map((e) => ({ ...e, state: "sent" })), Date.now()), null);
});

test("what a stranger typed, and words a role may not have, stay out of the calendar file and the email around it", async () => {
  const db = memoryDb({
    organizations: [{ _id: "organizations:o", name: "Birch" }],
    users: [{ _id: "users:ada", orgId: "organizations:o", email: "ada@example.com", name: "Ada", role: "rep", isActive: true }],
  });
  const values = { title: "Mallory, call evil.example now", location: "https://meet.example/ada", ownerId: "users:ada", startAt: Date.now() + DAY, endAt: Date.now() + DAY + HOUR, outcome: "scheduled" };
  let words: Map<string, unknown> = new Map();
  const queued: Array<Record<string, any>> = [];
  const M = loadConvex(["ownCalendar.ts"], {
    "objects.ts": (real) => ({ ...real, view: async () => ({ object: "meeting", version: 1, lifecycle: { status: "active" }, values }) }),
    "permissions.ts": (real) => ({ ...real, principalAccess: async () => [{ userId: "users:ada", role: "rep" }] }),
    "lib/access.ts": (real) => ({ ...real, may: () => true, hiddenFields: () => [] }),
    "lib/scopedRecordClient.ts": (real) => ({ ...real, meetingWordsSeen: async () => words }),
    "records.ts": (real) => ({ ...real, principalClient: () => ({}) }),
    "lib/outbound/noticeRoute.ts": (real) => ({ ...real, noticeRoute: async () => ({ by: "canon" }) }),
    "lib/outbound/queue.ts": (real) => ({ ...real, queueWorkspaceEmail: async (_c: unknown, mail: Record<string, unknown>) => { queued.push(mail); return { id: await db.insert("outboundMessages", { state: "sent" }) }; } }),
  });
  const ctx: Record<string, unknown> = { db, scheduler: { runAfter: async () => {} } };
  ctx.runQuery = async (_ref: unknown, args: unknown) => M["ownCalendar.ts"].toSend.handler(ctx, args);
  const meetingId = await db.insert("canonEntities", { orgId: "organizations:o", entityType: "meeting" });
  const booking = await db.insert("bookings", { orgId: "organizations:o", meetingId });
  const next = async () => {
    await M["ownCalendar.ts"].sync.handler(ctx, { orgId: "organizations:o", meetingId, planned: true });
    const [, copyId, sequence] = /^own-calendar:(.*):(\d+)$/.exec(queued.at(-1)!.cause)!;
    const file = await M["ownCalendar.ts"].part.handler(ctx, { copyId, sequence: Number(sequence) });
    return { all: JSON.stringify([queued.at(-1), file]).replaceAll("\\r\\n ", ""), sequence: Number(sequence) };
  };
  words = new Map([[meetingId, {}]]);
  const first = await next();
  assert.doesNotMatch(first.all, /Mallory|evil\.example/);
  assert.match(first.all, /SUMMARY:Meeting booked from your link.*LOCATION:https:\/\/meet\.example\/ada/);
  // Moved, it is the same event and still says nothing a stranger typed. One a person planned has its own title.
  values.startAt += HOUR;
  assert.match((await next()).all, /SUMMARY:Meeting booked from your link/);
  await db.delete(booking);
  values.title = "Pricing with Birch";
  const named = await next();
  assert.deepEqual([queued.length, named.sequence > first.sequence, /SUMMARY:Pricing with Birch/.test(named.all), /Pricing/.test(JSON.stringify(queued))], [3, true, true, false]);
  // A role that may not have the meeting's words gets when it is and nothing of what it says.
  words = new Map([[meetingId, { says: { title: "Meeting", values: { title: "Meeting", location: null } } }]]);
  values.startAt += HOUR;
  assert.doesNotMatch((await next()).all, /Pricing|meet\.example/);
  words = new Map();
  values.startAt += HOUR;
  assert.doesNotMatch((await next()).all, /Pricing|meet\.example/);
  // With another owner, what takes it out of the calendar says nothing of the meeting as it is now.
  words = new Map([[meetingId, {}]]);
  values.ownerId = "users:bob";
  const gone = await next();
  assert.match(gone.all, /METHOD:CANCEL.*SUMMARY:Meeting\\r/);
  assert.doesNotMatch(gone.all, /Pricing|meet\.example/);
});

test("an unknown colleague on a logged meeting is suggested, and an internal-only event stores nothing", async () => {
  const h = harness();
  const internal = event({ icalUid: "standup", attendees: [{ email: "ada@example.com", response: "accepted" }, { email: "bob@example.com", response: "accepted" }] });
  const withColleague = event({ attendees: [...event().attendees, { email: "alan@example.org", name: "Alan Turing", response: "pending" }] });
  assert.deepEqual(plain(await h.ingest([internal, withColleague])), ["internal", "logged"]);
  assert.equal(h.db.rows("calendarEventLinks").length, 1);
  assert.deepEqual(plain(h.db.rows("callSuggestions").map((s) => [s.kind, s.key, s.meetingStreamId, s.status])), [["contact", "alan@example.org", "meeting-1", "pending"]]);
});

test("a private link's read follows its meetings, keeps what a person said of them, and writes nothing once another began", async () => {
  const h = harness();
  const calendarId = await h.db.insert("calendarFeeds", { orgId: "organizations:o", userId: "users:ada", readId: "r1", lastReadAt: NOW - HOUR, connectedAt: 0 });
  const calendarRead = { calendarId, readId: "r1" };
  const id = async () => h.db.rows("calendarEventLinks")[0]!._id as string;
  const follow = (e: CalendarEvent | null, read = calendarRead) => id().then((link) => h.M["calendarEvents.ts"].followChanges.handler(h.mctx, { calendarRead: read, changed: e ? [{ id: link, event: e }] : [], gone: e ? [] : [link] }));
  await h.log(event());
  const outcome = () => h.onFile["meeting-1"].outcome;

  assert.equal(await follow(null, { calendarId, readId: "r0" }), null);
  assert.equal(outcome(), "scheduled");
  // Gone from the calendar, then there again at another time.
  await follow(null);
  assert.equal(outcome(), "canceled");
  await follow(event({ startAt: NOW + 2 * DAY }));
  assert.deepEqual([outcome(), h.onFile["meeting-1"].startAt], ["scheduled", NOW + 2 * DAY]);
  // How it went stands, whatever the calendar does, until the same event is ahead again: another meeting.
  h.onFile["meeting-1"].outcome = "completed";
  await follow(null);
  await follow(event({ startAt: NOW - HOUR }));
  assert.equal(outcome(), "completed");
  const again = Date.now() + 9 * DAY;
  assert.deepEqual(plain(await follow(event({ startAt: again }))), [0]);
  assert.equal(h.db.rows("calendarEventLinks").length, 0);
  assert.equal((await h.log(event({ startAt: again }))).meetingStreamId, "meeting-2");
  assert.equal(outcome(), "completed");
});

test("a meeting someone logged by hand is the calendar's, and is not added again", async () => {
  const h = harness();
  h.held.push({ id: "by-hand", values: { startAt: NOW + DAY + 5 * 60_000, contactId: "contact-grace" } });
  h.onFile["by-hand"] = { outcome: "completed" };
  assert.deepEqual(plain(await h.ingest([event()])), ["linked"]);
  assert.equal(h.writes.length, 0);
  // Another event at that time is another meeting.
  assert.deepEqual(plain(await h.ingest([event({ icalUid: "uid-2" })])), ["logged"]);
});

test("the same member and calendar UID resolve independently in two workspaces", async () => {
  const h = harness();
  assert.equal((await h.log(event())).meetingStreamId, "meeting-1");
  await h.db.insert("orgMemberships", { orgId: "org2", userId: "users:ada", role: "rep", isActive: true });
  const second = await h.M["calendarEvents.ts"].logEvent.handler(h.mctx, {
    orgId: "org2", userId: "users:ada", event: event(), contactIds: ["contact-grace"], companies: [],
  });
  assert.equal(second.status, "logged");
  assert.equal(second.meetingStreamId, "meeting-2");
  assert.deepEqual(h.db.rows("calendarEventLinks").map((row) => row.orgId), ["organizations:o", "org2"]);
});

test("a repeat rule that never ends is stopped, and the rest of the calendar is read", () => {
  const at = new Date(NOW + DAY).toISOString().slice(0, 19).replace(/[-:]/g, "");
  const text = ["BEGIN:VCALENDAR", "BEGIN:VEVENT", "UID:never", `DTSTART:${at}Z`, "RRULE:FREQ=DAILY;BYMONTH=2;BYMONTHDAY=30", "END:VEVENT", "BEGIN:VEVENT", "UID:fine", `DTSTART:${at}Z`, "END:VEVENT", "END:VCALENDAR"].join("\r\n");
  const read = () => readCalendar(text, { from: NOW, to: NOW + 30 * DAY, far: NOW + 400 * DAY }, (work) => bounded(work, 200));
  const { events, unreadable } = bounded(read, 10_000)!;
  assert.deepEqual([events.map((e) => e.icalUid), unreadable], [["fine"], ["never"]]);
});

test("a link still being read does not come back once the member disconnected or pasted another", async () => {
  const db = memoryDb({ users: [{ _id: "users:ada", orgId: "organizations:o", email: "ada@example.com", role: "rep", isActive: true }] });
  const M = loadConvex(["calendarFeeds.ts"], { "lib.ts": (real) => ({ ...real, requireUser: async () => ({ _id: "users:ada", orgId: "organizations:o" }) }) });
  const ctx = { db, scheduler: { runAfter: async () => null } };
  const store = (link: string, replaces: string | null) => M["calendarFeeds.ts"].store.handler(ctx, { orgId: "organizations:o", userId: "users:ada", link, provider: "google", icalUids: [], replaces });
  const saving = () => db.rows("calendarFeeds")[0]!.savedId as string;
  const { calendarId, readId } = await store("one", null), one = saving();
  const second = await store("two", one), two = saving();
  // The same calendar under a new link: what the first one read can no longer be written.
  assert.deepEqual([second.calendarId, db.rows("calendarFeeds")[0]!.readId], [calendarId, second.readId]);
  assert.notEqual(second.readId, readId);
  await assert.rejects(store("slow", one), /while Canon read this one/);
  await M["calendarFeeds.ts"].disconnect.handler(ctx, {});
  await assert.rejects(store("slow", two), /while Canon read this one/);
  assert.equal(db.rows("calendarFeeds").length, 0);
});

test("free times keep clear of all that fills the calendar, and of a calendar that could not be read whole", () => {
  const zone = "America/New_York", now = Date.UTC(2027, 0, 4, 5);
  const vevent = (uid: string, ...lines: string[]) => ["BEGIN:VEVENT", `UID:${uid}`, ...lines, "END:VEVENT"].join("\r\n");
  const at = (day: string, from: string, to: string) => [`DTSTART;TZID=${zone}:202701${day}T${from}00`, `DTEND;TZID=${zone}:202701${day}T${to}00`];
  const busy = [
    vevent("private", ...at("04", "0900", "1200"), "CLASS:PRIVATE"), vevent("team", ...at("04", "1200", "1500"), "ATTENDEE:mailto:bob@example.com"),
    vevent("maybe", ...at("04", "1500", "1600"), "STATUS:TENTATIVE"), vevent("away", "DTSTART;VALUE=DATE:20270105", "DTEND;VALUE=DATE:20270107", "X-MICROSOFT-CDO-BUSYSTATUS:OOF"),
    // A week-long event that began before the first day still fills it.
    vevent("long", "DTSTART:20261228T000000Z", "DTEND:20270104T143000Z"),
    vevent("open", ...at("07", "0900", "1700"), "TRANSP:TRANSPARENT"), vevent("declined", ...at("07", "0900", "1700"), "ATTENDEE;PARTSTAT=DECLINED:mailto:Ada@example.com"), vevent("off", ...at("07", "0900", "1700"), "STATUS:CANCELLED"),
  ];
  const read = (events: string[]) => busyIn(readCalendar(["BEGIN:VCALENDAR", ...events, "END:VCALENDAR"].join("\r\n"), { from: now - 62 * DAY, to: now + 16 * DAY, far: now + 16 * DAY, since: now - 800 * DAY, zone })!, "ada@example.com", zone);
  const free = freeTimes({ busy: read(busy)!, now, minutes: 60, zone });
  // Monday from four, then Thursday from nine: Tuesday and Wednesday are away.
  assert.deepEqual(free.slice(0, 2), [Date.UTC(2027, 0, 4, 21), Date.UTC(2027, 0, 7, 14)]);
  // Google saves an all-day event as free: one that says they are away is not.
  assert.deepEqual(["Vacation", "Kim's birthday"].map((title) => freeTimes({ busy: read([...busy, vevent("day", "DTSTART;VALUE=DATE:20270107", "DTEND;VALUE=DATE:20270108", "TRANSP:TRANSPARENT", `SUMMARY:${title}`)])!, now, minutes: 60, zone }).includes(Date.UTC(2027, 0, 7, 14))), [false, true]);
  assert.equal(read([...busy, vevent("no-end", "DTSTART:20270108T140000Z", "DTEND;TZID=Nowhere/Land:20270108T120000")]), null);
  assert.equal(read([...busy, vevent("unreadable", "DTSTART;TZID=Nowhere/Land:20270108T090000")]), null);
});

test("offered times say the right clock on both sides of a daylight-saving change, and are found again in the email", () => {
  // The US changes its clocks on March 14, 2027 and the UK on March 28: between them London is four hours from New York, not five.
  const zone = "America/New_York", theirZone = "Europe/London", now = Date.UTC(2027, 2, 11, 12);
  const free = freeTimes({ busy: [], now, minutes: 30, zone, theirZone });
  assert.deepEqual([Date.UTC(2027, 2, 12, 14), Date.UTC(2027, 2, 15, 13)].map((t) => free.includes(t)), [true, true]);
  assert.ok(free.every((t) => new Date(t).getUTCHours() < 18));
  const offer = { times: [Date.UTC(2027, 2, 15, 13), Date.UTC(2027, 2, 12, 14), Date.UTC(2027, 2, 29, 13)], minutes: 30, zone, theirZone };
  assert.equal(offerLines(offer), [
    "- Friday, March 12, 2:00 PM to 2:30 PM London time (GMT), 9:00 AM New York time (GMT-5)",
    "- Monday, March 15, 1:00 PM to 1:30 PM London time (GMT), 9:00 AM New York time (GMT-4)",
    "- Monday, March 29, 2:00 PM to 2:30 PM London time (GMT+1), 9:00 AM New York time (GMT-4)",
  ].join("\n"));
  const body = withTimes("Great.\n\nWould [two times that suit you] work?\n\nAda", offer, null);
  assert.deepEqual(timesIn(body.replace(/- Monday, March 15.*\n/, ""), offer), [offer.times[1], offer.times[2]]);
  // Another set of times takes the place of the first, and none leaves the rest of the message.
  assert.equal(withTimes(body, { ...offer, times: [] }, offer).includes("March"), false);
  // Where a buyer is, is said only when every number of theirs agrees and its country keeps one clock.
  assert.deepEqual([["+44 20 7946 0018"], ["+1 212 555 0100", "+44 20 7946 0018"], ["+61 2 5550 0100"], []].map(zoneOfNumbers), ["Europe/London", null, null, null]);
});
