import { ownWords, readReceived } from "../convex/lib/email/replies.ts";
import { countriesNamed, statesHeadcount } from "../convex/lib/research/companyBasics.ts";
import { personFrom } from "../convex/lib/research/webProspects.ts";
import { guessAddress } from "../convex/lib/research/reachPerson.ts";
import { COUNTRY_NAME_BY_ISO, countryKey, countrySpellings } from "../modules/kernel/dimensions.ts";
import { createSalesforceConnector } from "../engine/src/connectors/salesforce.ts";
import { automaticMerge } from "../convex/lib/objects/automaticMerge.ts";
import { rankCalls, type CallFacts } from "../convex/lib/callList.ts";
import { homeOrder, personIn } from "../convex/lib/homeOrder.ts";
import { reviewReasons } from "../convex/lib/dealReview.ts";
import { linkedinEchoes, SAME_SEND_MS } from "../convex/lib/signals/linkedinEcho.ts";
import { readEmployment } from "../convex/lib/employment.ts";
import { readWorkspace, workspaceAudit, workspaceHealth, workspacePlan } from "../convex/lib/workspaceAudit.ts";
import { builtinAuditRules } from "../engine/src/rules.ts";
import { computeHealth } from "../engine/src/healthScore.ts";
import { renewalExpiry } from "../convex/lib/agents/attribution.ts";
import { boundedValue } from "../engine/src/patchPlanWire.ts";
import { apply as configApply, empty as configEmpty, liveDocument as configLive, transition as configTransition } from "../convex/lib/configLedger/core.ts";
import { verifiedPricing, websiteRefreshPatch } from "../convex/lib/offerings.ts";
import { refIn } from "../convex/lib/crmEntries.ts";
import { DESCRIPTION_MAX, salesforceAnswer, salesforceRequest } from "../convex/lib/crmEntriesSalesforce.ts";
import { groundedThesisGrade } from "../convex/lib/conversations/facts.ts";
import { EMAIL_LOOKUP_MAX_COST_USD, EMAIL_LOOKUP_MAX_VERIFIED_ADDRESSES, EMAIL_PATTERNS, emailGuesses, findVerifiedWorkEmail } from "../convex/lib/emailFinder.ts";
import { canReserveNetwork, needsNetworkHistory, NETWORK_STALE_MS } from "../convex/lib/linkedin/networkMap.ts";
import { companySize, warmPaths } from "../convex/lib/linkedin/warmPaths.ts";
import { follow, type KnownLink } from "../convex/lib/calendar/follow.ts";
import { readCalendar, type ReadEvent } from "../convex/lib/calendar/ics.ts";
import { readHosted } from "../convex/lib/calendar/hosted.ts";
import { seriesUid } from "../convex/lib/calendar/providers.ts";
import { UnipileError } from "../convex/lib/linkedin/unipile.ts";
import { localTime } from "../convex/lib/timeZone.ts";
import { readPastedCall } from "../convex/lib/calls/pastedCall.ts";
import { partsForAgent, readEdits } from "../convex/lib/modules/pageAsk.ts";
import { changesOnly, over, promoted, rebase, savedOver, stored, waits, wholePage, type Kept } from "../convex/lib/modules/pageRebase.ts";
import { editAll, editParts, keptWords, linesOf, offeredColumns, pageParts, parseLines, renderLines, settle, type PartEdit, type PartLine } from "../modules/kernel/pageVersion.ts";
import type { ModuleManifest, Node, Role } from "../modules/kernel/manifest.ts";
import { touchedBy, compareSides, trialPlan, type Held, type Side } from "../modules/kernel/trial.ts";
import type { Intent } from "../modules/kernel/calls.ts";
import { canonicalJson } from "../modules/kernel/integrity.ts";
import { readdirSync, readFileSync } from "node:fs";
import assert from "node:assert/strict";
import test from "node:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { forcedToolCall } from "../engine/src/llm.ts";
import { callGate } from "../engine/src/callGate.ts";
import { auditSnapshot, defaultPolicy } from "../engine/src/audit.ts";
import { buildBulkUpdatePlan } from "../engine/src/bulkUpdate.ts";
import { applyPatchPlan } from "../engine/src/connector.ts";
import { scoreProspectAgainstIcp } from "../engine/src/icp.ts";
import { signApproval, verifyApprovalDigests } from "../engine/src/integrity.ts";
import { mergeSnapshots, normalizeDomain } from "../engine/src/merge.ts";
import { buildStripeBackfillPlan } from "../engine/src/backfill.ts";
import { bookingDeal, buildRevenueContracts, type StripeRevenueInvoice, type StripeRevenueSubscription } from "../engine/src/revenueContracts.ts";
import { escapeSoqlString, soqlField } from "../engine/src/mappings.ts";
import { renderManagedBlock, type ScheduleEntry } from "../engine/src/schedule.ts";
import { verifyEvidenceSpans, type MarketObservation } from "../engine/src/market.ts";
import { deriveWebsiteIcp, IcpEvidenceError } from "../engine/src/icpDerive.ts";
import type { CanonicalGtmSnapshot, GtmConnector, PatchOperation, PatchPlan } from "../engine/src/types.ts";
import { listRowsInMemory, listViewDef, registerListDef, registerListRow, type ListRow } from "../convex/lib/objects/listSpec.ts";
import { resolveObjectDef, STANDARD_OBJECTS } from "../convex/lib/objects/registry.ts";
import { aggregateRowsInMemory, compileAggregateRequest, GROUPS_MAX } from "../convex/lib/objects/reportSpec.ts";

import { hear, type OutcomeKind } from "../modules/examples/sequences/engine.ts";
import { matchingIcps, type Condition } from "../modules/kernel/automation.ts";
import { partsOf } from "../src/lib/moduleAuthoring.ts";
import { resolveProvider } from "../modules/kernel/interfaces.ts";

import { resolvePipelines } from "../convex/lib/pipelines.ts";
import { classifyDeals, cleanCell, normalizeDay, parseCsv, plainRecords, readRows } from "../convex/lib/objects/csvImport.ts";
import { cellCurrencies, columnFormats, numberFromSheet, typedMoney, unsettled } from "../convex/lib/objects/cellFormats.ts";
import { readCards } from "../src/lib/contacts-file.ts";
import { listCsv } from "../src/lib/list-csv.ts";
import { crmSays, joinFields, splitFields } from "../convex/lib/canon/dealJoin.ts";
import { groupFields, groupOf, isPersonFact, winningFact, type FieldClaim } from "../convex/lib/canon/personHold.ts";
import { fold, type Fact, type FieldFold, type LedgerEntry } from "../convex/lib/objects/fold.ts";
import { recordPool } from "../convex/lib/research/recordPool.ts";

const settings = { profile: "ci", testCases: Number(process.env.CANONCRM_HEGEL_CASES ?? 150), seed: 42 };
const label = gs.text({ alphabet: "abcdefghijklmnopqrstuvwxyz", minSize: 1, maxSize: 12 });
const amount = gs.integers({ minValue: 0, maxValue: 100_000 });
const policy = defaultPolicy("2026-05-03");

test("what is heard of a buyer leaves the same follow-ups however late, often and out of order it comes", () => {
  const schedule = { days: [1, 2, 3, 4, 5], start: "08:00", end: "17:00", timeZone: "America/New_York", holidays: [] };
  const added = Date.parse("2026-10-14T12:00:00Z"), day = 86_400_000, now = added + 3 * day;
  hegel.test((tc) => {
    const heard = tc.draw(gs.arrays(gs.integers({ minValue: 0, maxValue: 4 * 6 * 20 - 1 }), { minSize: 1, maxSize: 6 })).map((n) => ({
      kind: (["reply", "auto_reply", "unsubscribe", "accepted"] as OutcomeKind[])[n % 4], at: added + (Math.floor(n / 4) % 6 - 2) * day,
      returnOn: new Date(added + Math.floor(n / 24) * day).toISOString().slice(0, 10),
    }));
    const after = (list: typeof heard) => list.reduce((e: { state: string; addedAt: number; nextAt?: number }, o) => {
      const does = hear(o, e, schedule, now);
      return !does ? e : "finish" in does ? { state: "finished", addedAt: added } : { ...e, state: "held", nextAt: does.hold };
    }, { state: "active", addedAt: added });
    const once = after(heard);
    assert.deepEqual(after([...heard].reverse()), once);
    assert.deepEqual(after([...heard, ...heard]), once);
    assert.equal(once.state === "finished", heard.some((o) => o.at >= added && (o.kind === "reply" || o.kind === "unsubscribe")));
    if (once.state === "held") assert.ok(once.nextAt! > now);
  }, settings);
});

test("confirming a CRM creation date only changes Created and the stream version", () => {
  hegel.test(tc => {
    const createdAt = tc.draw(gs.integers({ minValue: 1, maxValue: 1000000 }));
    const entry: LedgerEntry = {
      streamId: "deal", version: 1, observedAt: 2000000, actor: { kind: "integration", id: "canon" },
      source: { kind: "import", ref: "canon:deal-created" }, body: { kind: "lifecycle", op: "create" },
    };
    const before = fold(null, entry);
    const correction: LedgerEntry = { ...entry, version: 2, observedAt: 3000000, body: { kind: "confirm", fieldIds: [], createdAt } };
    const after = fold(before, correction);
    assert.deepEqual(after, { ...before, version: 2, createdAt });
    assert.deepEqual(fold(after, { ...correction, version: 3 }), { ...after, version: 3 });
  }, settings);
});

test("a repeating calendar event is one occurrence a start, at its own wall-clock time, whatever window it is read in", () => {
  hegel.test((tc) => {
    const DAY = 86_400_000, zone = tc.draw(gs.sampledFrom(["America/New_York", "Europe/Berlin", "Australia/Lord_Howe", "Asia/Kolkata"]));
    const pad = (n: number) => String(n).padStart(2, "0"), hour = tc.draw(gs.integers({ minValue: 5, maxValue: 22 }));
    const first = Date.UTC(2026, tc.draw(gs.integers({ minValue: 0, maxValue: 11 })), tc.draw(gs.integers({ minValue: 1, maxValue: 28 })));
    const stamp = (day: number) => `${new Date(day).toISOString().slice(0, 10).replaceAll("-", "")}T${pad(hour)}3000`;
    const every = tc.draw(gs.integers({ minValue: 1, maxValue: 3 })) * (tc.draw(gs.booleans()) ? 7 : 1), skipped = tc.draw(gs.integers({ minValue: 0, maxValue: 8 }));
    const moved = tc.draw(gs.integers({ minValue: 0, maxValue: 8 }));
    const at = (k: number) => first + k * every * DAY;
    const text = (end = "") => ["BEGIN:VCALENDAR", "BEGIN:VEVENT", "UID:s", `DTSTART;TZID=${zone}:${stamp(first)}`, `RRULE:FREQ=DAILY;INTERVAL=${every}${end}`, `EXDATE;TZID=${zone}:${stamp(at(skipped))}`, "SUMMARY:Sync", "END:VEVENT",
      "BEGIN:VEVENT", "UID:s", `RECURRENCE-ID;TZID=${zone}:${stamp(at(moved))}`, `DTSTART;TZID=${zone}:${stamp(at(moved) + DAY / 2)}`, "SUMMARY:Moved", "END:VEVENT", "END:VCALENDAR"].join("\r\n");
    const read = (from: number, to: number, end?: string) => readCalendar(text(end), { from, to, far: to + 400 * DAY })!.events;
    const from = first + tc.draw(gs.integers({ minValue: -20, maxValue: 60 })) * DAY, to = from + tc.draw(gs.integers({ minValue: 1, maxValue: 90 })) * DAY;
    const events = read(from, to), key = (e: ReadEvent) => `${e.instanceStart}`;
    assert.equal(new Set(events.map(key)).size, events.length, "one occurrence a start");
    const inside = (e: ReadEvent) => e.instanceStart >= from && e.instanceStart <= to;
    assert.deepEqual(events.filter(inside).map(key).sort(), read(from - 50 * DAY, to + 50 * DAY).filter(inside).map(key).sort(), "the window never decides which there are");
    const repeats = events.filter((e) => e.title === "Sync");
    assert.ok(repeats.every((e) => localTime(e.startAt, zone).minute === hour * 60 + 30), "the same time on the clock all year");
    const until = first + tc.draw(gs.integers({ minValue: 1, maxValue: 2000 })) * 3_600_000;
    assert.deepEqual(read(from, to, `;UNTIL=${new Date(until).toISOString().slice(0, 19).replace(/[-:]/g, "")}Z`).filter((e) => e.title === "Sync").map(key), repeats.filter((e) => e.startAt <= until).map(key), "it ends at the instant its rule says");
    const days = new Set(repeats.map((e) => localTime(e.startAt, zone).date));
    for (const k of [skipped, moved]) assert.ok(!days.has(new Date(at(k)).toISOString().slice(0, 10)));
  }, settings);
});

test("following a calendar pairs each meeting with one event, and the same calendar again changes nothing", () => {
  hegel.test((tc) => {
    const DAY = 86_400_000, lastReadAt = 100 * DAY, until = 200 * DAY;
    const day = () => tc.draw(gs.integers({ minValue: 90, maxValue: 125 })) * DAY;
    const uid = () => tc.draw(gs.sampledFrom(["single", "a@g", "a_R20260301T090000@g", "b", "p@meetings.canoncrm.com"]));
    const links = new Map<string, KnownLink>();
    for (let i = tc.draw(gs.integers({ minValue: 0, maxValue: 6 })); i > 0; i--) {
      const icalUid = uid(), instanceStart = day();
      const key = icalUid.startsWith("a") || icalUid === "b" ? `${icalUid} ${instanceStart}` : icalUid;
      links.set(key, { id: `l${i}`, icalUid, instanceStart, startAt: day(), canceled: tc.draw(gs.booleans()), mine: tc.draw(gs.booleans()) });
    }
    const events = new Map<string, ReadEvent>();
    for (let i = tc.draw(gs.integers({ minValue: 0, maxValue: 8 })); i > 0; i--) {
      const icalUid = uid(), single = !icalUid.startsWith("a") && icalUid !== "b", instanceStart = day();
      events.set(single ? icalUid : `${icalUid} ${instanceStart}`, {
        icalUid, single, instanceStart, startAt: single ? instanceStart : day(), endAt: null, title: tc.draw(gs.sampledFrom(["Sync", "Review"])), allDay: false, free: false,
        cancelled: tc.draw(gs.booleans()), visibility: "default", eventType: "default", attendees: [],
      });
    }
    const read = { events: [...events.values()], total: tc.draw(gs.integers({ minValue: 0, maxValue: 1 })) + events.size, unreadable: tc.draw(gs.booleans()) ? ["b"] : [], whole: tc.draw(gs.booleans()) };
    const known = [...links.values()];
    const { changed, gone, fresh } = follow(known, read, { lastReadAt, until });
    assert.equal(new Set(changed.map((c) => c.id)).size, changed.length);
    assert.equal(new Set([...changed.map((c) => c.event), ...fresh]).size, changed.length + fresh.length, "no event is two meetings");
    const series = (uid: string) => uid.replace("_R20260301T090000", "");
    for (const c of changed) assert.equal(series(known.find((l) => l.id === c.id)!.icalUid), series(c.event.icalUid), "a meeting never becomes another series'");
    const planned = (l: { icalUid: string }) => l.icalUid.startsWith("p@");
    for (const id of gone) {
      const link = known.find((l) => l.id === id)!;
      assert.ok(read.whole && read.total > 0 && link.mine && !read.unreadable.includes(link.icalUid) && (planned(link) ? link.instanceStart : link.startAt) > lastReadAt, "gone is only what this calendar showed ahead, and a whole read no longer has");
    }
    const after = known.map((l): KnownLink => {
      const event = changed.find((c) => c.id === l.id)?.event;
      return event ? { ...l, icalUid: event.icalUid, instanceStart: planned(l) ? event.startAt : event.instanceStart, startAt: event.startAt, canceled: event.cancelled, mine: true } : { ...l, canceled: l.canceled || gone.includes(l.id) };
    });
    after.push(...fresh.map((e, i): KnownLink => ({ id: `n${i}`, icalUid: e.icalUid, instanceStart: e.instanceStart, startAt: e.startAt, canceled: false, mine: true })));
    assert.deepEqual(follow(after, read, { lastReadAt, until }), { changed: [], gone: [], fresh: [] });
  }, settings);
});

test("every occurrence Outlook gives a UID of its own is of one series, and two series stay two", () => {
  hegel.test((tc) => {
    const hex = (bytes: number) => Array.from({ length: bytes }, () => tc.draw(gs.integers({ minValue: 0, maxValue: 255 })).toString(16).padStart(2, "0")).join("");
    const made = hex(8), own = hex(16), foreign = tc.draw(gs.booleans()) ? `${own.slice(0, 12)}_R20260301T090000@google.com` : null;
    const data = foreign ? `${Buffer.from("vCal-Uid\x01\0\0\0", "latin1").toString("hex")}${Buffer.from(`${foreign}\0`).toString("hex")}` : own;
    const uid = (day: string, rest = data) => { const all = `040000008200E00074C5B7101A82E008${day}${made}${"0".repeat(16)}${(rest.length / 2).toString(16).padStart(8, "0")}${rest}`; return tc.draw(gs.booleans()) ? all.toUpperCase() : all.toLowerCase(); };
    const day = () => `07e${tc.draw(gs.integers({ minValue: 0, maxValue: 15 })).toString(16)}0${tc.draw(gs.integers({ minValue: 1, maxValue: 9 }))}1${tc.draw(gs.integers({ minValue: 0, maxValue: 9 }))}`;
    const series = seriesUid(uid("00000000"))!, one = seriesUid(uid(day()))!;
    assert.deepEqual([series.dated, one.dated, one.uid], [false, true, series.uid]);
    if (foreign) assert.equal(one.uid, foreign, "what another calendar called it, as a link does");
    else assert.equal(seriesUid(one.uid)?.uid, one.uid, "what it is called is already without its day");
    assert.notEqual(seriesUid(uid(day(), `${own.slice(0, 30)}${own.endsWith("00") ? "01" : "00"}`))!.uid, series.uid);
  }, settings);
});

test("a calendar read through Unipile is whole only when every page of it came, however its pages go on", async () => {
  await hegel.testAsync(async (tc) => {
    const HOUR = 3_600_000, days = { from: 100 * 24 * HOUR, to: 160 * 24 * HOUR, far: 200 * 24 * HOUR };
    const n = tc.draw(gs.integers({ minValue: 0, maxValue: 140 })), cut = tc.draw(gs.sampledFrom([10, 25, 50, 100]));
    const by = tc.draw(gs.sampledFrom(["cursor", "offset", "offset refused", "offset ignored", "offset empty"]));
    const time = (at: number) => ({ date_time: new Date(at).toISOString() });
    const all = Array.from({ length: n }, (_, i) => ({ id: `e${i}`, ical_uid: `e${i}@g`, title: "", start: time(days.from + i * HOUR), end: time(days.from + (i + 1) * HOUR), is_cancelled: false, is_all_day: false }));
    const client = {
      getCalendarAccount: async () => ({ id: "a", provider: "google" as const, status: "OK", address: "me@acme.example", createdAt: 0 }),
      listCalendars: async () => [{ id: "main", is_primary: true }], getCalendarEvent: async () => null,
      listCalendarEvents: async (_a: string, _c: string, { cursor, offset = 0, limit }: { cursor?: string; offset?: number; limit: number }) => {
        if (offset && by === "offset refused") throw new UnipileError(400, "errors/invalid_parameters");
        if (offset && by === "offset empty") return { items: [], cursor: null };
        const from = cursor ? Number(cursor) : by === "offset" ? offset : 0, to = from + Math.min(cut, limit);
        return { items: all.slice(from, to), cursor: by === "cursor" && to < n ? String(to) : null };
      },
    };
    const { read } = await readHosted(client, "google", { account: "a", calendar: null }, days, null, "me@acme.example");
    assert.equal(new Set(read.events.map((e) => e.icalUid)).size, read.events.length, "no event is there twice");
    if (read.whole) assert.equal(read.events.length, n, "what is missing never passes for free or called off");
    if (by === "cursor" || by === "offset") assert.ok(read.whole, "and a calendar that can be read whole is");
  }, settings);
});

test("the weekly deal review flags what the audit flags, except what has something planned", () => {
  hegel.test((tc) => {
    const day = (offset: number) => new Date(Date.parse(policy.today) + offset * 86_400_000).toISOString();
    const closeDate = tc.draw(gs.booleans()) ? day(tc.draw(gs.integers({ minValue: -60, maxValue: 60 }))).slice(0, 10) : null;
    const lastContactAt = Date.parse(day(-tc.draw(gs.integers({ minValue: 0, maxValue: 90 }))));
    const planned = tc.draw(gs.booleans());
    const deal = { id: "d", name: "Deal", accountId: "a", ...(closeDate && { closeDate }), lastActivityAt: new Date(lastContactAt).toISOString() };
    const asked = ["past-close-date", "closing-soon-inactive", "stale-deal"];
    const audit = auditSnapshot({ ...snapshot(), deals: [deal] }, policy).findings.map((f) => f.ruleId).filter((id) => asked.includes(id));
    const facts = { closeDate, activity: { lastContactAt, planned }, addedAt: 0 };
    const review = reviewReasons(facts, policy).filter((r) => r !== "nothing-planned");
    assert.deepEqual([...review].sort(), audit.filter((id) => !planned || id === "past-close-date").sort());
    assert.deepEqual(reviewReasons({ ...facts, activity: null }, policy), review.filter((r) => r === "past-close-date"));
  }, settings);
});

test("patch plan values accept only printable Convex keys through depth eight", () => {
  hegel.test((tc) => {
    const key = tc.draw(gs.sampledFrom([
      tc.draw(gs.text({ maxSize: 20 })), tc.draw(label), " $~", "$foo", "café", "a\n", "", "x".repeat(200), "x".repeat(201),
    ]));
    const depth = tc.draw(gs.integers({ minValue: 1, maxValue: 10 }));
    let value: unknown = { [key]: "café" };
    for (let i = 1; i < depth; i++) value = i % 2 ? [value] : { nested: value };
    const valid = key.length > 0 && key.length <= 200 && key[0] !== "$" &&
      [...key].every(c => c.charCodeAt(0) >= 32 && c.charCodeAt(0) <= 126);
    assert.equal(boundedValue(value), valid && depth <= 8);
  }, settings);
});

test("a guide topic's parts join back to its text, each within the limit", () => {
  hegel.test((tc) => {
    const lines = Array.from({ length: tc.draw(gs.integers({ minValue: 0, maxValue: 12 })) }, () => tc.draw(gs.sampledFrom(["", "", "```", "a", "- one two three", "## Heading"])));
    const text = lines.join("\n"), max = tc.draw(gs.integers({ minValue: 1, maxValue: 30 }));
    const parts = partsOf(text, max);
    assert.equal(parts.join(""), text);
    assert.ok(parts.length >= 1 && parts.every((p) => p.length <= max));
  }, settings);
});

test("a shared interface is served by the admin's choice or nothing, and by nothing that is off or breaks the contract", () => {
  hegel.test((tc) => {
    const count = tc.draw(gs.integers({ minValue: 0, maxValue: 6 }));
    const providers = Array.from({ length: count }, (_, i) => ({
      moduleId: `@m/${i}`, on: tc.draw(gs.booleans()), conforms: tc.draw(gs.booleans()), since: tc.draw(gs.integers({ minValue: 0, maxValue: 3 })),
    }));
    const chosen = tc.draw(gs.booleans()) ? `@m/${tc.draw(gs.integers({ minValue: 0, maxValue: 7 }))}` : null;
    const found = resolveProvider(providers, chosen);
    assert.deepEqual(resolveProvider([...providers].reverse(), chosen), found, "the order the rows are read in never decides");
    const able = providers.filter((p) => p.on && p.conforms && (chosen === null || p.moduleId === chosen));
    assert.equal("moduleId" in found, able.length > 0);
    if (!("moduleId" in found)) return;
    const served = able.find((p) => p.moduleId === found.moduleId);
    assert.ok(served);
    assert.ok(able.every((p) => p.since >= served.since));
  }, settings);
});

test("adding an ICP selector can only narrow the active subjects of an automation", () => {
  hegel.test((tc) => {
    const count = tc.draw(gs.integers({ minValue: 1, maxValue: 10 }));
    const icps = Array.from({ length: count }, (_, i) => ({ key: `icp-${i}`, active: tc.draw(gs.booleans()) }));
    const chosen = icps.filter(() => tc.draw(gs.booleans())).map((i) => i.key);
    const key = tc.draw(gs.sampledFrom(icps.map((i) => i.key)));
    const conditions: Condition[] = chosen.length ? [{ field: "id", op: "in", value: chosen }] : [];
    const matched = matchingIcps(icps, conditions);
    const narrowed = matchingIcps(icps, [...conditions, { field: "id", op: "eq", value: key }]);
    assert.deepEqual(narrowed, matched.filter((i) => i.key === key));
    const eligibleKeys = new Set(chosen.length ? chosen : icps.map((i) => i.key));
    assert.deepEqual(matched.map((i) => i.key), icps.flatMap((i) => i.active && eligibleKeys.has(i.key) ? [i.key] : []));
  }, settings);
});

test("count-ordered aggregates retain the largest groups and count every matching row in the total", () => {
  const def = listViewDef("contact", resolveObjectDef(STANDARD_OBJECTS.contact));
  const request = compileAggregateRequest("contact", def, {
    groupBy: [{ field: "title" }], groupOrder: "firstMeasureDesc", measures: [{ fn: "count" }],
  }, () => undefined);
  hegel.test((tc) => {
    const singletons = tc.draw(gs.integers({ minValue: GROUPS_MAX - 5, maxValue: GROUPS_MAX + 5 }));
    const counts = new Map<string | null, number>(Array.from({ length: singletons }, (_, i) => [`Job ${i}`, 1]));
    counts.set("VP Sales", tc.draw(gs.integers({ minValue: 2, maxValue: 10 })));
    counts.set(null, tc.draw(gs.integers({ minValue: 1, maxValue: 10 })));
    const rows: ListRow[] = [];
    for (const [title, count] of counts) {
      for (let i = 0; i < count; i++) {
        rows.push({ id: String(rows.length), object: "contact", status: "active", version: 1, title: "Contact", createdAt: 1, updatedAt: 1, deletedAt: null, values: { title } });
      }
    }
    const { groups, total, truncated } = aggregateRowsInMemory(request, rows, () => new Map(), {});
    assert.equal(groups.length, Math.min(counts.size, GROUPS_MAX));
    assert.equal(truncated, counts.size > GROUPS_MAX);
    let previous = Infinity;
    let returned = 0;
    for (const { keys: [key], values: [count] } of groups) {
      assert.ok(typeof count === "number" && count <= previous);
      assert.equal(count, counts.get(key as string | null));
      counts.delete(key as string | null);
      previous = count;
      returned += count;
    }
    let omitted = 0;
    for (const count of counts.values()) {
      assert.ok(count <= previous);
      omitted += count;
    }
    assert.deepEqual(total, [returned + omitted]);
    assert.deepEqual(total, [rows.length]);
  }, settings);
});

test("Claude tool calls reject schema violations and retry once", async () => {
  await hegel.testAsync(async (tc) => {
    const answer = tc.draw(label);
    // A field the schema wants even when there is nothing to say, as the conversation facts are asked for.
    const note = tc.draw(gs.booleans()) ? answer : null;
    const bad = tc.draw(gs.sampledFrom(["not json", "{}", '{"answer":5}', '{"answer":"valid","extra":true}']));
    const recovers = tc.draw(gs.booleans());
    let attempts = 0;
    const result = forcedToolCall("Describe the account", "answer", {
      type: "object", properties: { answer: { type: "string" }, note: { type: ["string", "null"] } }, required: ["answer", "note"], additionalProperties: false,
    }, "sonnet", {
      provider: "claude-code", apiKey: "test-plan-token",
      claudeCode: { baseUrl: "https://records.example.test", serviceToken: "service-token", userId: "test-user" },
      fetchImpl: async (input, init) => {
        assert.equal(input, "https://records.example.test/v1/claude-code/run");
        assert.equal(init?.redirect, "error");
        attempts += 1;
        return Response.json({ text: attempts === 2 && recovers ? JSON.stringify({ answer, note }) : bad });
      },
    });
    if (recovers) assert.deepEqual(await result, { answer, note });
    else await assert.rejects(result, /invalid structured response/);
    assert.equal(attempts, 2);
  }, settings);
});

test("Model calls sharing a plan stay within their limit, and each caller gets its own answer", async () => {
  await hegel.testAsync(async (tc) => {
    const provider = tc.draw(gs.sampledFrom(["openai", "claude-code"] as const));
    const limit = tc.draw(gs.integers({ minValue: 1, maxValue: 5 }));
    const outcome = gs.sampledFrom(["answers", "answers", "refused", "breaks"]);
    // What each call meets the first time, the second, and any time after.
    const plans = tc.draw(gs.arrays(gs.tuples(outcome, outcome, outcome, gs.integers({ minValue: 1, maxValue: 6 })), { maxSize: 12 }));
    const gate = callGate({ provider }, limit, { pauseMs: 0 });
    const runs = plans.map(() => 0);
    const begun: number[] = [];
    let active = 0;
    let refused = false;
    let answeredSince = true;
    let usedUp = false;
    const results = await Promise.allSettled(plans.map(([first, second, later, ticks], i) => gate(async () => {
      const attempt = runs[i]++;
      if (!attempt) begun.push(i);
      active++;
      assert.ok(active <= (refused || provider === "claude-code" ? 1 : limit));
      for (let tick = 0; tick < ticks; tick++) await new Promise((resolve) => setImmediate(resolve));
      active--;
      const outcome = [first, second, later][Math.min(attempt, 2)];
      if (outcome === "answers") {
        answeredSince = true;
        return i;
      }
      if (outcome === "breaks") throw new Error(`broke ${i}`);
      if (attempt && !answeredSince) usedUp = true;
      refused = true;
      answeredSince = false;
      throw new Error(`OpenAI API error 429: ${i}`);
    })));
    assert.deepEqual(begun, plans.map((_, i) => i));
    results.forEach((result, i) => {
      const met = [...plans[i].slice(0, 2), ...Array(12).fill(plans[i][2])].slice(0, runs[i]);
      const last = met.pop();
      assert.ok(met.every((outcome) => outcome === "refused"), "only a refused call is made again");
      if (last === "answers") assert.deepEqual(result, { status: "fulfilled", value: i });
      else assert.match(String((result as PromiseRejectedResult).reason), new RegExp(` ${i}$`));
      if (last === "refused") assert.ok(usedUp, "a refusal is final only once the plan answers nothing between two of them");
    });
  }, settings);
});

function snapshot(provider: CanonicalGtmSnapshot["provider"] = "hubspot"): CanonicalGtmSnapshot {
  return { generatedAt: "2026-05-01", provider, accounts: [], contacts: [], users: [], deals: [], activities: [] };
}

test("workspace checks agree across page splits and skip comparisons when a read stops or changes", async () => {
  await hegel.testAsync(async (tc) => {
    const source = snapshot();
    const size = tc.draw(gs.integers({ minValue: 2, maxValue: 8 }));
    source.accounts = Array.from({ length: size }, (_, i) => ({ id: String(i), name: String(i), domain: "same.test" }));
    source.contacts = [{ id: "person", accountId: "0" }];
    source.deals = [{ id: "linked", name: "Linked", accountId: String(size - 1) }, { id: "missing", name: "Missing" }];
    const width = tc.draw(gs.integers({ minValue: 1, maxValue: size }));
    const stop = tc.draw(gs.integers({ minValue: 1, maxValue: size + 2 }));
    async function check(limit: number, change = false) {
      let verifying = false;
      const read = await readWorkspace(async (table, cursor, budget) => {
        const start = Number(cursor);
        const end = start + Math.min(budget, verifying ? 2 : width);
        const page = source[table].slice(start, end);
        if (change && verifying && table === "contacts") page.length = 0;
        if (table === "users") verifying = true;
        return { json: JSON.stringify(page), scanned: page.length, pending: false, split: budget > 1000, continueCursor: String(end), isDone: end >= source[table].length };
      }, limit);
      return workspaceAudit(read, policy, builtinAuditRules);
    }
    const full = await check(100);
    assert.equal(full.coverage.complete, true);
    const expected = auditSnapshot(source, policy);
    assert.deepEqual(workspacePlan(full, { limit: 100 }).plan.findings, expected.findings);
    assert.deepEqual(workspaceHealth(full).entry.byRule, computeHealth(expected, source, source.generatedAt).byRule);
    for (const partial of [await check(stop), await check(100, true)]) {
      assert.equal(partial.coverage.complete, false);
      assert.ok(partial.coverage.skippedRules.includes("missing-deal-owner"));
      assert.ok(partial.coverage.skippedRules.includes("missing-deal-account"));
      const result = workspacePlan(partial, { limit: 100 });
      assert.ok(result.plan.findings.every(f => f.ruleId === "missing-deal-amount"));
      assert.deepEqual(workspaceHealth(partial).sample, result.plan.findings);
    }
  }, settings);
});

test("audit leaves input untouched and requires review for generated operations", () => {
  hegel.test((tc) => {
    const source = snapshot();
    source.deals = tc.draw(gs.arrays(gs.record({
      amount,
      name: label,
      isClosed: gs.booleans(),
      closeDate: gs.sampledFrom(["2026-04-01", "2026-06-01", undefined]),
      nextStep: gs.sampledFrom(["Call buyer", undefined]),
    }), { maxSize: 12 })).map((deal, index) => ({ ...deal, id: `deal-${index}` }));
    const before = structuredClone(source);
    const plan = auditSnapshot(source, policy);
    assert.deepEqual(source, before);
    assert.equal(plan.dryRun, true);
    assert.equal(plan.status, plan.operations.length ? "needs_approval" : "draft");
    for (const operation of plan.operations) assert.equal(operation.approvalRequired, true);
  }, settings);
});

test("a plain DNS name normalizes idempotently across case, www and path variants", () => {
  hegel.test((tc) => {
    const domain = `company-${tc.draw(label)}.example`;
    const scheme = tc.draw(gs.sampledFrom(["", "http://", "https://"]));
    const prefix = tc.draw(gs.sampledFrom(["", "www."]));
    const path = tc.draw(gs.sampledFrom(["", "/", "/about"]));
    const normalized = normalizeDomain(` ${scheme}${prefix}${domain.toUpperCase()}${path} `);
    assert.equal(normalized, domain);
    assert.equal(normalizeDomain(normalized), normalized);
  }, settings);
});

test("a website URL's query and fragment do not affect its account domain", () => {
  hegel.test((tc) => {
    const domain = `${tc.draw(label)}.example`;
    tc.assume(!domain.startsWith("www."));
    const suffix = tc.draw(gs.sampledFrom(["?", "#", "/?"]));
    const website = `https://${domain}${suffix}${tc.draw(label)}`;
    tc.note(website);
    assert.equal(normalizeDomain(website), new URL(website).hostname);
  }, settings);
});

test("merging coalesces domain variants and keeps first source precedence", () => {
  hegel.test((tc) => {
    const domain = `company-${tc.draw(label)}.example`;
    const first = snapshot("hubspot");
    const second = snapshot("salesforce");
    const industry = tc.draw(label);
    first.accounts = [{ id: "a", domain, name: "First", industry }];
    second.accounts = [{ id: "b", domain: `https://www.${domain.toUpperCase()}/`, name: "Second", industry: `${industry} tech` }];
    for (const [primary, secondary] of [[first, second], [second, first]]) {
      const { snapshot: merged, report } = mergeSnapshots([primary, secondary]);
      assert.equal(merged.accounts.length, 1);
      assert.equal(merged.accounts[0].industry, primary.accounts[0].industry);
      assert.deepEqual(merged.accounts[0].identities, [primary, secondary].map((source) => ({
        provider: source.provider, externalId: source.accounts[0].id,
      })));
      assert.ok(report.conflicts.some(({ field }) => field === "industry"));
    }
  }, settings);
});

test("merging keeps a contact linked to its canonical account and owner", () => {
  hegel.test((tc) => {
    const id = tc.draw(label);
    const source = snapshot();
    const accountId = `account-${id}`;
    const ownerId = tc.draw(gs.booleans()) ? accountId : `user-${id}`;
    source.accounts = [{ id: accountId, name: "Account", ownerId, domain: `company-${id}.example` }];
    source.users = [{ id: ownerId, name: "Owner", email: `owner-${id}@example.com` }];
    source.contacts = [{ id: `contact-${id}`, accountId, ownerId }];
    const matching = snapshot("salesforce");
    matching.accounts = [{ ...source.accounts[0], id: "other-account", ownerId: "other-owner" }];
    matching.users = [{ ...source.users[0], id: "other-owner" }];

    for (const sources of [[source], [matching, source]]) {
      const { snapshot: merged } = mergeSnapshots(sources);
      assert.equal(merged.contacts[0].accountId, merged.accounts[0].id);
      assert.equal(merged.contacts[0].ownerId, merged.users[0].id);
      assert.equal(merged.accounts[0].ownerId, merged.users[0].id);
    }
  }, settings);
});

const operation: PatchOperation = {
  id: "next-step",
  operation: "set_field",
  objectType: "deal",
  objectId: "deal-1",
  field: "nextStep",
  reason: "Set the next step",
  beforeValue: "initial",
  afterValue: "proposed",
  riskLevel: "low",
  approvalRequired: true,
};

test("approval signatures bind the plan, guards, filter, operation and override", () => {
  hegel.test((tc) => {
    const key = Buffer.alloc(32, 42);
    const value = tc.draw(label);
    const candidate = { ...operation, afterValue: value };
    const plan: PatchPlan = {
      ...emptyPlan,
      id: value,
      operations: [candidate],
      filter: { objectType: "deal", where: [`stage=${value}`] },
      guards: [{ objectType: "deal", where: [`stage=${value}`], expect: "none" }],
    };
    const digest = signApproval(plan, candidate, value, key);
    assert.equal(digest, signApproval({ ...plan }, { ...candidate }, value, key));
    assert.notEqual(digest, signApproval({ ...plan, id: `${value}-other` }, candidate, value, key));
    assert.notEqual(digest, signApproval({ ...plan, filter: undefined }, candidate, value, key));
    assert.notEqual(digest, signApproval({ ...plan, guards: undefined }, candidate, value, key));
    const changes: Partial<PatchOperation>[] = [
      { sourceRuleOrPolicy: `draft:${value}` }, { evidenceIds: [value] }, { field: "stage" },
      { beforeValue: `old-${value}` }, { afterValue: `${value} changed` }, { reason: value },
      { preconditions: [{ field: "stage", expectedValue: value }] }, { forceArchiveDuplicate: true },
    ];
    for (const change of changes) {
      assert.notEqual(digest, signApproval(plan, { ...candidate, ...change }, value, key));
    }
    assert.notEqual(digest, signApproval(plan, { ...candidate, objectId: `deal-${value}` }, value, key));
    assert.notEqual(digest, signApproval(plan, candidate, `${value} changed`, key));
    assert.equal(verifyApprovalDigests(plan, [candidate.id], {}, tc.draw(gs.booleans()) ? {} : undefined).ok, false);
  }, settings);
});

test("grouped updates tolerate only their own filter changes and preserve sibling CAS", async () => {
  await hegel.testAsync(async (tc) => {
    const source = snapshot();
    const deal = { id: "d1", name: tc.draw(label), stage: "prospecting", amount: 100, ownerId: "u1", nextStep: tc.draw(label) };
    source.deals.push(deal);
    const first = tc.draw(gs.sampledFrom(["stage", "amount", "nextStep"] as const));
    const other = first === "nextStep" ? "name" : tc.draw(gs.sampledFrom(["name", "nextStep"] as const));
    const drift = tc.draw(gs.sampledFrom(["none", other, first, "ownerId", "read-failure"] as const));
    const next = { stage: "qualified", amount: "5000", nextStep: "" };
    const plan = buildBulkUpdatePlan(source, {
      objectType: "deal", where: [`${first}=${deal[first]}`, `${other}=${deal[other]}`],
      set: { [first]: next[first], ownerId: "u2" },
    });
    let wroteFirst = false;
    const result = await applyPatchPlan({
      provider: source.provider,
      fetchSnapshot: async () => source,
      readField: async (_, __, field) => {
        if (wroteFirst && drift === "read-failure") throw new Error("Provider unavailable");
        return Reflect.get(deal, field);
      },
      applyOperation: async (op) => {
        const value = op.field === "amount" ? Number(op.afterValue) : op.afterValue || undefined;
        Reflect.set(deal, op.field!, value);
        if (op.field === first) {
          wroteFirst = true;
          if (drift !== "none" && drift !== "read-failure") Reflect.set(deal, drift, "external-edit");
        }
        return { operationId: op.id, status: "applied" };
      },
    }, plan, { approvedOperationIds: plan.operations.map(op => op.id) });
    const second = drift === "none" ? "applied" : drift === "read-failure" ? "failed" : "conflict";
    assert.deepEqual(result.results.map(r => r.status), ["applied", second]);
    if (drift === "read-failure") assert.equal(result.status, "partial");
    assert.equal(deal.ownerId, drift === "none" ? "u2" : drift === "ownerId" ? "external-edit" : "u1");
  }, settings);
});

test("verified evidence is non-trivial, verbatim and attributed to its vendor", () => {
  hegel.test((tc) => {
    const vendorId = tc.draw(label);
    const quote = `A captured sentence about ${tc.draw(label)}.`;
    const captureHash = "capture-home";
    const captures = {
      entries: [{ captureHash, vendorId }],
      textByHash: new Map([[captureHash, quote]]),
    };
    const observation: MarketObservation = {
      id: "observation", vendorId, claimId: "claim", observedAt: "2026-05-03",
      intensity: "loud", confidence: "high", reason: "Hero copy",
      evidence: [{ id: "quote", sourceSystem: "web", sourceObjectType: "page", sourceObjectId: "page", metadata: { captureHash }, text: quote }],
    };
    assert.deepEqual(verifyEvidenceSpans([observation], captures), []);
    assert.equal(verifyEvidenceSpans([{ ...observation, vendorId: `${vendorId}-other` }], captures).length, 1);
    const short = { ...observation, evidence: [{ ...observation.evidence[0], text: quote.slice(0, tc.draw(gs.integers({ minValue: 0, maxValue: 7 }))) }] };
    assert.equal(verifyEvidenceSpans([short], captures).length, 1);
  }, settings);
});

test("an ICP is backed by two different quotes from the site or fails, and a repair keeps its first answer", async () => {
  const real = ["Dispatch software for freight brokers.", "Built for operations managers.", "Priced per truck each month."];
  const quotes = gs.arrays(gs.sampledFrom([...real, "Dispatch software for freight", "Dispatch tools for brokers.", "Loved by every carrier.", "Built for"]), { maxSize: 4 });
  await hegel.testAsync(async (tc) => {
    const [first, second] = [tc.draw(quotes), tc.draw(quotes)];
    const rows = (list: string[]) => list.map((quote) => ({ label: "Offer", quote, source: "homepage" }));
    let asked = 0;
    const result = await deriveWebsiteIcp({
      domain: "acme.example", apiKey: "test", sources: [{ id: "homepage", url: "https://acme.example/", text: real.join(" ") }],
      derive: async () => ++asked === 1 ? { companyName: "Acme", industries: ["freight"], titleKeywords: ["operations manager"], evidence: rows(first) } : { companyName: "Other", industries: ["retail"], evidence: rows(second) },
    }).catch((error: unknown) => { if (error instanceof IcpEvidenceError) return null; throw error; });
    // "Dispatch software for freight" is part of the first real quote, so the two count once.
    const passages = (list: string[]) => new Set(list.map((q) => real.findIndex((r) => q.length >= 12 && r.includes(q))).filter((i) => i >= 0)).size;
    const passes = passages(first) >= 2;
    assert.equal(asked, passes ? 1 : 2);
    assert.equal(result !== null, passes || passages([...first, ...second]) >= 2);
    if (!result) return;
    assert.equal(passages(result.evidence.map((e) => e.excerpt)), result.evidence.length);
    assert.deepEqual([result.company.name, result.icp.firmographics.industries], ["Acme", ["freight"]]);
  }, settings);
});

test("SOQL identifiers contain only identifier segments and LIKE literals escape wildcards", () => {
  hegel.test((tc) => {
    const field = `${tc.draw(label)}.${tc.draw(label)}__c`;
    const delimiter = tc.draw(gs.sampledFrom([" ", ",", "'", "\n", "(", ")"]));
    assert.equal(soqlField(field), field);
    assert.throws(() => soqlField(field + delimiter + tc.draw(label)));
    const input = tc.draw(gs.text({ alphabet: "abc\\'%_", maxSize: 25 }));
    const escaped = escapeSoqlString(input, true);
    assert.match(escaped, /^(?:[abc]|\\[\\'%_])*$/);
    assert.equal(escaped.replace(/\\(.)/g, "$1"), input);
  }, settings);
});

test("crontab rendering accepts only parsed cron and quoted, safe schedule names", () => {
  hegel.test((tc) => {
    const profile = tc.draw(label);
    const id = `sch-${tc.draw(label)}`;
    const minute = tc.draw(gs.integers({ minValue: 0, maxValue: 59 }));
    const entry: ScheduleEntry = { id, label: "Daily", argv: ["audit"], cron: `${minute} * * * *`, provider: "local", enabled: true, createdAt: "" };
    const render = (profile: string, entry: ScheduleEntry) => renderManagedBlock(profile, [entry], "fullstackgtm");
    assert.deepEqual(render(profile, entry).split("\n").filter((line) => !line.startsWith("#")), [
      `${entry.cron} fullstackgtm schedule run '${id}' --profile '${profile}' --trigger cron`,
    ]);
    const invalid = tc.draw(gs.sampledFrom([".", "..", "-option", "two words", "bad;name", "bad%name"]));
    assert.throws(() => render(invalid, entry));
    assert.throws(() => render(profile, { ...entry, id: invalid }));
    assert.throws(() => render(profile, { ...entry, cron: `${entry.cron} extra` }));
  }, settings);
});

test("strict ICP persona scoring requires a title or headline match even with matching level and department", () => {
  hegel.test((tc) => {
    const title = tc.draw(label);
    const department = tc.draw(label);
    const level = tc.draw(label);
    const prospect = { jobTitle: title, jobLevel: level, jobDepartment: department };
    const keyword = `${title} lead`;
    const icp = {
      name: "Strict persona",
      firmographics: {},
      persona: { titleKeywords: [keyword], jobLevels: [level], departments: [department] },
      scoring: { requireTitleKeyword: true },
    };
    const headline = tc.draw(gs.sampledFrom([undefined, "Unknown", keyword.toUpperCase()]));
    assert.equal(scoreProspectAgainstIcp({ ...prospect, headline }, icp).score, headline === keyword.toUpperCase() ? 1 : 0);
  }, settings);
});

type ApplyState = {
  live: string;
  expected: string;
  planned: { beforeValue: string; afterValue: string };
};

const emptyPlan = auditSnapshot(snapshot(), policy);

const applyMachine: hegel.stateful.StateMachine<ApplyState> = {
  rules: {
    planNextStep(tc, state) {
      state.planned = { beforeValue: state.live, afterValue: tc.draw(label) };
    },
    editProvider(tc, state) {
      state.live = state.expected = tc.draw(label);
    },
    async attemptApply(tc, state) {
      const approved = tc.draw(gs.booleans());
      const eligible = approved && state.expected === state.planned.beforeValue;
      const plan: PatchPlan = {
        ...emptyPlan,
        status: "needs_approval",
        operations: [{ ...operation, ...state.planned }],
      };
      const batched = tc.draw(gs.booleans());
      const write: NonNullable<GtmConnector["applyOperation"]> = async (op) => {
        assert.ok(eligible, "ineligible operation reached the provider");
        assert.ok(typeof op.afterValue === "string");
        state.live = op.afterValue;
        return { status: "applied", operationId: op.id };
      };
      const connector: GtmConnector = {
        provider: "hubspot",
        fetchSnapshot: async () => snapshot(),
        readField: async () => state.live,
        applyOperation: write,
        applyBatch: batched ? async (ops) => Promise.all(ops.map(async (op) =>
          op.beforeValue === state.live ? write(op) : { status: "conflict", operationId: op.id },
        )) : undefined,
        applyBatchLimit: 1,
      };
      const result = await applyPatchPlan(connector, plan, { approvedOperationIds: approved ? [operation.id] : [] });
      assert.equal(result.results[0]?.status, eligible ? "applied" : approved ? "conflict" : "skipped");
      if (eligible) state.expected = state.planned.afterValue;
    },
  },
  invariants: {
    providerMatchesModel: { check: (_tc, state) => assert.equal(state.live, state.expected), alwaysCheck: true },
  },
};

test("apply follows a compare-and-set model across replans, external edits, approvals and retries", async () => {
  await hegel.testAsync((tc) => hegel.stateful.runAsync(tc, applyMachine, {
    live: "initial",
    expected: "initial",
    planned: { beforeValue: "initial", afterValue: "proposed" },
  }, { stepCount: 15 }), settings);
});

// Revenue contracts (docs/revenue-contracts.md): one booking per subscription, never per invoice.
function revenueFixture(tc: hegel.TestCase) {
  const subscriptionCount = tc.draw(gs.integers({ minValue: 0, maxValue: 4 }));
  const subscriptions: StripeRevenueSubscription[] = Array.from({ length: subscriptionCount }, (_, i) => ({
    id: `sub_${i}`,
    status: tc.draw(gs.sampledFrom(["active", "canceled", "past_due", "trialing"])),
    customerName: `Customer ${tc.draw(label)}`,
    startDate: "2026-01-01",
    lines: [{ quantity: 1, unitAmount: tc.draw(amount), interval: tc.draw(gs.sampledFrom(["month", "year", "week"])) }],
  }));
  const invoiceCount = tc.draw(gs.integers({ minValue: 0, maxValue: 12 }));
  const invoices: StripeRevenueInvoice[] = Array.from({ length: invoiceCount }, (_, i) => {
    const paid = tc.draw(amount);
    const subscription = tc.draw(gs.integers({ minValue: -1, maxValue: subscriptionCount }));
    return {
      id: `in_${i}`,
      subscriptionId: subscription >= 0 ? `sub_${subscription}` : undefined,
      status: "paid",
      amountDue: paid,
      amountPaid: paid,
      amountRemaining: 0,
    };
  });
  return { subscriptions, invoices };
}

test("every invoice attaches to exactly one known contract or is listed unattached, and grouping ignores order", () => {
  hegel.test((tc) => {
    const { subscriptions, invoices } = revenueFixture(tc);
    const result = buildRevenueContracts(subscriptions, invoices);
    const attached = result.contracts.flatMap((contract) => contract.invoiceIds);
    assert.equal(new Set(attached).size, attached.length);
    assert.equal(attached.length + result.unattached.length, invoices.length);
    assert.deepEqual(buildRevenueContracts([...subscriptions].reverse(), [...invoices].reverse()), result);
  }, settings);
});

test("adding invoices never changes how many deals the backfill books", () => {
  hegel.test((tc) => {
    const { subscriptions, invoices } = revenueFixture(tc);
    const cut = tc.draw(gs.integers({ minValue: 0, maxValue: invoices.length }));
    const book = (rows: StripeRevenueInvoice[]) => {
      const { contracts } = buildRevenueContracts(subscriptions, rows);
      return buildStripeBackfillPlan(contracts, snapshot(), { now: () => new Date("2026-07-01T00:00:00.000Z") })
        .plan.operations.filter((operation) => operation.objectType === "deal")
        .map((operation) => operation.id);
    };
    const deals = book(invoices.slice(0, cut));
    assert.equal(deals.length, subscriptions.length);
    assert.deepEqual(book(invoices), deals);
  }, settings);
});

test("a contract's booking is its opening MRR at its start date, and later invoices never move it", () => {
  hegel.test((tc) => {
    const { subscriptions, invoices } = revenueFixture(tc);
    const late: StripeRevenueInvoice[] = Array.from({ length: tc.draw(gs.integers({ minValue: 0, maxValue: 4 })) }, (_, i) => {
      const due = tc.draw(amount);
      return { id: `in_late_${i}`, subscriptionId: `sub_${tc.draw(gs.integers({ minValue: 0, maxValue: Math.max(0, subscriptions.length - 1) }))}`, status: "paid", amountDue: due, amountPaid: due, amountRemaining: 0, periodStart: "2099-01-01" };
    });
    const before = buildRevenueContracts(subscriptions, invoices).contracts;
    const after = buildRevenueContracts(subscriptions, [...invoices, ...late]).contracts;
    assert.equal(after.length, before.length);
    before.forEach((contract, i) => {
      const out = bookingDeal(contract);
      assert.ok(out.ok);
      assert.equal(out.deal.closeDate, contract.startDate);
      assert.equal(out.deal.amountCents, contract.mrr === undefined ? undefined : Math.round(contract.mrr * 100));
      // A contract that already had a paid invoice keeps its opening amount.
      const opened = invoices.some((inv) => inv.subscriptionId === contract.stripeSubscriptionId && inv.status === "paid" && inv.amountDue > 0);
      if (opened) assert.equal(after[i]!.mrr, contract.mrr);
      assert.equal(after[i]!.renewal, contract.renewal);
    });
  }, settings);
});

test("exactly the first contract of each customer books as new business, the rest as renewals", () => {
  hegel.test((tc) => {
    const { subscriptions, invoices } = revenueFixture(tc);
    const people = subscriptions.map((s) => ({ ...s, customerName: tc.draw(gs.sampledFrom(["Acme", "Beta"])), startDate: tc.draw(gs.sampledFrom(["2025-01-01", "2025-06-01", "2026-01-01"])) }));
    const { contracts } = buildRevenueContracts(people, invoices);
    for (const name of new Set(contracts.map((c) => c.customerName))) {
      const mine = contracts.filter((c) => c.customerName === name);
      assert.equal(mine.filter((c) => !c.renewal).length, 1);
    }
  }, settings);
});

test("adding a company clause only narrows the scoped People result", () => {
  const account = registerListDef("account", resolveObjectDef(STANDARD_OBJECTS.account));
  const contact = registerListDef("contact", resolveObjectDef(STANDARD_OBJECTS.contact));
  hegel.test((tc) => {
    const sizes = tc.draw(gs.arrays(amount, { maxSize: 12 }));
    const minimum = tc.draw(amount);
    const companies = sizes.map((employees, i) => registerListRow("account", account, { id: `c${i}`, employees, ownerId: i % 2 ? "peer" : "u" }));
    const rows = [...companies, { id: "missing" }].map((company, i) => registerListRow("contact", contact, { id: `p${i}`, accountId: company.id }));
    const predicate = { fields: [], scope: { field: "ownerId", owners: ["u"], unowned: false } };
    const source = { def: account, rows: companies };
    const original = listRowsInMemory(contact, rows, { company: predicate }, {}, source);
    const narrowed = listRowsInMemory(contact, rows, { company: { ...predicate, filter: [{ field: "employees", op: "gte", value: minimum }] } }, {}, source);
    assert.equal(original.total, rows.length);
    assert.deepEqual(narrowed.rows.map((r) => r.id).sort(), sizes.flatMap((employees, i) => i % 2 === 0 && employees >= minimum ? [`p${i}`] : []).sort());
  }, settings);
});

test("required OR groups intersect and AND alternatives match one complete branch", () => {
  const def = registerListDef("account", resolveObjectDef(STANDARD_OBJECTS.account));
  hegel.test((tc) => {
    const sizes = tc.draw(gs.arrays(amount, { maxSize: 12 }));
    const [first, second, third] = tc.draw(gs.arrays(amount, { minSize: 3, maxSize: 3 }));
    const rows = sizes.map((employees, i) => registerListRow("account", def, { id: String(i), employees, country: i % 2 ? "US" : "GB" }));
    const filter = [
      { field: "employees", op: "gte", value: first, anyGroup: 1 },
      { field: "country", op: "eq", value: "US", anyGroup: 1 },
      { field: "employees", op: "lte", value: second, anyGroup: 2 },
      { field: "country", op: "eq", value: "GB", anyGroup: 2 },
      { field: "employees", op: "gte", value: third, orGroup: 1 },
      { field: "country", op: "eq", value: "US", orGroup: 1 },
      { field: "country", op: "eq", value: "GB", orGroup: 2 },
    ] as const;
    const expected = sizes.flatMap((n, i) => (i % 2 ? n <= second && n >= third : n >= first) ? [String(i)] : []);
    const list = listRowsInMemory(def, rows, { filter }, {});
    const aggregate = compileAggregateRequest("account", def, { filter, measures: [{ fn: "count" }] }, () => undefined);
    assert.deepEqual(list.rows.map((r) => r.id).sort(), expected.sort());
    assert.deepEqual(aggregateRowsInMemory(aggregate, rows, () => new Map(), {}).total, [expected.length]);
  }, settings);
});

test("workspace domains: companyDomain is idempotent and never returns free mail, and a typed website reads back as given", async () => {
  const { companyDomain, resolveWorkspaceDomain, typedWebsite } = await import("../convex/lib/workspaceDomain.ts");
  const { FREE_EMAIL_DOMAINS } = await import("../engine/src/freeEmailDomains.ts");
  const providers = gs.sampledFrom([...FREE_EMAIL_DOMAINS]);
  const part = gs.text({ alphabet: "abcdefghijklmnopqrstuvwxyz0123456789-.", minSize: 0, maxSize: 20 });
  hegel.test((tc) => {
    const raw = `${tc.draw(gs.sampledFrom(["", "https://", "http://www.", "WWW.", "www.www.", "https://www.www."]))}${tc.draw(gs.booleans()) ? tc.draw(providers) : tc.draw(part)}${tc.draw(gs.sampledFrom(["", ".com", ".io/path", ":8080"]))}`;
    const typed = typedWebsite(raw);
    if (typed !== null) assert.equal(resolveWorkspaceDomain({ stored: { domain: typed, domainSource: "manual" } })?.domain, typed);
    const once = companyDomain(raw);
    if (once === null) return;
    assert.equal(companyDomain(once), once);
    assert.ok(!FREE_EMAIL_DOMAINS.has(once));
    assert.equal(once, once.toLowerCase());
  }, settings);
});

test("audience suggestions: never a saved filter, never twice, always scoped to an active ICP, within the caps", async () => {
  const { suggestAudiences, filterKey, SUGGESTIONS_MAX, PER_ICP_MAX } = await import("../convex/lib/outbound/audienceSuggestions.ts");
  const word = gs.text({ alphabet: "abcdeSV ", minSize: 0, maxSize: 6 });
  hegel.test((tc) => {
    const icps = tc.draw(gs.arrays(gs.record({
      key: gs.integers({ minValue: 0, maxValue: 5 }), active: gs.booleans(), titles: gs.arrays(word, { maxSize: 6 }), departments: gs.arrays(word, { maxSize: 3 }),
    }), { maxSize: 5 }))
      .filter((icp, i, all) => all.findIndex((o) => o.key === icp.key) === i)
      .map(({ key, active, titles, departments }) => ({
        key: `i${key}`, name: `ICP ${key}`, active,
        spec: { market: { industries: [], employeeBands: [], countries: [] }, persona: { levels: [], departments, titles, countries: [] }, exclude: { industries: [], countries: [], titles: [] } },
      }));
    const first = suggestAudiences(icps, []);
    const saved = first.filter(() => tc.draw(gs.booleans())).map((s) => [...s.filter].reverse());
    const out = suggestAudiences(icps, saved);
    const savedKeys = new Set(saved.map(filterKey));
    const active = new Set(icps.filter((i) => i.active).map((i) => i.key));
    assert.ok(out.length <= SUGGESTIONS_MAX);
    assert.equal(new Set(out.map((s) => filterKey(s.filter))).size, out.length);
    for (const s of out) {
      assert.ok(!savedKeys.has(filterKey(s.filter)));
      assert.ok(active.has(s.icpId));
      assert.deepEqual(s.filter[0], { field: "accountIcpIds", op: "hasAny", value: [s.icpId] });
    }
    for (const key of active) assert.ok(out.filter((s) => s.icpId === key).length <= PER_ICP_MAX);
  }, settings);
});

test("warm paths require both overlaps, bound scores by both hops and ignore input order", () => {
  hegel.test(tc => {
    const duration = tc.draw(gs.integers({ minValue: 0, maxValue: 100 }));
    const secondDuration = tc.draw(gs.integers({ minValue: 0, maxValue: 100 }));
    const headcounts = new Map([
      ["A", tc.draw(gs.integers({ minValue: 1, maxValue: 1000000 }))],
      ["B", tc.draw(gs.integers({ minValue: 1, maxValue: 1000000 }))],
    ]);
    const job = (cid: string, months: number) => ({ cid, co: cid, t: "Engineer", start: 24000, end: 24000 + months });
    const profiles = [
      { publicIdentifier: "member", jobs: [job("A", duration)] },
      { publicIdentifier: "via", jobs: [job("A", 100), job("B", secondDuration)] },
      { publicIdentifier: "target", jobs: [job("B", 100)] },
    ];
    const members = [{ publicIdentifier: "member", name: "Member", connections: ["via"] }];
    const paths = warmPaths(profiles, members, "target", 24100, headcounts);
    assert.equal(paths.length, duration >= 3 && secondDuration >= 3 ? 1 : 0);
    for (const path of paths) {
      assert.ok(path.score <= path.first.score && path.score <= path.second.score);
      assert.ok(path.first.months >= 3 && path.second.months >= 3);
    }
    assert.deepEqual(paths, warmPaths(profiles.toReversed().map(p => ({ ...p, jobs: p.jobs.toReversed() })), members, "target", 24100, headcounts));
  }, settings);
});

test("company size stays positive and falls as headcount rises", () => {
  hegel.test(tc => {
    const headcount = tc.draw(gs.integers({ minValue: 1, maxValue: 1000000 }));
    const bigger = tc.draw(gs.integers({ minValue: headcount, maxValue: 1000000 }));
    const size = companySize(headcount, 2), smallerWeight = companySize(bigger, 2);
    assert.ok(smallerWeight > 0 && smallerWeight <= size && size <= 1);
  }, settings);
});

test("network mapping reservations cannot exceed the confirmed cap and unchanged headlines never refresh", () => {
  hegel.test(tc => {
    const cap = tc.draw(gs.integers({ minValue: 0, maxValue: 10000 }));
    let reserved = 0;
    const attempts = tc.draw(gs.integers({ minValue: 0, maxValue: 11000 }));
    for (let i = 0; i < attempts; i++) if (canReserveNetwork(cap, reserved)) reserved++;
    assert.ok(reserved <= cap);
    const headline = tc.draw(label);
    assert.equal(needsNetworkHistory({ jobs: [{}], fetchedAt: 0, headline }, headline, true, NETWORK_STALE_MS * 2), false);
  }, settings);
});


test("ads exports normalize idempotently, hash equivalent identifiers equally and never return raw identifiers", async () => {
  const { PLATFORMS, normalizeEmail, normalizePhone, sha256, exportRows, MAX_ROWS } = await import("../modules/examples/ads-audiences/export.ts");
  await assert.rejects(exportRows(Array.from({ length: MAX_ROWS + 1 }, (_, i) => ({ email: `p${i}@acme.com` })), "linkedin", false), /more than 5,000 rows/);
  const samples: Array<{ email: string; phone: string }> = [];
  hegel.test((tc) => {
    const email = `${tc.draw(label)}.${tc.draw(label)}@gmail.com`;
    const phone = `+1202${tc.draw(gs.integers({ minValue: 1000000, maxValue: 9999999 }))}`;
    for (const platform of PLATFORMS) {
      for (const raw of [email, `  ${email.toUpperCase()} `, "bad", ""]) {
        const normalized = normalizeEmail(raw, platform);
        assert.equal(normalizeEmail(normalized, platform), normalized);
      }
      for (const raw of [phone, ` ${phone.slice(0, 2)} (${phone.slice(2, 5)}) ${phone.slice(5)} `, "202-555-0100", ""]) {
        const normalized = normalizePhone(raw);
        assert.equal(normalizePhone(normalized), normalized);
      }
    }
    samples.push({ email, phone });
  }, settings);
  assert.equal(await sha256("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  assert.equal(normalizeEmail("A.B@GMAIL.COM", "google"), "ab@gmail.com");
  assert.equal(normalizeEmail("A.B@GMAIL.COM", "meta"), "a.b@gmail.com");
  assert.equal(normalizePhone("+1 (202) 555-0100"), "+12025550100");
  assert.equal(normalizePhone("2025550100"), "");
  assert.equal((await exportRows([{ phone: "+12025550100" }], "meta", false)).rows[0].phone, await sha256("12025550100"));
  for (const platform of PLATFORMS) {
    const person = { additionalEmails: ["personal@example.com"], additionalPhones: ["+12025550100"] };
    assert.equal((await exportRows([person], platform, false)).usable, 0);
    assert.equal((await exportRows([person], platform, true)).usable, 1);
  }
  for (const { email, phone } of samples) for (const platform of PLATFORMS) {
    const a = await exportRows([{ email, phone }], platform, false);
    const b = await exportRows([{ email: ` ${email.toUpperCase()} `, phone: ` ${phone.slice(0, 2)} (${phone.slice(2, 5)}) ${phone.slice(5)} ` }], platform, false);
    assert.deepEqual(a, b);
    for (const row of a.rows) for (const cell of Object.values(row)) assert.match(cell, /^(?:[a-f0-9]{64})?$/);
  }
});

test("credit reservations and charges never exceed the monthly cap; releasing a hold returns exactly its reservation", async () => {
  const { loadConvex, memoryDb } = await import("./convexHandlers.ts");
  const f = loadConvex(["credits.ts"])["credits.ts"];
  await hegel.testAsync(async tc => {
    const cap = tc.draw(amount);
    const db = memoryDb({ organizations: [{ _id: "org", creditUnit: "credits", creditBalanceMicro: 1_000_000, monthlyCreditCapMicro: cap }] });
    const ctx = { db, scheduler: { runAfter: async () => null } };
    const steps = tc.draw(gs.arrays(gs.record({ amount: amount, hold: gs.booleans(), release: gs.booleans() }), { minSize: 1, maxSize: 12 }));
    for (const [i, step] of steps.entries()) {
      const before = structuredClone(await db.get("org"))!;
      const args = { orgId: "org", ref: `step${i}`, amountMicro: step.amount, note: "Research" };
      const ok = step.hold ? (await f.hold.handler(ctx, args)).ok : await f.charge.handler(ctx, args);
      assert.ok(Number((await db.get("org"))!.creditSpendMicro ?? 0) <= cap);
      if (ok && step.hold && step.release) {
        await f.settle.handler(ctx, { ref: args.ref, chargeMicro: 0 });
        const after = (await db.get("org"))!;
        assert.equal(after.creditSpendMicro ?? 0, before.creditSpendMicro ?? 0);
        assert.equal(after.creditBalanceMicro, before.creditBalanceMicro);
        assert.equal(after.freeCreditsUsedMicro ?? 0, before.freeCreditsUsedMicro ?? 0);
      }
      const debits = db.rows("creditLedger").reduce((sum, r) => sum - Number(r.amountMicro), 0);
      assert.equal(debits, (await db.get("org"))!.creditSpendMicro ?? 0);
    }
  }, settings);
});

test("thesis suggestions require a buyer quote and never carry an applied grade", () => {
  hegel.test(tc => {
    const evidence = tc.draw(label);
    const status = tc.draw(gs.booleans()) ? "confirmed" : "disproved";
    const c = { source: { kind: "email" as const, id: "conversation" }, title: "Meeting", day: "2026-12-06", text: evidence, summary: null, deal: null, people: [], thesis: { companyId: "company", version: 1, observation: "A handoff is blocked", question: "Is it blocked?" }, theirText: "" };
    assert.equal(groundedThesisGrade({ thesisGrade: { status, evidence } }, c), null);
    const quote = `Our inventory handoff is blocked ${evidence} every Monday.`;
    const proposal = groundedThesisGrade({ thesisGrade: { status, evidence: quote } }, { ...c, theirText: quote });
    assert.deepEqual(proposal, { status, evidence: quote });
    assert.equal(groundedThesisGrade({ thesisGrade: { status, evidence: quote } }, { ...c, thesis: null, theirText: quote }), null);
  }, settings);
});

test("an email lookup verifies at most three addresses, never one twice, and guesses only a learned pattern", async () => {
  const { loadConvex, memoryDb } = await import("./convexHandlers.ts");
  const limits = loadConvex(["lib/spendLimits.ts"])["lib/spendLimits.ts"] as unknown as typeof import("../convex/lib/spendLimits.ts");
  const old = process.env.TREG_PAID_CALLS;
  process.env.TREG_PAID_CALLS = "on";
  try {
    await hegel.testAsync(async (tc) => {
      const guesses = emailGuesses("Jane Brown", "paving.example").map((g) => g.email);
      const addresses = [...guesses, "jb@paving.example"];
      const known = tc.draw(gs.sampledFrom([...EMAIL_PATTERNS, "none"]));
      const mv = new Map(addresses.map((a) => [a, tc.draw(gs.sampledFrom(["ok", "invalid", "catch_all", "unknown"]))]));
      const bb = new Map(addresses.map((a) => [a, tc.draw(gs.sampledFrom(["deliverable", "undeliverable"]))]));
      const getleads = tc.draw(gs.sampledFrom(["down", "miss", ...addresses]));
      const hunter = tc.draw(gs.sampledFrom(["miss", ...addresses]));
      const hunterStatus = tc.draw(gs.sampledFrom(["valid", "accept_all", "unknown", "invalid", "none"]));
      const free = tc.draw(gs.booleans()), paid = tc.draw(gs.booleans());
      const calls: Array<{ endpoint: string; email: string }> = [];
      const learned: string[] = [];
      let spentUsd = 0;
      const fetchImpl = (async (url: string | URL | Request) => {
        const u = new URL(String(url)), endpoint = u.pathname.split("/call/")[1], email = u.searchParams.get("email") ?? "";
        calls.push({ endpoint, email });
        if (endpoint.startsWith("millionverifier")) { spentUsd += 0.00178; return Response.json({ result: mv.get(email) }); }
        if (endpoint.startsWith("bounceban")) { spentUsd += 0.004; return Response.json({ status: "success", result: bb.get(email) }); }
        if (endpoint.startsWith("getleadsio") && addresses.includes(getleads)) spentUsd += 0.009;
        if (endpoint.startsWith("getleadsio")) return getleads === "down" ? new Response("down", { status: 503 }) : Response.json({ results: [getleads === "miss" ? { success: false } : { success: true, data: { work_email: getleads } }] });
        if (hunter === "miss") return Response.json({}, { status: 404 });
        spentUsd += 0.0245;
        return Response.json({ data: { email: hunter, verification: hunterStatus === "none" ? null : { status: hunterStatus } } });
      }) as typeof fetch;
      const db = memoryDb({ organizations: [{ _id: "org" }] });
      const ctx = { db } as unknown as Parameters<typeof limits.reserveBackgroundStep>[0];
      const admitted: string[] = [];
      let reservation: import("../convex/lib/spendLimits.ts").PaidLookupReservationId | undefined;
      let checked = false;
      const answer = await findVerifiedWorkEmail({ token: "t", fullName: "Jane Brown", domain: "paving.example", meta: { customer: "org" }, knownPattern: known === "none" ? undefined : known, fetchImpl,
        learn: async (p) => { learned.push(p); }, allowFreeFinder: async () => free, allowPaidFinder: async () => paid,
        beforeCall: async (step, email) => {
          const slot = await limits.reserveBackgroundStep(ctx, "org", step, !admitted.length, checked);
          if ("limit" in slot) assert.fail(slot.limit);
          reservation = slot.reservationId;
          checked ||= step === "verify";
          admitted.push(email ?? step);
        },
        receipt: async (endpoint, receipt, hit) => {
          if (endpoint.startsWith("hunter")) {
            assert.ok(reservation);
            await limits.settlePaidLookupSpend(ctx, reservation, Boolean(hit || receipt.costMicro));
            await limits.settlePaidLookupSpend(ctx, reservation, true);
          }
        } }).catch(() => null);
      assert.equal(answer === null, !paid && getleads === "down" && admitted.includes("free"), "only an outage with no other finder to ask is an error");
      const result = answer ?? { email: null, emailStatus: "not_checked" as const, provider: "treg:getleadsio" as const, paid: undefined };
      assert.deepEqual(admitted, calls.map(c => c.email || (c.endpoint.startsWith("hunter") ? "paid" : "free")));
      const hit = admitted.includes("paid") && hunter !== "miss" && hunterStatus !== "invalid";
      const used = (prefix: string) => db.rows("moduleRateLimits").find(r => String(r.key).startsWith(prefix))?.count ?? 0;
      assert.equal(used("lookup:month:"), Number(hit));
      assert.equal(used("lookup:shared:"), Number(hit) * 25 + (calls.some(c => c.email) ? 2 : 0) + Number(admitted.includes("free")));
      assert.equal(db.rows("emailLookups")[0]?.count ?? 0, Number(calls.length > 0));
      const verified = calls.filter((c) => c.endpoint.startsWith("millionverifier")).map((c) => c.email);
      assert.ok(verified.length <= EMAIL_LOOKUP_MAX_VERIFIED_ADDRESSES);
      assert.equal(new Set(verified).size, verified.length, "an address is verified once per lookup");
      const resolved = calls.filter((c) => c.endpoint.startsWith("bounceban")).map((c) => c.email);
      assert.equal(new Set(resolved).size, resolved.length, "an address goes to BounceBan once per lookup");
      assert.ok(new Set([...verified, ...resolved]).size <= EMAIL_LOOKUP_MAX_VERIFIED_ADDRESSES);
      if (result.email) {
        const cleared = resolved.includes(result.email) && bb.get(result.email) === "deliverable";
        const live = verified.includes(result.email) ? (mv.get(result.email) === "ok" || (mv.get(result.email) === "unknown" && hunter === result.email && (hunterStatus === "valid" || (hunterStatus === "accept_all" && cleared))) || (mv.get(result.email) === "catch_all" && cleared)) : cleared || !resolved.includes(result.email);
        assert.ok(live, "an address a verifier rejected in this lookup is never returned");
      } else assert.deepEqual(learned, [], "nothing is learned from a lookup that found nothing");
      const hunterCatchAll = calls.some((c) => c.endpoint.startsWith("hunter")) && hunterStatus === "accept_all" ? hunter : null;
      for (const c of calls.filter((c) => c.endpoint.startsWith("bounceban"))) {
        assert.ok(verified.includes(c.email) && mv.get(c.email) !== "unknown" ? mv.get(c.email) === "catch_all" : c.email === hunterCatchAll, "BounceBan runs only on a catch-all verdict");
      }
      const firstFinder = calls.findIndex((c) => !c.endpoint.includes("email.verify"));
      const before = (firstFinder < 0 ? calls : calls.slice(0, firstFinder)).filter((c) => c.endpoint.startsWith("millionverifier")).map((c) => c.email);
      assert.deepEqual(before, known === "none" ? [] : [emailGuesses("Jane Brown", "paving.example", known)[0].email], "only a learned pattern's guess precedes the finders");
      assert.ok(spentUsd <= EMAIL_LOOKUP_MAX_COST_USD);
      assert.equal(result.paid === true, result.provider === "treg:hunter");
      assert.equal(Boolean(result.email), result.emailStatus === "valid", "only a valid address is returned");
    }, settings);
  } finally { if (old === undefined) delete process.env.TREG_PAID_CALLS; else process.env.TREG_PAID_CALLS = old; }
});

test("prospect preview agrees with ICP gates and missing required fields never pass", async () => {
  const { previewScore } = await import("../convex/lib/prospectResearch.ts");
  const { gatedFit } = await import("../convex/lib/icpGates.ts");
  hegel.test((tc) => {
    const present = () => tc.draw(gs.integers({ minValue: 0, maxValue: 1 })) === 1;
    const row = { ...(present() ? { employees: tc.draw(gs.integers({ minValue: 0, maxValue: 1000 })) } : {}), ...(present() ? { country: "united states" } : {}), ...(present() ? { industry: "software development" } : {}), titles: [] };
    const gates = Array.from({ length: tc.draw(gs.integers({ minValue: 1, maxValue: 4 })) }, (_, i): import("../convex/lib/recordContract.ts").IcpGate => ({ id: String(i), base: 10, max: 40, industries: present() ? { "software development": 10 } : {}, countries: present() ? { "united states": 10 } : {}, employees: present() ? [{ min: 50, max: 500, weight: 10 }] : [], excludeCountries: [], excludeIndustries: [], custom: present() ? [{ key: "custom.uses_product", values: ["true"] }] : [] }));
    const score = gatedFit(row, gates, false);
    const preview = previewScore(row, gates);
    assert.equal(preview.status, "unknown" in score ? "unknown" : score.icpIds.length ? "fits" : "no");
    for (const gate of gates) {
      const missing = (Object.keys(gate.industries).length > 0 && !row.industry) || (Object.keys(gate.countries).length > 0 && !row.country) || (gate.employees.length > 0 && row.employees === undefined);
      if (missing) assert.notEqual(previewScore(row, [gate]).status, "fits");
    }
  }, settings);
});

test("an account fits an ICP for its country in every spelling, and one for no other country", async () => {
  const { gatedFit } = await import("../convex/lib/icpGates.ts");
  const names = Object.values(COUNTRY_NAME_BY_ISO);
  hegel.test((tc) => {
    const [own, other] = [tc.draw(gs.sampledFrom(names)), tc.draw(gs.sampledFrom(names))];
    const said = tc.draw(gs.sampledFrom(countrySpellings(own)));
    const country = tc.draw(gs.sampledFrom([said, said.toUpperCase(), ` ${said} `, said.length <= 3 ? `${[...said.toUpperCase()].join(".")}.` : said]));
    assert.equal(countryKey(country), own);
    assert.equal(countryKey(own), own);
    const gate = (id: string, name: string, over = {}) => ({ id, base: 10, max: 20, industries: {}, countries: { [name]: 10 }, employees: [], excludeCountries: [], excludeIndustries: [], custom: [], ...over });
    const fit = gatedFit({ country }, [gate("own", own), gate("other", other), gate("not", own, { countries: {}, excludeCountries: [own] })]);
    assert.deepEqual("icpIds" in fit && fit.icpIds, own === other ? ["other", "own"] : ["own"]);
  }, settings);
});

test("audience ICP extraction is duplicate-insensitive and exclusions never add targets", async () => {
  const {audienceIcpIds} = await import("../convex/lib/prospectResearch.ts");
  hegel.test(tc => {
    const id = tc.draw(label), excluded = tc.draw(label);
    const c = {field: "accountIcpIds", op: "hasAny", value: [id, id]};
    assert.deepEqual(audienceIcpIds({filter: [c, c, {field: "accountIcpIds", op: "neq", value: excluded}]}), [id]);
    assert.deepEqual(audienceIcpIds({filter: [], related: [{filter: [c]}]}), [id]);
  }, settings);
});

test("an API source's request goes only to its template's origin, keeps its body JSON, and shows no credential", async () => {
  const { fixedOrigin, readPath, redactSecret, renderRequest, requestProblem } = await import("../convex/lib/apiSources/request.ts");
  const templates = [
    "https://api.example.com/v1/companies/{{domain}}?q={{title}}",
    "https://api.example.com/find?domain={{domain}}&name={{title}}",
    "https://api.example.com/{{domain}}{{title}}",
    "https://api.example.com/x",
  ];
  const value = gs.text({ minSize: 1, maxSize: 40 });
  hegel.test((tc) => {
    const url = tc.draw(gs.sampledFrom(templates));
    const method = tc.draw(gs.sampledFrom(["GET", "POST"] as const));
    const auth = tc.draw(gs.sampledFrom([undefined, { in: "header" as const, name: "X-Key" }, { in: "query" as const, name: "token_param" }]));
    const spec = { method, url, headers: [], ...(method === "POST" ? { body: '{"d": "{{domain}}", "n": {"t": "{{title}}"}}' } : {}), ...(auth ? { auth } : {}) };
    // A credential-looking parameter name is refused in the URL; the auth's own parameter is added at send time.
    assert.equal(requestProblem({ ...spec, auth: undefined }, new Set(["domain", "title"])), null);
    const vars = { domain: tc.draw(value), title: tc.draw(value) };
    const secret = `sk_${tc.draw(gs.text({ alphabet: "abcdefghijklmnopqrstuvwxyz0123456789", minSize: 12, maxSize: 20 }))}`;
    const out = renderRequest(spec, vars, secret);
    if ("missing" in out) {
      assert.ok(out.missing.every((m) => !vars[m as keyof typeof vars].trim()));
      return;
    }
    assert.equal(new URL(out.url).origin, fixedOrigin(url));
    assert.equal(new URL(out.display).origin, fixedOrigin(url));
    assert.ok(!out.display.includes(secret));
    if (auth?.in === "query") assert.equal(new URL(out.url).searchParams.get(auth.name), secret);
    if (auth?.in === "header") assert.equal(out.headers[auth.name], secret);
    // An API that echoes the request (its URL, the header) shows no credential once its reply is read, and stays JSON.
    const echoed = redactSecret(JSON.stringify({ url: out.url, headers: out.headers, args: { [auth?.name ?? "k"]: secret } }), secret);
    assert.ok(!echoed.includes(secret));
    JSON.parse(echoed);
    if (method === "POST") {
      const body = JSON.parse(out.body!);
      assert.equal(body.d, vars.domain.trim());
      assert.equal(readPath(body, "n.t"), vars.title.trim());
    }
  }, settings);
  for (const bad of ["https://{{domain}}/x", "https://api.example.com.{{domain}}/x", "https://api.example.com{{domain}}", "http://api.example.com/x", "https://u:p@api.example.com/x", "https://api.example.com/x?api_key=1"]) {
    assert.notEqual(requestProblem({ method: "GET", url: bad, headers: [] }, new Set(["domain"])), null, bad);
  }
});

test("configuration streams preserve history, CAS, live isolation, revert and agent attribution", () => {
  hegel.test(tc => {
    const docs = tc.draw(gs.arrays(label, { minSize: 1, maxSize: 12 }));
    const client = tc.draw(label);
    const actor = { person: "person", via: { agent: client } };
    let state = configEmpty<string>();
    for (const doc of docs) {
      const old = structuredClone(state);
      state = configApply(state, { kind: "draft", doc, parent: state.head.live }, actor, 1);
      assert.deepEqual(state.entries.slice(0, old.entries.length), old.entries);
      assert.equal(configLive(state), configLive(old), "a draft never reaches runtime reads");
      const live = configApply(old, { kind: "live", doc, parent: old.head.live }, actor, 1);
      assert.deepEqual(configLive(live), doc);
      assert.equal(live.entries.length, old.entries.length + 1);
      const paused = configApply(live, { kind: "status", status: "paused" }, actor, 2);
      assert.deepEqual(configLive(paused), doc);
      assert.equal(paused.head.latest, live.head.latest);

      const draft = state.head.latest;
      state = configApply(state, { kind: "publish", version: draft }, actor, 2);
      const snapshot = structuredClone(state);
      assert.throws(() => configApply(state, { kind: "draft", doc, parent: -1 }, actor, 3));
      assert.throws(() => configApply(state, { kind: "publish", version: draft }, actor, 3));
      assert.throws(() => configApply(state, { kind: "discard", version: draft }, actor, 3));
      assert.deepEqual(state, snapshot);
      assert.equal(configLive(state), doc);
    }
    const target = state.entries.find(e => "doc" in e.body)!;
    state = configApply(state, { kind: "revert", version: target.version!, parent: state.head.live }, actor, 4);
    assert.equal(configLive(state), docs[0]);
    assert.equal(state.entries.at(-1)!.restoredFrom, target.version);
    assert.deepEqual(state.entries.map(e => e.seq), Array.from({ length: state.entries.length }, (_, i) => i + 1));
    const documents = state.entries.filter(e => "doc" in e.body);
    assert.deepEqual(documents.map(e => e.version), Array.from({ length: documents.length }, (_, i) => i + 1));
    assert.ok(state.entries.filter(e => !("doc" in e.body)).every(e => e.version === undefined));
    const stale = configApply(state, { kind: "draft", doc: "stale", parent: state.head.live }, actor, 5);
    const staleVersion = stale.head.latest;
    const fresh = configApply(stale, { kind: "draft", doc: "fresh", parent: stale.head.live }, actor, 6);
    const advanced = configApply(fresh, { kind: "publish", version: fresh.head.latest }, actor, 7);
    const snapshot = structuredClone(advanced);
    assert.throws(() => configApply(advanced, { kind: "publish", version: staleVersion }, actor, 8));
    assert.throws(() => configApply(advanced, { kind: "discard", version: staleVersion }, actor, 8));
    assert.throws(() => configTransition(advanced.head, stale.entries.at(-1)!, { kind: "publish", version: staleVersion }, actor, 8, true));
    assert.deepEqual(advanced, snapshot);
    const proposed = configApply(advanced, { kind: "draft", doc: "discard me", parent: advanced.head.live }, actor, 9);
    const discardedVersion = proposed.head.latest;
    const discarded = configApply(proposed, { kind: "discard", version: discardedVersion, reason: client }, actor, 10);
    const discardedSnapshot = structuredClone(discarded);
    assert.throws(() => configApply(discarded, { kind: "publish", version: discardedVersion }, actor, 11));
    assert.throws(() => configApply(discarded, { kind: "discard", version: discardedVersion }, actor, 11));
    assert.deepEqual(discarded, discardedSnapshot);
    assert.ok(state.entries.every(e => e.actor.via && typeof e.actor.via === "object" && "agent" in e.actor.via && e.actor.via.agent === client));
    assert.ok(state.head.live !== null && state.entries.some(e => e.version === state.head.live && "doc" in e.body));
    const removed = configApply(state, { kind: "remove", parent: state.head.live }, actor, 5);
    assert.equal(configLive(removed), null);
  }, settings);
});

test("an offering refresh writes a price only when the cited capture contains its exact quote", () => {
  hegel.test((tc) => {
    const price = tc.draw(amount);
    const text = tc.draw(label);
    const quote = `Published entry price: ${price} cents (${text}).`;
    const cited = tc.draw(gs.integers({ minValue: 0, maxValue: 1 }));
    const exact = tc.draw(gs.booleans());
    const captures = [
      { url: "https://atlas.example/pricing", text: quote },
      { url: "https://atlas.example/", text: quote.toLowerCase() },
    ];
    const response = { startingPrice: { value: price, page: cited, quote: exact ? quote : quote.toLowerCase() } };
    const findings = verifiedPricing(response, captures);
    const patch = websiteRefreshPatch({}, findings, tc.draw(gs.booleans()));
    assert.deepEqual(patch.values, exact === (cited === 0) ? { startingPrice: price } : {});
  }, settings);
});

test("automatic merges are independent of order, preserve worked records and never join different profiles", () => {
  hegel.test(tc => {
    const size = tc.draw(gs.integers({ minValue: 2, maxValue: 9 }));
    const rows = Array.from({ length: size }, (_, i) => ({
      id: String(i), company: "one", updatedAt: 1, born: tc.draw(gs.integers({ minValue: 1, maxValue: 3 })),
      values: { fullName: "Anna Diaz", email: "anna.diaz@example.org",
        linkedinUrl: tc.draw(gs.sampledFrom(["", "linkedin.com/in/anna-diaz", "linkedin.com/in/anna-two"])) },
    }));
    const worked = rows.filter(() => tc.draw(gs.booleans())).map(r => r.id);
    const facts = { now: 86_400_001, size, worked, left: [], dismissed: false };
    const decision = automaticMerge(rows, facts);
    const offset = tc.draw(gs.integers({ minValue: 0, maxValue: size - 1 }));
    assert.deepEqual(automaticMerge([...rows.slice(offset), ...rows.slice(0, offset)].reverse(), facts), decision);
    const profiles = new Set(rows.map(r => r.values.linkedinUrl).filter(Boolean));
    if (profiles.size > 1 || worked.length > 1) assert.ok("reason" in decision);
    if (!profiles.size && worked.length <= 1) assert.ok("survivorId" in decision);
    if ("loserIds" in decision) {
      assert.equal(decision.loserIds.length, size - 1);
      assert.ok(decision.loserIds.every(id => !worked.includes(id)));
    }
  }, settings);
});

test("job evidence needs the exact profile and is independent of both search orders", () => {
  hegel.test(tc => {
    const profile = "https://www.linkedin.com/in/lee-example";
    const target = { profile, fullName: "Lee Example", domain: "example.com", company: "Example", at: Date.UTC(2026, 3) };
    const page = () => Array.from({ length: tc.draw(gs.integers({ minValue: 0, maxValue: 4 })) }, () => ({
      firstname: "Lee", lastname: "Example",
      profileUrl: tc.draw(gs.sampledFrom([profile, profile + "2", "", "https://notlinkedin.com/in/lee-example"])),
      lastCompanyWebsite: tc.draw(gs.sampledFrom(["https://www.example.com/", "https://www.example.com/jobs", "jobs.next.org", "next.org", "", "example.co.jp", "next.github.io", "linkedin.com/company/next"])),
      lastJobStartDate: tc.draw(gs.sampledFrom(["01-2026", "13-2026", "01-2027", ""])),
      lastCompanyName: tc.draw(gs.sampledFrom(["Example", "Next", "Example Holdings PLC"])),
    }));
    const current = page(), past = page();
    const total = (rows: unknown[]) => tc.draw(gs.sampledFrom([rows.length, rows.length, undefined, rows.length + 1]));
    const first = { leads: current, total: total(current) }, second = { leads: past, total: total(past) };
    const result = readEmployment(target, first, second);
    assert.deepEqual(result, readEmployment(target, { ...first, leads: current.reverse() }, { ...second, leads: past.reverse() }));
    if (result.kind !== "unclear") assert.equal(first.total, current.length);
    if (result.kind === "listed") assert.ok(current.some(r => r.profileUrl === profile && r.lastCompanyWebsite === "https://www.example.com/"));
    if (result.kind === "moved") {
      assert.equal(second.total, past.length);
      assert.equal(result.domain, "next.org");
      assert.equal(current.length, 0);
      assert.ok(past.some(r => r.profileUrl === profile && r.lastCompanyWebsite === "next.org" && r.lastJobStartDate === "01-2026" && r.lastCompanyName === "Next"));
    }
  }, settings);
});

test("pairing use can extend only a live renewing token, never beyond its first year", () => {
  const day = 86_400_000;
  hegel.test(tc => {
    const expiresAt = tc.draw(gs.integers({ minValue: 90, maxValue: 365 })) * day;
    const now = tc.draw(gs.integers({ minValue: 0, maxValue: 370 })) * day;
    const renews = tc.draw(gs.booleans());
    const revokedAt = tc.draw(gs.booleans()) ? 0 : undefined;
    const next = renewalExpiry({ createdAt: 0, expiresAt, revokedAt, renews }, now)!;
    assert.ok(next >= expiresAt && next <= 365 * day);
    if (!renews || revokedAt !== undefined || now >= expiresAt) assert.equal(next, expiresAt);
    else if (next > expiresAt) assert.equal(next, Math.min(now + 90 * day, 365 * day));
    else assert.ok(next >= now + 90 * day || next === 365 * day);
  }, settings);
});

test("Salesforce deletion evidence matches the requested opportunity and a literal true", async () => {
  await hegel.testAsync(async tc => {
    const id = "006" + String(tc.draw(amount)).padStart(12, "0");
    const requested = tc.draw(gs.booleans()) ? id : id + "AAA";
    const deleted = tc.draw(gs.sampledFrom([true, false, "true", null]));
    const matches = tc.draw(gs.booleans());
    const connector = createSalesforceConnector({
      getConnection: () => ({ instanceUrl: "https://example.my.salesforce.com", accessToken: "fixture" }),
      fetchImpl: async input => {
        const url = new URL(String(input));
        assert.ok(url.pathname.endsWith("/queryAll"));
        assert.ok(url.searchParams.get("q")?.includes("IN ('" + id + "AAA')"));
        return Response.json({ records: [{ Id: matches ? id + "AAA" : "006999999999999AAA", IsDeleted: deleted }] });
      },
    });
    assert.deepEqual(await connector.deletedOpportunityIds([requested, id + "BBB", "invalid"]), matches && deleted === true ? [requested] : []);
  }, settings);
});

test("a company size is taken only from a quote that counts the people working there", () => {
  hegel.test(tc => {
    const n = tc.draw(gs.integers({ minValue: 1, maxValue: 50_000 }));
    const said = tc.draw(gs.booleans()) ? n.toLocaleString("en-US") : String(n);
    const more = n + tc.draw(gs.integers({ minValue: 1, maxValue: 5000 }));
    const states = tc.draw(gs.sampledFrom([`We employ ${said} people.`, `A team of about ${said}.`, `Our ${said}+ full-time employees`, `We are ${said} people`, `Serving ${more} customers with ${said} staff`]));
    assert.ok(statesHeadcount(states, n), states);
    assert.ok(!statesHeadcount(states, more), states);
    const other = tc.draw(gs.sampledFrom([`Trusted by ${said} customers and their employees`, `${said}-${more} employees`, `between ${said} and ${more} employees`, `${said} customers`, `Founded in ${said}, we employ people`]));
    assert.ok(!statesHeadcount(other, n), other);
  }, settings);
});

test("a company's country is taken only from a quote that names it and no other", () => {
  const countries = [...new Set(Object.values(COUNTRY_NAME_BY_ISO))];
  hegel.test(tc => {
    const [a, b] = [tc.draw(gs.sampledFrom(countries)), tc.draw(gs.sampledFrom(countries))];
    const shown = tc.draw(gs.booleans()) ? a.toUpperCase() : a;
    assert.deepEqual(countriesNamed(`Headquartered in ${shown}.`), [a]);
    assert.deepEqual(new Set(countriesNamed(`Offices in ${a} and ${b}`)), new Set([a, b]));
  }, settings);
  for (const [quote, named] of [
    ["Based in Albuquerque, New Mexico", ["united states"]], ["1 Main St, Austin, TX 78701", ["united states"]], ["Join us in Sydney, New South Wales", ["australia"]],
    ["Belfast, Northern Ireland", ["united kingdom"]], ["Our U.S. headquarters", ["united states"]], ["Talk to us", []],
  ] as const) assert.deepEqual(countriesNamed(quote), [...named], quote);
});

test("reading a row of the call list in full never moves it up", () => {
  const now = Date.UTC(2026, 11, 24, 18);
  const ago = gs.sampledFrom([null, 0, 1, 3, 30].map((days) => (days === null ? null : now - days * 86_400_000)));
  hegel.test(tc => {
    // As known before a row is read: its own fields and its task.
    const unread = Array.from({ length: tc.draw(gs.integers({ minValue: 2, maxValue: 8 })) }, (_, i): CallFacts => ({
      id: `d${i}`, amount: tc.draw(gs.sampledFrom([null, 0, 100, 900])), currency: tc.draw(gs.sampledFrom([null, "USD", "EUR"])), probability: tc.draw(gs.sampledFrom([null, 0, 0.5])),
      notes: tc.draw(gs.sampledFrom([[], [{ text: "Sent pricing", at: null }], [{ text: "Wants call before Friday", at: null }]])),
      task: tc.draw(gs.sampledFrom([null, { id: "t", subject: "Call", dueDate: null }, { id: "t", subject: "Call", dueDate: "2026-12-20" }, { id: "t", subject: "Call", dueDate: "2026-12-24" }, { id: "t", subject: "Call", dueDate: "2026-12-30" }])),
      lastContactAt: null, meetingAt: null, triedAt: null, noNumber: false, doNotCall: false,
    }));
    const read = (c: CallFacts): CallFacts => ({
      ...c, lastContactAt: tc.draw(ago), triedAt: tc.draw(ago), meetingAt: tc.draw(gs.sampledFrom([null, now + 86_400_000])), noNumber: tc.draw(gs.booleans()), doNotCall: tc.draw(gs.booleans()),
      notes: c.notes.map((n) => ({ ...n, at: tc.draw(ago) })),
    });
    const place = (rows: CallFacts[], id: string) => rankCalls(rows, "2026-12-24", now).findIndex((r) => r.id === id);
    const others = unread.slice(1).map((c) => (tc.draw(gs.booleans()) ? read(c) : c));
    assert.ok(place([read(unread[0]), ...others], "d0") >= place([unread[0], ...others], "d0"));
  }, settings);
});

test("Home lists each buyer once and loses nothing that is theirs to do", () => {
  hegel.test(tc => {
    const id = (kind: string) => `${kind}${tc.draw(gs.integers({ minValue: 0, maxValue: 3 }))}`;
    const maybe = (kind: string) => (tc.draw(gs.booleans()) ? { id: id(kind) } : null);
    const many = <T,>(row: (i: number) => T) => Array.from({ length: tc.draw(gs.integers({ minValue: 0, maxValue: 3 })) }, (_, i) => row(i));
    const about = () => ({ person: maybe("p"), company: maybe("c"), deal: maybe("d") });
    const wrote = () => ({ contactId: id("p"), company: maybe("c"), deals: many(() => ({ id: id("d") })) });
    const meeting = (kind: string) => many((i) => ({ id: `${kind}${i}`, startAt: 0, ...about() }));
    const replies = [...new Map(many(wrote).map((r) => [r.contactId, r])).values()];
    const today = meeting("today"), ask = meeting("ask");
    const tasks = many((i) => { const to = about(); return { id: `t${i}`, dueDate: tc.draw(gs.sampledFrom(["2026-12-20", "2026-12-24"])), named: to.person !== null && tc.draw(gs.booleans()), ...to }; });
    const deals = ["d0", "d1", "d2", "d3"].map((d) => ({ id: d, reasons: tc.draw(gs.sampledFrom([["past-close-date"], ["stale-deal"]])) }));
    const calls = deals.filter(() => tc.draw(gs.booleans())).map((d) => {
      // A call that is due is due for one of the follow-ups, whoever that names.
      const task = tasks.length ? tc.draw(gs.sampledFrom([null, ...tasks])) : null;
      return { id: d.id, object: "deal" as const, reason: task ? "due" : tc.draw(gs.sampledFrom(["asked", "value", "handled"])), person: maybe("p"), company: maybe("c"), task };
    });
    const accounts = many((i) => ({ id: `c${i}`, person: maybe("p") }));
    // Not in Canon yet: the company is only what their address says.
    const firstEmails = many((i) => ({ from: `f${i}`, contactId: null, company: maybe("c") }));
    const { items, deals: left } = homeOrder({ replies, firstEmails, meetings: { today, ask }, tasks, unanswered: many((i) => ({ id: `u${i}`, ...wrote() })), accounts, calls, deals });

    const people = items.flatMap((i) => personIn(i) ?? []);
    assert.equal(new Set(people).size, people.length);
    const listed = <T extends { id: string }>(rows: readonly T[]) => rows.map((r) => r.id).sort();
    assert.deepEqual(listed(items.flatMap((i) => [...(i.kind === "task" ? [i.row] : []), ...i.tasks])), listed(tasks));
    assert.deepEqual(listed(items.flatMap((i) => [...(i.kind === "meeting" || i.kind === "meeting_over" ? [i.row] : []), ...i.meetings])), listed([...today, ...ask]));
    assert.deepEqual(listed(items.flatMap((i) => [...(i.kind === "call" ? [i.row] : []), ...i.calls])), listed(calls.filter((c) => c.reason !== "handled")));
    // Whom to start with at an account is there, unless a deal started it or a row about the whole company stands for it.
    const started = new Set(calls.flatMap((c) => c.company?.id ?? []));
    for (const { id: account, person } of accounts) if (person && !started.has(account)) assert.ok(items.some((i) => (i.kind === "account" && i.row.id === account) || personIn(i) === person.id
      || i.calls.some((c) => c.person?.id === person.id) || (i.kind !== "first_email" && personIn(i) === undefined && "company" in i.row && i.row.company?.id === account)));
    const followUps = items.flatMap((i) => [...new Set([...(i.kind === "task" ? [i.row.id] : []), ...i.tasks.map((t) => t.id), ...[...(i.kind === "call" ? [i.row] : []), ...i.calls].flatMap((c) => c.task?.id ?? [])])]);
    assert.equal(new Set(followUps).size, followUps.length);
    assert.deepEqual(listed([...items.flatMap((i) => i.settle), ...left]), listed(deals));
    assert.deepEqual(items.slice(0, replies.length).map((i) => i.kind), replies.map(() => "reply"));
  }, settings);
});

test("A research run saves each record once, and its place moves only past pages wholly saved", async () => {
  await hegel.testAsync(async (tc) => {
    const ticks = gs.integers({ minValue: 1, maxValue: 6 });
    const pages = tc.draw(gs.arrays(gs.arrays(ticks, { maxSize: 5 }), { maxSize: 5 })).map((records, page) => records.map((wait, i) => ({ id: `${page}.${i}`, wait })));
    const lanes = tc.draw(gs.integers({ minValue: 1, maxValue: 4 }));
    const saveMax = tc.draw(gs.integers({ minValue: 1, maxValue: 4 }));
    const saveWait = tc.draw(ticks);
    // A save that stops the run, one that breaks, and a record that breaks: each may never come.
    const quitAt = tc.draw(gs.integers({ minValue: 1, maxValue: 20 }));
    const [stopAt, breakAt, badRecord] = [tc.draw(gs.integers({ minValue: 1, maxValue: 30 })), tc.draw(gs.integers({ minValue: 1, maxValue: 60 })), tc.draw(gs.integers({ minValue: 1, maxValue: 60 }))];
    const wait = async (n: number) => { for (let i = 0; i < n; i++) await new Promise((resolve) => setImmediate(resolve)); };
    const saved: string[] = [];
    const worked: string[] = [];
    let running = 0, saving = 0, saves = 0, read = 0, passed = 0, over = false, threw = false, crowded = false, late = false;
    const run = recordPool<typeof pages[number], typeof pages[number][number], string>({
      lanes, saveMax,
      items: (page) => page,
      next: async ({ saved: allSaved, unsaved }) => {
        await wait(1);
        if (read % 3 === 2) {
          // As a run near its spending cap does: it takes no page until everything is saved.
          while (unsaved()) if (!(await allSaved())) return null;
        }
        if (read === quitAt) return (over = true, false);
        return pages[read++] ?? null;
      },
      work: async ({ id, wait: n }) => {
        crowded ||= ++running > lanes;
        late ||= threw || over;
        worked.push(id);
        const broken = worked.length === badRecord;
        await wait(n);
        running--;
        if (broken) throw (threw = true, new Error("a record broke"));
        return id;
      },
      save: async (records, finished) => {
        assert.equal(++saving, 1);
        assert.ok((!over || read === quitAt) && records.length <= saveMax && records.length + finished.length > 0);
        await wait(saveWait);
        saving--;
        over ||= ++saves >= Math.min(stopAt, breakAt);
        if (saves === breakAt) throw new Error("a save broke");
        saved.push(...records);
        for (const page of finished) {
          assert.equal(page, pages[passed++]);
          for (const { id } of page) assert.ok(saved.includes(id));
        }
        return saves !== stopAt;
      },
    });
    const outcome = await run.then((ok) => (ok ? "done" : "stopped"), (error: Error) => error.message);
    assert.deepEqual({ crowded, late }, { crowded: false, late: false });
    assert.equal(new Set(worked).size, worked.length);
    assert.equal(new Set(saved).size, saved.length);
    if (outcome === "done") {
      assert.deepEqual([...saved].sort(), pages.flat().map(({ id }) => id).sort());
      assert.equal(passed, pages.length);
    } else if (outcome === "a record broke" && !over) assert.equal(saved.length, worked.length - 1);
    else assert.ok(over);
  }, settings);
});

test("a deal joined with its CRM's copy keeps every person's edit and every value, follows the CRM, and splits back as it was", () => {
  const def = resolveObjectDef(STANDARD_OBJECTS.deal);
  const crm = { provider: "hubspot" as const, ref: "hubspot:1" };
  const values: Record<string, readonly (string | number | boolean)[]> = {
    name: ["A", "B", "C"], nextStep: ["call", "send"], amount: [1, 2, 3], currency: ["USD", "EUR"], stage: ["new", "late"], isClosed: [true, false],
  };
  const CREATED = 10;
  hegel.test((tc) => {
    let made = 0;
    const fact = (fieldId: string, sourceKind: "import" | "user" | "hubspot", at: number, empties: boolean, by = "user:u"): Fact => ({
      factId: `f${made++}`, fieldId: fieldId as Fact["fieldId"], sourceKind, sourceRef: sourceKind === "user" ? by : sourceKind === "hubspot" ? crm.ref : "import:row",
      value: empties && tc.draw(gs.integers({ minValue: 0, maxValue: 3 })) === 0 ? null : tc.draw(gs.sampledFrom([...values[fieldId]])), observedAt: at, confidence: 1,
    });
    const when = () => tc.draw(gs.integers({ minValue: CREATED, maxValue: 20 }));
    const side = (kind: "import" | "hubspot") => Object.fromEntries(Object.keys(values).flatMap((f): Array<[string, FieldFold]> => {
      const has = tc.draw(gs.integers({ minValue: 0, maxValue: 3 }));
      const candidates = [...(has & 1 ? [fact(f, kind, when(), kind === "hubspot")] : []), ...(has & 2 ? [fact(f, "user", when(), false, kind === "import" ? tc.draw(gs.sampledFrom(["user:u", "automation:r", "intake:m"])) : undefined)] : [])];
      return candidates.length ? [[f, { candidates, pending: [], observed: candidates.filter((c) => c.sourceKind === "hubspot").map((c) => ({ sourceKind: c.sourceKind, sourceRef: c.sourceRef, value: c.value })) }]] : [];
    }));
    const own = { streamId: "own", createdAt: CREATED, fields: side("import") }, twin = { streamId: "twin", createdAt: CREATED, fields: side("hubspot") };
    const shown = (fields: Record<string, FieldFold>, f: string) => winningFact(fields[f]?.candidates ?? [])?.value ?? null;
    const edited = (fields: Record<string, FieldFold>, group: string) => Math.max(-1, ...groupFields("deal", group).flatMap((f) => { const w = winningFact(fields[f]?.candidates ?? []); return w && isPersonFact(w) ? [w.observedAt] : []; }));
    // What a person typed while adding the deal is where it started, not an edit.
    const typed = (group: string) => groupFields("deal", group).every((f) => (own.fields[f]?.candidates ?? []).every((c) => !isPersonFact(c) || c.observedAt <= CREATED));

    const { fields: joined, says } = joinFields(def, own, twin, [], crm);
    const now: Record<string, FieldFold> = { ...own.fields, ...Object.fromEntries(joined.map((j) => [j.fieldId, j.after])) };
    const said = crmSays(twin.fields, [], crm);
    for (const f of Object.keys(values)) {
      const group = groupOf("deal", f), mine = typed(group) ? -1 : edited(own.fields, group), theirs = edited(twin.fields, group);
      if (mine >= 0 && mine >= theirs) assert.equal(shown(now, f), shown(own.fields, f), `${f}: a person's edit stays`);
      else if (theirs < 0) {
        if (shown(own.fields, f) !== null) assert.notEqual(shown(now, f), null, `${f}: no value is lost`);
        if (edited(own.fields, group) < 0 && said.get(group) != null && said.get(f) != null) assert.equal(shown(now, f), said.get(f), `${f}: the CRM is followed`);
      }
      // What the CRM says is on the joined deal already, so the next sync that says the same writes nothing.
      const known = crmSays(now, Object.entries(says).map(([field, v]) => ({ id: field, recordId: "own", field, provider: crm.provider, ref: crm.ref, value: v[field] ?? null, values: v, seenAt: 0 })) as FieldClaim[], crm);
      if (said.has(f) && !(mine >= 0 && mine >= theirs)) assert.equal(known.get(f) ?? null, said.get(f) ?? null, `${f}: a sync brings no news`);
    }

    // Someone goes on working on it, and it is taken apart: that edit stays on the deal they edited, all else is as it was.
    const late = tc.draw(gs.sampledFrom([null, ...Object.keys(values)]));
    if (late) {
      const edit = fact(late, "user", 30, false);
      now[late] = { ...(now[late] ?? { pending: [], observed: [] }), candidates: [edit, ...(now[late]?.candidates ?? []).filter((c) => c.sourceKind !== "user")] };
    }
    const back = splitFields(def, { streamId: "own", fields: now }, joined, twin, [], crm, "undo");
    const after = { ...now, ...Object.fromEntries(back.own.map((r) => [r.fieldId, r.fold!])) };
    for (const f of Object.keys(values)) assert.equal(shown(after, f), f === late ? shown(now, f) : shown(own.fields, f), `${f} after the undo`);
    assert.ok(Object.values(after).every((x) => x.candidates.every((c) => c.sourceKind !== "hubspot")), "nothing of the CRM's stays");
    assert.deepEqual([back.twin, back.says], [[], {}], "the CRM's deal is as it was");
  }, settings);
});

test("a LinkedIn message hidden as read twice belongs to one the same member said they sent, whatever the order", () => {
  hegel.test((tc) => {
    const lines = tc.draw(gs.arrays(gs.tuples(gs.sampledFrom(["sent", "message", "reply", "answered"]), gs.sampledFrom(["ann", "ben"]), gs.integers({ minValue: 0, maxValue: 12 })), { maxSize: 10 }))
      .map(([kind, userId, slot]) => ({ observedAt: slot * SAME_SEND_MS / 3, body: { type: "linkedin", event: kind === "reply" ? { kind: "message", userId, direction: "in" } : { kind, userId, direction: "out" } } }));
    const echoes = linkedinEchoes(lines);
    for (const userId of ["ann", "ben"]) {
      const of = (kind: string, direction = "out") => lines.filter(({ body: { event } }) => event.kind === kind && event.userId === userId && event.direction === direction);
      const said = of("sent"), read = of("message"), hidden = read.filter((line) => echoes.has(line));
      assert.ok(hidden.length <= said.length);
      for (const line of hidden) assert.ok(said.some((own) => Math.abs(own.observedAt - line.observedAt) < SAME_SEND_MS));
      // One of each, near enough, is always one message.
      if (said.length === 1 && read.some((line) => Math.abs(line.observedAt - said[0].observedAt) < SAME_SEND_MS)) assert.equal(hidden.length, 1);
      const replies = of("message", "in");
      for (const answer of of("answered")) {
        const before = replies.filter((r) => r.observedAt <= answer.observedAt);
        const unread = !before.length || said.some((own) => own.observedAt <= answer.observedAt && before.every((r) => r.observedAt < own.observedAt));
        assert.equal(echoes.has(answer), !unread);
      }
    }
    // A reply that was read is never hidden; "they answered" is only when the same member's account read one since they last wrote.
    for (const { body: { event } } of echoes) assert.notEqual(event.direction, "in");
    assert.equal(linkedinEchoes([...lines].reverse()).size, echoes.size);
  }, settings);
});

test("a call reads as the same words by the same people whichever tool exported it, and again when read back", () => {
  hegel.test((tc) => {
    const people = tc.draw(gs.sampledFrom([["Priya Shah", "Sam Lee"], ["José da Silva", "May Chen", "O'Neil"], ["Speaker 1", "Speaker 2"], ["王伟", "Anna"]]));
    const word = gs.sampledFrom(["we", "budget:", "12:30", "yes.", "April", "3,000", "no", "Q1", "(maybe)", "sign", "the", "price?", "is", "-", "5"]);
    const drawn = tc.draw(gs.arrays(gs.tuples(gs.integers({ minValue: 0, maxValue: people.length - 1 }), gs.arrays(word, { minSize: 1, maxSize: 8 })), { minSize: 2, maxSize: 12 }));
    const turns = [[0, ["hello", "there"]], [1, ["good", "morning"]], ...drawn] as Array<[number, string[]]>;
    const pad = (n: number) => String(n).padStart(2, "0"), clock = (i: number) => `00:${pad(Math.floor(i / 6))}:${pad((i % 6) * 10)}`;
    // "so 12:30" on a line of its own, again and again, is written just as a speaker is: speech here ends in a word.
    const said = turns.map(([who, words], i) => ({ name: people[who]!, words: `so ${words.join(" ")} then`, at: clock(i), next: clock(i + 1) }));
    const write = tc.draw(gs.sampledFrom([
      () => `WEBVTT\n\n${said.map((t, i) => `${i + 1}\n${t.at}.000 --> ${t.next}.000\n${t.name}: ${t.words}`).join("\n\n")}`,
      () => `WEBVTT\n\n${said.map((t) => `${t.at}.000 --> ${t.next}.000\n<v ${t.name}>${t.words}</v>`).join("\n\n")}`,
      () => said.map((t, i) => `${i + 1}\r\n${t.at},000 --> ${t.next},000\r\n${t.name}: ${t.words}`).join("\r\n\r\n"),
      () => said.map((t) => `${t.name}  ${t.at}\n${t.words}`).join("\n\n"),
      () => said.map((t) => `[${t.at}] ${t.name}: ${t.words}`).join("\n"),
      () => said.map((t) => `[${t.name}] ${t.at}\n${t.words}`).join("\n\n"),
      () => said.map((t) => `**${t.name}:** ${t.words}`).join("\n\n"),
    ]));
    const read = readPastedCall(write(), { now: Date.parse("2026-12-25T12:00:00Z") });
    assert.ok(read.ok && read.call.kind === "transcript");
    // One person's turns in a row are one.
    const expected = said.reduce<string[]>((lines, t, i) => (i && said[i - 1]!.name === t.name ? [...lines.slice(0, -1), `${lines.at(-1)} ${t.words}`] : [...lines, `${t.name}: ${t.words}`]), []);
    assert.equal(read.call.text, expected.join("\n"));
    const again = readPastedCall(read.call.text, { now: 0 });
    assert.ok(again.ok);
    assert.equal(again.call.text, read.call.text);
  }, settings);
});

const day = gs.integers({ minValue: 0, maxValue: 20_000 });
const dayText = (n: number) => new Date(n * 86_400_000).toISOString().slice(0, 10);
const moneyField = resolveObjectDef(STANDARD_OBJECTS.deal).byApiName.get("amount")!;

test("a file's amounts, whoever typed each row, and dates read as they were written, are asked about, or (a date) are shown: never wrong without a word", () => {
  hegel.test((tc) => {
    const dayFirst = tc.draw(gs.booleans()), oneHand = tc.draw(gs.booleans()), first = tc.draw(gs.booleans());
    const sign = tc.draw(gs.sampledFrom(["", "€", " €", "CHF ", "$"]));
    const between = tc.draw(gs.sampledFrom(["/", ".", "-"]));
    const rows = tc.draw(gs.arrays(gs.record({ cents: gs.integers({ minValue: -2_000_000_000, maxValue: 2_000_000_000 }), whole: gs.booleans(), comma: gs.booleans(), group: gs.sampledFrom(["", "mark", " ", "\u00a0", "'"]), as: gs.sampledFrom(["figure", "figure", "padded", "power", "sheet"]), day }), { minSize: 1, maxSize: 6 }))
      .map((r) => (r.whole ? { ...r, cents: Math.trunc(r.cents / 100) * 100 + 0 } : r));
    const records = [["Amount", "Close date"], ...rows.map((r) => {
      const comma = r.as === "sheet" ? false : oneHand ? first : r.comma, group = r.as === "sheet" ? "" : r.group === "mark" ? (comma ? "." : ",") : r.group;
      const units = Math.abs(r.cents), bare = String(Math.floor(units / 100));
      const whole = (r.as === "padded" && group ? bare.padStart(Math.ceil(bare.length / 3) * 3, "0") : bare).replace(/\B(?=(\d{3})+$)/g, group);
      const [mantissa, power] = (units / 100).toExponential().split("e");
      const figure = (r.cents < 0 ? "-" : "") + (r.as === "power" ? `${mantissa.replace(".", comma ? "," : ".")}E${power}`
        // A workbook shows a number with as many decimals as its format has.
        : r.as === "sheet" ? (units / 100).toFixed(3) : `${whole}${r.whole ? "" : (comma ? "," : ".") + String(units % 100).padStart(2, "0")}`);
      const [y, m, d] = dayText(r.day).split("-");
      const cell = sign.startsWith(" ") ? figure + sign : sign + figure;
      return [r.as === "sheet" ? numberFromSheet(cell) : cell, (dayFirst ? [d, m, y] : [m, d, y]).join(between)];
    })];
    const [money, date] = columnFormats([{ column: 0, field: "amount", kind: "number", money: true }, { column: 1, field: "closeDate", kind: "date" }], records, { american: tc.draw(gs.booleans()), semicolons: oneHand && first && tc.draw(gs.booleans()) });
    const inCents = tc.draw(gs.booleans());
    const plain = plainRecords(records, [money, date], inCents ? [0] : []);
    assert.deepEqual(plainRecords(plain, [money, date]), plain);
    rows.forEach((r, i) => {
      const [amountCell, dayCell] = records[i + 1];
      if (unsettled(money, amountCell)) assert.ok(money.tell);
      else {
        const cents = Number(cleanCell("deal", moneyField, plain[i + 1][0]));
        assert.ok(inCents ? Math.abs(cents - r.cents / 100) < 0.501 : cents === r.cents, amountCell);
        assert.deepEqual(cellCurrencies(plain[i + 1][0]), cellCurrencies(sign + "1"));
      }
      if (!unsettled(date, dayCell) && normalizeDay(plain[i + 1][1]) !== dayText(r.day)) assert.ok(date.tell, dayCell);
    });
  }, settings);
});

test("a deal's amount is in the currency its row wrote, and a row that wrote another is refused or says so", () => {
  const def = resolveObjectDef(STANDARD_OBJECTS.deal), stage = def.byApiName.get("stage")!;
  const pipelines = resolvePipelines("options" in stage ? stage.options : [], []);
  hegel.test((tc) => {
    const currency = tc.draw(gs.sampledFrom(["USD", "EUR", "CAD"]));
    const amount = gs.sampledFrom(["100", "$100", "100 EUR", "€200", "100 CAD", "£100", "$1.2E2", "", "$", "€"]);
    const written = tc.draw(gs.arrays(gs.tuples(amount, gs.sampledFrom(["", "", "$", "€"])), { minSize: 1, maxSize: 3 }));
    const file = [["Deal name", "Close date", "Stage", "Amount", "Amount 2"], ...written.map((cells) => ["A", "2027-01-15", pipelines[0].stages[0].label, ...cells])];
    const [deal, ...repeats] = classifyDeals(readRows("deal", def, ["name", "closeDate", "stage", "amount", "amount"], file, pipelines), new Map(), new Map(), pipelines, false, def, {}, { currency });
    assert.equal(deal.kind, "create");
    if (deal.kind !== "create") return;
    const figures = written.map(([cell]) => (/\d/.test(cell) ? cellCurrencies(cell) ?? [] : null));
    const own = figures.find((codes) => codes !== null);
    const held = deal.values.currency ?? currency;
    if (!own) assert.equal(deal.values.amount, undefined);
    else if (own.length) assert.ok(own.includes(held as string), String(held));
    else assert.equal(held, currency);
    repeats.forEach((r, i) => {
      const codes = figures[i + 1];
      if (codes?.length && !codes.includes(held as string)) assert.ok(r.kind === "error" || (r.kind === "skip" && codes.some((c) => c && r.reason.includes(`Currency (${c})`))), JSON.stringify(r));
    });
  }, settings);
});

test("what Canon exports reads back unchanged in any workspace, with nothing to ask", () => {
  hegel.test((tc) => {
    const fields = [
      { fieldId: "amount", apiName: "amount", label: "Amount", type: "currency" }, { fieldId: "seats", apiName: "seats", label: "Seats", type: "number" },
      { fieldId: "on", apiName: "on", label: "On", type: "date" },
    ];
    const rows = tc.draw(gs.arrays(gs.record({
      amount: gs.integers({ minValue: -10_000_000_000, maxValue: 10_000_000_000 }), figure: gs.integers({ minValue: -5_000_000, maxValue: 5_000_000 }),
      over: gs.sampledFrom([1, 10, 100, 1000, 10_000]), on: day,
    }), { minSize: 1, maxSize: 5 })).map((r) => ({ amount: r.amount, seats: r.figure / r.over, on: dayText(r.on) }));
    const records = parseCsv(listCsv({ fields, titleLabel: "Name", columns: ["amount", "seats", "on"], users: new Map(), titles: {}, rows: rows.map((values, i) => ({ id: `r${i}`, title: `Row ${i}`, createdAt: 0, updatedAt: 0, values })) }));
    const formats = columnFormats([{ column: 2, field: "amount", kind: "number", money: true }, { column: 3, field: "seats", kind: "number" }, { column: 4, field: "on", kind: "date" }], records, { american: tc.draw(gs.booleans()) });
    assert.deepEqual(formats.map((f) => [f.as, f.tell]), [["dot", false], ["dot", false], ["monthFirst", false]]);
    assert.deepEqual(plainRecords(records, formats).slice(1).map((r) => ({
      amount: Number(cleanCell("deal", moneyField, r[2])), seats: Number(cleanCell("deal", { ...moneyField, type: "number" } as typeof moneyField, r[3])), on: normalizeDay(r[4]),
    })), rows.map((r) => ({ ...r, seats: r.seats + 0, amount: r.amount + 0 })));
  }, settings);
});

test("an amount typed the way a person's country writes it is that amount, with its cents or without", () => {
  hegel.test((tc) => {
    const cents = tc.draw(gs.integers({ minValue: 0, maxValue: 1_000_000_000_000 })), whole = tc.draw(gs.booleans());
    const units = whole ? Math.trunc(cents / 100) : cents / 100, digits = whole ? 0 : 2;
    const format = { minimumFractionDigits: digits, maximumFractionDigits: digits, useGrouping: tc.draw(gs.booleans()) };
    const locale = tc.draw(gs.sampledFrom(["en-US", "de-DE", "fr-FR", "de-CH", "sv-SE", "en-IN"])), currency = tc.draw(gs.sampledFrom([undefined, "EUR", "USD", "CHF"]));
    const typed = new Intl.NumberFormat(locale, currency ? { ...format, style: "currency", currency } : format).format(units);
    assert.equal(Math.round(Number(typedMoney(typed)) * 100), Math.round(units * 100), typed);
  }, settings);
});

test("what stands below a quote marker never changes how a reply is read", () => {
  // A person's words, and marks as mail programs write them, one of them in a language Canon has no words for.
  const words = gs.sampledFrom(["", "Ja, das passt.", "Klingt gut, wann passt es Ihnen?", "Not now, try me in March.", "Bitte löschen Sie meine Daten.", "Pas intéressé.", "Hola, te llamo mañana.", "Tel: +49 30 1234567", "ok"]);
  const marks = gs.sampledFrom([
    "On Mon, Nov 2, 2026 at 10:15 AM Avery Kim <avery@northwind.test> wrote:", "Am 02.11.2026 um 10:15 schrieb Avery Kim:", "Von: Avery Kim\nGesendet: Montag, 2. November 2026 10:15\nAn: Lena\nBetreff: Q4", "On Mon, Nov 2, 2026 at 10:15 AM Avery Kim\n<avery@northwind.test>\nwrote:",
    "Le lun. 2 nov. 2026 à 10:15, Avery Kim <avery@northwind.test> a écrit :", "Van: Avery Kim\nVerzonden: maandag 2 november 2026 10:15\nAan: Lena\nOnderwerp: Q4", "Den mån 2 nov. 2026 kl 10:15 skrev Avery Kim <avery@northwind.test>:", "-----Original Message-----",
  ]);
  const below = gs.sampledFrom(["Reply unsubscribe and I will stop.", "Unsubscribe", "Bitte schreiben Sie mir nicht mehr.", "Sounds good, let's talk", "I am out of the office until March 3.", "Pas intéressé", "Not now", "Von: Jemand", "", "> hi"]);
  hegel.test((tc) => {
    const said = tc.draw(gs.arrays(words, { maxSize: 3 })).join("\n\n"), mark = tc.draw(marks);
    const read = (quoted: string[]) => {
      const body = `${said}\n\n${mark}\n${quoted.join("\n")}`;
      const got = readReceived({ from: "lena@kestrel.test", subject: "Re: Q4", body, inbox: "avery@northwind.test", now: Date.UTC(2026, 10, 3), order: "day" });
      return { said: ownWords(body), kind: got.kind, class: got.kind === "reply" ? got.class : null };
    };
    assert.deepEqual(read(tc.draw(gs.arrays(below, { maxSize: 5 }))), read([]));
  }, settings);
});

test("a contact card reads back as it was written, in every version, and a broken card never loses its neighbours", () => {
  const piece = gs.sampledFrom(["Zoë", "Müller", "Łukasz", "山田太郎", "😀", "a", "\\", "\\n", ";", ",", ":", "=", "=C3", " ", "\n", '"', "END", "."]);
  const words = (tc: Parameters<Parameters<typeof hegel.test>[0]>[0]) => `x${tc.draw(gs.arrays(piece, { maxSize: 6 })).join("")}`;
  hegel.test((tc) => {
    const eol = tc.draw(gs.sampledFrom(["\r\n", "\n"]));
    const write = (version: string, name: string, params: string, text: string) => {
      const old = version === "2.1", escaped = text.replace(/[\\;,]/g, (c) => (old && c === "," ? c : `\\${c}`));
      const width = tc.draw(gs.integers({ minValue: 1, maxValue: 75 }));
      const wrap = (units: string[], join: string) => units.map((u, i) => (i && i % width === 0 ? join + u : u)).join("");
      if (!old) return wrap([...`${name}${params}:${escaped.replace(/\n/g, "\\n")}`], `${eol} `);
      const latin = [...escaped].every((c) => c.charCodeAt(0) < 256 && c.length === 1) && tc.draw(gs.booleans());
      const bytes = [...(latin ? Buffer.from(escaped.replace(/\n/g, "\r\n"), "latin1") : new TextEncoder().encode(escaped.replace(/\n/g, "\r\n")))];
      const units = bytes.map((b) => (b > 32 && b < 127 && b !== 61 ? String.fromCharCode(b) : `=${b.toString(16).toUpperCase().padStart(2, "0")}`));
      return `${name}${params};CHARSET=${latin ? "ISO-8859-1" : "UTF-8"};ENCODING=QUOTED-PRINTABLE:${wrap(units, `=${eol}`)}`;
    };
    const parts = Array.from({ length: tc.draw(gs.integers({ minValue: 1, maxValue: 4 })) }, (_, i) => {
      const version = tc.draw(gs.sampledFrom(["2.1", "3.0", "4.0"]));
      const said = { name: words(tc), company: words(tc), title: words(tc), note: words(tc) };
      const card = ["BEGIN:VCARD", `VERSION:${version}`, write(version, "FN", "", said.name), write(version, "ORG", "", said.company), write(version, "TITLE", "", said.title),
        `EMAIL;TYPE=WORK:p${i}@acme.test`, version === "4.0" ? `TEL;VALUE=uri;TYPE="voice,cell":tel:+1555010${i}` : `item1.TEL;CELL:+1555010${i}`, write(version, "NOTE", "", said.note), "END:VCARD"].join(eol);
      return { card, want: { ...said, emails: [`p${i}@acme.test`], phones: [`+1555010${i}`] } };
    });
    const broken = () => tc.draw(gs.sampledFrom(["", "BEGIN:VCARD", "BEGIN:VCARD\nVERSION:3.0\nTITLE:Cut sh", "BEGIN:VCARD\nVERSION:2.1\nTITLE;ENCODING=QUOTED-PRINTABLE:Cut=C3=", "END:VCARD", "BEGIN:VCARD\nPHOTO;BASE64:AAAA\nBBBB\n CCCC", "\u0000;;:\"\n :"]));
    const file = parts.map((p) => [broken(), p.card].filter(Boolean).join(eol)).join(eol) + eol + broken();
    const read = readCards(file).filter((c) => c.emails.length);
    const plain = (s: string) => s.replace(/\r\n/g, "\n");
    assert.deepEqual(read.map((c) => ({ name: plain(c.name), company: plain(c.company), title: plain(c.title), note: plain(c.notes[0]), emails: c.emails, phones: c.phones.map((p) => p.value) })), parts.map((p) => p.want));
  }, settings);
});

test("whatever is typed in an entry, Salesforce takes its fields, keeps all of its words and gives its own ref back", () => {
  const text = gs.text({ maxSize: 400 }), maybe = gs.sampledFrom([undefined, 0, 59, 3600]);
  hegel.test((tc) => {
    const kind = tc.draw(gs.sampledFrom(["call", "note", "meeting"] as const)), title = tc.draw(text), body = `${tc.draw(text)}\nRef cn000000000000000000000000 ${tc.draw(text)}`;
    const ref = "cn4f1c09a27be35d8860a1b2c3", start = Date.UTC(2027, 0, 12) + tc.draw(gs.integers({ minValue: 0, maxValue: 86_400_000 }));
    const values = { subject: title, title, body, notes: body, location: tc.draw(text), startAt: start, endAt: start + tc.draw(gs.integers({ minValue: -3_600_000, maxValue: 3_600_000 })), durationSeconds: tc.draw(maybe), direction: tc.draw(gs.sampledFrom([undefined, "inbound", "outbound"])), outcome: tc.draw(gs.sampledFrom([undefined, "connected", "completed"])) };
    const callFields = tc.draw(gs.booleans()) ? ["CallType", "CallDurationInSeconds", "CallDisposition"] : [];
    const { properties: p } = salesforceRequest({ kind, values, createdAt: start, by: "Riley Ref cn111111111111111111111111", ref, on: [], takes: { status: "Completed", callFields, portal: true, timeZone: tc.draw(gs.sampledFrom(["UTC", "Asia/Tokyo", "Not/AZone"])) } });
    const description = String(p.Description);
    assert.equal(refIn(description), ref);
    assert.ok(String(p.Subject).length <= 255 && String(p.Subject).trim() && String(p.Location ?? "").length <= 255);
    assert.ok(description.includes(body.trim()) && description.length <= DESCRIPTION_MAX);
    if (kind !== "note" && title.trim()) assert.ok(p.Subject === title.trim() || description.startsWith(title.trim()), "a cut subject is whole in the description");
    if (kind === "meeting") assert.ok(String(p.EndDateTime) >= String(p.StartDateTime));
    if (kind === "call" && values.direction) assert.equal(p.CallType !== undefined, callFields.length > 0);
    if (kind === "call" && values.direction && !callFields.length) assert.match(description, /^(?:[^]*\n)?Direction: /);
  }, settings);
});

test("only Salesforce's own refusal says that nothing was made: after any other answer an entry is never sent again", () => {
  const code = gs.sampledFrom(["REQUEST_LIMIT_EXCEEDED", "INVALID_SESSION_ID", "UNABLE_TO_LOCK_ROW", "REQUIRED_FIELD_MISSING", "FIELD_CUSTOM_VALIDATION_EXCEPTION", "UNKNOWN_EXCEPTION", "SOMETHING_NEW"]);
  hegel.test((tc) => {
    const status = tc.draw(gs.integers({ minValue: 200, maxValue: 599 })), errorCode = tc.draw(code), list = [{ errorCode, message: tc.draw(gs.text({ maxSize: 400 })) }];
    const body = tc.draw(gs.sampledFrom<unknown>([list, null, "<html>", {}, [], [null], list[0], { id: "00TSm0000000001AAA", success: true }, { id: "x" }]));
    const got = salesforceAnswer(tc.draw(gs.booleans()) ? status : null, body), of = salesforceAnswer(status, body);
    if (got.answer === "later" || got.answer === "refused") assert.ok(body === list && status >= 400 && status < 500 && status !== 408 && errorCode !== "UNKNOWN_EXCEPTION");
    if (body === list && status >= 400 && status < 500 && status !== 408 && errorCode !== "UNKNOWN_EXCEPTION") assert.ok(of.answer === "later" || of.answer === "refused");
    if (of.answer === "written") assert.ok(status <= 201);
    if (of.answer === "refused") assert.ok((of.said ?? "").length <= 200);
  }, settings);
});

test("a guessed address is written as every address known at the company is, and one that differs leaves none", () => {
  const people = ["Anna Berg", "Jan Roth", "Mia Kern", "Tom Falk"], written = (name: string, pattern: string) => emailGuesses(name, "kestrel.test").find((guess) => guess.pattern === pattern)!.email;
  const patterns = gs.sampledFrom([...EMAIL_PATTERNS]);
  hegel.test((tc) => {
    const colleagues = people.slice(0, tc.draw(gs.integers({ minValue: 0, maxValue: people.length }))).map((name) => { const pattern = tc.draw(patterns); return { name, pattern, email: written(name, pattern) }; });
    const got = guessAddress("Lena Vogt", tc.draw(gs.sampledFrom(["kestrel.test", null])), colleagues, null), used = new Set(colleagues.map((one) => one.pattern));
    if (used.size === 1) assert.equal(got?.address, written("Lena Vogt", [...used][0]!));
    else assert.equal(got, null);
    assert.equal(guessAddress("Lena Vogt", "other.test", colleagues, null), null);
  }, settings);
});

test("a buyer found on the web is offered only with a sentence from a page read that holds their name and title", () => {
  const names = gs.sampledFrom(["Lena Vogt", "Jan Roth", "Zoë Müller", "Ada", "Li Na"]), titles = gs.sampledFrom(["CEO", "Founder", "VP Sales", "Head of Operations", "Baker"]);
  const says = gs.sampledFrom([(n: string, t: string) => `${n}, ${t}`, (n: string, t: string) => `${t} ${n}`, (n: string, t: string) => `${n} is our ${t}.`, (n: string, t: string) => `${n}, former ${t}`, (n: string, t: string) => `${t} at Globex: ${n}`]);
  hegel.test((tc) => {
    const lines = tc.draw(gs.arrays(gs.record({ name: names, title: titles, say: says }), { minSize: 1, maxSize: 4 })).map((l) => l.say(l.name, l.title));
    const url = tc.draw(gs.sampledFrom(["https://kestrel.test/team", "https://news.test/a"])), text = lines.join("\n");
    // The model may copy a line, or write one of its own.
    const name = tc.draw(names), title = tc.draw(titles), quote = tc.draw(gs.booleans()) ? tc.draw(gs.sampledFrom(lines)) : tc.draw(says)(name, title);
    const person = personFrom({ name, title, quote, sourceUrl: url }, [{ url, text, links: [] }], { name: "Kestrel", domain: "kestrel.test" });
    if (!person) return;
    const flat = (words: string) => words.replace(/\s+/g, " ").toLowerCase();
    const [{ url: at, quote: said }] = person.discoverySources;
    assert.ok(at === "https://kestrel.test/team" && flat(text).includes(flat(said)), said);
    assert.ok(flat(said).includes(flat(name)) && flat(said).includes(flat(title)) && !/former/.test(said) && name.includes(" "), said);
    assert.equal(person.email, undefined);
  }, settings);
});

// Every page of the modules Canon ships, as each base role sees it.
const modulePages = readdirSync("modules/examples", { withFileTypes: true }).filter((d) => d.isDirectory()).flatMap((d) => {
  const m = JSON.parse(readFileSync(`modules/examples/${d.name}/module.json`, "utf8")) as ModuleManifest;
  return (["admin", "manager", "rep"] as Role[]).flatMap((role) => (m.pages ?? []).filter((page) => !page.roles || page.roles.includes(role)).map((page) => ({ m, page, role })));
});
const bare = (x: unknown): unknown => JSON.parse(JSON.stringify(x, (k, v) => (["part", "opens", "shut"].includes(k) ? undefined : v)));
const tokens = (x: unknown) => new Set(String(x).match(/\{[^{}]*\}/g));

/** Any text a person or a program could save: the page's lines moved, hidden, renamed, dropped, and ones it never had. */
const anyLines = (tc: hegel.TestCase, from: readonly PartLine[], fields: readonly string[] = []): PartLine[] => {
  const lines = from.map((l) => ({ ...l }));
  for (let i = tc.draw(gs.integers({ minValue: 0, maxValue: 8 })); i > 0 && lines.length; i--) {
    const at = tc.draw(gs.integers({ minValue: 0, maxValue: lines.length - 1 })), l = lines[at];
    const what = tc.draw(gs.sampledFrom(["move", "hide", "name", "drop", "add"] as const));
    if (what === "move") lines.splice(tc.draw(gs.integers({ minValue: 0, maxValue: lines.length - 1 })), 0, ...lines.splice(at, 1));
    if (what === "hide") l.shown = !l.shown;
    if (what === "name") l.label = tc.draw(gs.sampledFrom(["Mine", "Ours", "{$row.secret}", `${l.label ?? ""} now`, "", "Two\nlines"]));
    if (what === "drop") lines.splice(at, 1);
    if (what === "add" && !lines.some((x) => x.id === `${l.id}/+x`)) lines.splice(at, 0, { id: tc.draw(gs.sampledFrom([`${l.id}/+x`, ...fields.map((f) => `${l.id}/+${f}`)])), shown: true, label: null });
  }
  return lines.filter((l, i) => lines.findIndex((x) => x.id === l.id) === i);
};

test("a version of a module's page never reads more than the page does, and shows every part it doesn't hide", () => {
  assert.ok(modulePages.length > 50);
  hegel.test((tc) => {
    const { m, page, role } = tc.draw(gs.sampledFrom(modulePages)), parts = pageParts(page, role), offered = offeredColumns(m, page, role);
    const own = settle(parts, []);
    assert.deepEqual(bare(own.body), bare(parts), "a version that sets nothing is the module's page");
    assert.deepEqual(bare(settle(parts, linesOf(own), offered).body), bare(parts));
    const text = renderLines(anyLines(tc, linesOf(own), Object.values(offered).flatMap((o) => Object.keys(o)).slice(0, 5)));
    const { body, parts: info } = settle(parts, parseLines(text).lines, offered);
    assert.equal(new Set(info.map((p) => p.id)).size, info.length);
    const theirs = new Map<string, Record<string, unknown>>(), drawn = new Map<string, Record<string, unknown>>();
    const collect = (into: typeof theirs, x: unknown): void => {
      if (Array.isArray(x)) return x.forEach((v) => collect(into, v));
      if (!x || typeof x !== "object") return;
      const o = x as Record<string, unknown>;
      if (typeof o.part === "string") { assert.ok(!into.has(o.part), `${o.part} is drawn once`); into.set(o.part, o); }
      Object.values(o).forEach((v) => collect(into, v));
    };
    collect(theirs, parts); collect(drawn, body);
    // The pages this role sees, for the fields a list already shows it.
    const seen = m.pages.filter((p) => !p.roles || p.roles.includes(role));
    for (const [id, part] of drawn) {
      const was = theirs.get(id), inner = new Set(["title", "label", "part", "opens", "shut", "tabs", "columns", "items", "body"]);
      if (was) {
        for (const k of ["title", "label"]) for (const token of tokens(part[k])) assert.ok(tokens(was[k]).has(token), `${id} reads ${token}`);
        for (const k of Object.keys(part)) if (!inner.has(k) || (k === "items" && part.c === "actions") || (k === "columns" && part.c === "detail")) assert.deepEqual(bare(part[k]), bare(was[k]), `${id}.${k} is the module's`);
        continue;
      }
      const field = id.slice(id.lastIndexOf("/+") + 2), table = theirs.get(id.slice(0, id.lastIndexOf("/+")))!;
      const view = page.bind![table.from as string].view;
      assert.ok(view !== undefined && m.views[view].kind === "list" && part.value === undefined === false);
      assert.deepEqual([...tokens(part.value)].length, 1);
      const shows = (nodes: readonly Node[], binds: Record<string, { view?: string }>): boolean => nodes.some((n) => (!n.roles || n.roles.includes(role)) && (n.c === "tabs" ? n.tabs.some((t) => (!t.roles || t.roles.includes(role)) && shows(t.body, binds))
        : JSON.stringify(n).includes(`$row.${field}`) && Object.entries(binds).some(([b, x]) => x.view === view && JSON.stringify(n).includes(`"${b}"`))));
      assert.ok(seen.some((p) => shows(p.body, p.bind ?? {})), `${field} of ${view} is on a page ${role} sees`);
    }
    for (const [id, part] of theirs) if (part.c === "integrity") assert.ok(drawn.has(id), "the seal check stays, with the tab it is in");
    const hidden = info.filter((p) => !p.shown).map((p) => `${p.id}/`);
    for (const p of info) if (p.shown && !hidden.some((h) => p.id.startsWith(h))) assert.ok(drawn.has(p.id), `${p.id} shows`);
  }, settings);
});

test("a person's version of a module's page meets an upgrade the same way each time, and what they set holds", () => {
  hegel.test((tc) => {
    const { page, role } = tc.draw(gs.sampledFrom(modulePages));
    const base = linesOf(settle(pageParts(page, role), [])), ours = anyLines(tc, base), now = anyLines(tc, base);
    const version = { text: renderLines(ours), base: renderLines(base) }, got = rebase(version, now, now), at = new Map(got.lines.map((l) => [l.id, l]));
    assert.deepEqual(rebase(version, now, now), got);
    assert.equal(at.size, got.lines.length, "each part once");
    const still = rebase(version, base, base);
    assert.deepEqual([still.conflicts, still.lost], [[], []]);
    for (const l of ours) assert.deepEqual(still.lines.find((x) => x.id === l.id), l, "nothing changed beneath");
    for (const l of now) {
      const b = base.find((x) => x.id === l.id), o = ours.find((x) => x.id === l.id), end = at.get(l.id);
      assert.ok(end, "every part of the page beneath is there");
      if (!b || !o) continue;
      for (const k of ["shown", "label"] as const) {
        const both: boolean = o[k] !== b[k] && l[k] !== b[k], mine: string | boolean | null = both && k === "label" ? keptWords(l.label, o.label) : o[k];
        if (both && mine === null) { assert.ok(end[k] === l[k] && got.lost.includes(l.id), "words that can't stay are said to be gone"); continue; }
        assert.equal(end[k], o[k] === b[k] ? l[k] : mine);
        if (both && mine !== l[k]) assert.ok(got.conflicts.includes(l.id), "a clash is flagged");
      }
    }
    for (const o of ours) {
      const b = base.find((x) => x.id === o.id);
      if (b && !now.some((l) => l.id === o.id)) assert.equal(got.lost.includes(o.id), b.shown !== o.shown || b.label !== o.label);
    }
  }, settings);
});

test("what one role sets on a module's page is there whatever role saves next, and undoing it all leaves nothing", () => {
  hegel.test((tc) => {
    const { m, page, role } = tc.draw(gs.sampledFrom(modulePages)), then = tc.draw(gs.sampledFrom(modulePages.filter((x) => x.m === m && x.page === page))).role;
    const as = (r: Role) => { const parts = pageParts(page, r), offered = offeredColumns(m, page, r); return { parts, offered: () => offered }; };
    const beneath = linesOf(settle(wholePage(m, page).parts, [])), one = as(role), two = as(then);
    const lines = anyLines(tc, linesOf(settle(one.parts, [])), Object.values(one.offered()).flatMap((o) => Object.keys(o)).slice(0, 5));
    const row = stored({ whole: { beneath, lines: beneath }, offered: one.offered }, one.parts, renderLines(lines));
    assert.ok(!("error" in row));
    const whole = { beneath, lines: rebase(row, beneath, beneath).lines };
    assert.equal(renderLines(whole.lines), row.text, "a page that didn't change beneath leaves the version as it is");
    assert.deepEqual(stored({ whole, offered: two.offered }, two.parts, renderLines(linesOf(settle(two.parts, whole.lines, two.offered())))), row, "a save that changes nothing keeps it all");
    assert.equal((stored({ whole, offered: one.offered }, one.parts, renderLines(linesOf(settle(one.parts, [])))) as typeof row).text, row.base);
  }, settings);
});

test("a version promoted to a team makes of each role's page what it made of the person's, and what the team had waits as it did", () => {
  hegel.test((tc) => {
    const { m, page } = tc.draw(gs.sampledFrom(modulePages)), whole = wholePage(m, page), source = linesOf(settle(whole.parts, [])), offered = whole.offered(), fields = Object.values(offered).flatMap((o) => Object.keys(o)).slice(0, 5);
    const on = (beneath: PartLine[]) => {
      const row = stored({ whole: { beneath, lines: beneath }, offered: () => offered }, whole.parts, renderLines(linesOf(settle(whole.parts, anyLines(tc, beneath, fields), offered))));
      assert.ok(!("error" in row));
      return row;
    };
    const everyone = over([on(source)], source), role = over([on(everyone)], everyone, source), gone: PartLine = { id: "prose:gone", shown: true, label: "Gone" };
    const first = on(everyone), team = tc.draw(gs.booleans()) ? { text: `${first.text}\n${renderLines([{ ...gone, label: "Kept" }])}`, base: `${first.base}\n${renderLines([gone])}` } : null;
    const beneath = team && tc.draw(gs.booleans()) ? over([team], role, source) : tc.draw(gs.booleans()) ? role : everyone, mine = on(beneath);
    const row: Kept = tc.draw(gs.booleans()) ? { ...on(over([mine], beneath, source)), earlier: [mine] } : mine;
    const got = promoted(row, team, [everyone, role], source, (lines) => new Set(settle(whole.parts, lines, offered).parts.map((p) => p.id)));
    [everyone, role].forEach((under, i) => {
      const says = (lines: PartLine[]) => renderLines(lines.filter((l) => !got.lost.includes(l.id)));
      assert.equal(says(got.then[i]), says(over([row], over(team ? [team] : [], under, source), source)), "in the same order too");
      assert.deepEqual(over([got.next], under, source), got.then[i], "the page is drawn from the row as the preview was");
      const back = over([got.next], [...under, gone], [...source, gone]).find((l) => l.id === gone.id);
      assert.equal(back?.label, team ? "Kept" : "Gone", "a part the module brings back is as the team had it");
    });
    // What says nothing is left out of a shared row: whatever the page beneath becomes, that makes no difference.
    const now = anyLines(tc, tc.draw(gs.booleans()) ? role : source);
    assert.deepEqual(rebase(changesOnly(mine), now, source), rebase(mine, now, source));
  }, settings);
});

test("what a person saved is there again, order and all, once the module has its part back, whatever their agent saved meanwhile", () => {
  hegel.test((tc) => {
    const { m, page } = tc.draw(gs.sampledFrom(modulePages)), whole = wholePage(m, page), source = linesOf(settle(whole.parts, []));
    const text = linesOf(settle(whole.parts, anyLines(tc, source))), own = { text: renderLines(text), base: renderLines(source) };
    const drop = tc.draw(gs.sampledFrom(source)).id, now = source.filter((l) => l.id !== drop && !l.id.startsWith(`${drop}/`));
    if (!now.length || own.text === own.base) return;
    let row: Kept = own;
    const flipped = new Set<string>();
    for (let i = 0; i < 3; i++) {
      const lines = over([row], now, now), other = tc.draw(gs.sampledFrom(lines)).id, next = { text: renderLines(lines.map((l) => (l.id === other ? { ...l, shown: !l.shown } : l))), base: renderLines(now) };
      if (!flipped.delete(other)) flipped.add(other);
      row = savedOver(next, row, now, now);
      assert.equal(renderLines(over([row], now, now)), next.text, "the page is as the agent left it");
      assert.ok((row.earlier?.length ?? 0) <= 1, "a row doesn't grow with every save");
      if (row.text === row.base) return;
    }
    // With nothing that waits there is one version, made on the page as it is now.
    if (!waits(own, now, now)) return assert.equal(row.earlier, undefined);
    assert.deepEqual(over([row], source, source), text.map((l) => (flipped.has(l.id) ? { ...l, shown: !l.shown } : l)));
  }, settings);
});

test("a request in words changes a module's page only as the pencil would, and what an agent is told it may do, it may", () => {
  hegel.test((tc) => {
    const { m, page, role } = tc.draw(gs.sampledFrom(modulePages)), body = pageParts(page, role), offered = offeredColumns(m, page, role);
    const now = settle(body, anyLines(tc, linesOf(settle(body, []))), offered), told = partsForAgent(body, now.parts, offered);
    if (!told.length) return;
    const tries = (e: PartEdit) => "error" in editAll(body, linesOf(now), offered, [e]);
    const p = tc.draw(gs.sampledFrom(told)), beside = told.filter((x) => x.in === p.in && x.shown);
    assert.equal(tries({ op: "rename", id: p.id, label: "Mine" }), !p.canRename);
    assert.equal(tries({ op: "move", id: p.id, before: null }), !p.canMove);
    if (!p.canHide || beside.length > 1) assert.equal(tries({ op: "hide", id: p.id }), !p.canHide);
    for (const t of told) for (const c of t.canAdd ?? []) assert.equal(tries({ op: "addColumn", table: t.id, field: c.field }), false, `${t.id} can get ${c.field}`);
    // A model may answer anything: what is taken from it is an edit in the pencil's form, or named as none.
    const any = gs.sampledFrom<unknown>([p.id, "hide", "", null, 7, {}, "Mine"]), raw = Array.from({ length: 3 }, () => ({ op: tc.draw(gs.sampledFrom<unknown>(["hide", "show", "rename", "move", "addColumn", "delete", null])), id: tc.draw(any), label: tc.draw(any), before: tc.draw(any), table: tc.draw(any), field: tc.draw(any) }));
    const { edits, problems } = readEdits({ edits: raw, summary: tc.draw(any) });
    assert.equal(edits.length + problems.length, raw.length);
    const done = editAll(body, linesOf(now), offered, edits);
    if (!("error" in done)) assert.deepEqual(new Set(done.parts.filter((x) => !x.added).map((x) => x.id)), new Set(now.parts.filter((x) => !x.added).map((x) => x.id)), "no part of the module's is made or lost");
  }, settings);
});

test("an edit on a module's page does what it says, or says why not", () => {
  hegel.test((tc) => {
    const { m, page, role } = tc.draw(gs.sampledFrom(modulePages)), parts = pageParts(page, role), offered = offeredColumns(m, page, role);
    let lines: PartLine[] = [];
    for (let i = 0; i < 4; i++) {
      const { parts: info } = settle(parts, lines, offered);
      if (!info.length) return;
      const part = tc.draw(gs.sampledFrom(info)), beside = info.filter((p) => p.parent === part.parent);
      const edit = tc.draw(gs.sampledFrom<PartEdit>([{ op: "hide", id: part.id }, { op: "show", id: part.id }, { op: "rename", id: part.id, label: "Mine" }, { op: "move", id: part.id, before: beside[0].id }, { op: "move", id: part.id, before: null }]));
      const next = editParts(parts, lines, offered, edit);
      if ("error" in next) continue;
      const after = next.parts.find((p) => p.id === part.id)!, group = next.parts.filter((p) => p.parent === part.parent).map((p) => p.id);
      if (edit.op === "hide" || edit.op === "show") assert.equal(after.shown, edit.op === "show");
      if (edit.op === "rename") assert.equal(after.label, "Mine");
      if (edit.op === "move" && edit.before === null) assert.equal(group.at(-1), part.id);
      if (edit.op === "move" && edit.before && edit.before !== part.id && beside[0].canMove) assert.equal(group[0], part.id);
      assert.deepEqual(new Set(next.parts.map((p) => p.id)), new Set(info.map((p) => p.id)));
      lines = linesOf(next);
      assert.deepEqual(parseLines(renderLines(lines)), { lines, problems: [] }, "a version reads back as it was written");
    }
  }, settings);
});

/** A module with a keyed collection, a keyless one and a set, for the trial properties below. */
const trialModule = {
  id: "@x/t", title: "T", version: "1.0.0", views: {}, ops: {}, machines: {}, calls: {}, pages: [],
  collections: {
    sums: { schema: { type: "object", value: { n: { fieldType: { type: "number" }, optional: true }, tag: { fieldType: { type: "string" }, optional: true } } }, key: { from: ["tag"] }, indexes: {}, access: {} },
    logs: { schema: { type: "object", value: { n: { fieldType: { type: "number" }, optional: true } } }, key: "auto", indexes: {}, access: {} },
    lines: { schema: { type: "object", value: { n: { fieldType: { type: "number" }, optional: true } } }, key: "auto", indexes: {}, access: {}, setOf: { parent: "sums" } },
  },
} as unknown as ModuleManifest;
const NOW = 1_800_000_000_000;
const anyIntents = (tc: hegel.TestCase): Intent[] => Array.from({ length: tc.draw(gs.integers({ minValue: 0, maxValue: 5 })) }, (): Intent => {
  const n = () => tc.draw(gs.sampledFrom([0, 1, 2, 3, NOW])), few = () => tc.draw(gs.integers({ minValue: 0, maxValue: 3 })), key = tc.draw(gs.sampledFrom(["a", "b"]));
  switch (tc.draw(gs.sampledFrom(["put", "patch", "delete", "log", "set", "notify"]))) {
    case "put": return { op: "put", collection: "sums", data: { tag: key, n: n() } };
    case "patch": return { op: "patch", collection: "sums", key, data: { n: n() } };
    case "delete": return { op: "delete", collection: "sums", key };
    case "log": return { op: "put", collection: "logs", data: { n: n() } };
    case "set": return { op: "replaceSet", collection: "lines", parentKey: key, docs: Array.from({ length: few() }, () => ({ n: n() })) };
    default: return { op: "notify", to: ["u"], message: `m${n()}` };
  }
});
const anyHeld = (tc: hegel.TestCase): Held => ({
  docs: Object.fromEntries(["a", "b"].map((k) => [`sums/${k}`, tc.draw(gs.booleans()) ? { tag: k, n: tc.draw(gs.integers({ minValue: 0, maxValue: 3 })) } : null])),
  sets: Object.fromEntries(["a", "b"].map((k) => [`lines/${k}`, tc.draw(gs.booleans()) ? [{ n: 1 }] : []])),
});

test("a version tried against itself differs nowhere, and one that leaves any record otherwise is said to", () => {
  hegel.test((tc) => {
    const a = anyIntents(tc), b = anyIntents(tc), held = anyHeld(tc), value = tc.draw(gs.integers({ minValue: 0, maxValue: 2 }));
    const compared = (x: Side, y: Side) => compareSides(trialModule, trialModule, x, y, held, NOW);
    const turned = JSON.parse(JSON.stringify(a), (_k, v) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).reverse()) : v)) as Intent[];
    assert.deepEqual(compared({ intents: a, value: { value } }, { intents: turned, value: { value } }), { state: "same", changes: [], more: 0 });
    // What each leaves in the keyed docs, worked out one write at a time.
    const left = (intents: Intent[]) => {
      const docs: Record<string, unknown> = { ...held.docs };
      for (const it of intents) {
        if (it.op === "put" && it.collection === "sums") docs[`sums/${it.data.tag}`] = it.data;
        if (it.op === "patch") docs[`sums/${it.key}`] = { ...(docs[`sums/${it.key}`] as object | null), ...it.data };
        if (it.op === "delete") docs[`sums/${it.key}`] = null;
      }
      return docs;
    };
    const out = compared({ intents: a }, { intents: b });
    if (canonicalJson(left(a)) !== canonicalJson(left(b))) assert.equal(out.state, "differs");
    // A set by what it holds, in any order. The moment of the run counts as any other value: a write that only stamps a doc is one.
    const sets = (l: Intent[]) => { const s: Record<string, unknown> = { ...held.sets }; for (const it of l) if (it.op === "replaceSet") s[`lines/${it.parentKey}`] = it.docs; return canonicalJson(Object.entries(s).map(([k, d]) => [k, (d as unknown[]).map((x) => canonicalJson(x)).sort()])); };
    if (sets(a) !== sets(b)) assert.equal(out.state, "differs");
    if (![...a, ...b].some((it) => it.op === "notify")) {
      const logs = (l: Intent[]) => canonicalJson(l.flatMap((it) => (it.op === "put" && it.collection === "logs" ? [it.data.n] : [])).sort());
      assert.equal(out.state === "same", canonicalJson(left(a)) === canonicalJson(left(b)) && logs(a) === logs(b) && sets(a) === sets(b), "nor is anything said to differ that doesn't");
    }
    assert.ok(out.state === "same" || out.changes.length > 0, "a difference always shows something");
    for (const c of touchedBy(trialModule, { intents: a }).docs) assert.ok(c.collection === "sums", "only docs a result names are looked up");
    // Nor is a write either version asks something else for, though both would leave the same.
    if (a.length) { const i = tc.draw(gs.integers({ minValue: 0, maxValue: a.length - 1 })); assert.equal(compared({ intents: a }, { intents: a.map((it, k) => (k === i ? { ...it, require: { field: "n", eq: 1 } } : it) as Intent) }).state, "differs"); }
    // Neither version running is never "no difference"; one of the two is a difference.
    assert.equal(compared({ failed: "x" }, { failed: "y" }).state, "failed");
    assert.equal(compared({ intents: a }, { failed: "y" }).state, "differs");
  }, settings);
});

test("a call is tried only where both versions read the same, whatever else of the module changed", () => {
  const withCalls = readdirSync("modules/examples").flatMap((s) => { try { const m = JSON.parse(readFileSync(`modules/examples/${s}/module.json`, "utf8")) as ModuleManifest; return m.server ? [m] : []; } catch { return []; } });
  hegel.test((tc) => {
    const from = tc.draw(gs.sampledFrom(withCalls)), to = structuredClone(from) as any;
    const tried = trialPlan(from, from, false).calls;
    if (!tried.length) return;
    const name = tc.draw(gs.sampledFrom(tried)).name, call = to.calls[name], read = Object.keys(call.reads).find((k) => "view" in call.reads[k]);
    const collection = read && to.views[call.reads[read].view].collection;
    const change = tc.draw(gs.sampledFrom(["roles", "read", "view", "access", "rewritten"]));
    if (change !== "roles" && change !== "read" && !collection) return;
    if (change === "roles") call.roles = [...call.roles, "someone"];
    if (change === "read") call.reads.extra = { canon: "users.all" };
    if (change === "view") to.views[call.reads[read!].view].where = { field: "x", in: [1] };
    if (change === "access") to.collections[collection].access = { rep: "none" };
    const plan = trialPlan(from, to, change === "rewritten");
    assert.ok(!plan.calls.some((c) => c.name === name), change);
    assert.ok(plan.skipped.some((x) => x.label === call.label));
  }, settings);
});
