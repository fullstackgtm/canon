import assert from "node:assert/strict";
import test from "node:test";
import { accessOf, type ObjectRule } from "../convex/lib/access.ts";
import { asksForCall, rankCalls, type CallFacts } from "../convex/lib/callList.ts";
import { stageUndo } from "../convex/lib/dealReview.ts";
import { withStageOutcome } from "../convex/lib/pipelines.ts";
import { createFakeRecordClient, createMemoryRecordStore, type RecordClient } from "../convex/lib/recordClient.ts";
import { resolveObjectDef, STANDARD_OBJECTS, withCustomField, type OrgObjectExtension } from "../convex/lib/objects/registry.ts";
import type { AccountRow, ContactRow } from "../convex/lib/recordContract.ts";
import { scopedRecordClient } from "../convex/lib/scopedRecordClient.ts";
import { systemNumbers, type Deal } from "../modules/examples/forecast/engine.ts";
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
    deal("planned", { amount: 8e6, task: { id: "t", subject: "Call", dueDate: "2026-12-29" } }),
    deal("spoke-today", { amount: 7e6, lastContactAt: NOW }),
    deal("meeting-ahead", { amount: 6e6, notes: [{ text: "Wants call before Friday", at: NOW - 1000 }], meetingAt: NOW + DAY }),
    deal("bare"),
    deal("due-no-number", { noNumber: true, task: { id: "t", subject: "Call", dueDate: TODAY } }),
    deal("no-number", { amount: 9e6, noNumber: true }),
    deal("likely", { amount: 1e6, probability: 0.9 }),
    deal("large", { amount: 2e6, probability: 0.1 }),
    deal("asked", { notes: [{ text: "Wants call before Friday", at: NOW - 9 * DAY }] }),
    deal("answered", { amount: 5, notes: [{ text: "Wants call before Friday", at: NOW - 9 * DAY }], lastContactAt: NOW - 5 * DAY }),
    deal("asked-again", { amount: 1, notes: [{ text: "Wants call before Friday", at: NOW - 1000 }], lastContactAt: NOW - DAY }),
    deal("due", { task: { id: "t", subject: "Call", dueDate: TODAY } }),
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
type Home = { startFrom?: string; writeTo?: unknown; of: string; partial: boolean; rows: Array<{ id: string; object: string; reason: string; company: { name: string } | null; person: { id: string } | null; phone: { number: string; of: string } | null; personMayCall?: boolean; write?: string; lastContact: { with: string | null; onDeal: boolean } | null; tried: { with: string | null; onDeal: boolean } | null }> };

/** `forHome` as one member, over their open deals, a company of theirs with 30 people and another rep's company. */
async function home(options: Parameters<typeof load>[0] = {}): Promise<Home> {
  const { M, runQuery } = await load(options);
  return JSON.parse(JSON.stringify(await M["callList.ts"].forHome.handler({ runQuery }, { today: TODAY })));
}
const byDay = (day: unknown, f: { op: string; value?: unknown }) => (f.op === "empty" ? day === null
  : day !== null && { gte: day! >= f.value!, lte: day! <= f.value!, lt: day! < f.value!, gt: day! > f.value! }[f.op]!);
const equals = (value: unknown, f: { value?: unknown }) => value === f.value;
const DEAL_FILTERS: Record<string, (value: unknown, f: { op: string; value?: unknown }) => boolean> = { closeDate: byDay, isWon: equals, isClosed: equals };
async function load({ notedAt = 0, rules = [], doNotCall = [], alone = [], unsubscribed = [], agent = false, calls = [], meetings = [], tasks = [], putOff = [], plans = [], org = {}, role = "rep", deals = [{ id: "small", companyId: "birch", amount: 100 }, { id: "big", companyId: "talewood", amount: 900 }], phone = "+1 415 555 0129", people = 30, onLost = [], contacted = [], profiles = {}, dealt = {}, office = "+1 415 555 0100", customers = [], renews, leadFields = false }: {
  leadFields?: boolean;
  notedAt?: number; rules?: ObjectRule[]; doNotCall?: string[]; /** Who is not to be contacted at all. */ alone?: string[]; unsubscribed?: string[]; agent?: boolean; calls?: Values[]; meetings?: Values[]; tasks?: Values[]; putOff?: Values[]; plans?: Values[]; org?: Values; role?: "rep" | "manager"; deals?: Array<Values & { id: string }>; phone?: string; people?: number; onLost?: string[]; contacted?: string[]; /** What some people have besides a name. */ profiles?: Record<string, Values>; /** What members did in Home's other rows. */ dealt?: Record<string, Values[]>; office?: string; customers?: string[]; /** The day birch renews. */ renews?: string;
} = {}) {
  const store = createMemoryRecordStore();
  await store.putAccounts("org", [["birch", "u"], ["talewood", "peer"]].map(([id, ownerId]) =>
    ({ id, name: `${id} inc`, domain: `${id}.example`, phone: id === "birch" ? office : "+1 415 555 0200", ownerId, fit: 0, status: "new", segmentIds: [], source: "csv", updatedAt: 1, version: 1, ...(customers.includes(id!) ? { customerStatus: "customer" } : {}), ...(id === "birch" && renews ? { renewalDate: renews } : {}) }) as AccountRow));
  // Many colleagues with no number don't hide the one who has one.
  await store.putContacts("org", Array.from({ length: 30 }, (_, i) =>
    ({ id: `p${String(i).padStart(2, "0")}`, accountId: "birch", fullName: `Person ${i}`, ownerId: "u", status: "new", updatedAt: 100 - i, ...(i === 29 ? { phone } : {}) }) as ContactRow).slice(30 - people).map((row) => ({ ...row, ...profiles[row.id] })));
  const rows: Record<string, Array<{ id: string; values: Values }>> = {
    deal: deals.map(({ id, ...values }) => ({ id, title: id, status: "active", createdAt: 1, values: { isClosed: false, isWon: false, currency: "USD", probability: 0.5, stage: "proposal", ownerId: "u", ...values } })),
    call: calls.map((values, i) => ({ id: `call${i}`, title: "", status: "active", values })),
    task: tasks.map((values, i) => ({ id: `task${i}`, title: "", status: "active", values })),
    meeting: meetings.map((values, i) => ({ id: `meeting${i}`, title: "", status: "active", createdAt: 1, values })),
  };
  // One link field answers, as the service's filter does.
  const page = (object: string, asked: ReadonlyArray<{ field: string; op: string; value?: unknown; orGroup?: number }> = []) => {
    // "Theirs, or nobody's": every deal here has an owner.
    const filter = asked.filter((f) => !(f.orGroup && f.op === "empty"));
    const link = filter.find((f) => f.op === "in");
    const start = object === "meeting" && filter.find((f) => f.field === "startAt");
    const kept = (rows[object] ?? []).filter((r) => (!start || (Number(r.values.startAt) > Number(start.value)) === (start.op === "gt")) && (!link || (link.value as unknown[]).includes(link.field === "id" ? r.id : r.values[link.field]))
      && filter.every((f) => f.field !== "ownerId" || r.values.ownerId === f.value) && (object !== "deal" || filter.every((f) => DEAL_FILTERS[f.field]?.(r.values[f.field] ?? null, f) ?? true)));
    return { rows: kept, total: kept.length, nextCursor: null, projectedThrough: {} };
  };
  const def = resolveObjectDef(STANDARD_OBJECTS.contact, ["custom.sf_lead_created", "custom.sf_lead_source"].reduce<OrgObjectExtension | undefined>((ext, f) => withCustomField(STANDARD_OBJECTS.contact, ext, f, "text") ?? ext, undefined));
  const fake = createFakeRecordClient({ store, ...(leadFields ? { objects: { rows: async () => ({ defs: [def], rows: [] }) } as never } : {}) });
  const access = accessOf({ userId: "u", role, rules });
  const raw: RecordClient = {
    ...fake,
    listObjects: async (_ws, object, req) => (object === "deal" && req.filter?.some((f) => f.op === "empty" && !f.orGroup) ? page("none") : page(object, req.filter)) as never,
    // As the service does, a row holds only the fields asked for.
    listBatch: async (_ws, queries) => queries.map((q) => { const found = page(q.object, q.body.filter), { fields } = q.body as { fields?: string[] }; return !fields ? found : { ...found, rows: found.rows.map((r) => ({ ...r, values: Object.fromEntries(Object.entries(r.values).filter(([f]) => fields.includes(f))) })) }; }) as never,
  };
  const client = scopedRecordClient(raw, [access], async () => null);
  const M = loadConvex(["callList.ts", "suppressions.ts", "accountHandovers.ts", "dealReview.ts", "dealQuarter.ts", "renewals.ts", "lostBuyers.ts"], {
    "activityTargets.ts": (real) => ({ ...real, activitiesForRecord: async () => ({ activities: [], projectedThrough: {} }) }),
    "lib.ts": (real) => ({ ...real, agentClientOf: async () => (agent ? "claude" : null) }),
    "records.ts": (real) => ({ ...real, requireCaller: async () => ({ orgId: "org", userId: "u", role, access }), callerClient: () => client, clientFor: () => raw }),
  });
  const db = memoryDb({ suppressions: [...unsubscribed.map((value) => ({ kind: "phone", value, source: "unsubscribe" })), ...alone.flatMap((id) => ["person_email", "person_voice", "person_linkedin"].map((kind) => ({ kind, value: id, contactId: id, source: "manual" })))]
    .map((row, i) => ({ _id: `suppressions:${i}`, orgId: "org", state: "active", addedAt: 1, updatedAt: 1, ...row })), dialerDoNotCall: doNotCall.map((number, i) => ({ _id: `dialerDoNotCall:${i}`, orgId: "org", number, addedAt: 1 })), dealReviews: putOff.map((row, i) => ({ _id: `dealReviews:${i}`, orgId: "org", userId: "u", ...row })),
    ...Object.fromEntries(Object.entries(dealt).map(([table, list]) => [table, list.map((row, i) => ({ _id: `${table}:${i}`, orgId: "org", ...row }))])),
    organizations: [{ _id: "org", ...org }], targetPlans: plans.map((row, i) => ({ _id: `targetPlans:${i}`, orgId: "org", ...row })) });
  const runQuery = async (ref: unknown, args: unknown) => {
    const name = String(ref);
    if (name.endsWith("checkIdentifiers")) return M["suppressions.ts"].checkIdentifiers.handler({ db }, args);
    if (name.endsWith("peopleOnEach")) return (args as { streams: string[] }).streams.map(() => []);
    if (name.endsWith("dealtWith")) return M["callList.ts"].dealtWith.handler({ db }, args);
    if (name.endsWith("lostAtOf")) return (args as { people: Array<{ contactId: string }> }).people.map((p) => (onLost.includes(p.contactId) ? Date.now() - DAY : null));
    if (name.endsWith("putOffBy")) return M["dealReview.ts"].putOffBy.handler({ db }, args);
    if (name.endsWith("fromWonDeals")) return M["renewals.ts"].fromWonDeals.handler({ db }, args);
    if (name.endsWith("atCompanies")) return M["renewals.ts"].atCompanies.handler({ db }, args);
    for (const fn of ["answers", "due", "standing", "lostLast"]) if (name.endsWith(fn)) return M["lostBuyers.ts"][fn].handler({ db }, args);
    if (name.endsWith("reasonFields")) return [];
    if (name.endsWith("leadFields")) return leadFields ? ["custom.sf_lead_created", "custom.sf_lead_source"] : [];
    if (name.endsWith("forContactFor")) return { pending: [], value: { log: [], cadences: {}, texts: {} } };
    if (name.endsWith("enquiries.read")) return [];
    if (name.endsWith("workspacePlan")) return M["dealQuarter.ts"].workspacePlan.handler({ db }, args);
    if (name.endsWith("modelFor")) return { policy: {}, disabledRules: [] };
    if (name.endsWith("forPeople")) return contacted.filter((id) => (args as { contactIds: string[] }).contactIds.includes(id)).map((contactId) => ({ contactId, at: Date.now() - DAY, body: { type: "linkedin", event: { kind: "sent" } } }));
    return name.endsWith("noteTimes") ? Object.fromEntries((args as { streamIds: string[] }).streamIds.map((id) => [id, notedAt ? { nextStep: notedAt } : {}])) : null;
  };
  return { M, runQuery, db };
}
const ownCompanies: ObjectRule[] = [{ object: "account", visibility: "own", unowned: false }];

test("each deal shows the person with a number, else the company's own", async () => {
  assert.deepEqual((await home()).rows.map((r) => [r.id, r.person?.id ?? null, r.phone]), [
    ["big", null, { number: "+1 415 555 0200", of: "company" }],
    ["small", "p29", { number: "+1 415 555 0129", of: "person", text: true }],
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

test("someone to be left alone is on no list of people, and is nobody to call on a deal, whatever their number is", async () => {
  const deal = async (options: Parameters<typeof load>[0]) => (await home(options)).rows.filter((r) => r.id === "small").map((r) => [r.person?.id ?? null, r.phone?.of ?? null]);
  assert.deepEqual([await deal({ people: 1 }), await deal({ people: 1, alone: ["p29"] })], [[["p29", "person"]], [[null, "company"]]]);
  const listed = async (options: Parameters<typeof load>[0]) => (await home({ deals: [], people: 2, ...options })).rows.map((r) => r.id);
  assert.deepEqual([(await listed({})).includes("p29"), (await listed({ alone: ["p29"] })).includes("p29")], [true, false]);
});

test("accounts to start are the member's own alone, with no number or address they may not use", async () => {
  const start = async (options: Parameters<typeof load>[0]) => {
    const { M, runQuery } = await load(options);
    return JSON.parse(JSON.stringify(await M["accountHandovers.ts"].toStart.handler({ runQuery }, {})));
  };
  const found = await start({});
  assert.deepEqual([found.total, found.rows.map((r: any) => [r.id, r.person.id, r.person.phone, r.person.canEmail])], [1, [["birch", "p29", "+1 415 555 0129", false]]]);
  assert.equal((await start({ doNotCall: ["+14155550129"] })).rows[0].person.phone, null);
  const { person } = (await start({ phone: "", profiles: { p20: { linkedinUrl: "https://www.linkedin.com/in/grace-example" } } })).rows[0];
  assert.deepEqual([person.id, person.canEmail, person.canLinkedin], ["p20", false, true]);
  assert.deepEqual((await start({ rules: [...ownCompanies, { object: "contact", read: false }] })).rows.map((r: any) => [r.id, r.person]), [["birch", null]]);
  assert.equal(await start({ rules: [{ object: "account", fields: [{ apiName: "ownerId", level: "hidden" }] }] }), null);
});

test("an account is off the ones to start once anyone there was contacted, however that was recorded, and the next one is not", async () => {
  const start = async (options: Parameters<typeof load>[0]) => {
    const { M, runQuery } = await load({ people: 2, ...options });
    const { rows, total, customers } = JSON.parse(JSON.stringify(await M["accountHandovers.ts"].toStart.handler({ runQuery }, {})));
    return [rows.map((r: any) => r.id), total, customers];
  };
  const day = (ago: number) => new Date(Date.now() - ago * DAY).toISOString().slice(0, 10), call = (outcome: string, ago: number, on: Values = { contactId: "p28" }) => ({ calls: [{ ...on, callAt: Date.now() - ago * DAY, outcome }] });
  const off: Array<Parameters<typeof load>[0]> = [{ contacted: ["p28"] }, call("connected", 40), call("connected", 40, { accountId: "birch" }), call("no_answer", 1), { profiles: { p28: { lastContactedOn: day(30) } } }];
  for (const options of off) assert.deepEqual(await start(options), [[], 0, undefined], JSON.stringify(options));
  // A call that reached nobody only rests for a while, and one from years ago started nothing.
  for (const options of [call("no_answer", 3), call("connected", 400), { contacted: ["p10"] }]) assert.deepEqual(await start(options), [["birch"], 1, undefined], JSON.stringify(options));
});

test("a buyer the caller dealt with in another row is off the calls, and one a colleague dealt with is not", async () => {
  const reason = async (dealt: Record<string, Values[]>) => (await home({ dealt })).rows.find((r) => r.id === "small")!.reason;
  const now = Date.now(), p29 = { contactId: "p29" };
  const byMe: Array<Record<string, Values[]>> = [
    { notifications: [{ userId: "u", reply: { ...p29, state: "done", doneAt: now } }] },
    { unansweredEmails: [{ ...p29, userId: "u", state: "done", at: now - 9 * DAY, showAt: now }] }, { unansweredEmails: [{ ...p29, userId: "u", state: "waiting", at: now - 9 * DAY, showAt: now + 3 * DAY }] },
    { enquiries: [{ ...p29, state: "answered", closedBy: "u", closedAt: now }] },
  ];
  for (const dealt of byMe) assert.equal(await reason(dealt), "handled", JSON.stringify(dealt));
  // The wait itself puts nobody off, after an email or after planned follow-ups, nor does having answered those.
  assert.equal(await reason({ unansweredEmails: [{ ...p29, userId: "u", state: "waiting", at: now - 9 * DAY, endedAt: now, showAt: now + 3 * DAY }] }), "value");
  assert.equal(await reason({ unansweredEmails: [{ ...p29, userId: "u", state: "done", at: now, showAt: now + 3 * DAY }] }), "value");
  assert.equal(await reason({ unansweredEmails: [{ ...p29, userId: "u", state: "waiting", at: now, showAt: now + 3 * DAY }] }), "value");
  assert.equal(await reason({ enquiries: [{ ...p29, state: "answered", closedBy: "peer", closedAt: now }] }), "value");
});

test("a call nobody answered is not a contact", async () => {
  const reason = async (outcome: string) => (await home({ calls: [{ dealId: "big", callAt: Date.now(), outcome }] })).rows.find((r) => r.id === "big")!.reason;
  assert.deepEqual([await reason("no_answer"), await reason("left_voicemail"), await reason("scheduled"), await reason("connected")], ["value", "value", "value", "handled"]);
});

test("the day a sheet says someone was last contacted counts as contact, on the deal and on the person", async () => {
  const day = (ago: number) => new Date(Date.now() - ago * DAY).toISOString().slice(0, 10);
  const deals = ["yesterday", "month", "never", "typo"].map((id) => ({ id, companyId: "talewood", amount: 100, lastContactedOn: { yesterday: day(1), month: day(30), never: undefined, typo: day(-40) }[id] }));
  const onDeals = await home({ deals });
  assert.deepEqual(onDeals.rows.map((r) => [r.id, r.reason, r.lastContact !== null]), [["never", "value", false], ["typo", "value", false], ["month", "value", true], ["yesterday", "handled", true]]);
  const phone = "+1 415 555 0177";
  const people = { deals: [], people: 3, profiles: { p27: { phone, lastContactedOn: day(1) }, p28: { phone, lastContactedOn: day(30) }, p29: { lastContactedOn: day(3) } } };
  assert.deepEqual((await home(people)).rows.map((r) => [r.id, r.reason]), [["p28", "value"], ["p29", "value"], ["p27", "handled"]]);
  // A later call says more than the sheet, and a deal is as recent as its person.
  const called = await home({ ...people, calls: [{ contactId: "p28", callAt: Date.now() - 1000, outcome: "connected" }] });
  assert.deepEqual(called.rows.map((r) => r.id), ["p29", "p27", "p28"]);
  assert.equal((await home({ profiles: { p29: { lastContactedOn: day(1) } } })).rows.find((r) => r.id === "small")!.reason, "handled");
  // Of the same day, a call Canon knows the time of says more than the day alone.
  const both = await home({ deals: [{ id: "small", companyId: "birch", amount: 100, lastContactedOn: day(0) }], calls: [{ dealId: "small", callAt: Date.parse(`${day(0)}T00:00:00Z`), outcome: "connected" }] });
  assert.equal((both.rows[0]!.lastContact as unknown as { channel: string }).channel, "call");
  // A small deal whose newer note asks for a call is found behind more deals than one read takes.
  const many = Array.from({ length: 40 }, (_, i) => ({ id: `d${i}`, companyId: "talewood", amount: 1000 + i }));
  const asks = await home({ notedAt: Date.now() - 1000, deals: [...many, { id: "asks", companyId: "talewood", amount: 1, nextStep: "Wants a call back", lastContactedOn: day(1) }] });
  assert.deepEqual([asks.rows[0]!.id, asks.rows[0]!.reason], ["asks", "asked"]);
  // Someone the sheet says was contacted is no stranger to write to first.
  assert.equal((await home({ deals: [], people: 1, phone: "", profiles: { p29: { email: "grace@buyer.example", lastContactedOn: day(30) } } })).writeTo, undefined);
  // A note written that same day still asks.
  const note = { text: "Wants a call back", at: Date.parse(`${day(0)}T01:00:00Z`) };
  assert.equal(rankCalls([deal("noted", { notes: [note], lastContactAt: Date.parse(`${day(0)}T10:00:00Z`), lastContactDay: true })], day(0), Date.parse(`${day(0)}T11:00:00Z`))[0]!.reason, "asked");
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

test("a customer is nobody to start or call as a stranger, and comes back marked once there is a reason", async () => {
  const theirs = { deals: [], customers: ["birch"] };
  const out = await home(theirs);
  assert.deepEqual([out.rows, out.startFrom], [[], "companies"]);
  assert.equal((await home({ deals: [], customers: ["birch", "talewood"] })).startFrom, "customers");
  const due = await home({ ...theirs, tasks: [{ contactId: "p29", subject: "Check in", dueDate: TODAY, status: "not_started" }] });
  assert.deepEqual(due.rows.map((r) => [r.id, r.company]), [["p29", { id: "birch", name: "birch inc", customer: true }]]);
  // An open deal at a customer is worked like any other.
  assert.deepEqual((await home({ customers: ["birch"] })).rows.map((r) => r.id), ["big", "small"]);
  // A role that hides either half sees no customers, and its list opens as if nobody were one.
  for (const apiName of ["isCustomer", "customerStatus"]) assert.deepEqual((await home({ ...theirs, rules: [{ object: "account", fields: [{ apiName, level: "hidden" }] }], profiles: { p29: { lifecycleStage: "customer" } } })).rows.map((r) => [r.id, r.company]), [["p29", { id: "birch", name: "birch inc" }]]);
  const { M, runQuery } = await load(theirs);
  assert.deepEqual(JSON.parse(JSON.stringify(await M["accountHandovers.ts"].toStart.handler({ runQuery }, {}))), { rows: [], total: 0, customers: 1 });
});

test("a customer comes back before their contract ends, once, and as their role and what is planned allow", async () => {
  // A year from 2026-01-10: it ends seventeen days from TODAY.
  const won = { name: "Birch pilot", companyId: "birch", isClosed: true, isWon: true, dealType: "new_business", revenueType: "recurring", closeDate: "2026-01-10", contractLengthMonths: 12, amount: 5000, currency: "USD", primaryRepId: "u", createdAt: Date.UTC(2026, 0, 2) };
  const renewals = async (options: Parameters<typeof load>[0] = {}, deals: Values[] = [won]) => {
    const { M, runQuery } = await load({ customers: ["birch"], people: 2, dealt: { deals }, ...options });
    const out = JSON.parse(JSON.stringify(await M["renewals.ts"].forHome.handler({ runQuery }, { today: TODAY })));
    return out && out.rows.map((r: any) => [r.id, r.date, r.from, r.bought?.name ?? null, r.bought?.amount ?? null, r.person?.id ?? null]);
  };
  const row = ["birch", "2027-01-10", "contract", "Birch pilot", 5000, "p29"];
  assert.deepEqual(await renewals(), [row]);
  assert.deepEqual(await renewals({}, []), [], "no date and no contract");
  assert.deepEqual(await renewals({ customers: [] }), [], "an undone win is no customer");
  // A day someone said stands when it is the later one, and works with no deal at all.
  assert.deepEqual(await renewals({ renews: "2027-06-10" }), []);
  assert.deepEqual(await renewals({ renews: "2027-01-20" }, []), [["birch", "2027-01-20", "said", null, null, "p29"]]);
  // The next deal answers it. An old expansion does not.
  const next = { ...won, name: "Next", isClosed: false, isWon: false, closeDate: "2027-02-01", contractLengthMonths: undefined, createdAt: Date.UTC(2026, 11, 23) };
  assert.deepEqual(await renewals({}, [won, next]), []);
  assert.deepEqual(await renewals({}, [won, { ...next, dealType: "expansion", createdAt: Date.UTC(2026, 5, 1) }]), [row]);
  assert.deepEqual(await renewals({}, [won, { ...won, dealType: "renewal", closeDate: "2026-11-20" }]), []);
  // Planned within the month, or everyone there asked to be left alone.
  assert.deepEqual(await renewals({ tasks: [{ accountId: "birch", subject: "Ask", dueDate: "2027-01-05", status: "not_started" }] }), []);
  assert.deepEqual(await renewals({ alone: ["p28", "p29"] }), []);
  assert.deepEqual((await renewals({ alone: ["p29"] }))[0].at(-1), "p28");
  // What a role hides is not said, nor worked out from.
  assert.deepEqual(await renewals({ rules: [{ object: "deal", fields: [{ apiName: "amount", level: "hidden" }] }] }), [["birch", "2027-01-10", "contract", "Birch pilot", null, "p29"]]);
  assert.deepEqual(await renewals({ rules: [{ object: "deal", visibility: "own", unowned: false }] }, [{ ...won, primaryRepId: "peer" }]), []);
  for (const apiName of ["stage", "forecastCategory", "isWon"]) assert.deepEqual(await renewals({ rules: [{ object: "deal", fields: [{ apiName, level: "hidden" }] }] }), [], apiName);
  // A day given with a win counts while that deal is won, though an older win keeps them a customer. The last word on the day stands.
  const older = { ...won, closeDate: "2025-01-10", contractLengthMonths: undefined }, gave = { ...older, name: "More seats", dealType: "expansion", closeDate: "2026-07-01", createdAt: Date.UTC(2026, 5, 1), comesUpOn: "2027-01-20", comesUpSaidAt: Date.UTC(2026, 6, 1) };
  const said = ["birch", "2027-01-20", "said", "More seats", 5000, "p29"];
  assert.deepEqual(await renewals({}, [older, gave]), [said]);
  assert.deepEqual(await renewals({}, [older, { ...gave, isClosed: false, isWon: false }]), []);
  assert.deepEqual(await renewals({ renews: "2027-06-10" }, [older, gave]), [said], "set on the account before the win");
  assert.deepEqual(await renewals({}, [older, gave, { ...gave, name: "Even more", comesUpOn: "2027-08-01", comesUpSaidAt: Date.UTC(2026, 7, 1) }]), []);
  assert.equal(await renewals({ rules: [{ object: "account", fields: [{ apiName: "customerStatus", level: "hidden" }] }] }), null);
});

test("a lost buyer comes back when it is time, unless someone said when, bought, is worked, asked to be left alone, or the role hides it", async () => {
  const deal = { name: "Birch rollout", companyId: "birch", isClosed: true, isWon: false, closeDate: "2026-05-01", amount: 5000, currency: "USD", lossReason: "Budget cut", primaryRepId: "u", createdAt: 1, description: "Two sites" };
  const world = async (options: Parameters<typeof load>[0] = {}, others: Values[] = [], is: Values = {}) => {
    const lost: Values = { ...deal, ...is };
    const made = await load({ people: 2, ...options, deals: [...(options.deals ?? []), { id: "lost1", ...lost } as unknown as Values & { id: string }], dealt: { deals: [lost, ...others], canonEntities: [], lostDealAnswers: [], ...options.dealt } });
    await made.db.insert("canonEntities", { _id: "lost1", orgId: "org", projectionTable: "deals", projectionId: "deals:0" });
    await made.db.insert("users", { _id: "u", orgId: "org", isActive: true, role: options.role ?? "rep" });
    return made;
  };
  const list = async (...args: Parameters<typeof world>) => {
    const { M, runQuery } = await world(...args);
    const out = JSON.parse(JSON.stringify(await M["lostBuyers.ts"].forHome.handler({ runQuery }, { today: TODAY })));
    return out && out.rows.map((r: any) => [r.deal.lostOn, r.reason, r.deal.amount, r.person?.id ?? null]);
  };
  const row = ["2026-05-01", "Budget cut", 5000, "p29"];
  assert.deepEqual(await list(), [row]);
  // The wait goes by the reason on record; none is not guessed.
  assert.deepEqual(await list({}, [], { lossReason: undefined }), [["2026-05-01", null, 5000, "p29"]]);
  assert.deepEqual(await list({}, [], { lossReason: "Went with a competitor" }), []);
  assert.deepEqual(await list({}, [], { closeDate: "2026-11-01" }), []);
  // Being worked, or having bought since.
  assert.deepEqual(await list({}, [{ ...deal, isClosed: false }]), []);
  assert.deepEqual(await list({}, [{ ...deal, isWon: true, closeDate: "2026-08-01" }]), []);
  assert.deepEqual(await list({ customers: ["birch"] }), []);
  assert.deepEqual(await list({ tasks: [{ accountId: "birch", subject: "Ask", dueDate: "2027-03-05", status: "not_started" }] }), []);
  assert.deepEqual(await list({ calls: [{ dealId: "lost1", callAt: Date.now() - 9 * DAY, outcome: "connected" }] }), []);
  assert.deepEqual(await list({ alone: ["p28", "p29"] }), []);
  // A role that sees neither the people on the deal nor a colleague's deal is not sent to them either.
  const noPeople: ObjectRule = { object: "contact", read: false }, onIt = { associations: [{ association: "deal_contact", fromId: "lost1", toId: "p29", label: "champion", active: true }] };
  assert.deepEqual(await list({ rules: [noPeople], dealt: onIt }), [["2026-05-01", "Budget cut", 5000, null]]);
  assert.deepEqual(await list({ rules: [noPeople], dealt: onIt, alone: ["p29"] }), []);
  assert.deepEqual(await list({ rules: [{ object: "deal", visibility: "own", unowned: false }] }, [{ ...deal, isClosed: false, primaryRepId: "peer" }]), []);
  // Nor told of a customer, or of a call, that their role hides.
  assert.deepEqual(await list({ customers: ["birch"], rules: [{ object: "account", fields: [{ apiName: "isCustomer", level: "hidden" }] }] }), []);
  assert.deepEqual(await list({ rules: [{ object: "call", read: false }], calls: [{ dealId: "lost1", callAt: Date.now() - 9 * DAY, outcome: "connected" }] }), []);
  // However many larger losses are at customers, or at companies someone is speaking with.
  const spoken = Array.from({ length: 450 }, (_, i) => ({ ...deal, id: `spoken${i}`, companyId: undefined, amount: 9000 + i }));
  assert.deepEqual(await list({ deals: spoken, calls: spoken.map((d) => ({ dealId: d.id, callAt: Date.now() - 9 * DAY, outcome: "connected" })) }), [row]);
  assert.deepEqual(await list({ customers: ["talewood"], deals: Array.from({ length: 450 }, (_, i) => ({ ...deal, id: `won${i}`, companyId: "talewood", amount: 9000 + i })) }), [row]);
  // What a role hides is not said, nor worked out from: a hidden reason waits as long as none.
  const hides = (apiName: string) => ({ rules: [{ object: "deal" as const, fields: [{ apiName, level: "hidden" as const }] }] });
  assert.deepEqual(await list(hides("amount")), [["2026-05-01", "Budget cut", null, "p29"]]);
  assert.deepEqual(await list(hides("lossReason"), [], { lossReason: "Went with a competitor" }), [["2026-05-01", null, 5000, "p29"]]);
  for (const apiName of ["stage", "isWon", "closeDate"]) assert.equal(await list(hides(apiName)), null, apiName);
  // A person's answer stands.
  const said = (on: string | null) => ({ dealt: { lostDealAnswers: [{ dealId: "lost1", on, at: Date.UTC(2026, 4, 2), by: "u" }] } });
  assert.deepEqual([await list(said(null)), await list(said("2027-02-01")), await list(said("2026-12-20"), [], { closeDate: "2026-05-01", lossReason: "Went with a competitor" })], [[], [], [["2026-05-01", "Went with a competitor", 5000, "p29"]]]);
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

test("once every deal is dealt with, whoever nobody has contacted still comes up, but not the people on those deals", async () => {
  const now = Date.now(), called = (values: Values) => ({ callAt: now, outcome: "connected", ...values });
  const big = [{ id: "big", companyId: "talewood", amount: 900 }], small = [{ id: "small", companyId: "birch", amount: 100 }];
  const waiting = async (options: Parameters<typeof load>[0]) => { const out = await home(options); return [out.rows.filter((r) => r.reason !== "handled").map((r) => r.id), (out.writeTo as { id: string } | undefined)?.id]; };
  const email = { p29: { email: "grace@buyer.example" } };
  assert.deepEqual(await waiting({ deals: big, calls: [called({ dealId: "big" })] }), [["p29"], undefined]);
  assert.deepEqual(await waiting({ deals: big, calls: [called({ dealId: "big" })], phone: "", profiles: email }), [[], "p29"]);
  // Everyone with a number was called today: someone with an address is next.
  assert.deepEqual(await waiting({ deals: [], calls: [called({ contactId: "p29" })], profiles: { p28: { email: "alan@buyer.example" } } }), [[], "p28"]);
  // Someone put off, ticked off or with a follow-up planned is not suggested again.
  const grace = { deals: [], people: 2, profiles: { p29: { email: "grace@buyer.example" }, p28: { email: "alan@buyer.example" } } };
  assert.deepEqual(await waiting({ ...grace, dealt: { enquiries: [{ contactId: "p29", state: "answered", closedBy: "u", closedAt: now }] } }), [[], "p28"]);
  assert.deepEqual(await waiting({ ...grace, profiles: { p28: { email: "alan@buyer.example" }, p29: { email: "grace@buyer.example" } }, tasks: ["p28", "p29"].map((contactId) => ({ contactId, ownerId: "u", status: "open", dueDate: "2099-01-01" })) }), [[], undefined]);
  // Their own deal is in hand, whoever there was spoken with.
  assert.deepEqual(await waiting({ deals: small, calls: [called({ dealId: "small" })] }), [[], undefined]);
  assert.deepEqual(await waiting({ deals: small, calls: [called({ dealId: "small" })], people: 1, phone: "", profiles: email }), [[], undefined]);
  // A colleague nobody contacted, at a company whose deal names nobody, still comes up.
  assert.deepEqual(await waiting({ deals: small, calls: [called({ dealId: "small" })], profiles: { p28: { phone: "+1 415 555 0177" } } }), [["p29"], undefined]);
  assert.deepEqual(await waiting({ deals: small, calls: [called({ contactId: "p28" })], people: 5 }), [["p29"], undefined]);
  // A deal whose buyer can only be written to stays, before the people to call.
  const written = [...big, { id: "small", companyId: "birch", amount: 100 }];
  assert.deepEqual(await waiting({ deals: written, calls: [called({ dealId: "big" })], office: "", phone: "", people: 5, profiles: { p25: { email: "ann@buyer.example" }, p28: { phone: "+1 415 555 0177", accountId: undefined } } }), [["small", "p28"], undefined]);
});

test("with nobody to call, a companies-only workspace is led to its companies' people, and one with people to them", async () => {
  const from = async (options: Parameters<typeof load>[0]) => (await home({ deals: [], ...options })).startFrom;
  assert.deepEqual([await from({ people: 0 }), await from({ people: 5, phone: "" }), await from({})], ["companies", "people", undefined]);
  assert.equal(await from({ people: 0, rules: [{ object: "account", read: false }] }), undefined);
});

test("someone with only a LinkedIn profile is who to write to, unless they were written to, their deal was lost or a list says not to", async () => {
  const linkedinUrl = "https://www.linkedin.com/in/grace-example", alan = { p27: { linkedinUrl: "https://www.linkedin.com/in/alan-example" } };
  const first = async (options: Parameters<typeof load>[0]) => (await home({ deals: [], people: 5, phone: "", ...options })).writeTo;
  const grace = { id: "p26", name: "Person 26", by: "linkedin" }, next = { id: "p27", name: "Person 27", by: "linkedin" };
  assert.deepEqual(await first({ profiles: { p26: { linkedinUrl } } }), grace);
  assert.deepEqual(await first({ profiles: { p26: { linkedinUrl, email: "grace@buyer.example" } } }), { ...grace, by: "email" });
  assert.deepEqual(await first({ profiles: { p26: { linkedinUrl }, ...alan }, contacted: ["p26"] }), next);
  assert.deepEqual(await first({ profiles: { p26: { linkedinUrl }, ...alan }, onLost: ["p26"] }), next);
  assert.equal(await first({ profiles: { p26: { linkedinUrl } }, customers: ["birch"] }), undefined);
  // On the do-not-call list under a number: LinkedIn is no way round it, and the next person comes up.
  assert.deepEqual(await first({ profiles: { p26: { linkedinUrl, phone: "+1 415 555 0177" }, ...alan }, doNotCall: ["+14155550177"] }), next);
  // A company's page is nobody's profile. With no way to write to anyone, their company is called and asked for them.
  const ask = { id: "p25", name: "Person 25", by: "office", company: "birch inc" };
  assert.deepEqual(await first({ profiles: { p25: { linkedinUrl: "https://www.linkedin.com/company/acme" } } }), ask);
  assert.deepEqual(await first({ contacted: ["p25"] }), { ...ask, id: "p26", name: "Person 26" });
  assert.deepEqual(await first({ alone: ["p25"] }), { ...ask, id: "p26", name: "Person 26" });
  assert.equal(await first({ doNotCall: ["+14155550100"] }), undefined);
  assert.equal(await first({ customers: ["birch"] }), undefined);
  // A deal whose person has no number says how else to reach them.
  const deal = { deals: [{ id: "small", companyId: "birch", amount: 100 }], people: 1, phone: "", office: "" };
  assert.equal((await home({ ...deal, profiles: { p29: { linkedinUrl } } })).rows[0].write, "linkedin");
  // Someone who asked not to be called is not offered LinkedIn instead, which their page would refuse. An email they may get.
  const called = { linkedinUrl, phone: "+1 415 555 0177" }, doNotCall = ["+14155550177"];
  assert.equal((await home({ ...deal, profiles: { p29: called }, doNotCall })).rows[0].write ?? null, null);
  assert.equal((await home({ ...deal, profiles: { p29: { ...called, email: "grace@buyer.example" } }, doNotCall })).rows[0].write, "email");
  assert.equal((await home(deal)).rows[0].write, undefined);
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

/** Whether the quarter will make it, as `dealQuarter.outlook` answers one member. */
async function quarter(options: Parameters<typeof load>[0], args: Values = {}) {
  const { M, runQuery } = await load(options);
  return JSON.parse(JSON.stringify(await M["dealQuarter.ts"].outlook.handler({ runQuery }, { today: TODAY, ...args })));
}
const WON = { isClosed: true, isWon: true, forecastCategory: "closed_won" };
const due = (id: string, amount: number | null, extra: Values = {}) => ({ id, amount, closeDate: "2026-12-30", ...extra });
/** A plan of `u` and `peer`, one team, the same each month. */
const yearPlan = (mine: number, theirs: number, extra: Values = {}) =>
  ({ year: 2026, fyStart: 1, total: 12 * (mine + theirs), repMonths: { u: Array(12).fill(mine), peer: Array(12).fill(theirs) }, teamMonths: { t: Array(12).fill(mine + theirs) }, ...extra });

test("the quarter counts what the Forecast module counts, and names every deal it leaves out", async () => {
  const deals = [
    due("won", 500, WON), due("won-eur", 70, { ...WON, currency: "EUR" }), due("won-before", 900, { ...WON, closeDate: "2026-09-30" }), due("lost", 800, { isClosed: true, forecastCategory: "closed_lost" }),
    due("small", 100, { forecastCategory: "commit" }), due("large", 300, { forecastCategory: "pipeline" }), due("first-day", 200, { closeDate: "2026-10-01", forecastCategory: "best_case" }), due("last-day", 50, { closeDate: "2026-12-31" }),
    due("eur", 7000, { currency: "EUR" }), due("no-amount", null), due("omitted", 600, { forecastCategory: "omit" }), due("omitted-earlier", 1, { closeDate: "2026-09-01", forecastCategory: "omit" }), due("omitted-no-date", 1, { closeDate: null, forecastCategory: "omit" }),
    due("earlier", 400, { closeDate: "2026-09-30" }), due("no-date", 400, { closeDate: null }), due("next", 400, { closeDate: "2027-01-01" }),
  ];
  const out = await quarter({ deals, role: "manager", plans: [yearPlan(0, 400)] });
  const inQuarter = (deals as unknown as Deal[]).filter((d) => d.closeDate! >= "2026-10-01" && d.closeDate! <= "2026-12-31").map((d) => ({ isClosed: false, isWon: false, currency: "USD", forecastCategory: null, ownerId: "u", ...d }));
  const forecast = systemNumbers(inQuarter, ["u"], "USD").get("u")!;
  assert.deepEqual([out.won, out.open], [{ count: forecast.won.included, amount: forecast.won.sum }, { count: forecast.open.included, amount: forecast.open.sum }]);
  assert.deepEqual([out.won, out.open], [{ count: 1, amount: 500 }, { count: 4, amount: 650 }]);
  assert.deepEqual([out.target.quarter, out.needs], [1200, { gap: 700, short: 50, largest: null }]);
  assert.deepEqual(out.rows.map((r: any) => [r.id, r.counts]), [["large", true], ["first-day", true], ["small", true], ["last-day", true], ["eur", false], ["no-amount", false]]);
  assert.deepEqual(out.leftOut.map((l: any) => [l.why, l.won, l.deals.map((d: any) => d.id)]), [
    ["earlier", false, ["earlier"]], ["no-date", false, ["no-date"]], ["no-amount", false, ["no-amount"]], ["currency", false, ["eur"]], ["omit", false, ["omitted", "omitted-earlier", "omitted-no-date"]], ["currency", true, ["won-eur"]],
  ]);
  assert.deepEqual([out.later.count, out.later.next.id], [1, "next"]);
  // Every open deal, and every one won in the quarter, is in a total, left out by name, or due later.
  const bears = deals.filter((d) => ("isWon" in d ? d.closeDate! >= "2026-10-01" : !("isClosed" in d)));
  assert.equal(out.won.count + out.open.count + out.later.count + out.leftOut.reduce((n: number, l: any) => n + l.count, 0), bears.length);
  // A target that takes every deal lists every deal.
  const many = await quarter({ deals: Array.from({ length: 40 }, (_, i) => due(`d${i}`, 100)), role: "manager", plans: [yearPlan(0, 1300)] });
  assert.deepEqual([many.needs.largest, new Set(many.rows.map((r: any) => r.id)).size, many.more], [39, 40, 0]);
});

test("a member's quarter is their own deals against their own target, with nothing their role hides", async () => {
  const deals = [due("mine", 100), due("won", 50, WON), due("theirs", 900, { ownerId: "peer" })];
  const plans = [yearPlan(100, 1000)];
  for (const owner of [undefined, "everyone", "peer"]) {
    const out = await quarter({ deals, plans, rules: [{ object: "deal", visibility: "own", unowned: false }] }, owner ? { owner } : {});
    assert.deepEqual([out.whose, out.choose, out.rows.map((r: any) => r.id), out.won.amount, out.target.quarter, out.needs.gap], ["mine", false, ["mine"], 50, 300, 250], String(owner));
  }
  const all = await quarter({ deals, plans, role: "manager" });
  assert.deepEqual([all.whose, all.company, all.open.amount, all.target.quarter], ["everyone", true, 1000, 3300]);
  // Someone who sees only some of the deals reads a share of the target, and must not set the company's by it.
  const some = await quarter({ deals, plans, role: "manager", rules: [{ object: "deal", visibility: "team", unowned: false }] });
  assert.deepEqual([some.company, some.target.quarter], [false, 300]);

  const hide = (apiName: string): ObjectRule[] => [{ object: "deal", fields: [{ apiName, level: "hidden" }] }];
  const counted = await quarter({ deals, plans, role: "manager", rules: hide("amount") });
  assert.deepEqual([counted.currency, counted.won, counted.open, counted.target, counted.needs], [null, { count: 1, amount: null }, { count: 2, amount: null }, null, null]);
  assert.ok(counted.rows.every((r: any) => r.amount === null));
  // Which deals are set to omit is not theirs to know: the answer says it counted them.
  const told = async (rules?: ObjectRule[]) => { const out = await quarter({ deals: [due("omitted", 70, { forecastCategory: "omit" })], role: "manager", rules }); return [out.omitHidden, out.open.count]; };
  assert.deepEqual([await told(), await told(hide("forecastCategory"))], [[false, 0], [true, 1]]);
  for (const rules of [hide("closeDate"), hide("isWon"), [{ object: "deal", read: false } as ObjectRule]]) assert.equal(await quarter({ deals, plans, rules }), null);
});

test("the quarter is the workspace's fiscal one", async () => {
  // A year that starts in February: Dec 24 is in Q4 FY26, November to January.
  const deals = [due("october", 100, { closeDate: "2026-10-31" }), due("january", 200, { closeDate: "2027-01-31" }), due("february", 400, { closeDate: "2027-02-01" })];
  const out = await quarter({ deals, org: { fiscalYearStartMonth: 2 }, plans: [yearPlan(100, 0, { fyStart: 2, year: 2027 })] });
  assert.deepEqual([out.start, out.end, out.quarter, out.rows.map((r: any) => r.id), out.leftOut.map((l: any) => l.why), out.later.next.id], ["2026-11-01", "2027-01-31", 3, ["january"], ["earlier"], "february"]);
  assert.equal(out.target.quarter, 300);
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

test("leads stand beside the deals, newest first, with an address where there is no number, and never one that was ruled out", async () => {
  const none = { phone: undefined };
  const lead = (madeOn: string, extra: Values = {}) => ({ lifecycleStage: "lead", custom: { "custom.sf_lead_created": madeOn, "custom.sf_lead_source": "Web" }, ...extra });
  const profiles = {
    p01: lead("2026-12-01", { phone: "+1 415 555 0131" }), p02: lead("2026-12-20", { ...none, email: "p02@birch.example" }), p03: lead("2026-12-22", { phone: "+1 415 555 0133", leadStatus: "unqualified" }),
    p04: lead("2026-12-21"), p05: lead("2026-12-23", { phone: "+1 415 555 0135", ownerId: "peer" }),
  };
  const rows = (await home({ profiles, leadFields: true })).rows as Array<Home["rows"][number] & { lead?: Values }>;
  assert.deepEqual(rows.filter((r) => r.lead).map((r) => [r.id, r.phone?.number ?? r.write, r.lead!.source]), [["p02", "email", "Web"], ["p01", "+1 415 555 0131", "Web"]]);
  assert.equal(rows[0]!.object, "deal");
  const alone = (await home({ profiles, leadFields: true, deals: [] })).rows;
  assert.deepEqual(alone.map((r) => r.id), ["p02", "p01", "p29"], "without a deal they come before people who are no lead, each once");
});
