/** A person's own mailbox on a self-hosted install (convex/ownMailbox.ts): the password's life, the send that may have gone, and the hosts Canon will talk to. */
import assert from "node:assert/strict";
import test from "node:test";
import { readPlaces, type Mailbox } from "../convex/lib/email/mailboxWire.ts";
import { MailboxError, problemOf, rawMailOf } from "../convex/lib/email/ownMailbox.ts";
import { intakeMailOf } from "../convex/lib/conversations/email.ts";
import { readReceived } from "../convex/lib/email/replies.ts";
import { parseMime } from "../convex/lib/emailLog/mime.ts";
import { emailReplyOf } from "../convex/lib/linkedin/inbound.ts";
import { loadConvex, memoryDb } from "./convexHandlers.ts";

const { "emailAccounts.ts": accounts, "ownMailbox.ts": own } = loadConvex(["emailAccounts.ts", "ownMailbox.ts"], {
  "lib.ts": (real) => ({ ...real, requireUser: async (ctx: { user: unknown }) => ctx.user, getCurrentUser: async (ctx: { user: unknown }) => ctx.user }),
});
const plain = (value: unknown) => JSON.parse(JSON.stringify(value));

function install() {
  const user = { _id: "users:riley", orgId: "organizations:o", email: "riley@acme.example", isActive: true };
  const db = memoryDb({ users: [user] });
  const scheduled: string[] = [];
  const ctx = { db, user, auth: { getUserIdentity: async () => null }, scheduler: { runAfter: async (_ms: number, fn: unknown) => void scheduled.push(String(fn)) } };
  const link = (over = {}) => own.save.handler(ctx, {
    orgId: user.orgId, userId: user._id, address: "riley@acme.example", name: "Riley", google: false, imapHost: "imap.acme.example", smtpHost: "smtp.acme.example", smtpPort: 465,
    password: "sealed-password", place: { uidValidity: "7", lastUid: 40 }, startedAt: Date.now(), ...over,
  });
  return { ctx, db, scheduled, link };
}

test("a mailbox's password is never answered to a browser, survives linking again as one row, and goes when it is unlinked", async () => {
  const { ctx, db, scheduled, link } = install();
  await link();
  await db.patch(db.rows("mailboxCredentials")[0]._id, { lastUid: 55 });
  await link({ password: "sealed-again", place: { uidValidity: "7", lastUid: 60 } });
  // One account and one password; reading goes on from where it stopped, so mail 56 to 60 is still read.
  assert.deepEqual(db.rows("mailboxCredentials").map((r) => [r.password, r.lastUid]), [["sealed-again", 55]]);
  const [account] = db.rows("emailAccounts");
  assert.equal(db.rows("emailAccounts").length, 1);
  // A read that began with the old password says nothing about the new one.
  await own.checked.handler(ctx, { accountId: account.unipileAccountId, linkedAt: -1, problem: "auth", host: "imap.acme.example" });
  assert.equal((await db.get(account._id))?.status, "ok");

  const seen = JSON.stringify(await accounts.mine.handler(ctx, {}));
  assert.match(seen, /riley@acme\.example/);
  assert.doesNotMatch(seen, /sealed|password"?:|imap\.acme/);

  const startedAt = Date.now();
  await accounts.disconnect.handler(ctx, { accountId: account._id });
  // A link still being tested when it was unlinked doesn't bring the password back.
  await assert.rejects(link({ startedAt }), /stays unlinked/);
  assert.deepEqual(db.rows("mailboxCredentials"), []);
  // It never was at Unipile, so nothing there is deleted.
  assert.deepEqual(scheduled, []);
});

test("an email the server never confirmed is not sent again, and is recorded once it is found in Sent", async () => {
  const { ctx, db, link } = install();
  await link();
  const [account] = db.rows("emailAccounts");
  const email = { userId: "users:riley", orgId: "organizations:o", accountId: account._id, contactId: "c", to: "sam@atlas.example", subject: "Hi", body: "Hello" };
  const { sendId } = await accounts.claimSend.handler(ctx, email);
  await assert.rejects(accounts.claimSend.handler(ctx, email), /still going out/);
  await accounts.finishSend.handler(ctx, { sendId, ok: false, unconfirmed: true, error: "?", body: "Hello" });
  await assert.rejects(accounts.claimSend.handler(ctx, email), /may have gone out/);
  assert.ok(await accounts.claimSend.handler(ctx, { ...email, to: "lee@atlas.example" }));

  await own.settle.handler(ctx, { accountId: account.unipileAccountId, messageId: `canon-${sendId}@acme.example`, body: "Hello" });
  assert.equal((await db.get(sendId))?.state, "sent");
  // The page may still offer it, days later, on a second record of the same person.
  await db.patch(sendId, { at: 0 });
  await assert.rejects(accounts.claimSend.handler(ctx, { ...email, contactId: "c2" }), /already went out/);
  assert.equal(plain(db.rows("observations")).length, 1);
});

test("only an answer from the server says an email didn't go once its text was handed over", () => {
  // nodemailer 8 calls every dropped connection ECONNECTION or ESOCKET, before and after DATA alike.
  const dropped = { code: "ECONNECTION", command: "CONN" };
  assert.equal(problemOf(dropped, "smtp"), "unreachable");
  assert.equal(problemOf(dropped, "smtp", true), "unconfirmed");
  assert.equal(problemOf({ code: "ETIMEDOUT" }, "smtp", true), "unconfirmed");
  assert.equal(problemOf({ code: "EMESSAGE", responseCode: 554 }, "smtp", true), "refused");
  assert.equal(problemOf({ code: "EMESSAGE" }, "smtp"), "too_large");
  assert.equal(problemOf({ code: "EENVELOPE", responseCode: 550, command: "RCPT TO" }, "smtp"), "recipient");
  assert.equal(problemOf({ code: "ESOCKET", message: "self-signed certificate" }, "smtp"), "secure");
  assert.equal(problemOf({ code: "ESOCKET", message: "Client network socket disconnected before secure TLS connection was established" }, "smtp"), "unreachable");
  assert.equal(problemOf({ code: "EAUTH", responseCode: 535 }, "smtp"), "auth");
});

test("a server name can't reach the install's own network", async () => {
  const box: Mailbox = { accountId: "", address: "riley@acme.example", name: null, imapHost: "", smtpHost: "smtp.acme.example", smtpPort: 465, password: "x" };
  for (const imapHost of ["localhost", "127.0.0.1", "169.254.169.254"]) {
    await assert.rejects(readPlaces({ ...box, imapHost }), (e) => e instanceof MailboxError && e.problem === "private_host", imapHost);
  }
});

test("mail read over IMAP says who bounced and who replied, and only the owner's own Message-ID counts as Canon's", () => {
  const read = (source: string) => rawMailOf(parseMime(source), { accountId: "own-1", inbox: "riley@acme.example", id: "inbox:7:41", at: 1_000_000, role: "inbox", source });
  const bounce = emailReplyOf({ event: "mail_received", ...read([
    "From: Mail Delivery System <MAILER-DAEMON@acme.example>", "To: riley@acme.example", "Subject: Undelivered Mail Returned to Sender", "Message-ID: <b1@acme.example>",
    'Content-Type: multipart/report; report-type=delivery-status; boundary="b"', "", "--b", "Content-Type: text/plain", "", "I'm sorry, your message could not be delivered.",
    "--b", "Content-Type: message/delivery-status", "", "Reporting-MTA: dns; acme.example", "", "Final-Recipient: rfc822; sam@atlas.example", "Status: 5.1.1", "--b--", "",
  ].join("\r\n")) });
  const said = readReceived({ from: bounce!.from, subject: bounce!.subject, body: bounce!.body, inbox: "riley@acme.example", now: 0 });
  assert.deepEqual(said, { kind: "bounce", bounce: { hard: true, status: "5.1.1", recipient: "sam@atlas.example" } });

  const reply = read("From: Sam <sam@atlas.example>\r\nTo: riley@acme.example\r\nSubject: Re: Hi\r\nMessage-ID: <canon-fake@atlas.example>\r\nIn-Reply-To: <canon-1@acme.example>\r\n\r\nLet's talk\r\n");
  assert.equal(emailReplyOf({ event: "mail_received", ...reply })?.inReplyTo, "canon-1@acme.example");
  assert.equal(intakeMailOf(reply, "riley@acme.example")?.viaCanon, false);
  // A draft Canon saved is the person's own email once they send it.
  const own = (id: string) => intakeMailOf(read(`From: riley@acme.example\r\nTo: sam@atlas.example\r\nSubject: Hi\r\nMessage-ID: <${id}@acme.example>\r\n\r\nHello\r\n`), "riley@acme.example")?.viaCanon;
  assert.deepEqual([own("canon-1"), own("canon-draft-1")], [true, false]);
});
