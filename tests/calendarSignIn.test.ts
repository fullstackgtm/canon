/** A calendar signed in to with Google or Microsoft (docs/calendar-meetings.md, "Signing in"): its meetings are the ones a private link gives, the mailbox never depends on it, and no change of calendar shows a meeting twice or cancels one. */
import assert from "node:assert/strict";
import test from "node:test";
import { busyIn } from "../convex/lib/calendar/free.ts";
import { readCalendar } from "../convex/lib/calendar/ics.ts";
import { calendarOf, googleEvent, graphEvent, seriesUid } from "../convex/lib/calendar/providers.ts";
import { whyNotLinked } from "../convex/lib/email/signIn.ts";
import { loadConvex, memoryDb } from "./convexHandlers.ts";
import { googleStandIn } from "./googleStandIn.ts";
import { microsoftStandIn } from "./microsoftStandIn.ts";

const plain = (value: unknown) => JSON.parse(JSON.stringify(value));
const HOUR = 3_600_000, DAY = 24 * HOUR;
/** Tomorrow at a full hour. */
const T = Math.ceil(Date.now() / DAY) * DAY + 15 * HOUR;
const ME = "riley@acme.example", BUYER = "grace@atlas.example";
/** Nobody Canon knows, at a company it does. */
const STRANGER = "lin@northwind.example";
const FILES = ["calendarEvents.ts", "calendarFeeds.ts", "calendarFeedActions.ts", "callSuggestions.ts", "emailAccounts.ts", "ownMailbox.ts", "ownMailboxActions.ts", "mailboxSignIn.ts", "mailboxSignInActions.ts"] as const;
const STAND_INS = { google: googleStandIn, microsoft: microsoftStandIn };
type Provider = keyof typeof STAND_INS;
const PROVIDERS = ["google", "microsoft"] as const;

/** An Outlook UID for one event, or for the occurrence of its series on `day`; `foreign`: the UID another calendar gave it. */
const outlookUid = (n: number, day?: number, foreign?: string) => {
  const d = day === undefined ? null : new Date(day), hex = (value: number, width: number) => value.toString(16).padStart(width, "0");
  const data = foreign ? `${Buffer.from("vCal-Uid\x01\0\0\0", "latin1").toString("hex")}${Buffer.from(`${foreign}\0`).toString("hex")}` : hex(n, 32);
  return `040000008200E00074C5B7101A82E008${d ? hex(d.getUTCFullYear(), 4) + hex(d.getUTCMonth() + 1, 2) + hex(d.getUTCDate(), 2) : "00000000"}${hex(n, 16)}${"0".repeat(16)}${hex(data.length / 2, 8)}${data}`.toUpperCase();
};

type Given = { n: number; at: number; title?: string; guests?: string[]; mine?: "accepted" | "declined"; private?: boolean; free?: boolean; /** The first time of an occurrence. */ of?: number; allDay?: boolean };
/** One event as each provider gives it. */
const events: Record<Provider, (e: Given) => any> = {
  google: ({ n, at, title = `Event ${n}`, guests = [BUYER], mine = "accepted", of, ...e }) => ({
    id: `g${n}`, iCalUID: `g${n}@google.com`, status: "confirmed", summary: title, ...(of ? { recurringEventId: `g${n}`, originalStartTime: { dateTime: new Date(of).toISOString() } } : {}),
    ...(e.allDay ? { start: { date: new Date(at).toISOString().slice(0, 10) }, end: { date: new Date(at + DAY).toISOString().slice(0, 10) } } : { start: { dateTime: new Date(at).toISOString() }, end: { dateTime: new Date(at + HOUR).toISOString() } }),
    ...(e.private ? { visibility: "private" } : {}), ...(e.free ? { transparency: "transparent" } : {}), organizer: { email: ME, self: true }, creator: { email: ME, self: true },
    // Invited at another of their addresses, which only "self" tells.
    ...(guests.length ? { attendees: [{ email: "riley.chen@acme-group.example", self: true, responseStatus: mine }, ...guests.map((email) => ({ email, displayName: "Grace Hopper", responseStatus: "needsAction" })), { email: "c_1@resource.calendar.google.com", resource: true, responseStatus: "accepted" }] } : {}),
  }),
  microsoft: ({ n, at, title = `Event ${n}`, guests = [BUYER], mine = "accepted", of, ...e }) => {
    const time = (t: number) => ({ dateTime: `${new Date(t).toISOString().slice(0, 19)}.0000000`, timeZone: "UTC" });
    return {
      iCalUId: outlookUid(n, of), type: of ? (of === at ? "occurrence" : "exception") : "singleInstance", seriesMasterId: of ? `m${n}` : null, subject: title, start: time(at), end: time(at + (e.allDay ? DAY : HOUR)), isAllDay: e.allDay ?? false,
      ...(of ? { originalStart: new Date(of).toISOString() } : {}), isCancelled: false, showAs: e.free ? "free" : "busy", sensitivity: e.private ? "private" : "normal", responseStatus: { response: mine },
      organizer: { emailAddress: { name: "Riley", address: ME } }, location: { displayName: "" },
      attendees: [...guests.map((address) => ({ type: "required", status: { response: "none" }, emailAddress: { name: "Grace Hopper", address } })), { type: "resource", status: { response: "accepted" }, emailAddress: { address: "room@acme.example" } }],
    };
  },
};

/** An install whose member Riley may set the app up and knows Grace, talking to a stand-in for Google or Microsoft. `link`: what a private link gives. */
function install<P extends Provider>(provider: P) {
  const there = STAND_INS[provider]() as ReturnType<(typeof STAND_INS)[P]>;
  Object.assign(process.env, { APP_ENVIRONMENT: "selfhost", TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"), SITE_URL: "https://crm.acme.example" });
  const meetings: Record<string, Record<string, unknown>> = {};
  const link = { text: "" };
  const modules = loadConvex(FILES, {
    "lib.ts": (real) => ({ ...real, requireUser: async (ctx: any) => ctx.user, getCurrentUser: async (ctx: any) => ctx.user, requireCap: async (ctx: any) => ctx.user }),
    "objects.ts": (real) => ({
      ...real,
      saveAsCaller: async (_c: unknown, _u: unknown, _o: string, cmd: { op: string; streamId?: string; values: Record<string, unknown> }) => {
        const streamId = cmd.op === "create" ? `meeting-${Object.keys(meetings).length + 1}` : cmd.streamId!;
        meetings[streamId] = { ...meetings[streamId], ...cmd.values };
        return { status: "applied", streamId };
      },
      view: async (_c: unknown, _o: unknown, id: string) => ({ values: meetings[id] ?? {} }),
    }),
    "activityTargets.ts": (real) => ({ ...real, attachTargets: async () => {} }),
    "permissions.ts": (real) => ({ ...real, accessFor: async () => ({ userId: "users:riley", role: "admin" }) }),
    "records.ts": (real) => ({
      ...real, requireCaller: async () => ({ orgId: "organizations:o", userId: "users:riley" }),
      principalClient: () => ({ listRegister: async (_o: string, object: string) => ({ rows: object === "contact" ? [{ id: "contact-grace", values: { email: BUYER } }] : object === "account" ? [{ id: "account-northwind", values: { domain: "northwind.example" } }] : [] }), listObjects: async () => ({ rows: [] }) }),
    }),
    // The parser needs a real module; the rest is Canon's own code.
    "lib/calendar/ics.ts": () => ({ readCalendar }),
    "lib/calendar/bounded.ts": () => ({ bounded: (work: () => unknown) => work() }),
    "../engine/src/publicHttp.ts": () => ({ publicHttpGet: async () => ({ status: 200, body: new TextEncoder().encode(link.text) }) }),
  }, { fetch: (url: string, init: RequestInit) => there.answer(url, init), Buffer, URLSearchParams, setTimeout: (run: () => void) => setTimeout(run, 0) });
  const riley = { _id: "users:riley", orgId: "organizations:o", name: "Riley", email: ME, role: "admin", isActive: true };
  const db = memoryDb({ users: [riley] });
  const ctx: any = { db, user: riley, auth: { getUserIdentity: async () => null }, scheduler: { runAfter: async () => undefined }, storage: { get: async () => null } };
  const run = async (ref: unknown, args: any): Promise<any> => {
    const [, file, name] = String(ref).split(".");
    if (file === "dealPlays") return { access: {} };
    if (file === "conversations") return { memberEmails: [ME], ourTeam: [] };
    const { args: taken = {}, handler } = modules[`${file}.ts` as keyof typeof modules][name] as { args?: object; handler: (ctx: any, args: any) => Promise<any> };
    // Convex refuses an argument the function doesn't name.
    for (const key of Object.keys(args ?? {})) assert.ok(key in taken, `${file}.${name} takes no "${key}"`);
    return handler(ctx, args);
  };
  Object.assign(ctx, { runQuery: run, runMutation: run, runAction: run });
  const call = (name: string, args: unknown = {}): any => run(`internal.${name}`, args);
  const signIn = async (calendar: boolean) => {
    const url = new URL((await call("mailboxSignInActions.startLink", { provider, ...(calendar ? { calendar } : {}) })).url);
    return call("mailboxSignInActions.finishLink", { provider, state: url.searchParams.get("state")!, code: there.accept(url) });
  };
  return {
    there, db, call, meetings, link, signIn,
    setUp: () => call("mailboxSignInActions.saveApp", { provider, clientId: there.clientId, clientSecret: there.secret, ...("tenantId" in there ? { directory: { tenantId: there.tenantId, personal: false } } : {}) }),
    event: events[provider], feed: (): any => db.rows("calendarFeeds")[0], check: () => call("calendarFeedActions.check"),
    said: () => Object.values(meetings).map((m) => [m.title, m.startAt, m.outcome]),
  };
}

for (const provider of PROVIDERS) {
  test(`a calendar signed in to with ${provider} brings its buyer meetings in, follows them, and stands apart from the mailbox`, async () => {
    const { there, db, call, setUp, signIn, event, feed, check, said, meetings } = install(provider);
    await setUp();
    there.page = 3;
    there.events = [
      event({ n: 1, at: T, title: "Pilot" }), event({ n: 2, at: T + 2 * HOUR, mine: "declined" }), event({ n: 3, at: T + 3 * HOUR, title: "Therapist", private: true }), event({ n: 4, at: T, guests: [] }),
      event({ n: 5, at: T + 4 * HOUR, title: "Intro", guests: ["alan@orbit.example"] }), ...[7, 14, 21, 60].map((d) => event({ n: 6, at: T + d * DAY, of: T + d * DAY, title: "Weekly" })),
    ];
    assert.deepEqual({ ...await signIn(true) }, { page: "/dashboard/integrations/calendar", why: null, calendar: true });
    const report = await check();
    assert.deepEqual(said(), [["Pilot", T, "scheduled"], ...[7, 14, 21].map((d) => ["Weekly", T + d * DAY, "scheduled"])]);
    // Nobody is asked who a meeting is with, and a private one is only counted.
    assert.deepEqual(plain([report.counts.unnamed, report.counts.unreadable, report.left.find((l: any) => l.reason === "private")]), [0, 0, { reason: "private", count: 1, items: [] }]);
    assert.ok(!JSON.stringify([report, db.rows("calendarEventLinks"), feed()]).includes("Therapist"));
    assert.deepEqual(db.rows("callSuggestions").filter((s: any) => s.kind === "contact").map((s: any) => s.key), ["alan@orbit.example"]);

    // Moved, called off, and one week of a series moved.
    there.events = there.events.filter((e) => e !== there.events[0] && e.start !== there.events[6].start).concat(event({ n: 6, at: T + 15 * DAY, of: T + 14 * DAY, title: "Weekly" }));
    await check();
    assert.deepEqual(Object.values(meetings).map((m) => [m.startAt, m.outcome]), [[T, "canceled"], [T + 7 * DAY, "scheduled"], [T + 15 * DAY, "scheduled"], [T + 21 * DAY, "scheduled"]]);
    assert.equal(db.rows("mailboxCredentials").length + there.mails.length, 0);

    // The mailbox is linked by itself, and each goes without the other.
    assert.equal((await signIn(false)).why, null);
    const kept = JSON.stringify([feed(), db.rows("mailboxCredentials")]);
    for (const secret of [...there.access, ...there.refresh]) assert.ok(!kept.includes(secret));
    const seen = JSON.stringify(await call("calendarFeeds.mine"));
    assert.ok(![feed().refresh, feed().access.token].some((sealed) => seen.includes(sealed)));
    await call("calendarFeeds.disconnect");
    assert.deepEqual([db.rows("calendarFeeds").length, db.rows("mailboxCredentials").length, Object.keys(meetings).length], [0, 1, 4]);
    assert.equal((await signIn(true)).why, null);
    await call("emailAccounts.disconnect", { accountId: db.rows("emailAccounts")[0]!._id });
    await check();
    assert.deepEqual([db.rows("calendarFeeds").length, db.rows("mailboxCredentials").length, Object.keys(meetings).length], [1, 0, 4]);
  });

  test(`a calendar ${provider} refuses leaves the mailbox working, says who can fix it, and comes back by itself`, async () => {
    const { there, db, call, setUp, signIn, event, feed, check } = install(provider);
    await setUp();
    await signIn(false);
    there.events = [event({ n: 1, at: T })];
    there.calendarStopped = provider === "google" ? { status: 403, reason: "accessNotConfigured" } : { status: 403, reason: "ErrorAccessDenied" };
    const { why } = await signIn(true);
    assert.deepEqual([why, db.rows("calendarFeeds").length], [provider === "google" ? "api_off" : "blocked", 0]);
    assert.match(whyNotLinked(`${provider}.${why}`, "calendar"), provider === "google" ? /turns on the Google Calendar API/ : /add Calendars\.ReadBasic/);
    assert.match(whyNotLinked(`${provider}.declined`, "calendar"), /isn't (connected|affected)/);
    const mail = () => call("ownMailboxActions.fresh", { accountId: db.rows("emailAccounts")[0]!.unipileAccountId });
    assert.equal((await mail()).ok, true);

    there.calendarStopped = null;
    await signIn(true);
    const id = feed()._id, expire = () => { there.access.clear(); return db.patch(id, { access: { ...feed().access, until: 0 } }); };
    // Each renews with its own permissions.
    await expire();
    await check();
    assert.equal((await mail()).ok, true);
    // The app's secret stopped working. Whoever keeps the app enters another, and nobody signs in again.
    const secret = there.secret;
    Object.assign(there, { secret: "replaced" });
    await expire();
    for (let i = 0; i < 2; i++) await call("calendarFeedActions.read", { calendarId: id });
    const mine = (await call("calendarFeeds.mine")).calendar;
    assert.deepEqual([mine.problem, mine.fix], ["app", "app"]);
    assert.match(mine.reason, /enters a new secret/);
    assert.ok(feed().nextReadAt > Date.now() + 60_000);
    Object.assign(there, { secret });
    await setUp();
    assert.ok(feed().nextReadAt <= Date.now());
    await call("calendarFeedActions.read", { calendarId: id });
    assert.equal((await call("calendarFeeds.mine")).calendar.problem, null);
    // Its owner took it back.
    there.refresh.clear();
    await expire();
    await assert.rejects(check(), /Sign in again/);
    // Signed in to again, it is the same calendar: what was called off meanwhile is canceled.
    there.events = [event({ n: 2, at: T })];
    assert.equal((await signIn(true)).why, null);
    assert.equal(feed()._id, id);
  });

  test(`going from a private link to a sign-in with ${provider} and back shows no meeting twice and cancels none`, async () => {
    const { there, call, setUp, signIn, event, link, check, said, meetings, db } = install(provider);
    await setUp();
    const uid = (n: number) => (provider === "google" ? `g${n}@google.com` : outlookUid(n));
    const stamp = (at: number) => new Date(at).toISOString().replace(/[-:]|\.\d+/g, "");
    // Outlook's link names no guests, so Riley said once who each is with, and that one is no buyer meeting.
    const guest = (n: number) => (n === 4 ? STRANGER : BUYER);
    const vevent = (n: number, at: number, ...lines: string[]) => ["BEGIN:VEVENT", `UID:${uid(n)}`, `DTSTART:${stamp(at)}`, `DTEND:${stamp(at + HOUR)}`, `SUMMARY:Event ${n}`, ...(provider === "google" ? [`ATTENDEE;PARTSTAT=ACCEPTED:mailto:${guest(n)}`] : []), ...lines, "END:VEVENT"];
    link.text = ["BEGIN:VCALENDAR", ...vevent(1, T), ...vevent(2, T + HOUR, "RRULE:FREQ=WEEKLY;COUNT=3"), ...vevent(3, T + 5 * HOUR), ...vevent(4, T + 9 * HOUR), ...vevent(8, T + 6 * HOUR), "END:VCALENDAR"].join("\r\n");
    const url = provider === "google" ? "https://calendar.google.com/calendar/ical/riley%40acme.example/private-1/basic.ics" : "https://outlook.office365.com/owa/calendar/1/2/calendar.ics";
    await call("calendarFeedActions.connect", { link: url });
    for (const n of [1, 2, 3, 4]) if (provider === "microsoft") await db.insert("calendarNames", { userId: "users:riley", orgId: "organizations:o", icalUid: uid(n), person: { email: guest(n), name: "Grace" }, at: 0 });
    if (provider === "microsoft") await db.insert("calendarNames", { userId: "users:riley", orgId: "organizations:o", icalUid: uid(8), at: 0 });
    await check();
    const before = said();
    assert.equal(before.length, provider === "microsoft" ? 6 : 7);

    // The sign-in gives the first and the fourth another UID, has another meeting with Grace in place of the third, and the second's last week was moved since.
    const week = (i: number) => T + HOUR + i * 7 * DAY;
    there.events = [event({ n: 9, at: T, title: "Event 1" }), event({ n: 10, at: T + 9 * HOUR, title: "Event 4", guests: [STRANGER] }), event({ n: 11, at: T + 5 * HOUR, title: "Another call" }), event({ n: 2, at: week(0), of: week(0) }), event({ n: 2, at: week(1), of: week(1) }), event({ n: 2, at: week(2) + HOUR, of: week(2) }), event({ n: 8, at: T + 6 * HOUR })];
    assert.equal((await signIn(true)).why, null);
    await check();
    assert.deepEqual(said(), [...before.map(([title, at, outcome]) => [title, at === week(2) ? week(2) + HOUR : at, outcome]), ["Another call", T + 5 * HOUR, "scheduled"]]);
    const after = said();
    await call("calendarFeedActions.connect", { link: url });
    assert.deepEqual([Object.keys(meetings).length, said().every(([, , outcome]) => outcome === "scheduled")], [after.length, true]);
    assert.equal(db.rows("calendarFeeds").length, 1);
  });
}

test("Microsoft's name for an occurrence gives its series the UID its private link shows, and one it doesn't tell asks the series", () => {
  assert.deepEqual([seriesUid(outlookUid(7, T)), seriesUid(outlookUid(7))], [{ uid: outlookUid(7), dated: true }, { uid: outlookUid(7), dated: false }]);
  assert.deepEqual(seriesUid(outlookUid(7, T, "abc@google.com")), { uid: "abc@google.com", dated: true });
  assert.equal(seriesUid("abc@google.com"), null);
  const odd = { ...events.microsoft({ n: 1, at: T, of: T }), iCalUId: "odd-1" };
  assert.deepEqual([graphEvent(odd, ME), (graphEvent(odd, ME, "abc@google.com") as any).icalUid], [{ unreadable: null }, "abc@google.com"]);
});

test("a calendar signed in to keeps a person as busy as it says, and says so when it can't tell", () => {
  const days = { from: T - DAY, to: T + 14 * DAY, far: T + 14 * DAY };
  for (const provider of PROVIDERS) {
    const map = (e: Given) => (provider === "google" ? googleEvent : graphEvent)(events[provider](e), ME);
    const day = Math.floor(T / DAY) * DAY;
    const read = (more: any[] = [], complete = true) => calendarOf([map({ n: 1, at: T, private: true }), map({ n: 2, at: T + 2 * HOUR, mine: "declined" }), map({ n: 3, at: T + 4 * HOUR, free: true }), map({ n: 4, at: T + 6 * HOUR, guests: [] }), map({ n: 5, at: day + 2 * DAY, allDay: true, guests: [] }), ...more], days, { complete, any: true });
    assert.deepEqual(busyIn(read(), ME, "UTC"), [{ from: T, to: T + HOUR }, { from: T + 6 * HOUR, to: T + 7 * HOUR }, { from: day + 2 * DAY, to: day + 3 * DAY }]);
    assert.deepEqual([busyIn(read([], false), ME, "UTC"), busyIn(read([{ unreadable: "x" }]), ME, "UTC")], [null, null]);
  }
});
