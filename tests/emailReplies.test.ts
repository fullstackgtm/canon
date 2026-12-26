import assert from "node:assert/strict";
import test from "node:test";
import { colleaguesIn } from "../convex/lib/email/colleagues.ts";
import { comeBackOn, readReceived } from "../convex/lib/email/replies.ts";
import { emailReplyOf } from "../convex/lib/linkedin/inbound.ts";

// Tue 2026-11-03 09:00 UTC, the day the Northwind golden's Monday cohort replies (docs/module-plans/sequences.md §12).
const NOW = Date.UTC(2026, 10, 3, 9);
const read = (from: string, subject: string, body: string) => readReceived({ from, subject, body, inbox: "avery@northwind-mail.test", now: NOW });

test("a received email reads as a bounce, an auto-reply or a reply with its class", () => {
  const cases: Array<[string, ReturnType<typeof read>, unknown]> = [
    ["hard bounce for the reported recipient", read("mailer-daemon@googlemail.com", "Delivery Status Notification (Failure)", "Final-Recipient: rfc822; c07@northwind.test\nStatus: 5.1.1"), { kind: "bounce", bounce: { hard: true, status: "5.1.1", recipient: "c07@northwind.test" } }],
    ["of several recipients, the one it failed for", read("mailer-daemon@x.test", "Undeliverable: Pricing", "Final-Recipient: rfc822; c05@northwind.test\nAction: delivered\nStatus: 2.0.0\n\nFinal-Recipient: rfc822; c06@northwind.test\nAction: failed\nStatus: 5.1.1"), { kind: "bounce", bounce: { hard: true, status: "5.1.1", recipient: "c06@northwind.test" } }],
    ["a delay is not hard", read("postmaster@x.test", "Delivery delayed", "Status: 4.4.7 to c08@northwind.test"), { kind: "bounce", bounce: { hard: false, status: "4.4.7", recipient: "c08@northwind.test" } }],
    ["OOO with its return date, quotes cut", read("c09@northwind.test", "Automatic reply: Q4 planning", "I'm out of the office and back on Monday, November 9.\n\nOn Mon, Nov 2 Avery wrote:\n> hi"), { kind: "auto_reply", auto: { returnOn: "2026-11-09" }, body: "I'm out of the office and back on Monday, November 9." }],
    ["OOO with no date holds 7 days", read("c10@northwind.test", "Out of Office", "I am currently away with limited access to email."), { kind: "auto_reply", auto: { returnOn: "2026-11-10" }, body: "I am currently away with limited access to email." }],
    ["interested", read("c04@northwind.test", "Re: Q4 planning", "Sounds interesting, let's find a time Thursday.\n> earlier"), { kind: "reply", body: "Sounds interesting, let's find a time Thursday.", class: "interested", askModel: false }],
    ["an opt-out beats a polite opener", read("c12@northwind.test", "Re: Q4", "Sounds good but please remove me from your list."), { kind: "reply", body: "Sounds good but please remove me from your list.", class: "unsubscribe", askModel: false }],
    ["not now", read("c13@northwind.test", "Re: Q4", "Not a priority this year, circle back in Q2."), { kind: "reply", body: "Not a priority this year, circle back in Q2.", class: "not_now", askModel: false }],
    ["not interested", read("c14@northwind.test", "Re: Q4", "No thanks, we're all set."), { kind: "reply", body: "No thanks, we're all set.", class: "not_interested", askModel: false }],
    ["unplaced words go to the model", read("c16@northwind.test", "Re: Q4", "Who else on your team works with fintech CFOs?"), { kind: "reply", body: "Who else on your team works with fintech CFOs?", class: null, askModel: true }],
    ["a short reply never does", read("c17@northwind.test", "Re: Q4", "Thanks!"), { kind: "reply", body: "Thanks!", class: null, askModel: false }],
  ];
  for (const [name, got, want] of cases) assert.deepEqual(got, want, name);
});

test("a not now names the day to come back, in the buyer's own words or not at all", () => {
  const cases: Array<[string, string | null]> = [
    ["Not now, try me in March.", "2027-03-01"], ["Circle back in Q2", "2027-04-01"], ["Try again in six weeks", "2026-12-15"], ["Maybe in 3 months.", "2027-02-03"],
    ["Ping me after the new year", "2027-01-04"], ["Next quarter please", "2027-01-01"], ["Reach out next week", "2026-11-10"], ["Not until mid-January", "2027-01-15"],
    ["Check back after December", "2027-01-01"], ["Please reach out March 1, 2028", "2028-03-01"], ["Try us in March 2028", "2028-03-01"], ["Try me January 9, 2027", "2027-01-09"], ["We decided 2 weeks ago, not now", null], ["Our marketing 5 are busy", null], ["Try me Sept. 14", "2027-09-14"], ["Not a fit, back in 0 days", null], ["Let's talk later in November", "2026-11-10"], ["Not now, thanks", null], ["We work in marketing, not a priority", null], ["We may look at this one day", null],
  ];
  for (const [said, want] of cases) assert.equal(comeBackOn(said, NOW), want, said);
});

// A hard bounce marks the address for the whole workspace, so only a dead address may read as one.
test("a notice is hard only where the address itself is dead", () => {
  const hard = (body: string) => (read("postmaster@northwind.test", "Undeliverable: Pricing", body) as { bounce: { hard: boolean } }).bounce.hard;
  assert.deepEqual([
    "Status: 5.1.10 c07@northwind.test", "550 5.4.1 Recipient address rejected: Access denied c07@northwind.test", "Your message to c07@northwind.test failed: no such user here", "Status: 5.0.0 The account c07@northwind.test does not exist",
  ].map(hard), [true, true, true, true]);
  assert.deepEqual([
    "Status: 5.2.2 The mailbox of c07@northwind.test is full", "Status: 5.7.1 c07@northwind.test Message blocked", "Status: 5.1.8 Bad sender address, for c07@northwind.test", "Your message to c07@northwind.test failed: mailbox is full", "Status: 5.0.0 for c07@northwind.test", "Delivery from 10.5.1.1 to c07@northwind.test is taking longer",
  ].map(hard), [false, false, false, false, false, false]);
});

test("the webhook's mail carries the plain body and the Message-ID it answers", () => {
  const mail = { event: "mail_received", account_id: "acc1", message_id: "<m2@x>", from_attendee: { identifier: "C04@Northwind.test" }, subject: "Re: Q4",
    body: "<p>Let&#39;s talk</p>", in_reply_to: { message_id: "<m1@x>", id: "e1" }, folders: ["INBOX"] };
  assert.deepEqual(emailReplyOf(mail), { accountId: "acc1", from: "c04@northwind.test", fromName: null, subject: "Re: Q4", body: "Let's talk\n", inReplyTo: "m1@x", messageId: "m2@x", at: null, emailId: null, recipients: [], headers: null });
});

test("a reply leads to whom it copies in and whom its words name, and to nobody it does not", () => {
  const from = { email: "tom@buyer.test", name: "Tom Lee" }, us = (a: string) => a.endsWith("@us.test");
  const to = (body: string, recipients: Array<{ email: string; name?: string }> = [], named: { name: string; address: string } | null = null, stop = false) =>
    colleaguesIn({ from, recipients, body }, us, named, stop).map((c) => [c.how, c.address, c.name]);
  assert.deepEqual(to("Adding Jane.", [{ email: "me@us.test" }, { email: "jane@buyer.test", name: "Doe, Jane" }]), [["copied", "jane@buyer.test", "Jane Doe"]]);
  assert.deepEqual(to("Write to Jane Doe, jane.doe@buyer.test", [], { name: "Jane Doe", address: "" }), [["named", "jane.doe@buyer.test", "Jane Doe"]]);
  assert.deepEqual(to("Priya Shah runs this, talk to her", [], { name: "Priya Shah", address: "" }), [["named", undefined, "Priya Shah"]]);
  // A name the text does not say, the writer's own name and address, and a shared mailbox are nobody.
  assert.deepEqual(to("Talk to our CFO", [], { name: "Mark Ruiz", address: "" }), []);
  assert.deepEqual(to("Thanks, Tom Lee, tom.lee@other.test, info@buyer.test", [], { name: "Tom Lee", address: "" }), []);
  // A colleague who shares the writer's surname is no signature of the writer's.
  assert.deepEqual(to("Ask Jane Lee, jane.lee@buyer.test", [], { name: "Jane Lee", address: "" }), [["named", "jane.lee@buyer.test", "Jane Lee"]]);
  // Someone at another company is no colleague, whether copied in or named.
  assert.deepEqual(to("Bo Ek (bo@agency.test) handles it", [{ email: "bo@agency.test", name: "Bo Ek" }], { name: "Bo Ek", address: "bo@agency.test" }), []);
  assert.deepEqual(to("Adding Jane", [{ email: "jane@mail.buyer.co.uk" }]).length, 1);
  // A mailing's recipients are no introduction, and a stop that points to nobody offers nobody.
  assert.deepEqual(to("Hi all", Array.from({ length: 11 }, (_, i) => ({ email: `p${i}@buyer.test` }))), []);
  assert.deepEqual(to("Remove me from your list", [{ email: "jane@buyer.test" }], null, true), []);
});
