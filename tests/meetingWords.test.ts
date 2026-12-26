/**
 * A meeting's title, notes and location (convex/lib/meetingWords.ts) reach only someone who sees everyone and everything
 * the meeting is linked to, whichever way they ask. Every public read and write of a record runs here for real
 * (tests/convexHandlers.ts), on the in-Convex record store: a new way to read a meeting belongs in `everyRead`.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { accessOf, type ObjectRule } from "../convex/lib/access.ts";
import { resolveObjectDef, STANDARD_OBJECTS } from "../convex/lib/objects/registry.ts";
import { createFakeRecordClient, createMemoryRecordStore } from "../convex/lib/recordClient.ts";
import { scopedRecordClient } from "../convex/lib/scopedRecordClient.ts";
import { loadConvex, memoryDb } from "./convexHandlers.ts";

const ORG = "organizations:org", AVERY = "users:avery", JORDAN = "users:jordan", RILEY = "users:riley";
let userId = RILEY;
let db: ReturnType<typeof memoryDb>;
const signedIn = async () => db.get(userId);
const M = loadConvex(["objects.ts", "records.ts", "recordChanges.ts", "activityTargets.ts", "permissions.ts", "ledgerFeed.ts", "callImports.ts", "dealCommittee.ts", "granola.ts", "dealGaps.ts", "callSuggestions.ts", "moduleActivityContent.ts", "moduleMe.ts", "lib/modules/transcripts.ts"], {
  "lib.ts": (real) => ({ ...real, getCurrentUser: signedIn, requireUser: signedIn, agentClientOf: async () => null, currentPairing: async () => null }),
}, { process: { env: {} } });
const run = (ref: unknown, args: unknown): Promise<any> => {
  const [file, name] = String(ref).replace(/^(internal|api)\./, "").split(".");
  const fn = M[`${file}.ts`]?.[name];
  assert.ok(fn, `${String(ref)} is not loaded`);
  return fn.handler(ctx, args);
};
const ctx = { get db() { return db; }, scheduler: { runAfter: async () => null }, runQuery: run, runMutation: run, runAction: run };
const plain = (value: unknown) => JSON.parse(JSON.stringify(value ?? null));
const as = async (who: string, ref: string, args: object) => { userId = who; return plain(await run(ref, args)); };

/** Avery sees her own companies, people and deals; the rest are Jordan's. */
const OWN: ObjectRule[] = ["account", "contact", "deal"].map((object) => ({ object, visibility: "own", unowned: false }));

/** The meetings, by what they are linked to, and whether Avery may read their words. */
async function workspace(rules = OWN) {
  const party = (id: string, name: string, ownerId: string, extra: object = {}) => ({ id, name, fullName: name, domain: `${id}.example`, email: `${id}@x.example`, fit: 0, status: "new", segmentIds: [], source: "csv", version: 1, updatedAt: 1, ownerId, ...extra });
  const stream = (id: string, table: string, entityType: string) => ({ _id: `canonEntities:${id}`, orgId: ORG, entityType, projectionTable: table, projectionId: `deals:${id}`, createdAt: 1 });
  const person = (id: string, into?: string) => ({ _id: `canonEntities:${id}`, orgId: ORG, entityType: "contact", projectionTable: "recordContacts", projectionId: id, createdAt: 1, ...(into ? { mergedInto: `canonEntities:${into}` } : {}) });
  db = memoryDb({
    organizations: [{ _id: ORG }],
    users: [{ _id: AVERY, orgId: ORG, role: "rep", isActive: true, name: "Avery", email: "avery@us.example" }, { _id: JORDAN, orgId: ORG, role: "rep", isActive: true, name: "Jordan", email: "jordan@us.example" }, { _id: RILEY, orgId: ORG, role: "admin", isActive: true, name: "Riley", email: "riley@us.example" }],
    rolePermissions: [{ _id: "rolePermissions:rep", orgId: ORG, role: "rep", rules }],
    objectDefs: [{ _id: "objectDefs:meeting", orgId: ORG, apiName: "meeting", registryVersion: 1, customFields: [{ apiName: "custom.champion", fieldId: "fld_champion", label: "Champion", type: "lookup", lookupTo: "contact" }] }],
    canonEntities: [stream("mine", "deals", "opportunity"), stream("theirs", "deals", "opportunity"), person("con_sam"), person("con_dana"), person("con_lost1", "con_sam"), person("con_lost2", "con_dana")],
    deals: [{ _id: "deals:mine", orgId: ORG, name: "Mine", primaryRepId: AVERY }, { _id: "deals:theirs", orgId: ORG, name: "Theirs", primaryRepId: JORDAN }],
  });
  userId = RILEY;
  await run("records.fakePutAccounts", { ws: ORG, rows: [party("acc_atlas", "Atlas", AVERY), party("acc_north", "Northstar", JORDAN)] });
  await run("records.fakePutContacts", { ws: ORG, rows: [party("con_sam", "Sam", AVERY, { accountId: "acc_atlas" }), party("con_dana", "Dana", JORDAN), party("con_pat", "Pat", AVERY, { accountId: "acc_north" }), party("con_old", "Olga", AVERY, { deletedAt: 5 }), party("con_solo", "Sol", AVERY)] });
  const cases: Array<[values: object, also: string[], readable: boolean]> = [
    [{ contactId: "con_sam", accountId: "acc_atlas", dealId: "canonEntities:mine" }, ["con_sam", "acc_atlas"], true],
    [{}, [], true],
    [{ contactId: "con_old" }, [], true],
    [{ contactId: "con_dana" }, [], false],
    [{ accountId: "acc_north" }, [], false],
    [{ dealId: "canonEntities:theirs" }, [], false],
    [{ contactId: "con_pat" }, [], false],
    [{ contactId: "con_sam" }, ["con_dana"], false],
    [{ contactId: "con_sam" }, ["canonEntities:theirs"], false],
    [{ contactId: "con_gone" }, [], false],
    [{ contactId: "con_sam" }, [...Array.from({ length: 12 }, () => "con_sam"), "con_dana"], false],
    [{ contactId: "con_solo" }, [], true],
    [{ contactId: "con_sam", "custom.champion": "con_dana" }, [], false],
    // Merged into someone they see, and into someone they don't.
    [{ contactId: "con_lost1" }, [], true],
    [{ contactId: "con_lost2" }, [], false],
  ];
  const meetings: Array<{ id: string; word: string; readable: boolean; inText: boolean }> = [];
  for (const [i, [values, also, readable]] of cases.entries()) {
    const word = `vendome${i}x`;
    // Saved as a sync saves it: a person's own save refuses an id that names nothing.
    const { results } = await run("objects.importBatch", { orgId: ORG, object: "meeting", sourceRef: "calendar", actorId: "calendar", records: [{ externalId: word, values: { title: `Title ${word}`, notes: `Notes ${word}`, location: `Room ${word}`, startAt: 1_800_000_000_000 + i, ...values } }] });
    const id = results[0].result.streamId as string;
    // Opened and edited since, so it is listed (records.ts convexFakeObjectSource).
    await run("objects.write", { object: "meeting", streamId: id, values: { outcome: "scheduled" } });
    for (const [n, toId] of also.entries()) await db.insert("associations", { _id: `associations:${i}.${n}`, orgId: ORG, association: "activity_target", fromId: id, toId, active: true, createdAt: 1 });
    // A text hit opens the live record it is about: these are about one that is archived, gone or on no list.
    meetings.push({ id, word, readable, inText: !/con_old|con_gone|con_lost|:theirs/.test(JSON.stringify(values)) });
  }
  return meetings;
}

const page = { numItems: 25, cursor: null };
/** What `who` is answered about one meeting, by each public read of a record. */
const everyRead = async (who: string, { id, word }: { id: string; word: string }): Promise<Record<string, unknown>> => ({
  list: (await as(who, "objects.list", { object: "meeting", filter: [{ field: "id", op: "eq", value: id }] })).rows,
  read: await as(who, "objects.read", { id }),
  readMany: await as(who, "objects.readMany", { ids: [id] }),
  search: (await as(who, "objects.search", { q: word })).hits,
  searchText: (await as(who, "objects.searchText", { q: word })).hits,
});
/** The reads no action admits, and those of what a meeting used to say: a role some meeting's words are withheld from gets none of any. */
const liveReads = async (who: string, { id }: { id: string }): Promise<Record<string, any>> => ({
  get: await as(who, "objects.get", { streamId: id }), hotRows: (await as(who, "objects.hotRows", { streamIds: [id] }))[0],
  history: (await as(who, "objects.history", { streamId: id, paginationOpts: page })).page,
  historyScoped: (await as(who, "objects.historyScoped", { streamId: id, paginationOpts: page })).page,
  changes: (await as(who, "recordChanges.list", { from: "start", limit: 200 })).changes.filter((c: { id: string }) => c.id === id),
});

test("a meeting's own words reach only someone who sees all it is linked to, whichever way it is read", async () => {
  const meetings = await workspace();
  for (const m of meetings) {
    const reads = async (who: string) => { const { searchText, ...rest } = await everyRead(who, m); return m.inText ? { ...rest, searchText } : rest; };
    for (const [way, answer] of Object.entries(await reads(AVERY))) assert.equal(JSON.stringify(answer).includes(m.word), m.readable, `${way} of ${m.word}`);
    for (const [way, answer] of Object.entries({ ...await reads(RILEY), ...await liveReads(RILEY, m) })) assert.ok(JSON.stringify(answer).includes(m.word), `${way} of ${m.word} by an admin`);
    const live = await liveReads(AVERY, m);
    assert.doesNotMatch(JSON.stringify(live), /vendome/);
    // The meeting itself still stands, by its time and outcome.
    assert.deepEqual([live.get.withheld, live.get.title, live.get.values.outcome, live.history.length, live.historyScoped.length, live.changes.length], [true, "Meeting", "scheduled", 2, 2, 2]);
    assert.equal((await as(AVERY, "objects.read", { id: m.id })).withheld ?? false, !m.readable);
  }
});

test("which meetings match or come first tells a role nothing of the words withheld from it", async () => {
  await workspace();
  for (const req of [{ filter: [{ field: "title", op: "contains", value: "vendome" }] }, { filter: [{ field: "notes", op: "notEmpty" }] }, { sort: { field: "location", dir: "asc" } }, { filter: [{ field: "recordTitle", op: "contains", value: "vendome" }] }, { sort: { field: "recordTitle", dir: "asc" } }])
    await assert.rejects(as(AVERY, "objects.list", { object: "meeting", ...req }), /doesn't show every meeting's/);
  for (const field of ["title", "recordTitle"]) await assert.rejects(as(AVERY, "objects.groups", { object: "meeting", group: { field } }), /doesn't show every meeting's/);
  // Most of what matches is not theirs: as many as they asked for still come.
  assert.equal((await as(AVERY, "objects.search", { q: "vendome", limit: 3 })).hits.length, 3);
  assert.equal((await as(RILEY, "objects.list", { object: "meeting", sort: { field: "title", dir: "asc" } })).rows.length, 15);
});

test("nobody writes over a meeting's words, or changes whom it is with, without having read them", async () => {
  const meetings = await workspace();
  const [mine, , , hidden] = meetings;
  const values = { title: "Mine now" }, relink = { contactId: "con_sam" };
  for (const change of [values, relink, { "custom.champion": "con_sam" }]) {
    await assert.rejects(as(AVERY, "objects.writeScoped", { object: "meeting", streamId: hidden.id, values: change }), /doesn't show all of this meeting/);
    await assert.rejects(as(AVERY, "objects.write", { object: "meeting", streamId: hidden.id, values: change }), /doesn't show all of this meeting/);
    await assert.rejects(as(AVERY, "objects.bulkScoped", { object: "meeting", op: "update", streamIds: [mine.id, hidden.id], values: change }), /doesn't show all of this meeting/);
  }
  const rows = await as(AVERY, "objects.updateRowsScoped", { object: "meeting", rows: [{ id: hidden.id, values }, { id: mine.id, values }] });
  assert.deepEqual(rows.results.map((r: { result: { status: string } }) => r.result.status), ["invalid", "applied"]);
  assert.equal((await as(AVERY, "objects.writeScoped", { object: "meeting", streamId: hidden.id, values: { outcome: "completed" } })).status, "applied");
  assert.equal((await as(RILEY, "objects.get", { streamId: hidden.id })).values.title, `Title ${hidden.word}`);
});

test("a role no record is hidden from reads every meeting, and one that can't read people or a link reads none", async () => {
  const [mine, , , other] = await workspace([{ object: "contact", fields: [{ apiName: "phone", level: "hidden" }] }]);
  for (const m of [mine, other]) for (const answer of Object.values({ ...await everyRead(AVERY, m), ...await liveReads(AVERY, m) })) assert.ok(JSON.stringify(answer).includes(m.word));
  for (const rule of [{ object: "contact", read: false }, { object: "meeting", fields: [{ apiName: "dealId", level: "hidden" as const }] }]) {
    const [first] = await workspace([rule]);
    for (const answer of Object.values(await everyRead(AVERY, first))) assert.ok(!JSON.stringify(answer).includes(first.word));
  }
});

test("a hidden company still withholds the words from a role that can't read whose company a person's is", async () => {
  const meetings = await workspace([...OWN.filter((r) => r.object !== "contact"), { object: "contact", visibility: "own", unowned: false, fields: [{ apiName: "accountId", level: "hidden" }] }]);
  for (const m of [meetings[0], meetings[6]]) assert.equal((await as(AVERY, "objects.read", { id: m.id })).withheld ?? false, !m.readable, m.word);
});

test("a meeting linked to someone hidden after it was judged is judged again", async () => {
  const [mine] = await workspace();
  const [parties] = await run("activityTargets.partiesOfMeetings", { orgId: ORG, accesses: [accessOf({ userId: AVERY, role: "rep", rules: OWN })], ids: [mine.id] });
  assert.equal(parties.unseen, false);
  const admitted = [parties.key];
  const read = async () => (await as(AVERY, "objects.readStreams", { ids: [mine.id], admitted })).value[0].record;
  assert.equal((await read()).title, `Title ${mine.word}`);
  await db.insert("associations", { _id: "associations:late", orgId: ORG, association: "activity_target", fromId: mine.id, toId: "con_dana", active: true, createdAt: 2 });
  assert.equal((await read()).withheld, true);
  await assert.rejects(as(AVERY, "objects.writeAdmitted", { object: "meeting", streamId: mine.id, values: { notes: "Over it" }, admitted }), /doesn't show all of this meeting/);
});

test("a recorded call is read only by someone who may read its meeting's words, whichever way it is asked for", async () => {
  const meetings = await workspace();
  const streams = meetings.map((m) => m.id);
  // Each filed on Avery's own deal, by which her role sees that it is there. Only the first is her own call.
  for (const [i, m] of meetings.entries()) await db.insert("callRecordings", {
    _id: `callRecordings:${i}`, orgId: ORG, provider: "granola", externalCallId: `k${i}`, ownerId: JORDAN, dealId: "deals:mine", title: `Call ${m.word}`, transcriptText: `Said ${m.word}`,
    callDate: new Date(Date.now() - 1000).toISOString(), recordingUrl: `https://notes.example/${m.word}`, participants: [{ email: "avery@us.example" }, { email: `${m.word}@buyer.example` }], meetingStreamId: m.id, sourceMetadata: { broughtIn: true, meetingStreamId: m.id }, createdAt: 1, updatedAt: 1,
  });
  const user = db.query.bind(db);
  // The search index, which the in-memory store has none of: the calls whose text holds the word.
  db.query = ((table: string) => ({ ...(user(table as never) as object), withSearchIndex: (_: string, build: (x: unknown) => unknown) => { let q = ""; const x = { search: (_f: string, words: string) => { q = words; return x; }, eq: () => x }; build(x); return { take: async () => db.rows("callRecordings").filter((r) => String(r.transcriptText).includes(q)) }; } })) as never;
  const access = (who: string) => accessOf({ userId: who, role: who === RILEY ? "admin" : "rep", rules: who === RILEY ? [] : OWN });
  const admittedFor = async (who: string) => { userId = who; const client = (M["records.ts"]!.callerClient as unknown as (...a: unknown[]) => { meetingWords: (ws: string, ids: string[]) => Promise<Map<string, { key: string }>> })(ctx, { orgId: ORG, access: access(who) }); return [...(await client.meetingWords(ORG, streams)).values()].map((k) => k.key); };
  const reads = async (who: string, i: number, admitted: string[]): Promise<Record<string, unknown>> => {
    const { id, word } = meetings[i], callId = `callRecordings:${i}`;
    const recording = { orgId: ORG, access: access(who), admitted };
    return {
      page: await as(who, "callImports.forMeetingScoped", { meetingId: id }),
      status: await as(who, "callImports.statusScoped", { callId }),
      again: (await as(who, "callImports.before", { orgId: ORG, userId: who, keys: [`k${i}`], admitted })).value.call,
      search: (await as(who, "callImports.saying", { orgId: ORG, userId: who, q: word, admitted })).value,
      brief: (await as(who, "callImports.wordsOn", { meetingIds: [id], forPlan: false, admitted })).value.map(() => word),
      granola: (await as(who, "granola.meetingsScoped", {})).filter((m: { id: string }) => m.id === callId),
      recordings: (await as(who, "moduleActivityContent.recordingsOf", { ...recording, dealIds: ["deals:mine"], since: null })).value.filter((r: { id: string }) => r.id === callId),
      gaps: (await as(who, "dealGaps.sourcesOf", { orgId: ORG, userId: who, dealId: "deals:mine", planOf: JORDAN, access: access(who), admitted })).value.filter((s: { id: string }) => s.id === callId),
      me: (await as(who, "moduleMe.snapshot", { orgId: ORG, userId: who, admitted })).rows.filter((r: { email: string }) => r.email.startsWith(word)),
    };
  };
  const avery = await admittedFor(AVERY);
  for (const [i, m] of meetings.entries()) {
    for (const [way, answer] of Object.entries(await reads(AVERY, i, avery))) assert.equal(JSON.stringify(answer).includes(m.word), m.readable, `${way} of ${m.word}`);
    const { me: _attended, ...admin } = await reads(RILEY, i, []);
    for (const [way, answer] of Object.entries(admin)) assert.ok(JSON.stringify(answer).includes(m.word), `${way} of ${m.word} by an admin`);
    // With nothing admitted a query names nothing, and says to ask an action.
    for (const [way, answer] of Object.entries(await reads(AVERY, i, []))) if (!["page", "status", "granola"].includes(way)) assert.ok(!JSON.stringify(answer).includes(m.word), `${way} of ${m.word}, not admitted`);
    assert.equal(await as(AVERY, "callImports.forMeetingLive", { meetingId: m.id }), null);
    // Pages opened before these take a list, not null.
    for (const old of [await as(AVERY, "callImports.forMeeting", { meetingId: m.id }), await as(AVERY, "granola.meetings", {})]) assert.ok(Array.isArray(old) && !JSON.stringify(old).includes(m.word));
  }
  // Whether the picker's query must ask doesn't tell which hidden title a search matched.
  const { callReader, pickCalls } = M["lib/modules/transcripts.ts"] as unknown as typeof import("../convex/lib/modules/transcripts.ts");
  const asks = async (q: string) => { const reader = callReader(ctx as never, ORG as never, access(AVERY)); await pickCalls(ctx as never, reader, q); return reader.pending.length; };
  assert.ok(await asks("nowhere") > 0);
  assert.equal(await asks("nowhere"), await asks(meetings.find((m) => !m.readable)!.word));
  // The page says that a call is there and left out, not that nobody added one.
  const hidden = meetings.findIndex((m) => !m.readable);
  const [left] = await as(AVERY, "callImports.forMeetingScoped", { meetingId: meetings[hidden].id });
  assert.deepEqual([left.title, left.text, left.withheld, left.canRemove], ["Meeting", "", true, false]);

  // A meeting that someone hidden joins after it was judged is judged again, by its text as by its listing.
  const content = async () => as(AVERY, "moduleActivityContent.recordingContent", { orgId: ORG, id: "callRecordings:0", access: { ...access(AVERY), userId: JORDAN }, admitted: avery });
  assert.match((await content()).transcript, /vendome0x/);
  await db.insert("associations", { _id: "associations:late", orgId: ORG, association: "activity_target", fromId: meetings[0].id, toId: "con_dana", active: true, createdAt: 2 });
  assert.equal(await content(), null);
});

test("what a call suggested names the call only to its owner, or to someone who may read it", async () => {
  const meetings = await workspace();
  const hidden = meetings.find((m) => !m.readable)!;
  const word = hidden.word;
  await db.insert("callRecordings", { _id: "callRecordings:c", orgId: ORG, provider: "granola", ownerId: JORDAN, dealId: "deals:mine", title: `Call ${word}`, transcriptText: "x", recordingUrl: `https://notes.example/${word}`, meetingStreamId: hidden.id, createdAt: 1, updatedAt: 1 });
  const suggestion = { orgId: ORG, userId: AVERY, callId: "callRecordings:c", kind: "contact", values: { name: "Bo" }, evidence: `Meeting ${word}`, status: "pending", createdAt: 1 };
  await db.insert("callSuggestions", { _id: "callSuggestions:deal", ...suggestion, dealId: "canonEntities:mine", via: "call" });
  await db.insert("callSuggestions", { _id: "callSuggestions:call", ...suggestion });
  const shown = async (who: string) => { const gaps = await as(who, "dealGaps.forDeal", { streamId: "canonEntities:mine" }); return [JSON.stringify(gaps).includes(word), gaps.suggestions.length]; };
  const groups = async () => JSON.stringify((await as(AVERY, "callSuggestions.mine", {})).groups);
  assert.deepEqual([await shown(AVERY), await shown(RILEY)], [[false, 1], [true, 1]]);
  assert.ok((await groups()).includes("From a meeting") && !(await groups()).includes(word));
  const lead = async () => JSON.stringify((await as(AVERY, "callSuggestions.forIdentify", { orgId: ORG, userId: AVERY, id: "callSuggestions:call", admitted: [] })).value);
  assert.ok(!(await lead()).includes(word));
  // Her own call's suggestions are her to-dos, and say where they came from.
  await db.patch("callRecordings:c", { ownerId: AVERY });
  assert.equal((await groups()).split(word).length > 3, true);
  assert.deepEqual(await shown(AVERY), [true, 1]);
  // But its words go to no research, nor into new proposals.
  await db.patch("callSuggestions:call", { values: { name: "Bo", email: "bo@home.example" } });
  const { value } = await as(AVERY, "callSuggestions.forIdentify", { orgId: ORG, userId: AVERY, id: "callSuggestions:call", admitted: [] });
  assert.deepEqual([value.meeting.title, value.meeting.transcript], ["Meeting", null]);
  const sources = await as(AVERY, "dealGaps.sourcesOf", { orgId: ORG, userId: AVERY, dealId: "deals:mine", access: accessOf({ userId: AVERY, role: "rep", rules: OWN }), admitted: [] });
  assert.deepEqual(sources.value.filter((s: { kind: string }) => s.kind === "call"), []);
  // One found for whoever had the deal before is not hers to read.
  for (const id of ["callSuggestions:deal"]) await db.patch(id, { userId: JORDAN });
  assert.deepEqual([await shown(AVERY), await shown(RILEY)], [[false, 0], [true, 1]]);
});

test("meetings a role can't read the words of take no other record's place among a search's hits", async () => {
  const withheld = { object: "meeting", version: 1, status: "active" as const, title: "Acme", createdAt: 1, updatedAt: 9, deletedAt: null };
  const rows = [...Array.from({ length: 60 }, (_, i) => ({ ...withheld, id: `m${i}`, values: {} })), { ...withheld, object: "deal", id: "d", title: "Acme deal", updatedAt: 1, values: { ownerId: AVERY } }];
  const client = scopedRecordClient(createFakeRecordClient({ store: createMemoryRecordStore(), objects: { rows: async (_ws, objects) => ({ rows: rows.filter((r) => !objects || objects.includes(r.object)), defs: [], heads: {} }) } }),
    [accessOf({ userId: AVERY, role: "rep", rules: OWN })], async () => ({ field: "id", owners: ["d"], unowned: false }), undefined, { parties: async (ids) => ids.map((id) => ({ id, key: id, accounts: [], contacts: ["con_dana"], unseen: false, says: { title: "Acme", values: {} } })), survivors: async () => [] });
  assert.deepEqual((await client.searchObjects(ORG, { q: "acme" })).hits.map((h) => h.id), ["d"]);
});

test("a meeting is shown and found by what it said when it was judged, not by an older copy of it", async () => {
  const old = { object: "meeting", id: "m", version: 1, status: "active" as const, title: "Acme with Dana", createdAt: 1, updatedAt: 9, deletedAt: null, values: { title: "Acme with Dana", notes: "Dana is leaving", outcome: "scheduled" } };
  const defs = [resolveObjectDef(STANDARD_OBJECTS.meeting)];
  // Relinked and rewritten in one save, which the record service has not applied yet.
  const client = scopedRecordClient(createFakeRecordClient({ store: createMemoryRecordStore(), objects: { rows: async () => ({ rows: [old], defs, heads: {} }) } }),
    [accessOf({ userId: AVERY, role: "rep", rules: OWN })], async () => ({ field: "id", owners: [], unowned: false }), async () => defs,
    { parties: async (ids) => ids.map((id) => ({ id, key: id, accounts: [], contacts: [], unseen: false, says: { title: "Kickoff", values: { title: "Kickoff", notes: "Agenda", location: null } } })), survivors: async () => [] });
  const [row] = (await client.listObjects(ORG, "meeting", {})).rows;
  assert.deepEqual([row.title, row.values.title, row.values.notes, row.values.outcome], ["Kickoff", "Kickoff", "Agenda", "scheduled"]);
  assert.deepEqual((await client.searchObjects(ORG, { q: "dana" })).hits, []);
  assert.deepEqual((await client.searchText(ORG, { q: "leaving" }))?.hits, []);
});
