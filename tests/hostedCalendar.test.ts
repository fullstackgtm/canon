/** A calendar brought in on the hosted app through Unipile (docs/calendar-meetings.md, "On the hosted app"): the mailbox never depends on it, no change of calendar shows a meeting twice or cancels one, and what Unipile leaves unsaid offers no time. */
import assert from "node:assert/strict";
import test from "node:test";
import { hostedEvent, hostedTime } from "../convex/lib/calendar/hosted.ts";
import { busyIn } from "../convex/lib/calendar/free.ts";
import { whyNotLinked } from "../convex/lib/email/signIn.ts";
import { UnipileTwin } from "../packages/twins/src/services/unipile.ts";
import { calendarMember } from "./calendarMember.ts";

const HOUR = 3_600_000, DAY = 24 * HOUR;
const T = Math.ceil(Date.now() / DAY) * DAY + 15 * HOUR;
const ME = "riley@acme.example", BUYER = "grace@atlas.example";
const PROVIDERS = ["google", "microsoft"] as const;
type Provider = (typeof PROVIDERS)[number];
const TYPE = { google: "GOOGLE_OAUTH", microsoft: "OUTLOOK" } as const;

const outlookUid = (n: number, day?: number) => {
  const hex = (value: number, width: number) => value.toString(16).padStart(width, "0"), d = day === undefined ? null : new Date(day);
  return `040000008200E00074C5B7101A82E008${d ? hex(d.getUTCFullYear(), 4) + hex(d.getUTCMonth() + 1, 2) + hex(d.getUTCDate(), 2) : "00000000"}${hex(n, 16)}${"0".repeat(16)}${hex(16, 8)}${hex(n, 32)}`.toUpperCase();
};
const stamp = (at: number) => new Date(at).toISOString().replace(/[-:]|\.\d+/g, "");
const uidOf = (provider: Provider, n: number) => (provider === "google" ? `g${n}@google.com` : outlookUid(n));
type Given = { n: number; at: number; of?: number; title?: string; guests?: string[]; mine?: string; private?: boolean; free?: boolean };
/** One event as Unipile documents it (developer.unipile.com/reference/calendarscontroller_listcalendareventsbycalendar). */
const event = (provider: Provider, { n, at, of, title = `Event ${n}`, guests = [BUYER], mine = "yes", ...e }: Given): any => ({
  object: "CalendarEvent", id: of ? `g${n}_${stamp(of)}` : `g${n}`, ical_uid: provider === "microsoft" ? outlookUid(n, of) : `g${n}@google.com`, ...(of ? { master_event_id: `g${n}` } : {}),
  title, body: "The secret plan", is_cancelled: false, is_all_day: false, start: { date_time: new Date(at).toISOString(), time_zone: "UTC" }, end: { date_time: new Date(at + HOUR).toISOString(), time_zone: "UTC" },
  organizer: { email: ME }, visibility: e.private ? "private" : "public", transparency: e.free ? "transparent" : "opaque", event_type: "default",
  attendees: guests.length ? [{ email: ME, is_organizer: false, response_status: mine }, ...guests.map((email) => ({ email, display_name: "Grace Hopper", response_status: "noreply" })), { email: "room@acme.example", is_resource: true, response_status: "yes" }] : [],
});

/** The hosted app, with Unipile's stand-in on the other side. */
function hosted(provider: Provider) {
  for (const key of ["APP_ENVIRONMENT"]) delete process.env[key];
  Object.assign(process.env, { UNIPILE_API_KEY: "k", UNIPILE_DSN: "twin.unipile.com:443", UNIPILE_CALENDAR: "on", CONVEX_SITE_URL: "https://site.canon.example", TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"), SITE_URL: "https://app.canon.example" });
  const twin = new UnipileTwin({ now: () => Date.now(), nowIso: () => new Date().toISOString(), nowUnix: () => Math.floor(Date.now() / 1000) });
  const down = { on: false }, asked: string[] = [];
  const answer = async (url: string, init: RequestInit = {}) => {
    if (down.on) return new Response("", { status: 503 });
    const at = new URL(url), out = { status: 0, text: "" };
    asked.push(`${init.method ?? "GET"} ${at.pathname}`);
    twin.handle({ method: init.method ?? "GET", path: at.pathname, url: at, raw: String(init.body ?? ""), contentType: "application/json", headers: { "x-api-key": "k" }, res: { writeHead: (status: number) => { out.status = status; }, end: (text: string) => { out.text = text; } } } as any);
    return new Response(out.text, { status: out.status, headers: { "content-type": "application/json" } });
  };
  /** Retries of a sign-in's end wait here. */
  const waiting: any[] = [];
  const member = calendarMember(["emailAccounts.ts", "emailActions.ts", "hostedCalendar.ts", "linkedinActions.ts", "mailboxSignIn.ts"], { email: ME, buyer: BUYER }, answer, async (ref, args) => {
    if (ref.endsWith("hostedCalendar.finish")) waiting.push(args);
    if (ref.endsWith("deleteRemote")) await member.call("linkedinActions.deleteRemote", args);
  });
  const { call, modules, ctx, db, meetings } = member;
  /** Unipile's callback, and all that follows from it. */
  const arrive = async (args: { accountId: string; name: string }) => {
    const ok = await modules["hostedCalendar.ts"].finishCalendarSignIn(ctx, args);
    while (waiting.length) await call("hostedCalendar.finish", waiting.shift());
    return ok;
  };
  const start = async (at = provider) => { await call("hostedCalendar.start", { provider: at }); return twin.hostedLinks.at(-1)!; };
  /** The person's own part, at Google or Microsoft. */
  const accept = async (link: (typeof twin.hostedLinks)[number], events: any[], opts: Partial<Parameters<typeof twin.completeHostedLink>[0]> & { without?: boolean } = {}) => {
    const { without, ...more } = opts, real = globalThis.fetch;
    let sent: any;
    if (without) link.scopes = "email";
    globalThis.fetch = (async (_url: string, init: RequestInit) => { sent = JSON.parse(String(init.body)); return new Response("{}"); }) as typeof fetch;
    try { await twin.completeHostedLink({ linkId: link.id, email: ME, provider: TYPE[link.providers[0] === "OUTLOOK" ? "microsoft" : "google"], calendars: [{ id: "main", is_primary: true, events }, { id: "team", is_owned_by_user: false, events: [] }], ...more }); } finally { globalThis.fetch = real; }
    return { accountId: sent.account_id, name: sent.name };
  };
  const signIn = async (events: any[], opts?: Parameters<typeof accept>[2]) => arrive(await accept(await start(), events, opts));
  return {
    ...member, twin, down, asked, arrive, start, accept, signIn, feed: (): any => db.rows("calendarFeeds")[0], check: () => call("calendarFeedActions.check"),
    news: async () => (await call("hostedCalendar.setup")).problem, said: () => Object.values(meetings).map((m) => [m.title, m.startAt, m.outcome]),
    events: () => twin.calendars.get((db.rows("calendarFeeds")[0] as any).hosted.account)![0]!.events,
    linkMailbox: async () => {
      await call("emailActions.startConnect", { provider });
      const link = twin.hostedLinks.at(-1)!;
      return modules["emailActions.ts"].finishEmailConnect(ctx, await accept(link, []));
    },
  };
}

for (const provider of PROVIDERS) {
  const at = (e: Given) => event(provider, e);

  test(`signing in with ${provider} brings buyer meetings in and follows them, and the mailbox and the calendar each go without the other`, async () => {
    const { call, db, twin, linkMailbox, signIn, check, said, events, feed, meetings } = hosted(provider);
    await linkMailbox();
    const mailbox: any = db.rows("emailAccounts")[0];
    assert.equal(twin.hostedLinks[0]!.scopes, undefined, "a mailbox's login asks for what it always did");
    twin.calendarPages = { max: 3, by: provider === "google" ? "cursor" : "offset" };
    assert.equal(await signIn([
      at({ n: 1, at: T, title: "Pilot" }), at({ n: 2, at: T + 2 * HOUR, mine: "no" }), at({ n: 3, at: T + 3 * HOUR, title: "Therapist", private: true }), at({ n: 4, at: T, guests: [] }),
      at({ n: 5, at: T + 4 * HOUR, title: "Intro", guests: ["alan@orbit.example"] }), ...[7, 14, 21, 60].map((d) => at({ n: 6, at: T + d * DAY, of: T + d * DAY, title: "Weekly" })),
    ]), true);
    const report = await check();
    assert.deepEqual(said(), [["Pilot", T, "scheduled"], ...[7, 14, 21].map((d) => ["Weekly", T + d * DAY, "scheduled"])]);
    assert.ok(!JSON.stringify([report, db.rows("calendarEventLinks"), db.rows("callSuggestions"), feed()]).match(/Therapist|secret plan/));
    assert.deepEqual(db.rows("callSuggestions").filter((s: any) => s.kind === "contact").map((s: any) => s.key), ["alan@orbit.example"]);
    assert.notEqual(feed().hosted.account, mailbox.unipileAccountId);
    assert.ok(!JSON.stringify(await call("calendarFeeds.mine")).includes(feed().hosted.account));

    // Called off, and one week of a series moved.
    const now = events();
    Object.assign(now.find((e) => e.title === "Pilot")!, { is_cancelled: true });
    Object.assign(now.find((e) => e.id.startsWith("g6_") && e.id.includes(stamp(T + 14 * DAY)))!, { start: at({ n: 6, at: T + 15 * DAY }).start, end: at({ n: 6, at: T + 15 * DAY }).end });
    await check();
    assert.deepEqual(Object.values(meetings).map((m) => [m.startAt, m.outcome]), [[T, "canceled"], [T + 7 * DAY, "scheduled"], [T + 15 * DAY, "scheduled"], [T + 21 * DAY, "scheduled"]]);

    // Another default calendar at Google or Microsoft is not this one emptied.
    Object.assign(twin.calendars.get(feed().hosted.account)![0]!, { is_primary: false });
    twin.calendars.get(feed().hosted.account)!.push({ id: "new", is_primary: true, events: [] });
    await check();
    assert.equal(said().filter(([, , outcome]) => outcome === "canceled").length, 1);

    const account = feed().hosted.account;
    await call("calendarFeeds.disconnect");
    assert.deepEqual([[...twin.accounts.keys()], db.rows("emailAccounts")[0]!.status, Object.keys(meetings).length], [[mailbox.unipileAccountId], "ok", 4]);
    assert.ok(!twin.accounts.has(account));
    await signIn([at({ n: 6, at: T + 7 * DAY, of: T + 7 * DAY })]);
    await call("emailAccounts.disconnect", { accountId: mailbox._id });
    await check();
    assert.deepEqual([[...twin.accounts.keys()], Object.keys(meetings).length], [[feed().hosted.account], 4]);
  });

  test(`whoever declines the calendar at ${provider}, or whose administrator does, keeps their mailbox and hears who can fix it`, async () => {
    const { call, db, twin, linkMailbox, signIn, news, feed, check, said, down, start, accept, arrive } = hosted(provider);
    await linkMailbox();
    const only = [...twin.accounts.keys()];
    for (const opts of [{ without: true }, { status: "CREDENTIALS" }, { status: "PERMISSIONS" }]) {
      await signIn([at({ n: 1, at: T })], opts);
      assert.match(await news(), provider === "google" ? /tick the box.*Google Workspace administrator.*mailbox isn't affected/ : /Microsoft 365 administrator.*mailbox isn't affected/);
      assert.deepEqual([db.rows("calendarFeeds").length, [...twin.accounts.keys()], db.rows("emailAccounts")[0]!.status], [0, only, "ok"], "no way in is kept that nothing uses");
    }
    assert.match(whyNotLinked(`${provider}.hosted`, "calendar"), /administrator.*mailbox isn't affected/);
    // Unipile not answering is tried again, then said.
    const late = await accept(await start(), [at({ n: 1, at: T })]);
    down.on = true;
    await arrive(late);
    assert.match(await news(), /didn't answer/);
    down.on = false;

    await signIn([at({ n: 1, at: T })]);
    assert.deepEqual([await news(), feed().provider], [null, provider]);
    // Its owner took it back later.
    twin.accounts.get(feed().hosted.account)!.status = "CREDENTIALS";
    await assert.rejects(check(), /Sign in again/);
    for (let i = 0; i < 2; i++) await call("calendarFeedActions.read", { calendarId: feed()._id });
    const { calendar } = await call("calendarFeeds.mine");
    assert.deepEqual([calendar.signedIn, calendar.fix], [true, null]);
    assert.match(calendar.reason, /Sign in again/);
    const id = feed()._id, account = feed().hosted.account;
    await signIn([at({ n: 1, at: T })]);
    assert.deepEqual([feed()._id, twin.accounts.has(account), (await call("calendarFeeds.mine")).calendar.problem], [id, false, null]);
    // Signing in again after another calendar became the main one reads that, and cancels nothing the first one showed.
    await check();
    const shown = said(), accounts = twin.accounts.size;
    await signIn([], { calendars: [{ id: "new", is_primary: true, events: [at({ n: 9, at: T + DAY, title: "Other" })] }] });
    await check();
    await check();
    assert.deepEqual([said(), twin.accounts.size], [[...shown, ["Other", T + DAY, "scheduled"]], accounts]);
  });

  test(`going from a private link to ${provider} on the hosted app and back shows no meeting twice and cancels none`, async () => {
    const { call, link, check, said, signIn, meetings, db, twin, feed } = hosted(provider);
    const vevent = (n: number, start: number, ...lines: string[]) => ["BEGIN:VEVENT", `UID:${uidOf(provider, n)}`, `DTSTART:${stamp(start)}`, `DTEND:${stamp(start + HOUR)}`, `SUMMARY:Event ${n}`, `ATTENDEE;PARTSTAT=ACCEPTED:mailto:${BUYER}`, ...lines, "END:VEVENT"];
    link.text = ["BEGIN:VCALENDAR", ...vevent(1, T), ...vevent(2, T + HOUR, "RRULE:FREQ=WEEKLY;COUNT=3"), ...vevent(3, T + 5 * HOUR), "END:VCALENDAR"].join("\r\n");
    const url = provider === "google" ? "https://calendar.google.com/calendar/ical/riley%40acme.example/private-1/basic.ics" : "https://outlook.office365.com/owa/calendar/1/2/calendar.ics";
    await call("calendarFeedActions.connect", { link: url });
    await db.insert("calendarNames", { userId: "users:riley", orgId: "organizations:o", icalUid: "said", at: 0 });
    const before = said();
    assert.equal(before.length, 5);
    // The login doesn't show the third, and the second's last week was moved since.
    const week = (i: number) => T + HOUR + i * 7 * DAY;
    await signIn([at({ n: 1, at: T }), at({ n: 2, at: week(0), of: week(0) }), at({ n: 2, at: week(1), of: week(1) }), at({ n: 2, at: week(2) + HOUR, of: week(2) })]);
    assert.deepEqual([feed().link, db.rows("calendarNames").length], [undefined, 1]);
    await check();
    assert.deepEqual(said(), before.map(([title, start, outcome]) => [title, start === week(2) ? week(2) + HOUR : start, outcome]));
    await call("calendarFeedActions.connect", { link: url });
    assert.deepEqual([Object.keys(meetings).length, said().every(([, , outcome]) => outcome === "scheduled"), db.rows("calendarFeeds").length], [5, true, 1]);
    assert.deepEqual([feed().hosted, twin.accounts.size], [undefined, 0]);
  });
}

test("the end of a sign-in counts once, only for the one started last, and only for an account nothing else uses", async () => {
  const { call, ctx, db, twin, modules, start, accept, arrive, feed, linkMailbox, news } = hosted("google");
  await linkMailbox();
  const mailbox: any = db.rows("emailAccounts")[0], events = [event("google", { n: 1, at: T })];
  const first = await accept(await start(), events), second = await accept(await start(), events);
  assert.equal(await arrive({ ...first, name: `${first.name.slice(0, -1)}x` }), false);
  await arrive(first);
  assert.deepEqual([db.rows("calendarFeeds").length, twin.accounts.has(first.accountId)], [0, false], "one they started again after");
  await arrive(second);
  const kept = JSON.stringify(feed());
  await arrive(second);
  assert.deepEqual([JSON.stringify(feed()), twin.accounts.has(second.accountId)], [kept, true], "Unipile calling twice");
  // Disconnected while the last answer is on its way: it stays disconnected.
  const late = await accept(await start(), events);
  await call("calendarFeeds.disconnect");
  await arrive(late);
  assert.deepEqual([db.rows("calendarFeeds").length, twin.accounts.size], [0, 1]);
  // Unipile answering with the mailbox's own account: the calendar stays out, and the mailbox stays.
  const link = await start();
  await arrive({ accountId: mailbox.unipileAccountId, name: link.name });
  assert.match(await news(), /Canon's to fix/);
  // Unipile calling again for one that failed, even with another account, changes neither what they read nor what they have.
  const said = await news(), other = await accept(await start("microsoft"), []);
  await db.patch(db.rows("calendarSignIns")[0]!._id, { problem: "blocked" });
  const blocked = await news();
  await arrive(other);
  assert.deepEqual([await news(), db.rows("calendarFeeds").length, twin.accounts.has(other.accountId)], [blocked, 0, false]);
  assert.notEqual(blocked, said);
  // An account that was there before, which nothing uses: not this person's, and not Canon's to remove.
  const stray = await accept(await start(), events);
  twin.accounts.get(stray.accountId)!.createdAt = new Date(Date.now() - DAY).toISOString();
  await arrive(stray);
  assert.deepEqual([db.rows("calendarFeeds").length, twin.accounts.delete(stray.accountId)], [0, true]);
  assert.deepEqual([db.rows("calendarFeeds").length, twin.accounts.has(mailbox.unipileAccountId), db.rows("emailAccounts")[0]!.status], [0, true, "ok"]);
  // The other way round: a mailbox never takes a calendar's account, nor removes it.
  await arrive(await accept(await start(), events));
  const bind = { userId: "users:riley", orgId: "organizations:o", unipileAccountId: feed().hosted.account, address: ME, displayName: null, status: "OK" };
  assert.deepEqual({ ...await call("emailAccounts.connected", bind) }, { ok: false });
  // Nor when its callback names one, whose address it can't read.
  const calendars = feed().hosted.account;
  Object.assign(twin.accounts.get(calendars)!, { email: "Riley", name: "Riley" });
  await call("emailActions.startConnect", { provider: "google" });
  assert.equal(await modules["emailActions.ts"].finishEmailConnect(ctx, { accountId: calendars, name: twin.hostedLinks.at(-1)!.name }), false);
  assert.ok(twin.accounts.has(calendars));
  // Taken by a colleague while it was being read: only one of them gets it.
  const mine = feed(), store = { orgId: "organizations:o", userId: "users:sam", provider: "google", icalUids: [], replaces: null, hosted: mine.hosted };
  await db.insert("users", { _id: "users:sam", orgId: "organizations:o", name: "Sam", email: "sam@acme.example", role: "admin", isActive: true });
  await assert.rejects(call("calendarFeeds.store", store), /already uses/);
  await assert.rejects(call("calendarFeeds.store", { ...store, hosted: { ...mine.hosted, account: mailbox.unipileAccountId } }), /already uses/);
  // The same account again, now without an address: a calendar of its own, whose account stays.
  await call("calendarFeeds.store", { ...store, userId: "users:riley", replaces: (await call("hostedCalendar.begun", { signInId: (await call("hostedCalendar.begin", { orgId: "organizations:o", userId: "users:riley", provider: "google", startedAt: Date.now() })), account: calendars })).replaces });
  assert.deepEqual([feed()._id === mine._id, db.rows("calendarFeeds").length, twin.accounts.has(calendars)], [false, 1, true]);
  // Off again: nobody can start one, and what is connected is still read.
  process.env.UNIPILE_CALENDAR = "";
  assert.equal(await call("hostedCalendar.setup"), null);
  await assert.rejects(start(), /private link/);
  await call("calendarFeedActions.check");
});

test("a time Canon can't be sure of offers none, and a busy one is busy", async () => {
  const { signIn, twin, feed } = hosted("google");
  const time = (at: number, more = {}) => ({ ...event("google", { n: 1, at }), ...more });
  const { readHosted } = await import("../convex/lib/calendar/hosted.ts"), { createUnipileClient } = await import("../convex/lib/linkedin/unipile.ts");
  await signIn([time(T)]);
  const days = { from: T - DAY, to: T + 14 * DAY, far: T + 14 * DAY };
  const busy = async (events: any[], pages: typeof twin.calendarPages = { max: 250, by: "cursor" }) => {
    twin.setCalendars({ accountId: feed().hosted.account, calendars: [{ id: "main", is_primary: true, events }], pages });
    const fetchImpl = (async (url: string) => {
      const at = new URL(url), out = { status: 0, text: "" };
      twin.handle({ method: "GET", path: at.pathname, url: at, raw: "", contentType: "", headers: { "x-api-key": "k" }, res: { writeHead: (s: number) => { out.status = s; }, end: (t: string) => { out.text = t; } } } as any);
      return new Response(out.text, { status: out.status });
    }) as typeof fetch;
    const { read } = await readHosted(createUnipileClient({ apiKey: "k", dsn: "u.example:1", fetchImpl }), "google", feed().hosted, days, ME, ME);
    return busyIn(read, ME, "UTC");
  };
  const HOURS = [{ from: T, to: T + HOUR }];
  assert.deepEqual(await busy([time(T, { visibility: "private" }), { ...event("google", { n: 2, at: T + DAY, mine: "no" }) }, { ...event("google", { n: 3, at: T + DAY, free: true }) }]), HOURS);
  // One that began weeks ago and still runs, and one without a UID.
  assert.deepEqual(await busy([time(T, { start: { date_time: new Date(T - 30 * DAY).toISOString() } })]), [{ from: T - 30 * DAY, to: T + HOUR }]);
  assert.deepEqual(await busy([time(T, { ical_uid: undefined })]), HOURS);
  // Whichever way its pages go on, all of it is read.
  const many = Array.from({ length: 23 }, (_, n) => event("google", { n, at: T + n * HOUR }));
  for (const by of ["cursor", "offset"] as const) assert.equal((await busy(many, { max: 10, by }))!.length, 23);
  // A clock without a zone, and a series that came as one event.
  assert.equal(await busy([time(T, { start: { date_time: "2027-01-05T15:00:00" } })]), null);
  assert.equal(await busy([time(T, { recurrence: ["RRULE:FREQ=DAILY"] })]), null);
});

test("Unipile's times and an occurrence's first start", () => {
  assert.equal(hostedTime({ date_time: "2027-01-05T15:00:00", time_zone: "America/New_York" }), Date.parse("2027-01-05T20:00:00Z"));
  assert.equal(hostedTime({ date_time: "2027-07-05T15:00:00.0000000+02:00", time_zone: "Europe/Berlin" }), Date.parse("2027-07-05T13:00:00Z"));
  assert.equal(hostedTime({ date: "2027-01-05" }), Date.parse("2027-01-05T00:00:00Z"));
  for (const odd of ["2027-13-45T00:00:00", "2027-01-05T15:00:00+05"]) assert.ok(Number.isNaN(hostedTime({ date_time: odd, time_zone: "Pacific/Auckland" })));
  // An all-day event is on the day its own clock shows, on either side of the date line.
  for (const [from, zone] of [["2027-01-06T00:00:00+13:00", "Pacific/Auckland"], ["2027-01-06T00:00:00", "Pacific/Auckland"], ["2027-01-05T11:00:00Z", "Pacific/Auckland"], ["2027-01-06T00:00:00+14:00"], ["2027-01-06T10:00:00Z", "Pacific/Honolulu"], ["2027-01-05T23:00:00Z", "UTC"], ["2027-01-06T00:00:00.0000000", "UTC"]]) {
    const day = hostedEvent({ ...event("google", { n: 1, at: T }), is_all_day: true, start: { date_time: from, time_zone: zone }, end: { date_time: from, time_zone: zone } }, ME, "google") as any;
    assert.equal(day.startAt, Date.parse("2027-01-06T00:00:00Z"), from);
  }
  // One without an end could keep them busy for hours. Called off, it still is.
  for (const cancelled of [false, true]) assert.equal("unreadable" in hostedEvent({ ...event("google", { n: 1, at: T }), end: undefined, is_cancelled: cancelled }, ME, "google")!, !cancelled);
  const moved = hostedEvent(event("google", { n: 1, at: T + DAY, of: T }), ME, "google") as any;
  assert.deepEqual([moved.instanceStart, moved.startAt], [T, T + DAY]);
  // An occurrence whose series can't be named yet could be any meeting's; one whose series has no UID goes by its id.
  const odd = { ...event("microsoft", { n: 1, at: T, of: T }), ical_uid: "odd" };
  assert.deepEqual([hostedEvent(odd, ME, "microsoft"), (hostedEvent(odd, ME, "microsoft", "") as any).icalUid, (hostedEvent(odd, ME, "microsoft", "abc@google.com") as any).icalUid], [{ unreadable: null }, "g1", "abc@google.com"]);
});
