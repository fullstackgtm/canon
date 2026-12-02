// Unipile (Gmail + LinkedIn) end-to-end:
// - Zero-flaky Google OAuth: emailActions.startConnect -> Unipile twin creates hosted link ->
//   twin simulates Google login completion & POSTs /email/unipile/notify -> Canon verifies HMAC state,
//   reads back account from Unipile twin, binds Gmail mailbox, and registers webhooks.
// - Send email (sendToContact) & save draft (draftToContact) -> stateful Unipile twin records both,
//   visible in GET /api/v1/emails and GET /api/v1/drafts.
// - Inbound email reply webhook -> Unipile twin delivers mail_received -> Canon ingests reply.
// - LinkedIn hosted connect (linkedinActions.startConnect -> /linkedin/unipile/notify -> bound account).
import { test } from "node:test";
import assert from "node:assert/strict";
import { RISK_TEXT_VERSION } from "../../convex/lib/linkedin/risk.ts";
import { createDriver } from "./driver.ts";
import { runId, twinsUrl } from "./harness.ts";

test("Gmail & LinkedIn hosted connect, send email, save draft, and inbound reply through Unipile twin", { timeout: 120_000 }, async () => {
  const canon = createDriver();
  const id = runId();
  const senderEmail = `rep-${id}@twin.example`;
  const contactEmail = `prospect-${id}@buyer-${id}.example`;

  await canon.twins.reset({ unipile: {} });

  // Seed a Canon contact we'll email.
  const accRes = await canon.crm.upsertAccount({ name: `Mail Buyer ${id}`, domain: `buyer-${id}.example` }, `mail-acc-${id}`);
  const contactRes = await canon.crm.upsertContact(
    { fullName: `Jordan Prospect ${id}`, email: contactEmail, accountId: accRes.ids[0] },
    `mail-con-${id}`,
  );
  const contactId = contactRes.ids[0]!;

  // 1. Start Gmail hosted connect -> Unipile twin stores pending link -> simulate user finishing Google login.
  const gmailLink = await canon.email.startConnect("google");
  assert.ok(gmailLink.url && gmailLink.url.startsWith("https://"), "Unipile twin returned hosted Gmail login URL");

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
    from: { address: contactEmail, name: `Jordan Prospect ${id}` },
    subject: `Re: ${subject}`,
    body: "Sounds great, let's meet Thursday at 2pm.",
  });
  assert.equal(replyDelivery.webhookStatus, 200, "Canon accepted inbound mail_received webhook");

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
