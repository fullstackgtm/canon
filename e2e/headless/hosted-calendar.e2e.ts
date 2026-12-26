// A member of the hosted app brings in their Google calendar by signing in, on the Unipile twin: from a mailbox that is
// already linked to buyer meetings on Home, free times in an email and on the booking link that leave what is taken out, and either connection going without the other.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createDriver } from "./driver.ts";
import { api, nextUrl, runId } from "./harness.ts";

const HOUR = 3_600_000, DAY = 24 * HOUR;
type Home = { ahead: Array<{ id: string; title: string; startAt: number; person: { id: string } | null; company: { id: string } | null }> };

test("a calendar signed in to on the hosted app fills Home and the times offered, and the mailbox stays apart from it", { timeout: 180_000 }, async () => {
  const canon = createDriver(), id = runId(), rep = `rep-${id}@twin.example`, buyer = `dana-${id}@birch-${id}.example`;
  await canon.twins.reset({ unipile: {} });
  await canon.client.mutation(api.calendarFeeds.disconnect, {});
  const accountId = (await canon.crm.upsertAccount({ name: `Birch ${id}`, domain: `birch-${id}.example` }, `birch-${id}`)).ids[0]!;
  const contactId = (await canon.crm.upsertContact({ accountId, fullName: "Dana Reyes", email: buyer }, `dana-${id}`)).ids[0]!;
  await canon.eventually("Dana on record", async () => (await canon.crm.findContacts(buyer)).length === 1, 30_000);

  await canon.email.startConnect("google", contactId);
  const mail = await canon.twins.unipileCompleteHostedLink({ email: rep, name: "Riley Rep", provider: "GOOGLE_OAUTH" });
  const mailbox = async () => ((await canon.email.accounts()) as { accounts: Array<{ address: string; status: string }> }).accounts.find((a) => a.address === rep)?.status;
  await canon.eventually("the mailbox", async () => (await mailbox()) === "ok", 30_000);

  const soon = Math.floor(Date.now() / DAY) * DAY + 2 * DAY + 15 * HOUR;
  const event = (n: string, at: number, more: object = {}, hours = 1) => ({
    object: "CalendarEvent", id: `${n}${id}`, ical_uid: `${n}${id}@google.com`, title: n, is_cancelled: false, is_all_day: false, start: { date_time: new Date(at).toISOString() }, end: { date_time: new Date(at + hours * HOUR).toISOString() },
    organizer: { email: rep }, visibility: "public", transparency: "opaque", event_type: "default", attendees: [{ email: rep, response_status: "yes" }, { email: buyer, display_name: "Dana Reyes", response_status: "noreply" }], ...more,
  });
  const pilot = event("Pilot review", soon), secret = event("Secret surgery", Math.floor(Date.now() / DAY) * DAY + 5 * DAY, { visibility: "private", attendees: [] }, 48);

  // The box for the calendar left unticked: nothing is connected, the mailbox works, and Canon says what is missing.
  const start = () => canon.client.action(api.hostedCalendar.start, { provider: "google" }) as Promise<{ url: string }>;
  assert.match((await start()).url, /^https:/);
  const refused = await canon.twins.unipileCompleteHostedLink({ email: rep, provider: "GOOGLE_OAUTH", status: "CREDENTIALS" });
  assert.equal(refused.notifyStatus, 200);
  const said = await canon.eventually("what is missing", async () => (await canon.client.query(api.hostedCalendar.setup, {}))?.problem, 60_000);
  assert.match(said, /tick the box.*administrator.*mailbox isn't affected/i);
  const accounts = async () => ((await canon.twins.state("unipile")).accounts as Array<{ id: string }>).map((a) => a.id);
  await canon.eventually("no way in kept", async () => (await accounts()).join() === mail.accountId, 30_000);
  assert.deepEqual([(await canon.client.query(api.calendarFeeds.mine, {})).calendar, await mailbox()], [null, "ok"]);

  await start();
  const calendar = await canon.twins.unipileCompleteHostedLink({ email: rep, provider: "GOOGLE_OAUTH", calendars: [{ id: rep, is_primary: true, events: [pilot, secret] }] });
  assert.equal(calendar.notifyStatus, 200, calendar.notifyBody);
  await canon.eventually("the calendar", async () => (await canon.client.query(api.calendarFeeds.mine, {})).calendar?.address === rep, 60_000);
  const report = await canon.client.action(api.calendarFeedActions.check, {});
  assert.doesNotMatch(JSON.stringify(report), /surgery/);
  const home = async () => ((await canon.client.action(api.meetings.forHome, {})) as Home).ahead.find((m) => m.title === "Pilot review");
  const shown = await canon.eventually("the buyer meeting on Home", home, 60_000);
  assert.deepEqual([shown.startAt, shown.person?.id, shown.company?.id], [soon, contactId, accountId]);

  const free = async () => (await canon.client.action(api.calendarFeedActions.free, { contactId, minutes: 30, zone: "UTC" })).calendar as { state: string; live: boolean; times: number[]; problem?: string };
  const open = await free(), taken = Date.parse(secret.start.date_time);
  assert.deepEqual([open.state, open.live], ["read", true]);
  assert.ok(open.times.length > 5 && !open.times.some((at) => (at >= taken && at < taken + 2 * DAY) || (at > soon - HOUR / 2 && at < soon + HOUR)));

  // A stranger books one of the same free times on the member's link.
  const settings = { minutes: 30, zone: "UTC", days: [0, 1, 2, 3, 4, 5, 6], opensAt: 540, closesAt: 1020, location: "", afterForms: false, emailMe: false };
  await canon.client.mutation(api.bookings.save, { ...settings, on: true });
  await canon.client.mutation(api.bookings.renew, {});
  const base = nextUrl(), path = (await canon.client.query(api.bookings.mine, {})).link.path as string, publicId = path.slice("/book/".length);
  const post = async (to: string, body: object) => (await fetch(`${base}${to}`, { method: "POST", headers: { "Content-Type": "application/json", Origin: base }, body: JSON.stringify(body) })).json() as Promise<{ state: string; times?: number[] }>;
  const token = async () => /token\\?":\\?"([^"\\]+)/.exec(await (await fetch(`${base}${path}`)).text())?.[1] ?? "";
  const tokens = [await token(), await token()];
  await new Promise((done) => setTimeout(done, 3_500));
  const shownTimes = await post("/api/bookings/times", { publicId });
  assert.equal(shownTimes.state, "open");
  assert.ok(shownTimes.times!.length > 5 && !shownTimes.times!.some((at) => (at >= taken && at < taken + 2 * DAY) || (at > soon - HOUR / 2 && at < soon + HOUR)));
  assert.doesNotMatch(JSON.stringify(shownTimes), /surgery/);
  const book = (with_: string) => post("/api/bookings", { publicId, token: with_, startAt: shownTimes.times!.at(-1)!, name: "Ola Berg", email: `ola-${id}@fjord-${id}.example`, company: "Fjord", note: "", zone: "Europe/Berlin", website: "" });
  assert.equal((await book(tokens[0])).state, "booked");

  // Moved in Google, and then stopped: the meeting follows, and no time is offered from a calendar that can't be read.
  const events = (...list: Array<ReturnType<typeof event>>) => canon.twins.unipileCalendars({ accountId: calendar.accountId, calendars: [{ id: rep, is_primary: true, events: list }] });
  await events(event("Pilot review", soon + 2 * HOUR), secret);
  await canon.client.action(api.calendarFeedActions.check, {});
  await canon.eventually("the meeting's new time", async () => (await home())?.startAt === soon + 2 * HOUR, 30_000);
  await canon.twins.unipileCalendars({ accountId: calendar.accountId, calendars: null, status: "CREDENTIALS" });
  assert.match((await free()).problem ?? "", /Sign in again/);
  assert.equal((await book(tokens[1])).state, "unreadable");
  assert.equal(await mailbox(), "ok");

  await canon.client.mutation(api.bookings.save, { ...settings, on: false });
  await canon.client.mutation(api.calendarFeeds.disconnect, {});
  await canon.eventually("only the mailbox's way in left", async () => (await accounts()).join() === mail.accountId, 30_000);
  assert.deepEqual([await mailbox(), (await home())?.startAt], ["ok", soon + 2 * HOUR]);
});
