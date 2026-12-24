// From a company with nobody to a first email and its reply, then LinkedIn, on the Unipile twin:
// - Find people (free search, on the treg twin) adds a person without an address; the address is typed in.
// - Zero-flaky Google OAuth: emailActions.startConnect -> Unipile twin creates hosted link ->
//   twin simulates Google login completion & POSTs /email/unipile/notify -> Canon verifies HMAC state,
//   reads back account from Unipile twin, binds Gmail mailbox, and registers webhooks. Started from a person, the
//   login returns to that person.
// - Send email (sendToContact) & save draft (draftToContact) -> stateful Unipile twin records both,
//   visible in GET /api/v1/emails and GET /api/v1/drafts.
//   The send marks the "Send your first email" setup step.
// - Inbound email reply webhook -> Unipile twin delivers mail_received -> the reply is on the person's timeline.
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
  });
  assert.equal(replyDelivery.webhookStatus, 200, "Canon accepted inbound mail_received webhook");
  await canon.eventually(
    "the reply on the person's timeline",
    async () => JSON.stringify(await canon.client.query(api.observations.forContact, { contactId })).includes(`Re: ${subject}`),
    30_000,
  );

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

  // Clean up connections.
  await canon.email.disconnect(mailbox._id);
  await canon.linkedin.disconnect(liMine.account._id);
});
