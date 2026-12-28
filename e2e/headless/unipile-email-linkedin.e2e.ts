// From a company with nobody to a first email and its reply, then LinkedIn, on the Unipile twin:
// - Find people (free search, on the treg twin) adds a person without an address; the address is typed in.
// - Zero-flaky Google OAuth: emailActions.startConnect -> Unipile twin creates hosted link ->
//   twin simulates Google login completion & POSTs /email/unipile/notify -> Canon verifies HMAC state,
//   reads back account from Unipile twin, binds Gmail mailbox, and registers webhooks. Started from a person, the
//   login returns to that person.
// - Send email (sendToContact) & save draft (draftToContact) -> stateful Unipile twin records both,
//   visible in GET /api/v1/emails and GET /api/v1/drafts.
//   The send marks the "Send your first email" setup step.
// - The buyer asks for something to read -> the answer and its PDF, a second answer and a draft all go on in one thread.
// - A reply with a colleague in copy -> its text read live from the mailbox and kept nowhere, and the answer sent to both.
// - mail_sent for that send and for an answer written in Gmail itself -> only the answer is new, and Home lets go of the reply.
// - Two strangers write first -> both on Home; one is added at the company there and answered in thread, one answered from Gmail.
// - Inbound email reply webhook -> Unipile twin delivers mail_received -> the reply is on the person's timeline.
// - A mailbox at another host (IMAP), from its link to an answer in the buyer's thread and its end at Unipile.
// - LinkedIn hosted connect (linkedinActions.startConnect -> /linkedin/unipile/notify -> bound account).
import { test } from "node:test";
import assert from "node:assert/strict";
import { RISK_TEXT_VERSION } from "../../convex/lib/linkedin/risk.ts";
import { createDriver } from "./driver.ts";
import { api, runId, twinsUrl } from "./harness.ts";

test("a company with nobody to a first email and its reply, then LinkedIn, through the twins", { timeout: 120_000 }, async () => {
  const canon = createDriver();
  const id = runId();
  const senderEmail = `rep-${id}@twin.example`;
  const contactEmail = `prospect-${id}@buyer-${id}.example`;

  const domain = `buyer-${id}.example`;
  await canon.twins.reset({
    unipile: {},
    signals: { treg: { routes: { "quickenrich.people.search": { body: { data: [
      { first_name: "Jordan", last_name: "Prospect", title: "Chief Executive Officer", company_url: domain, company_name: `Mail Buyer ${id}` },
    ], meta: { has_more: false, total: 1 } } } } } },
  });

  // 0. Find someone at a company with nobody, and give them an address by hand.
  const accRes = await canon.crm.upsertAccount({ name: `Mail Buyer ${id}`, domain }, `mail-acc-${id}`);
  const accountId = accRes.ids[0]!;
  await canon.client.action(api.companyPeople.start, { accountId });
  const found = await canon.eventually(
    "a person at the company",
    async () => ((await canon.client.action(api.companyPeople.read, { accountId })) as { contacts: Array<{ contactId: string; email: string | null }> }).contacts[0],
    30_000,
  );
  assert.equal(found.email, null, "the free search adds a person without an address");
  const contactId = found.contactId;
  await canon.client.action(api.objects.writeScoped, { object: "contact", id: contactId, values: { email: contactEmail }, idempotencyKey: `mail-con-${id}` });
  await canon.eventually("the typed address on the person", async () => (await canon.crm.findContacts(contactEmail)).some((c) => c.id === contactId), 30_000);

  // 1. Start Gmail hosted connect -> Unipile twin stores pending link -> simulate user finishing Google login.
  const gmailLink = await canon.email.startConnect("google", contactId);
  assert.ok(gmailLink.url && gmailLink.url.startsWith("https://"), "Unipile twin returned hosted Gmail login URL");
  const [link] = (await canon.twins.state("unipile")).hostedLinks as Array<{ successUrl: string; failureUrl: string }>;
  for (const [url, result] of [[link.successUrl, "connected"], [link.failureUrl, "failed"]]) {
    assert.ok(url.endsWith(`/dashboard/records/contact/${contactId}?gmail=${result}`), `the login returns to the person: ${url}`);
  }

  const gmailCallback = await canon.twins.unipileCompleteHostedLink({
    email: senderEmail,
    name: "Twin Gmail Rep",
    provider: "GOOGLE_OAUTH",
  });
  assert.equal(gmailCallback.notifyStatus, 200, `Gmail notify callback failed: ${gmailCallback.notifyBody}`);

  // Confirm Canon bound the Gmail mailbox and registered webhooks on the Unipile twin.
  const mailbox = await canon.eventually(
    "connected Gmail mailbox",
    async () => {
      const mine = (await canon.email.accounts()) as { accounts?: Array<{ _id: string; address: string; status: string }> } | null;
      return mine?.accounts?.find((a) => a.address === senderEmail && a.status === "ok");
    },
    30_000,
  );
  assert.ok(mailbox);

  await canon.eventually(
    "Unipile webhooks registered",
    async () => {
      const st = await canon.twins.state("unipile");
      return st.webhooks.some((w: { source: string }) => w.source === "email");
    },
    30_000,
  );

  // 2. Send a real email through Canon -> Unipile twin POST /api/v1/emails.
  const subject = `Hello from Canon ${id}`;
  const sent = await canon.email.sendToContact({
    accountId: mailbox._id,
    contactId,
    subject,
    body: "Checking in on our Q1 rollout timeline.",
  });
  assert.equal(sent.ok, true);
  const steps = (await canon.client.query(api.onboarding.getSteps, {})) as Array<{ id: string; done: boolean }>;
  assert.equal(steps.find((s) => s.id === "send_email")?.done, true, "the send marks the setup step");

  // Statefulness check: sent email is immediately readable via Unipile GET /api/v1/emails.
  const mailListRes = await fetch(
    `${twinsUrl()}/unipile/api/v1/emails?account_id=${encodeURIComponent(gmailCallback.accountId)}`,
    { headers: { "X-API-KEY": "unipile_twin_key" } },
  );
  const mailList = (await mailListRes.json()) as { items: Array<{ subject: string; to_attendees: Array<{ identifier: string }> }> };
  assert.ok(
    mailList.items.some((e) => e.subject === subject && e.to_attendees.some((t) => t.identifier === contactEmail)),
    "sent email persisted and queryable in Unipile twin",
  );

  // 3. Save a Gmail draft -> persisted in Unipile twin /api/v1/drafts.
  const draftSubject = `Draft follow-up ${id}`;
  const draft = await canon.email.draftToContact({
    accountId: mailbox._id,
    contactId,
    subject: draftSubject,
    body: "Draft notes for next week.",
  });
  assert.equal(draft.ok, true);
  const unipileState = await canon.twins.state("unipile");
  assert.ok(unipileState.drafts.some((d: { subject: string }) => d.subject === draftSubject), "Gmail draft stored in Unipile twin");

  // 4. Deliver inbound reply webhook from Unipile twin -> Canon accepts 200.
  const replyDelivery = await canon.twins.unipileDeliverMail({
    accountId: gmailCallback.accountId,
    from: { address: contactEmail, name: "Jordan Prospect" },
    subject: `Re: ${subject}`,
    body: "Sounds great, let's meet Thursday at 2pm.",
    messageId: `<first-${id}@mail.example>`,
  });
  assert.equal(replyDelivery.webhookStatus, 200, "Canon accepted inbound mail_received webhook");
  await canon.eventually(
    "the reply on the person's timeline",
    async () => JSON.stringify(await canon.client.query(api.observations.forContact, { contactId })).includes(`Re: ${subject}`),
    30_000,
  );

  // They ask for something to read. The answer goes out in their thread with a PDF, and so do the next answer and a draft.
  const thread = async () => { const st = await canon.twins.state("unipile"); return { mails: st.emails.filter((e: { thread_id: string }) => e.thread_id === st.emails[0].thread_id), drafts: st.drafts, sent: st.emails.filter((e: { folders: string[] }) => e.folders[0] === "SENT").length }; };
  const asks = async (n: number, inReplyTo: string) => {
    const messageId = `<ask${n}-${id}@mail.example>`;
    const { webhookStatus } = await canon.twins.unipileDeliverMail({ accountId: gmailCallback.accountId, from: { address: contactEmail, name: "Jordan Prospect" }, subject: `Re: ${subject}`, body: `Can you send me something to read? ${n}`, messageId, inReplyTo });
    assert.equal(webhookStatus, 200);
    await canon.eventually(`request ${n} on the timeline`, async () => JSON.stringify(await canon.client.query(api.observations.forContact, { contactId })).includes(`ask${n}-${id}@mail.example`), 30_000);
  };
  const answer = { accountId: mailbox._id, contactId, subject: `Re: ${subject}` };
  await asks(1, (await thread()).mails[0].message_id);
  const guide = await canon.client.action(api.dealEmails.attach, { contactId, name: "Guide.pdf", bytes: new TextEncoder().encode(`%PDF-1.4 ${id}`).buffer as ArrayBuffer });
  assert.equal((await canon.client.action(api.emailActions.sendToContact, { ...answer, body: "Here is our guide.", files: [guide.id] })).threaded, true);
  await asks(2, (await thread()).mails.at(-1).message_id);
  assert.equal((await canon.client.action(api.emailActions.draftToContact, { ...answer, body: "A draft." })).threaded, true);
  assert.equal((await canon.client.action(api.emailActions.sendToContact, { ...answer, body: "And the prices." })).threaded, true);
  const { mails, drafts, sent: sends } = await thread();
  assert.deepEqual([sends, mails.length, drafts.at(-1).thread_id, mails[2].in_reply_to.message_id, mails[2].attachments[0].startsWith("%PDF-1.4")], [3, 5, mails[0].thread_id, `<ask1-${id}@mail.example>`, true]);

  // With nothing waiting, their thread is still there to read and go on with, from the rep's own last email in it. Their first reply names no email it answers, so it stands alone.
  const { threads: listed, problems } = await canon.client.action(api.emailThreads.withPerson, { contactId });
  assert.deepEqual([problems, listed.length, listed[0]?.emails.length, listed[0]?.emails.at(-1)?.text, listed[0]?.continues.from], [[], 2, 5, "And the prices.", senderEmail]);
  assert.equal((await canon.client.action(api.emailActions.draftToContact, { ...answer, body: "One more thing.", reply: listed[0]!.continues })).threaded, true);
  const kept = (await canon.twins.state("unipile")).drafts.at(-1);
  assert.deepEqual([kept.in_reply_to.message_id.replace(/[<>]/g, ""), kept.thread_id], [listed[0]!.continues.messageId, mails[0].thread_id]);

  // The buyer copies a colleague in. The rep reads that email from their own mailbox, and the answer goes to both of them.
  const waiting = async () => (await canon.client.action(api.buyerReplies.forHome, { contactId })).rows;
  const colleague = `kim@buyer-${id}.example`, words = `Kim signs this off, code ${id}.`;
  const both = await canon.twins.unipileDeliverMail({
    accountId: gmailCallback.accountId, from: { address: contactEmail, name: "Jordan Prospect" }, cc: [{ address: colleague, name: "Kim Holt" }, { address: `no-reply@buyer-${id}.example` }], files: ["Terms.pdf"],
    subject: `Re: ${subject} for Kim`, body: words, messageId: `<both-${id}@mail.example>`,
  });
  assert.equal(both.webhookStatus, 200);
  const [row] = await canon.eventually("the reply with a colleague in copy on Home", async () => { const rows = await waiting(); return rows[0]?.subject.endsWith("for Kim") ? rows : null; }, 30_000);
  const read = await canon.client.action(api.theirEmail.read, { id: row!.ids[0]! });
  assert.deepEqual([read.email?.text, read.email?.files, read.problem], [words, ["Terms.pdf"], null]);
  assert.deepEqual([read.answer?.cc.map((p) => p.address), read.answer?.left.map((p) => p.why)], [[colleague], ["automated"]]);
  assert.ok(!JSON.stringify(await canon.client.query(api.observations.forContact, { contactId })).includes(words), "Canon keeps none of the text");
  await canon.email.sendToContact({ accountId: mailbox._id, contactId, subject: `Re: ${subject} for Kim`, body: "Good to meet you both.", cc: [colleague] });
  const answered = (await canon.twins.state("unipile")).emails.at(-1);
  assert.deepEqual([answered.to_attendees[0].identifier, answered.cc_attendees[0].identifier], [contactEmail, colleague]);
  await canon.eventually("the answer takes the reply off Home", async () => (await waiting()).length === 0, 30_000);

  // Another reply waits on Home. Unipile then tells of Canon's own send, and of the answer written in Gmail itself. Under
  // ids of this run: the twin counts its own from 1 again after a reset, and Canon tells of one message once.
  const hook = (await canon.twins.state("unipile")).webhooks.find((w: { source: string }) => w.source === "email")!;
  const mail = async (event: "mail_received" | "mail_sent", messageId: string, mailSubject: string, quoted = "", who = contactEmail, inReplyTo = "") => {
    const [us, them] = [{ identifier: senderEmail }, { identifier: who }];
    const res = await fetch(hook.url ?? hook.request_url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
      event, account_id: gmailCallback.accountId, email_id: messageId, message_id: `<${messageId}@mail.example>`, subject: mailSubject, date: new Date().toISOString(), cc_attendees: [], origin: "external", body: `Thursday works.${quoted}`, ...(inReplyTo ? { in_reply_to: { message_id: inReplyTo } } : {}),
      ...(event === "mail_sent" ? { from_attendee: us, to_attendees: [them], role: "sent", folders: ["SENT"] } : { from_attendee: them, to_attendees: [us], role: "inbox", folders: ["INBOX"] }),
    }) });
    assert.equal(res.status, 200);
  };
  await mail("mail_received", `reply-${id}`, `Re: ${subject}`);
  await canon.eventually("the reply waiting on Home", async () => (await waiting()).length === 1, 30_000);
  await mail("mail_sent", `echo-${id}`, subject);
  for (const n of [1, 2]) await mail("mail_sent", `echo${n}-${id}`, `Re: ${subject}`);
  // Canon hears of these in any order. That it answers their reply is what tells the rep's own from a send Canon has yet to hear of.
  await mail("mail_sent", `answer-${id}`, `Re: ${subject}`, "x".repeat(100_000), contactEmail, `<reply-${id}@mail.example>`);
  await canon.eventually("the answer from Gmail takes the reply off Home", async () => (await waiting()).length === 0, 30_000);
  const lines = (await canon.client.query(api.observations.forContact, { contactId }))!.log.flatMap((o) => (o.body.type === "email" && o.body.event.kind !== "received" ? [o.body.key] : []));
  assert.ok(lines.length === 5 && lines.includes(`email:msg:answer-${id}@mail.example`), `Canon’s four sends and the answer, once each: ${lines}`);

  // Two people not in Canon write first. One is added at the company already there and answered in their thread, the other is answered from Gmail and never added.
  const wroteFirst = async () => (await canon.client.action(api.firstEmails.forHome, {})).rows.filter((r) => r.from.includes(id));
  const [newcomer, stranger] = [`lena-${id}@mail.${domain}`, `omar-${id}@elsewhere.example`];
  const asksDemo = await canon.twins.unipileDeliverMail({ accountId: gmailCallback.accountId, from: { address: newcomer, name: "Lena Ortiz" }, subject: `A demo ${id}`, body: "We saw your site. Can you show us a demo?", messageId: `<lena-${id}@mail.example>` });
  assert.equal(asksDemo.webhookStatus, 200);
  await mail("mail_received", `omar-${id}`, `Prices ${id}`, " How much does it cost?", stranger);
  const first = await canon.eventually("both on Home", async () => { const rows = await wroteFirst(); return rows.length === 2 ? rows : null; }, 30_000);
  const lena = first.find((r) => r.from === newcomer)!;
  assert.deepEqual([lena.name, lena.company?.id, lena.contactId, lena.likely], ["Lena Ortiz", accountId, null, true]);
  await mail("mail_sent", `to-omar-${id}`, `Re: Prices ${id}`, "", stranger);
  await canon.eventually("the one answered from Gmail off Home", async () => (await wroteFirst()).length === 1, 30_000);
  const now = await canon.client.action(api.firstEmails.add, { id: lena.ids[0]! });
  assert.deepEqual([now.added, now.name, await wroteFirst()], [true, "Lena Ortiz", []]);
  const theirs = (await canon.client.action(api.buyerReplies.forHome, { contactId: now.contactId })).rows[0]!;
  assert.deepEqual([theirs.first, theirs.company?.id], [true, accountId]);
  assert.equal((await canon.client.action(api.emailActions.sendToContact, { accountId: mailbox._id, contactId: now.contactId, subject: `Re: A demo ${id}`, body: "Gladly.", reply: theirs.ids[0]! })).threaded, true);
  await canon.eventually("the answer takes her off Home", async () => (await canon.client.action(api.buyerReplies.forHome, { contactId: now.contactId })).rows.length === 0, 30_000);
  assert.equal((await canon.crm.findContacts(stranger)).length, 0);

  // 5. LinkedIn hosted connect -> complete callback -> Canon binds LinkedIn account.
  const liLink = await canon.linkedin.startConnect({
    acceptRisk: true,
    riskTextVersion: RISK_TEXT_VERSION,
    timezone: "America/Los_Angeles",
  });
  assert.ok(liLink.url && liLink.url.startsWith("https://"), "Unipile twin returned hosted LinkedIn login URL");
  const liCallback = await canon.twins.unipileCompleteHostedLink({
    name: `Twin LI Rep ${id}`,
    publicIdentifier: `twin-li-${id}`,
    provider: "LINKEDIN",
  });
  assert.equal(liCallback.notifyStatus, 200, `LinkedIn notify callback failed: ${liCallback.notifyBody}`);

  const liMine = await canon.eventually(
    "connected LinkedIn account",
    async () => {
      const m = (await canon.linkedin.mine()) as { connected?: boolean; account?: { _id: string; status: string } } | null;
      return m?.account?.status === "ok" ? m : null;
    },
    30_000,
  );
  assert.ok(liMine?.account?._id);

  // 6. A mailbox at another host, whose login names no username: linked, written from, answered in the buyer's thread, ended at Unipile.
  await canon.email.disconnect(mailbox._id);
  const elsewhere = `rep-${id}@own-host.example`;
  await canon.email.startConnect("imap", contactId);
  const nameless = await canon.twins.unipileCompleteHostedLink({ email: "rep" });
  assert.equal(nameless.notifyStatus, 403, "a login that is no address links nothing");
  const held = async () => (await canon.twins.state("unipile")).accounts.map((a: { id: string }) => a.id);
  assert.ok(!(await held()).includes(nameless.accountId), "and Unipile keeps no password for it");
  const imap = await canon.twins.unipileCompleteHostedLink({ email: elsewhere });
  assert.equal(imap.notifyStatus, 200, imap.notifyBody);
  const other = (await canon.email.accounts())!.accounts.find((a) => a.address === elsewhere)!;
  assert.deepEqual([other.provider, other.own, other.status], ["imap", false, "ok"]);
  const topic = `From my own host ${id}`;
  await canon.email.sendToContact({ accountId: other._id, contactId, subject: topic, body: "Hello again." });
  const { webhookStatus } = await canon.twins.unipileDeliverMail({ accountId: imap.accountId, from: { address: contactEmail, name: "Jordan Prospect" }, subject: `Re: ${topic}`, body: "Tell me more.", messageId: `<more-${id}@mail.example>` });
  assert.equal(webhookStatus, 200);
  await canon.eventually("their answer on Home", async () => (await waiting()).some((r) => r.subject === `Re: ${topic}`), 30_000);
  assert.equal((await canon.client.action(api.emailActions.sendToContact, { accountId: other._id, contactId, subject: `Re: ${topic}`, body: "Here it is." })).threaded, true);

  // Clean up connections.
  await canon.email.disconnect(other._id);
  await canon.eventually("the mailbox gone from Unipile", async () => !(await held()).includes(imap.accountId), 30_000);
  await canon.linkedin.disconnect(liMine.account._id);
});
