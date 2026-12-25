import assert from "node:assert/strict";
import test from "node:test";
import { accessOf, type ObjectRule } from "../convex/lib/access.ts";
import { asksForCall, rankCalls, type CallFacts } from "../convex/lib/callList.ts";
import { createFakeRecordClient, createMemoryRecordStore } from "../convex/lib/recordClient.ts";
import type { AccountRow, ContactRow } from "../convex/lib/recordContract.ts";
import { scopedRecordClient } from "../convex/lib/scopedRecordClient.ts";
import { loadConvex, memoryDb } from "./convexHandlers.ts";

const NOW = Date.UTC(2026, 11, 24, 18);
const DAY = 86_400_000;
const TODAY = "2026-12-24";
const deal = (id: string, extra: Partial<CallFacts> = {}): CallFacts => ({ id, amount: null, currency: "USD", probability: 0.5, notes: [], task: null, lastContactAt: null, triedAt: null, doNotCall: false, ...extra });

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
    deal("bare"),
    deal("likely", { amount: 1e6, probability: 0.9 }),
    deal("large", { amount: 2e6, probability: 0.1 }),
    deal("asked", { notes: [{ text: "Wants call before Friday", at: NOW - 9 * DAY }] }),
    deal("answered", { amount: 5, notes: [{ text: "Wants call before Friday", at: NOW - 9 * DAY }], lastContactAt: NOW - 5 * DAY }),
    deal("asked-again", { amount: 1, notes: [{ text: "Wants call before Friday", at: NOW - 1000 }], lastContactAt: NOW - DAY }),
    deal("due", { task: { subject: "Call", dueDate: TODAY } }),
  ], TODAY, NOW);
  assert.deepEqual(ranked.map((r) => [r.id, r.reason]), [
    ["due", "due"], ["asked-again", "asked"], ["asked", "asked"], ["likely", "value"], ["large", "value"], ["answered", "value"], ["bare", "none"],
    ["planned", "handled"], ["spoke-today", "handled"], ["blocked", "blocked"],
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
type Home = { of: string; partial: boolean; rows: Array<{ id: string; object: string; reason: string; company: { name: string } | null; person: { id: string } | null; phone: { number: string; of: string } | null; lastContact: unknown }> };

/** `forHome` as one member, over their open deals, a company of theirs with 30 people and another rep's company. */
async function home({ rules = [], doNotCall = [], calls = [], deals = [{ id: "small", companyId: "birch", amount: 100 }, { id: "big", companyId: "talewood", amount: 900 }], phone = "+1 415 555 0129", people = 30 }: {
  rules?: ObjectRule[]; doNotCall?: string[]; calls?: Values[]; deals?: Array<Values & { id: string }>; phone?: string; people?: number;
} = {}): Promise<Home> {
  const store = createMemoryRecordStore();
  await store.putAccounts("org", [["birch", "u"], ["talewood", "peer"]].map(([id, ownerId]) =>
    ({ id, name: `${id} inc`, domain: `${id}.example`, phone: `+1 415 555 0${id === "birch" ? "100" : "200"}`, ownerId, fit: 0, status: "new", segmentIds: [], source: "csv", updatedAt: 1, version: 1 }) as AccountRow));
  // Many colleagues with no number don't hide the one who has one.
  await store.putContacts("org", Array.from({ length: 30 }, (_, i) =>
    ({ id: `p${String(i).padStart(2, "0")}`, accountId: "birch", fullName: `Person ${i}`, ownerId: "u", status: "new", updatedAt: 100 - i, ...(i === 29 ? { phone } : {}) }) as ContactRow).slice(-people));
  const rows: Record<string, Array<{ id: string; values: Values }>> = {
    deal: deals.map(({ id, ...values }) => ({ id, title: id, status: "active", values: { isClosed: false, currency: "USD", probability: 0.5, stage: "proposal", ownerId: "u", ...values } })),
    call: calls.map((values, i) => ({ id: `call${i}`, title: "", status: "active", values })),
  };
  // One link field answers, as the service's filter does.
  const page = (object: string, filter: ReadonlyArray<{ field: string; op: string; value?: unknown }> = []) => {
    const link = filter.find((f) => f.op === "in");
    const kept = (rows[object] ?? []).filter((r) => !link || (link.value as unknown[]).includes(r.values[link.field]));
    return { rows: kept, total: kept.length, nextCursor: null, projectedThrough: {} };
  };
  const fake = createFakeRecordClient({ store });
  const access = accessOf({ userId: "u", role: "rep", rules });
  const client = scopedRecordClient({
    ...fake,
    listObjects: async (_ws, object, req) => (object === "deal" && req.filter?.some((f) => f.op === "empty") ? page("none") : page(object, req.filter)) as never,
    listBatch: async (_ws, queries) => queries.map((q) => page(q.object, q.body.filter)) as never,
  }, [access], async () => null);
  const M = loadConvex(["callList.ts", "suppressions.ts"], {
    "lib.ts": (real) => ({ ...real, agentClientOf: async () => null }),
    "records.ts": (real) => ({ ...real, requireCaller: async () => ({ orgId: "org", userId: "u", access }), callerClient: () => client }),
  });
  const db = memoryDb({ dialerDoNotCall: doNotCall.map((number, i) => ({ _id: `dialerDoNotCall:${i}`, orgId: "org", number, addedAt: 1 })) });
  const runQuery = async (ref: unknown, args: unknown) => {
    const name = String(ref);
    if (name.endsWith("checkIdentifiers")) return M["suppressions.ts"].checkIdentifiers.handler({ db }, args);
    return name.endsWith("forPeople") ? [] : name.endsWith("noteTimes") ? {} : null;
  };
  return JSON.parse(JSON.stringify(await M["callList.ts"].forHome.handler({ runQuery }, { today: TODAY })));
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
  assert.deepEqual(own.rows[0], { ...own.rows[0], id: "big", reason: "value", company: null, phone: null, lastContact: null });
  assert.doesNotMatch(JSON.stringify(own), /talewood/);
});

test("a number on the do-not-call list is never offered, with or without an extension", async () => {
  for (const phone of ["+1 415 555 0129", "(415) 555-0129 x123"]) {
    const { rows } = await home({ phone, doNotCall: ["+14155550129", "+14155550100"] });
    assert.deepEqual(rows.map((r) => [r.id, r.reason, r.phone?.of ?? null]), [["big", "value", "company"], ["small", "blocked", null]], phone);
  }
});

test("someone on the do-not-call list is not offered through their company's number", async () => {
  const { rows } = await home({ doNotCall: ["+14155550129"], people: 1 });
  assert.deepEqual(rows.filter((r) => r.id === "small").map((r) => [r.person, r.phone]), [[null, { number: "+1 415 555 0100", of: "company" }]]);
});

test("a call nobody answered is not a contact", async () => {
  const reason = async (outcome: string) => (await home({ calls: [{ dealId: "big", callAt: Date.now(), outcome }] })).rows.find((r) => r.id === "big")!.reason;
  assert.deepEqual([await reason("no_answer"), await reason("left_voicemail"), await reason("scheduled"), await reason("connected")], ["value", "value", "value", "handled"]);
});

test("deals already handled don't hide the one still waiting", async () => {
  const deals = Array.from({ length: 31 }, (_, i) => ({ id: `d${i}`, amount: 1000 - i }));
  const out = await home({ deals, calls: deals.slice(0, 30).map((d) => ({ dealId: d.id, callAt: Date.now(), outcome: "connected" })) });
  assert.deepEqual([out.rows[0].id, out.rows[0].reason, out.rows[1].reason, out.partial], ["d30", "value", "handled", false]);
});

test("with no deals, a list of people still says who to call, without a made-up reason", async () => {
  const out = await home({ deals: [] });
  assert.deepEqual([out.of, out.rows.map((r) => [r.object, r.id, r.reason, r.phone?.number])], ["people", [["contact", "p29", "none", "+1 415 555 0129"]]]);
});

test("whoever can't see deals gets their people instead, and nothing without a number to see", async () => {
  const noDeals: ObjectRule = { object: "deal", read: false };
  const out = await home({ rules: [noDeals] });
  assert.deepEqual([out.of, out.rows.map((r) => r.id)], ["people", ["p29"]]);
  assert.equal(await home({ rules: [noDeals, { object: "contact", fields: [{ apiName: "phone", level: "hidden" }] }] }), null);
});
