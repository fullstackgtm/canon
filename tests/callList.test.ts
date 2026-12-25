import assert from "node:assert/strict";
import test from "node:test";
import { accessOf, type ObjectRule } from "../convex/lib/access.ts";
import { asksForCall, rankCalls, type CallFacts } from "../convex/lib/callList.ts";
import { stageUndo } from "../convex/lib/dealReview.ts";
import { withStageOutcome } from "../convex/lib/pipelines.ts";
import { createFakeRecordClient, createMemoryRecordStore } from "../convex/lib/recordClient.ts";
import type { AccountRow, ContactRow } from "../convex/lib/recordContract.ts";
import { scopedRecordClient } from "../convex/lib/scopedRecordClient.ts";
import { loadConvex, memoryDb } from "./convexHandlers.ts";

const NOW = Date.UTC(2026, 11, 24, 18);
const DAY = 86_400_000;
const TODAY = "2026-12-24";
const deal = (id: string, extra: Partial<CallFacts> = {}): CallFacts => ({ id, amount: null, currency: "USD", probability: 0.5, notes: [], task: null, lastContactAt: null, meetingAt: null, triedAt: null, noNumber: false, doNotCall: false, ...extra });

test("a note asks for a call only in its own words, and never when it says not to", () => {
  for (const note of ["Wants call before Friday", "Met at the show. Asked for a quick call.", "Please call Dana", "Call back", "Decision by Friday"]) assert.ok(asksForCall(note), note);
  assert.equal(asksForCall("Referral from Dan. Wants a call before Friday."), "Wants a call before Friday.");
  for (const note of ["Not interested in a call until March", "Doesn’t want a call", "Called on Monday", "Sent pricing", "Call went to voicemail", "Do not call. Call back only if they email first."]) assert.equal(asksForCall(note), null, note);
});

test("calls come due follow-ups first, then notes that ask, then value for the stage; handled and do-not-call last", () => {
  const ranked = rankCalls([
    deal("blocked", { amount: 9e6, doNotCall: true }),
    deal("planned", { amount: 8e6, task: { subject: "Call", dueDate: "2026-12-29" } }),
    deal("spoke-today", { amount: 7e6, lastContactAt: NOW }),
    deal("meeting-ahead", { amount: 6e6, notes: [{ text: "Wants call before Friday", at: NOW - 1000 }], meetingAt: NOW + DAY }),
    deal("bare"),
    deal("due-no-number", { noNumber: true, task: { subject: "Call", dueDate: TODAY } }),
    deal("no-number", { amount: 9e6, noNumber: true }),
    deal("likely", { amount: 1e6, probability: 0.9 }),
    deal("large", { amount: 2e6, probability: 0.1 }),
    deal("asked", { notes: [{ text: "Wants call before Friday", at: NOW - 9 * DAY }] }),
    deal("answered", { amount: 5, notes: [{ text: "Wants call before Friday", at: NOW - 9 * DAY }], lastContactAt: NOW - 5 * DAY }),
    deal("asked-again", { amount: 1, notes: [{ text: "Wants call before Friday", at: NOW - 1000 }], lastContactAt: NOW - DAY }),
    deal("due", { task: { subject: "Call", dueDate: TODAY } }),
  ], TODAY, NOW);
  assert.deepEqual(ranked.map((r) => [r.id, r.reason]), [
    ["due", "due"], ["asked-again", "asked"], ["asked", "asked"], ["likely", "value"], ["large", "value"], ["answered", "value"], ["bare", "none"],
    ["planned", "handled"], ["spoke-today", "handled"], ["meeting-ahead", "handled"], ["due-no-number", "due"], ["no-number", "value"], ["blocked", "blocked"],
  ]);
  assert.equal(ranked.find((r) => r.id === "bare")!.quote, null);
});

test("contact on record never moves a row up, so a list goes on to people nobody has called", () => {
  const person = (id: string, extra: Partial<CallFacts> = {}) => deal(id, { currency: null, ...extra });
  const ranked = rankCalls([
    person("spoke-3d", { lastContactAt: NOW - 3 * DAY }), person("spoke-9d", { lastContactAt: NOW - 9 * DAY }),
    person("no-answer", { triedAt: NOW - 1000 }), person("new"),
  ], TODAY, NOW);
  assert.deepEqual(ranked.map((r) => [r.id, r.reason]), [["new", "none"], ["spoke-9d", "value"], ["spoke-3d", "value"], ["no-answer", "none"]]);
});

type Values = Record<string, unknown>;
type Home = { startFrom?: string; of: string; partial: boolean; rows: Array<{ id: string; object: string; reason: string; company: { name: string } | null; person: { id: string } | null; phone: { number: string; of: string } | null; personMayCall?: boolean; lastContact: { with: string | null; onDeal: boolean } | null; tried: { with: string | null; onDeal: boolean } | null }> };

/** `forHome` as one member, over their open deals, a company of theirs with 30 people and another rep's company. */
async function home(options: Parameters<typeof load>[0] = {}): Promise<Home> {
  const { M, runQuery } = await load(options);
  return JSON.parse(JSON.stringify(await M["callList.ts"].forHome.handler({ runQuery }, { today: TODAY })));
}
async function load({ rules = [], doNotCall = [], unsubscribed = [], agent = false, calls = [], meetings = [], tasks = [], putOff = [], role = "rep", deals = [{ id: "small", companyId: "birch", amount: 100 }, { id: "big", companyId: "talewood", amount: 900 }], phone = "+1 415 555 0129", people = 30, onLost = [], office = "+1 415 555 0100" }: {
  rules?: ObjectRule[]; doNotCall?: string[]; unsubscribed?: string[]; agent?: boolean; calls?: Values[]; meetings?: Values[]; tasks?: Values[]; putOff?: Values[]; role?: "rep" | "manager"; deals?: Array<Values & { id: string }>; phone?: string; people?: number; onLost?: string[]; office?: string;
} = {}) {
  const store = createMemoryRecordStore();
  await store.putAccounts("org", [["birch", "u"], ["talewood", "peer"]].map(([id, ownerId]) =>
    ({ id, name: `${id} inc`, domain: `${id}.example`, phone: id === "birch" ? office : "+1 415 555 0200", ownerId, fit: 0, status: "new", segmentIds: [], source: "csv", updatedAt: 1, version: 1 }) as AccountRow));
  // Many colleagues with no number don't hide the one who has one.
  await store.putContacts("org", Array.from({ length: 30 }, (_, i) =>
    ({ id: `p${String(i).padStart(2, "0")}`, accountId: "birch", fullName: `Person ${i}`, ownerId: "u", status: "new", updatedAt: 100 - i, ...(i === 29 ? { phone } : {}) }) as ContactRow).slice(30 - people));
  const rows: Record<string, Array<{ id: string; values: Values }>> = {
    deal: deals.map(({ id, ...values }) => ({ id, title: id, status: "active", createdAt: 1, values: { isClosed: false, currency: "USD", probability: 0.5, stage: "proposal", ownerId: "u", ...values } })),
    call: calls.map((values, i) => ({ id: `call${i}`, title: "", status: "active", values })),
    task: tasks.map((values, i) => ({ id: `task${i}`, title: "", status: "active", values })),
    meeting: meetings.map((values, i) => ({ id: `meeting${i}`, title: "", status: "active", createdAt: 1, values })),
  };
  // One link field answers, as the service's filter does.
  const page = (object: string, filter: ReadonlyArray<{ field: string; op: string; value?: unknown }> = []) => {
    const link = filter.find((f) => f.op === "in");
    const start = object === "meeting" && filter.find((f) => f.field === "startAt");
    const kept = (rows[object] ?? []).filter((r) => (!start || (Number(r.values.startAt) > Number(start.value)) === (start.op === "gt")) && (!link || (link.value as unknown[]).includes(r.values[link.field]))
      && filter.every((f) => f.field !== "ownerId" || r.values.ownerId === f.value));
    return { rows: kept, total: kept.length, nextCursor: null, projectedThrough: {} };
  };
  const fake = createFakeRecordClient({ store });
  const access = accessOf({ userId: "u", role, rules });
  const client = scopedRecordClient({
    ...fake,
    listObjects: async (_ws, object, req) => (object === "deal" && req.filter?.some((f) => f.op === "empty") ? page("none") : page(object, req.filter)) as never,
    listBatch: async (_ws, queries) => queries.map((q) => page(q.object, q.body.filter)) as never,
  }, [access], async () => null);
  const M = loadConvex(["callList.ts", "suppressions.ts", "accountHandovers.ts", "dealReview.ts"], {
    "lib.ts": (real) => ({ ...real, agentClientOf: async () => (agent ? "claude" : null) }),
    "records.ts": (real) => ({ ...real, requireCaller: async () => ({ orgId: "org", userId: "u", role, access }), callerClient: () => client }),
  });
  const db = memoryDb({ suppressions: unsubscribed.map((value, i) => ({ _id: `suppressions:${i}`, orgId: "org", kind: "phone", value, source: "unsubscribe", state: "active", addedAt: 1, updatedAt: 1 })), dialerDoNotCall: doNotCall.map((number, i) => ({ _id: `dialerDoNotCall:${i}`, orgId: "org", number, addedAt: 1 })), dealReviews: putOff.map((row, i) => ({ _id: `dealReviews:${i}`, orgId: "org", userId: "u", ...row })) });
  const runQuery = async (ref: unknown, args: unknown) => {
    const name = String(ref);
    if (name.endsWith("checkIdentifiers")) return M["suppressions.ts"].checkIdentifiers.handler({ db }, args);
    if (name.endsWith("lostAtOf")) return (args as { people: Array<{ contactId: string }> }).people.map((p) => (onLost.includes(p.contactId) ? Date.now() - DAY : null));
    if (name.endsWith("putOffBy")) return M["dealReview.ts"].putOffBy.handler({ db }, args);
    if (name.endsWith("modelFor")) return { policy: {}, disabledRules: [] };
    return name.endsWith("forPeople") ? [] : name.endsWith("noteTimes") ? {} : null;
  };
  return { M, runQuery };
}
const ownCompanies: ObjectRule[] = [{ object: "account", visibility: "own", unowned: false }];

test("each deal shows the person with a number, else the company's own", async () => {
  assert.deepEqual((await home()).rows.map((r) => [r.id, r.person?.id ?? null, r.phone]), [
    ["big", null, { number: "+1 415 555 0200", of: "company" }],
    ["small", "p29", { number: "+1 415 555 0129", of: "person" }],
  ]);
});

test("a company the caller can't see shows nothing, and contact with it doesn't move the deal", async () => {
  const calls = [{ accountId: "talewood", callAt: Date.now(), outcome: "connected" }];
  assert.equal((await home({ calls })).rows.find((r) => r.id === "big")!.reason, "handled");
  const own = await home({ calls, rules: ownCompanies });
  const big = own.rows.find((r) => r.id === "big")!;
  assert.deepEqual(big, { ...big, reason: "value", company: null, phone: null, lastContact: null });
  assert.doesNotMatch(JSON.stringify(own), /talewood/);
});

test("a number on the do-not-call list is never offered, with or without an extension", async () => {
  for (const phone of ["+1 415 555 0129", "(415) 555-0129 x123"]) {
    const { rows } = await home({ phone, doNotCall: ["+14155550129", "+14155550100"] });
    assert.deepEqual(rows.map((r) => [r.id, r.reason, r.phone?.of ?? null]), [["big", "value", "company"], ["small", "blocked", null]], phone);
  }
});

test("an agent reads the list its person sees, in the same order, without a number only the person may call", async () => {
  for (const options of [{}, { deals: [] }]) {
    const unsubscribed = ["+14155550129"];
    const [person, agent] = [await home({ ...options, unsubscribed }), await home({ ...options, unsubscribed, agent: true })];
    const order = (list: Home) => [list.of, list.rows.map((r) => [r.id, r.reason, r.person?.id ?? null])];
    assert.deepEqual(order(agent), order(person));
    const p29 = (list: Home) => { const r = list.rows.find((row) => row.person?.id === "p29")!; return [r.phone?.number ?? null, r.personMayCall ?? false]; };
    assert.deepEqual([p29(person), p29(agent)], [["+1 415 555 0129", false], [null, true]]);
    assert.doesNotMatch(JSON.stringify(agent), /555 0129/);
  }
});

test("someone on the do-not-call list is not offered through their company's number", async () => {
  const { rows } = await home({ doNotCall: ["+14155550129"], people: 1 });
  assert.deepEqual(rows.filter((r) => r.id === "small").map((r) => [r.person, r.phone]), [[null, { number: "+1 415 555 0100", of: "company" }]]);
});

test("accounts to start are the member's own alone, with no number or address they may not use", async () => {
  const start = async (options: Parameters<typeof load>[0]) => {
    const { M, runQuery } = await load(options);
    return JSON.parse(JSON.stringify(await M["accountHandovers.ts"].toStart.handler({ runQuery }, {})));
  };
  const found = await start({});
  assert.deepEqual([found.total, found.rows.map((r: any) => [r.id, r.person.id, r.person.phone, r.person.canEmail])], [1, [["birch", "p29", "+1 415 555 0129", false]]]);
  assert.equal((await start({ doNotCall: ["+14155550129"] })).rows[0].person.phone, null);
  assert.deepEqual((await start({ rules: [...ownCompanies, { object: "contact", read: false }] })).rows.map((r: any) => [r.id, r.person]), [["birch", null]]);
  assert.equal(await start({ rules: [{ object: "account", fields: [{ apiName: "ownerId", level: "hidden" }] }] }), null);
});

test("a call nobody answered is not a contact", async () => {
  const reason = async (outcome: string) => (await home({ calls: [{ dealId: "big", callAt: Date.now(), outcome }] })).rows.find((r) => r.id === "big")!.reason;
  assert.deepEqual([await reason("no_answer"), await reason("left_voicemail"), await reason("scheduled"), await reason("connected")], ["value", "value", "value", "handled"]);
});

test("a planned meeting is not contact until someone says it happened, and one ahead takes the buyer off the calls", async () => {
  const big = async (startAt: number, outcome: string | null) => {
    const row = (await home({ meetings: [{ dealId: "big", startAt, outcome }] })).rows.find((r) => r.id === "big")! as Home["rows"][number] & { meeting: { at: number } | null };
    return [row.reason, row.lastContact !== null, row.meeting !== null];
  };
  const [past, ahead] = [Date.now() - DAY, Date.now() + DAY];
  for (const outcome of ["scheduled", "no_show", "rescheduled", "canceled"]) assert.deepEqual(await big(past, outcome), ["value", false, false], String(outcome));
  // A CRM often gives a past meeting no outcome.
  for (const outcome of ["completed", null]) assert.deepEqual(await big(past, outcome), ["handled", true, false], String(outcome));
  assert.deepEqual(await big(ahead, "scheduled"), ["handled", false, true]);
  assert.deepEqual(await big(ahead, "canceled"), ["value", false, false]);
});

test("deals already handled don't hide the one still waiting", async () => {
  const deals = Array.from({ length: 31 }, (_, i) => ({ id: `d${i}`, companyId: "talewood", amount: 1000 - i }));
  const out = await home({ deals, calls: deals.slice(0, 30).map((d) => ({ dealId: d.id, callAt: Date.now(), outcome: "connected" })) });
  assert.deepEqual([out.rows[0].id, out.rows[0].reason, out.rows[1].reason, out.partial], ["d30", "value", "handled", false]);
});

test("with no deals, a list of people still says who to call, without a made-up reason", async () => {
  const out = await home({ deals: [] });
  assert.deepEqual([out.of, out.rows.map((r) => [r.object, r.id, r.reason, r.phone?.number])], ["people", [["contact", "p29", "none", "+1 415 555 0129"]]]);
});

test("nobody is listed over a lost deal until someone speaks with them again", async () => {
  const lost = { deals: [], onLost: ["p29"] };
  assert.deepEqual((await home(lost)).rows, []);
  assert.deepEqual((await home({ ...lost, calls: [{ contactId: "p29", callAt: Date.now() - 1000, outcome: "connected" }] })).rows.map((r) => r.id), ["p29"]);
});

test("whoever can't see deals gets their people instead, and nothing without a number to see", async () => {
  const noDeals: ObjectRule = { object: "deal", read: false };
  const out = await home({ rules: [noDeals] });
  assert.deepEqual([out.of, out.rows.map((r) => r.id)], ["people", ["p29"]]);
  assert.equal(await home({ rules: [noDeals, { object: "contact", fields: [{ apiName: "phone", level: "hidden" }] }] }), null);
});

test("deals nobody can call neither fill the list nor hide the people who can be called", async () => {
  const numberless = Array.from({ length: 11 }, (_, i) => ({ id: `d${i}`, amount: 1000 - i }));
  const some = await home({ deals: [...numberless, { id: "small", companyId: "birch", amount: 1 }] });
  assert.deepEqual([some.of, some.rows[0].id], ["deals", "small"]);
  const called = await home({ deals: [...numberless, { id: "small", companyId: "birch", amount: 1 }], calls: [{ dealId: "small", callAt: Date.now(), outcome: "connected" }] });
  assert.deepEqual([called.of, called.rows[0].id, called.rows[0].reason], ["deals", "small", "handled"]);
  assert.equal((await home({ deals: numberless, doNotCall: ["+14155550129"] })).of, "deals");
  // The only number at the company is a placeholder.
  assert.equal((await home({ deals: [{ id: "small", companyId: "birch" }], office: "N/A", phone: "N/A" })).rows[0].phone, null);
  const none = await home({ deals: numberless });
  assert.deepEqual([none.of, none.rows.map((r) => r.id)], ["people", ["p29"]]);
});

test("with nobody to call, a companies-only workspace is led to its companies' people, and one with people to them", async () => {
  const from = async (options: Parameters<typeof load>[0]) => (await home({ deals: [], ...options })).startFrom;
  assert.deepEqual([await from({ people: 0 }), await from({ people: 5, phone: "" }), await from({})], ["companies", "people", undefined]);
  assert.equal(await from({ people: 0, rules: [{ object: "account", read: false }] }), undefined);
});

test("a call to a colleague is not said to be with the person shown", async () => {
  for (const [outcome, said] of [["connected", "lastContact"], ["no_answer", "tried"]] as const) {
    const { rows } = await home({ calls: [{ contactId: "p00", accountId: "birch", callAt: Date.now(), outcome }] });
    const small = rows.find((r) => r.id === "small")!;
    assert.deepEqual([small.person?.id, small[said]?.with], ["p29", "Person 0"], outcome);
    const company = await home({ calls: [{ accountId: "birch", callAt: Date.now(), outcome }] });
    assert.equal(company.rows.find((r) => r.id === "small")![said]?.with, "birch inc", outcome);
    const onDeal = await home({ calls: [{ contactId: "elsewhere", dealId: "small", callAt: Date.now(), outcome }] });
    assert.equal(onDeal.rows.find((r) => r.id === "small")![said]?.onDeal, true, outcome);
  }
});

/** The weekly review of these deals, all added long ago, as `[id, reasons]`. */
async function review(options: Parameters<typeof load>[0], owner?: string) {
  const { M, runQuery } = await load(options);
  const out = JSON.parse(JSON.stringify(await M["dealReview.ts"].list.handler({ runQuery }, { today: TODAY, ...(owner && { owner }) })));
  return out && { ...out, rows: out.rows.map((r: { id: string; reasons: string[] }) => [r.id, r.reasons]) };
}

test("the weekly review calls no deal forgotten that has something planned, and says so of one whose plan is for another deal", async () => {
  const deals = ["late", "task", "met", "elsewhere", "spoken", "quiet"].map((id) => ({ id, companyId: "birch", closeDate: id === "late" ? "2026-12-01" : "2027-06-01" }));
  const forgotten = ["stale-deal", "nothing-planned"];
  const out = await review({
    deals: deals.map((d) => ({ ...d, companyId: undefined })),
    tasks: [{ dealId: "late", dueDate: "2026-12-30" }, { dealId: "task", dueDate: TODAY }, { dealId: "quiet", dueDate: "2026-12-01" }],
    meetings: [{ dealId: "met", startAt: Date.now() + DAY, outcome: "scheduled" }], calls: [{ dealId: "spoken", callAt: NOW - 2 * DAY, outcome: "connected" }],
  });
  assert.deepEqual(out.rows, [["late", ["past-close-date"]], ["elsewhere", forgotten], ["quiet", forgotten]]);
  // At one company, a plan that names a deal is that deal's alone; one that names none counts for each.
  const shared = async (dealId?: string) => (await review({ deals: deals.slice(1, 3), tasks: [{ accountId: "birch", dealId, dueDate: "2026-12-30" }] })).rows.map(([id]: [string]) => id);
  assert.deepEqual([await shared("task"), await shared()], [["met"], []]);
});

test("the weekly review tells a member only what their role shows, about their own deals", async () => {
  const deals = [{ id: "mine", closeDate: "2026-12-01" }, { id: "theirs", ownerId: "peer", closeDate: "2026-12-01" }];
  const both = ["past-close-date", "stale-deal", "nothing-planned"];
  // Asking for someone else's gets a rep their own.
  for (const owner of [undefined, "everyone", "peer"]) assert.deepEqual((await review({ deals }, owner)).rows, [["mine", both]]);
  assert.deepEqual((await review({ deals, role: "manager" }, "peer")).rows, [["theirs", both]]);
  const hide = (object: string, apiName: string): ObjectRule[] => [{ object, fields: [{ apiName, level: "hidden" }] }];
  assert.deepEqual((await review({ deals, rules: hide("deal", "closeDate") })).rows, [["mine", both.slice(1)]]);
  for (const rules of [[{ object: "call", read: false }], [{ object: "meeting", read: false }], [{ object: "contact", read: false }], hide("task", "dueDate")]) {
    const out = await review({ deals, rules });
    assert.deepEqual([out.rows, out.activity], [[["mine", ["past-close-date"]]], "none"], JSON.stringify(rules));
  }
  for (const rules of [[{ object: "deal", read: false }], hide("deal", "isClosed"), hide("deal", "ownerId")]) assert.equal(await review({ deals, rules }), null);
});

test("a deal that is still fine stays off the weekly review until its day", async () => {
  const deals = [{ id: "big", closeDate: "2026-12-01" }];
  const until = async (day: string) => { const out = await review({ deals, putOff: [{ dealId: "big", until: day }] }); return [out.rows.length, out.putOff]; };
  assert.deepEqual([await until("2026-12-25"), await until(TODAY)], [[0, 1], [1, 0]]);
});

test("undoing a close in the weekly review opens the deal again, and is not offered where the save would be refused", () => {
  const stage = (value: string, forecastCategory: string, active = true) => ({ value, label: value, probability: 0, forecastCategory, active });
  const pipelines = [{ id: null, stages: [stage("open", "pipeline"), stage("retired", "pipeline", false), stage("lost", "closed_lost")] }] as unknown as Parameters<typeof withStageOutcome>[0];
  const closed = withStageOutcome(pipelines, { stage: "lost" });
  const undo = (was: string | null, locked: string[] = []) => stageUndo({ stage: was, forecastCategory: "commit", probability: 0.8 }, pipelines, (f) => !locked.includes(f));
  const after = (saved: ReturnType<typeof undo>) => { const r = { ...closed, ...withStageOutcome(pipelines, saved!) }; return [r.stage, r.forecastCategory, r.isClosed]; };
  assert.deepEqual([after(undo("open")), after(undo(null))], [["open", "commit", false], [null, "commit", false]]);
  // A role that can't set the forecast sends only the stage, which says it.
  assert.deepEqual(undo("open", ["forecastCategory", "probability"]), { stage: "open" });
  for (const refused of [undo("retired"), undo("unknown"), undo(null, ["forecastCategory"])]) assert.equal(refused, null);
});
