/** Taking a call someone brought in out again (convex/callImports.ts): its words go, and a meeting that was there without it stays. */
import assert from "node:assert/strict";
import test from "node:test";
import { accessOf } from "../convex/lib/access.ts";
import { loadConvex, memoryDb } from "./convexHandlers.ts";

test("removing a brought-in call deletes its text, and its meeting only when nothing else holds it; a colleague can't", async () => {
  const deleted: string[] = [];
  let me = "rep";
  const { remove } = loadConvex(["callImports.ts"], {
    "objects.ts": (real) => ({ ...real, recordVisibleTo: async () => true, saveAsCaller: async (_c: unknown, _u: unknown, object: string, cmd: { op: string; streamId: string }) => (deleted.push(`${object}:${cmd.op}:${cmd.streamId}`), { status: "applied", shard: 0, seq: 1 }) }),
    "lib.ts": (real) => ({ ...real, requireUser: async (ctx: { db: { get: (id: string) => Promise<unknown> } }) => ctx.db.get(me) }),
    "permissions.ts": (real) => ({ ...real, requireWriteAccess: async () => undefined }),
  })["callImports.ts"]!;
  const call = (id: string, meeting: string, over: Record<string, unknown> = {}) => ({ _id: id, orgId: "org", ownerId: "rep", title: id, transcriptText: "words", meetingStreamId: meeting, sourceMetadata: { broughtIn: true, meetingStreamId: meeting, ...over } });
  const db = memoryDb({
    canonEntities: ["m1", "m2", "m3", "m4"].map((_id) => ({ _id })),
    users: [{ _id: "rep", orgId: "org", role: "rep", isActive: true }, { _id: "colleague", orgId: "org", role: "rep", isActive: true }],
    callRecordings: [
      call("alone", "m1"), call("joined", "m2", { joinedMeeting: true }), call("onCalendar", "m3"), call("shared", "m4"),
      { _id: "note", orgId: "org", ownerId: "rep", title: "A Granola note", meetingStreamId: "m4", sourceMetadata: { meetingStreamId: "m4" } },
    ],
    calendarEventLinks: [{ _id: "link", orgId: "org", meetingStreamId: "m3" }],
    callTranscriptSegments: [{ _id: "s1", callId: "alone" }, { _id: "s2", callId: "note" }],
    callInsights: [{ _id: "i1", callId: "alone" }], callSuggestions: [{ _id: "g1", callId: "alone" }], facts: [], patchPlans: [],
  });
  const take = (callId: string) => remove!.handler({ db, scheduler: { runAfter: async () => undefined } }, { callId });

  me = "colleague";
  await assert.rejects(take("alone"));
  me = "rep";
  await assert.rejects(take("note"), "a notetaker's call goes with its connection");
  for (const id of ["alone", "joined", "onCalendar", "shared"]) await take(id);
  assert.deepEqual(db.rows("callRecordings").map((r) => r._id), ["note"]);
  assert.deepEqual([db.rows("callTranscriptSegments").map((r) => r._id), db.rows("callInsights").length, db.rows("callSuggestions").length], [["s2"], 0, 0]);
  assert.deepEqual(deleted, ["meeting:delete:m1"]);
});

test("a call's words go to no teammate's agent, and only someone who may read a call takes a colleague's out", async () => {
  let agent: string | null = null;
  let me = "owner";
  const deleted: string[] = [];
  let hidden: string[] = [];
  const mods = loadConvex(["callImports.ts", "callIntelligence.ts", "tamSuggestions.ts"], {
    "objects.ts": (real) => ({ ...real, recordVisibleTo: async (_c: unknown, _a: unknown, _o: unknown, id: string) => id !== "unseen", view: async () => ({ streamId: "m", object: "meeting", lifecycle: { status: "active" }, values: { title: "Intro" } }),
      saveAsCaller: async (_c: unknown, _u: unknown, _o: string, cmd: { streamId: string }) => (deleted.push(cmd.streamId), { status: "applied", shard: 0, seq: 1 }) }),
    "lib.ts": (real) => {
      const user = async (ctx: { db: { get: (id: string) => Promise<unknown> } }) => ctx.db.get(me);
      return { ...real, requireUser: user, getCurrentUser: user, memberInOrg: user, agentClientOf: async () => agent };
    },
    "permissions.ts": (real) => ({
      ...real, requireWriteAccess: async () => undefined, unrestrictedUser: async (ctx: { db: { get: (id: string) => Promise<unknown> } }) => ctx.db.get(me),
      accessFor: async (_c: unknown, user: { _id: string; role: string }) => accessOf({ userId: user._id, role: user.role as "rep", teams: [], rules: [
        { object: "call", visibility: user._id === "narrow" ? "own" : "all" },
        { object: "meeting", delete: user._id !== "keeper", fields: hidden.map((apiName) => ({ apiName, level: "hidden" as const })) },
      ] }),
    }),
  });
  const { forMeeting, saying, remove } = mods["callImports.ts"]!;
  const call = (id: string, ownerId: string, over = {}) => ({ _id: id, orgId: "org", ownerId, title: id, transcriptText: "Priya: payroll takes a week", meetingStreamId: "m", sourceMetadata: { broughtIn: true, meetingStreamId: "m", ...over } });
  const db = memoryDb({
    users: ["owner", "mate", "narrow", "keeper"].map((_id) => ({ _id, orgId: "org", role: _id === "owner" ? "rep" : "manager", isActive: true })),
    callRecordings: [call("theirs", "owner"), call("kept", "keeper", { meetingStreamId: "m9" }), call("onUnseen", "owner", { meetingStreamId: "unseen" })],
    callInsights: [{ _id: "i", orgId: "org", callId: "theirs", type: "pain_point", status: "open", text: "payroll", evidence: "payroll takes a week" }],
    tamSuggestionRuns: [{ _id: "byOwner", orgId: "org", createdBy: "owner" }, { _id: "byMate", orgId: "org", createdBy: "mate" }],
    canonEntities: ["m", "m9", "unseen"].map((_id) => ({ _id })), integrations: [], callTranscriptSegments: [], callSuggestions: [], calendarEventLinks: [], researchSessions: [], tamSegments: [], deals: [],
  });
  const search = { ...db, query: (table: string) => ({ ...db.query(table as never) as object, withSearchIndex: () => ({ take: async () => db.rows("callRecordings").filter((r) => r._id === "theirs") }) }) };
  const ctx = { db, scheduler: { runAfter: async () => undefined } };
  const reads = async () => [
    (await forMeeting!.handler(ctx, { meetingId: "m" })).some((c: { id: string }) => c.id === "theirs"),
    (await saying!.handler({ db: search }, { orgId: "org", userId: me, q: "payroll", admitted: [] })).value.length > 0,
    await mods["callIntelligence.ts"]!.getCall!.handler(ctx, { callId: "theirs" }) !== null,
  ];

  assert.deepEqual(await reads(), [true, true, true]);
  agent = "an-agent";
  assert.deepEqual(await reads(), [true, true, true], "their own agent runs on their own plan");
  me = "mate";
  assert.deepEqual(await reads(), [false, false, false], "a teammate's agent runs on the teammate's");
  agent = null;
  assert.deepEqual(await reads(), [true, true, true], "a teammate who may read the call reads it on the screen");
  /** Whether getting ready for a meeting says this one has a transcript, and whether the questions their AI plan suggests read it. */
  const ready = async () => Promise.all([false, true].map(async (forPlan) => (await mods["callImports.ts"]!.wordsOn!.handler(ctx, { meetingIds: ["m"], forPlan, admitted: [] })).value.length));
  assert.deepEqual(await ready(), [1, 0]);
  me = "owner";
  assert.deepEqual(await ready(), [1, 1]);
  me = "mate";
  hidden = ["notes"];
  assert.deepEqual(await ready(), [0, 0]);
  assert.deepEqual((await reads()).slice(0, 2), [false, false], "a role that hides what was said in a meeting");
  hidden = ["title"];
  const { before } = mods["callImports.ts"]!;
  assert.equal((await before!.handler(ctx, { orgId: "org", userId: me, keys: [], meetingId: "m", admitted: [] })).value.meeting.title, null, "nor is a hidden title shown before a call is brought in to the meeting");
  hidden = [];
  const insights = async (runId: string) => (await mods["tamSuggestions.ts"]!.context!.handler(ctx, { runId })).callInsights.length;
  assert.deepEqual([await insights("byOwner"), await insights("byMate")], [1, 0]);

  // The same text brought in twice at once: the second finds the first on its meeting, and leaves it there.
  assert.equal(await mods["callImports.ts"]!.forgetMeeting!.handler(ctx, { orgId: "org", userId: "owner", callId: "theirs" }), false);
  assert.equal((await db.get("theirs"))?.meetingStreamId, "m");

  me = "narrow";
  await assert.rejects(remove!.handler(ctx, { callId: "theirs" }));
  me = "keeper";
  await remove!.handler(ctx, { callId: "kept" });
  me = "mate";
  await remove!.handler(ctx, { callId: "onUnseen" });
  assert.deepEqual([db.rows("callRecordings").map((r) => r._id), deleted], [["theirs"], []], "the words go; a meeting their role may not delete, or does not see, stays");

  // Two people bring the same text in at once: it stays the first one's.
  await db.patch("theirs", { externalCallId: "k" });
  await assert.rejects(mods["callIntelligence.ts"]!.importProviderTranscript!.handler(ctx, { orgId: "org", provider: "manual", externalCallId: "k", ownerId: "mate", title: "Intro", transcriptText: "words", sourceMetadata: { broughtIn: true } }));
});
