// From a buyer's reply to a meeting in both calendars, on the Unipile twin: times go out in the answer, the one they take
// plans the meeting, and its invitation, a change and the cancellation go from the linked mailbox as one calendar event.
// The member's own calendar gets the same meeting by an email to them, and follows it by itself.
import { test } from "node:test";
import assert from "node:assert/strict";
import { offerLines } from "../../convex/lib/calendar/offers.ts";
import { createDriver } from "./driver.ts";
import { plannedUid } from "../../convex/lib/calendar/uid.ts";
import { api, runId } from "./harness.ts";

const DAY = 86_400_000;

test("times offered in an answer become one meeting that the buyer is invited to, told of a change to, and told is off", { timeout: 180_000 }, async (t) => {
  const canon = createDriver();
  const id = runId(), zone = "America/New_York";
  const [rep, buyer] = [`rep-${id}@twin.example`, `dana-${id}@birch-${id}.example`];
  await canon.twins.reset({ unipile: {}, outbound: {} });
  const accountId = (await canon.crm.upsertAccount({ name: `Birch ${id}`, domain: `birch-${id}.example` }, `birch-${id}`)).ids[0]!;
  const write = (args: object) => canon.client.action(api.objects.writeScoped, args) as Promise<{ status: string; streamId: string; version: number; id?: string }>;
  const contactId = (await canon.crm.upsertContact({ accountId, fullName: "Dana Reyes", email: buyer }, `dana-${id}`)).ids[0]!;
  const deal = await canon.client.action(api.deals.createScoped, { name: `Birch pilot ${id}`, companyId: accountId, stage: "prospecting", closeDate: new Date(Date.now() + 30 * DAY).toISOString().slice(0, 10), idempotencyKey: `deal-${id}` });
  // Theirs and open, it would keep everyone else's deals off Home in the scenarios that follow, also when this one fails.
  t.after(() => canon.client.action(api.objects.bulkScoped, { object: "deal", op: "delete", streamIds: [deal.streamId] }));
  await write({ object: "contact", id: contactId, values: { phone: "+44 20 7946 0018" }, idempotencyKey: `phone-${id}` });
  await canon.eventually("their number on record", async () => (await canon.crm.findContacts(buyer)).some((c) => c.id === contactId && c.phone), 30_000);

  await canon.email.startConnect("google", contactId);
  const linked = await canon.twins.unipileCompleteHostedLink({ email: rep, name: "Riley Rep", provider: "GOOGLE_OAUTH" });
  const mailbox = await canon.eventually("the mailbox", async () => ((await canon.email.accounts()) as { accounts: Array<{ _id: string; address: string; status: string }> }).accounts.find((a) => a.address === rep && a.status === "ok"), 30_000);
  const hook = await canon.eventually("its webhooks", async () => (await canon.twins.state("unipile")).webhooks.find((w: { source: string }) => w.source === "email"), 30_000);
  // Under ids of this run: the twin counts its own from 1 again after a reset, and Canon tells of one message once.
  let mails = 0;
  const says = async (subject: string, body: string) => {
    const messageId = `birch-${id}-${++mails}`;
    const res = await fetch(hook.url ?? hook.request_url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
      event: "mail_received", account_id: linked.accountId, email_id: messageId, message_id: `<${messageId}@mail.example>`, subject, body, body_plain: body, date: new Date().toISOString(),
      from_attendee: { identifier: buyer, display_name: "Dana Reyes" }, to_attendees: [{ identifier: rep }], cc_attendees: [], role: "inbox", folders: ["INBOX"],
    }) });
    assert.equal(res.status, 200);
  };
  const waiting = async () => (await canon.client.action(api.buyerReplies.forHome, { contactId })).rows.length as number;
  const emails = async () => ((await canon.twins.state("unipile")).emails as Array<{ subject: string; body_plain: string; attachments?: string[]; folders: string[]; to_attendees: Array<{ identifier: string }> }>).filter((e) => e.folders.includes("SENT"));

  await says("Re: Pilot", "Sounds good, when suits you?");
  await canon.eventually("the reply on Home", async () => (await waiting()) === 1, 30_000);
  const free = await canon.client.action(api.calendarFeedActions.free, { contactId, minutes: 30, zone });
  assert.deepEqual([free.theirs, free.calendar.state], [{ zone: "Europe/London" }, "none"]);

  const noon = Math.floor(Date.now() / DAY) * DAY + 17 * 3_600_000;
  const offer = { times: [noon + 2 * DAY, noon + 3 * DAY], minutes: 30, zone, theirZone: "Europe/London", location: "https://meet.example/birch" };
  await canon.client.action(api.emailActions.sendToContact, { accountId: mailbox._id, contactId, subject: "Re: Pilot", body: `Would one of these suit you?\n\n${offerLines(offer)}`, offer, deal: { id: deal.streamId } });
  await canon.eventually("the answered reply off Home", async () => (await waiting()) === 0, 30_000);
  assert.match((await emails())[0].body_plain, /London time \(GMT.*New York time \(GMT-/s);

  // They take the second one.
  await says("Re: Pilot", "The second one works.");
  await canon.eventually("their choice on Home", async () => (await waiting()) === 1, 30_000);
  const [open] = await canon.client.query(api.meetingOffers.open, { contactIds: [contactId] });
  assert.deepEqual([open.times, open.minutes], [offer.times, 30]);
  const planned = await canon.client.action(api.meetingOffers.plan, { offerId: open._id, startAt: offer.times[1] });
  assert.equal((await canon.client.action(api.meetingOffers.plan, { offerId: open._id, startAt: offer.times[1] })).id, planned.id, "pressed twice, it is one meeting");
  assert.deepEqual(await canon.client.query(api.meetingOffers.open, { contactIds: [contactId] }), []);
  const meeting = await canon.client.query(api.objects.get, { streamId: planned.id });
  assert.deepEqual([meeting.values.contactId, meeting.values.accountId, meeting.values.dealId, meeting.values.endAt - meeting.values.startAt, meeting.values.location, meeting.values.outcome],
    [contactId, accountId, deal.streamId, 30 * 60_000, offer.location, "scheduled"]);
  assert.equal((await emails()).length, 1, "planning tells nobody");
  const stamp = (at: number) => new Date(at).toISOString().replace(/[-:]|\.\d{3}/g, "");
  const own = (what: string, method: string, startAt: number) => canon.eventually(what, async () => {
    const events = await canon.twins.ownCalendar(), event = events.get(plannedUid(planned.id));
    return event?.method === method && event.start === stamp(startAt) && { ...event, events: events.size };
  }, 60_000);
  const mine = async () => (await canon.client.query(api.ownCalendar.mine, { meetingIds: [planned.id] })).copies[0].state as string;
  const kept = await own("it in the member's own calendar", "REQUEST", offer.times[1]);
  assert.deepEqual([kept.location, kept.events], [offer.location, 1]);
  await canon.eventually("Home knows it went", async () => (await mine()) === "sent", 30_000);

  const look = () => canon.client.action(api.meetingInvitations.look, { meetingId: planned.id, zone });
  const tell = async (kind: string) => {
    const [step, more] = (await look()).steps;
    assert.deepEqual([step?.kind, step?.to, step?.from?.address, more], [kind, buyer, rep, undefined]);
    const args = { meetingId: planned.id, zone, accountId: step.from!.accountId, to: step.to, subject: step.subject, body: step.body };
    await assert.rejects(canon.client.action(api.meetingInvitations.send, { ...args, body: `${step.body} More.` }), /Nothing was sent/);
    await canon.client.action(api.meetingInvitations.send, args);
    const sent = (await emails()).at(-1)!;
    assert.deepEqual([sent.subject, sent.to_attendees.map((t) => t.identifier)], [step.subject, [buyer]]);
    const ics = sent.attachments![0].replace(/\r\n /g, "");
    const at = (name: string) => new RegExp(`^${name}[^:\\r\\n]*:(.*)$`, "m").exec(ics)?.[1].trim();
    assert.deepEqual([at("ORGANIZER"), at("ATTENDEE")], [`mailto:${rep}`, `mailto:${buyer}`]);
    return { method: at("METHOD"), uid: at("UID"), sequence: Number(at("SEQUENCE")), start: at("DTSTART"), status: at("STATUS") };
  };
  const invited = await tell("invite");
  assert.equal(invited.method, "REQUEST");
  await canon.eventually("the invited buyer off Home", async () => (await waiting()) === 0, 30_000);
  assert.deepEqual((await look()).steps, []);
  assert.ok((await canon.crm.emails(contactId)).some((e) => e.subject?.startsWith("Invitation: ")), "it is on the person's timeline");
  assert.match(JSON.stringify(await canon.client.query(api.dealEmails.forDeal, { dealId: deal.streamId })), /Invitation: /, "and on the deal's");

  // Their calendar says yes by itself. A person's own words still wait for an answer.
  await says(`Accepted: ${planned.title} @ Tue`, "Dana Reyes has accepted this invitation.");
  await canon.eventually("their yes", async () => (await look()).held[0]?.accepted === true, 30_000);
  assert.equal(await waiting(), 0);

  const version = async () => (await canon.client.query(api.objects.get, { streamId: planned.id })).version as number;
  const startAt = offer.times[1] + 3_600_000;
  await write({ object: "meeting", streamId: planned.id, expectedVersion: await version(), values: { startAt, endAt: startAt + 30 * 60_000 } });
  const moved = await tell("update");
  assert.deepEqual([moved.method, moved.uid, moved.sequence > invited.sequence, moved.start !== invited.start], ["REQUEST", invited.uid, true, true]);
  const followed = await own("the move in the member's own calendar", "REQUEST", startAt);
  assert.deepEqual([followed.sequence > kept.sequence, followed.events], [true, 1]);

  await write({ object: "meeting", streamId: planned.id, expectedVersion: await version(), values: { outcome: "canceled" } });
  const untold = async () => ((await canon.client.action(api.meetings.forHome, {})).untold as Array<{ id: string }>).some((m) => m.id === planned.id);
  await canon.eventually("Home asks to tell them", untold, 30_000);
  const off = await tell("cancel");
  assert.deepEqual([off.method, off.status, off.uid, off.sequence > moved.sequence], ["CANCEL", "CANCELLED", invited.uid, true]);
  assert.equal(await untold(), false);
  assert.equal((await own("it out of the member's own calendar", "CANCEL", startAt)).events, 1);
  await canon.eventually("Home knows it is out", async () => (await mine()) === "off", 30_000);
  await canon.email.disconnect(mailbox._id);
});
