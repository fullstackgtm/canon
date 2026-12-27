// A member's booking link as strangers use it, over HTTP: free times from their calendar (the twin), one slot for one
// visitor, the buyer on the meeting, once, the meeting in the member's own calendar, and what a link says when it can't be used.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createDriver } from "./driver.ts";
import { plannedUid } from "../../convex/lib/calendar/uid.ts";
import { api, nextUrl, runId } from "./harness.ts";

const DAY = 86_400_000, HALF_HOUR = 30 * 60_000;
type Answer = { state: string; times?: number[]; meeting?: { id: string; title: string; startAt: number; location: string | null } };
type Home = { ahead: Array<{ id: string; booked: boolean; notes: string; person: { id: string; email: string } | null; company: { id: string } | null; told: { due: string | null; mayTell: boolean } }> };

test("a stranger books one free time, and the meeting with them is ready to invite them to", { timeout: 180_000 }, async () => {
  const canon = createDriver(), id = runId(), base = nextUrl();
  const path = `/calendar/ical/me-${id}%40twin.example/private-${id}/basic.ics`, rep = `me-${id}@twin.example`;
  await canon.twins.reset({ unipile: {}, calendar: {}, outbound: {} });
  const stamp = (at: number) => new Date(at).toISOString().replace(/[-:]|\.\d{3}/g, "");
  // All of the third day from now is taken by something nobody may learn of.
  const taken = Math.floor(Date.now() / DAY) * DAY + 3 * DAY;
  const calendar = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//t//t//EN", "BEGIN:VEVENT", `UID:secret-${id}`, `DTSTAMP:${stamp(Date.now())}`, `DTSTART:${stamp(taken)}`, `DTEND:${stamp(taken + DAY)}`, "SUMMARY:Secret surgery", "END:VEVENT", "END:VCALENDAR", ""].join("\r\n");
  await canon.twins.calendarLink(path, calendar);
  await canon.client.action(api.calendarFeedActions.connect, { link: `https://calendar.google.com${path}` });
  const settings = { minutes: 30, zone: "UTC", days: [0, 1, 2, 3, 4, 5, 6], opensAt: 540, closesAt: 1020, location: "https://meet.example/me", afterForms: true, emailMe: false };
  const save = (on: boolean) => canon.client.mutation(api.bookings.save, { ...settings, on });
  await save(true);
  await canon.client.mutation(api.bookings.renew, {});
  const { link } = await canon.client.query(api.bookings.mine, {});
  const publicId = link.path.slice("/book/".length) as string;

  const post = async (to: string, body: object): Promise<Answer> =>
    (await fetch(`${base}${to}`, { method: "POST", headers: { "Content-Type": "application/json", Origin: base }, body: JSON.stringify(body) })).json() as Promise<Answer>;
  const page = async () => {
    const res = await fetch(`${base}${link.path}`), html = await res.text();
    return { status: res.status, html, token: /token\\?":\\?"([^"\\]+)/.exec(html)?.[1] ?? "" };
  };
  const times = () => post("/api/bookings/times", { publicId });
  const book = (token: string, startAt: number, name: string, email: string, company = "") => post("/api/bookings", { publicId, token, startAt, name, email, company, note: "Before March", zone: "Europe/Berlin", website: "" });
  const pages = await Promise.all([page(), page(), page(), page(), page()]);
  await new Promise((done) => setTimeout(done, 3_500));

  const open = await times();
  assert.equal(open.state, "open");
  assert.ok(open.times!.length > 5 && !open.times!.some((at) => at >= taken && at < taken + DAY));
  assert.doesNotMatch(pages[0].html + JSON.stringify(open), /surgery|twin\.example|meet\.example/, "the page tells nothing of the calendar, their address or where they meet");

  // Two at once for one slot, and one of them pressing again.
  const known = `kim-${id}@birch-${id}.example`, slot = open.times!.at(-1)!;
  const accountId = (await canon.crm.upsertAccount({ name: `Birch ${id}`, domain: `birch-${id}.example` }, `birch-${id}`)).ids[0]!;
  const contactId = (await canon.crm.upsertContact({ accountId, fullName: "Kim Novak", email: known }, `kim-${id}`)).ids[0]!;
  await canon.eventually("Kim on record", async () => (await canon.crm.findContacts(known)).length === 1, 30_000);
  const [a, b] = await Promise.all([book(pages[0].token, slot, "Kim Novak", known), book(pages[1].token, slot, "Kim Novak", known)]);
  assert.deepEqual([a.state, b.state].sort(), ["booked", "taken"]);
  const won = a.state === "booked" ? a : b;
  assert.equal(won.meeting!.location, settings.location);
  assert.equal((await book(pages[won === a ? 0 : 1].token, slot - HALF_HOUR, "Kim Novak", known)).meeting?.id, won.meeting!.id, "the same page books once");
  assert.ok(!(await times()).times!.includes(slot));

  // Someone Canon doesn't know, on another slot.
  const free = async () => (await times()).times![0];
  const stranger = `ola-${id}@fjord-${id}.example`;
  const second = await book(pages[2].token, await free(), "Ola Berg", stranger, "Fjord");
  assert.equal(second.state, "booked");

  // Someone who filled in the website form a moment ago, and was led here: a lead already, who becomes the person on the meeting.
  const { module, moduleId } = (await canon.client.query(api.enquiries.setup, {}))!;
  if (module === "none") {
    const inbound = await canon.client.action(api.modules.previewInstall, { source: "canon:inbound" });
    await canon.client.action(api.modules.install, { source: inbound.source, sha: inbound.pinned.sha, manifestHash: inbound.manifestHash });
  }
  await canon.eventually("Inbound on", () => canon.client.mutation(api.modules.setEnabled, { moduleId, enabled: true }).then(() => true, () => false), 30_000);
  const made = await canon.client.mutation(api.modules.op, { module: "inbound", op: "forms.create", data: { name: "Contact us", fields: [{ key: "name", label: "Name", kind: "text", required: true, mapsTo: "name" }, { key: "email", label: "Email", kind: "email", required: true, mapsTo: "email" }] } });
  const published = JSON.stringify(await canon.client.action(api.modules.call, { module: "inbound", call: "publish", args: { key: made.key, expect: made.version } }));
  const formId = /"publicId":"([\w-]{22})"/.exec(published)![1];
  const formToken = /token\\?":\\?"([^"\\]+)/.exec(await (await fetch(`${base}/f/${formId}`)).text())![1];
  await new Promise((done) => setTimeout(done, 3_500));
  const lead = `lena-${id}@kiefer-${id}.example`;
  const thanks = await post("/api/forms/submit", { publicId: formId, token: formToken, params: {}, answers: { name: "Lena Fuchs", email: lead }, website: "" }) as Answer & { booking?: string };
  assert.equal(thanks.booking, publicId);
  const third = await book(pages[3].token, await free(), "Lena Fuchs", lead);
  assert.equal(third.state, "booked");

  const accountOf = await canon.email.startConnect("google", contactId).then(() => canon.twins.unipileCompleteHostedLink({ email: rep, name: "Riley Rep", provider: "GOOGLE_OAUTH" }));
  assert.ok(accountOf);
  const home = async (meetingId: string) => ((await canon.client.action(api.meetings.forHome, {})) as Home).ahead.find((m) => m.id === meetingId);
  const kim = await canon.eventually("Kim's meeting, ready to invite them to", async () => { const m = await home(won.meeting!.id); return m?.booked && m.told.due === "invite" && m.told.mayTell && m; }, 60_000);
  assert.deepEqual([kim.person?.id, kim.company?.id], [contactId, accountId]);
  // In the member's own calendar by itself, with nothing a stranger typed, also after it changed.
  const own = async (id: string) => (await canon.twins.ownCalendar()).get(plannedUid(id));
  const first = await canon.eventually("it in the member's own calendar", () => own(kim.id), 60_000);
  assert.deepEqual([first.title, first.location], ["Meeting booked from your link", settings.location]);
  assert.doesNotMatch(first.text + first.subject, /Kim|Birch/);
  const look = await canon.client.action(api.meetingInvitations.look, { meetingId: kim.id, zone: "UTC" }), [step] = look.steps;
  await canon.client.action(api.meetingInvitations.send, { meetingId: kim.id, zone: "UTC", accountId: step.from.accountId, to: step.to, subject: step.subject, body: step.body });
  const sent = ((await canon.twins.state("unipile")).emails as Array<{ folders: string[]; to_attendees: Array<{ identifier: string }> }>).filter((e) => e.folders.includes("SENT"));
  assert.deepEqual(sent.map((e) => e.to_attendees.map((t) => t.identifier)), [[known]], "only the invitation that was pressed for goes out");
  assert.equal((await canon.client.action(api.objects.writeScoped, { object: "meeting", streamId: kim.id, values: { title: "Kim Novak on pricing", location: "Room 5" } })).status, "applied");
  const named = await canon.eventually("its new place, in the same event", async () => { const e = await own(kim.id); return e && e.location !== first.location && e; }, 60_000);
  assert.deepEqual([named.title, named.location, named.sequence > first.sequence], [first.title, "Room 5", true]);
  // The calendar shows it, and Canon reads that back as the meeting it is.
  const shows = async () => (await canon.client.query(api.ownCalendar.mine, { meetingIds: [kim.id] })).copies[0].state as string;
  await canon.eventually("the email's end", async () => (await shows()) === "sent", 30_000);
  await canon.twins.calendarLink(path, calendar.replace("END:VCALENDAR", `${/BEGIN:VEVENT[^]*END:VEVENT/.exec(named.text)![0]}\r\nEND:VCALENDAR`));
  await canon.client.action(api.calendarFeedActions.connect, { link: `https://calendar.google.com${path}` });
  await canon.eventually("it seen in their calendar", async () => (await shows()) === "in", 60_000);
  const ola = await canon.eventually("Ola's meeting", async () => { const m = await home(second.meeting!.id); return m?.person && m; }, 60_000);
  assert.equal(ola.person!.email, stranger);
  assert.ok(ola.company);
  assert.match(ola.notes, /Ola Berg, Fjord .*Before March/s);
  const lena = await canon.eventually("Lena's meeting", async () => { const m = await home(third.meeting!.id); return m?.person && m; }, 60_000);
  assert.equal(lena.person!.email, lead);
  assert.deepEqual(await Promise.all([known, stranger, lead].map(async (email) => (await canon.crm.findContacts(email)).length)), [1, 1, 1], "nobody is here twice");

  // The page sent again after all that tells no more than it did the first time.
  assert.equal((await canon.client.action(api.objects.writeScoped, { object: "meeting", streamId: won.meeting!.id, values: { title: "Kim, our best chance", location: "Room 4" } })).status, "applied");
  assert.deepEqual((await book(pages[won === a ? 0 : 1].token, slot, "Kim Novak", known)).meeting, won.meeting);

  // What can't be read offers nothing, and what is off says so to everyone alike.
  await canon.twins.calendarLink(path, calendar.replace(/BEGIN:VEVENT[^]*END:VEVENT\r\n/, ""));
  assert.equal((await book(pages[4].token, slot - 8 * HALF_HOUR, "Ola Berg", stranger)).state, "unreadable", "a calendar that had events and now has none is broken, not free");
  await canon.twins.calendarLink(path, null);
  assert.equal((await book(pages[4].token, slot - 8 * HALF_HOUR, "Ola Berg", stranger)).state, "unreadable");
  await save(false);
  assert.deepEqual([await times(), await book(pages[4].token, slot - 8 * HALF_HOUR, "Ola Berg", stranger)], [{ state: "closed" }, { state: "closed" }]);
  assert.equal((await page()).status, 404);
  await canon.client.mutation(api.calendarFeeds.disconnect, {});
});
