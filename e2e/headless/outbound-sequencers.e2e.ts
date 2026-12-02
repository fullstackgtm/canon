// Outbound Sequencers (Instantly + Smartlead), Explee Hot-Leads feed, and Postmark Inbound BCC
// Email Logging end-to-end against stateful digital twins.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createDriver } from "./driver.ts";
import { runId } from "./harness.ts";

test("Instantly & Smartlead connect/push, Explee hot-leads sync, and Postmark inbound email logging", { timeout: 120_000 }, async () => {
  const canon = createDriver();
  const id = runId();
  const leadEmail = `outbound-${id}@seq-${id}.example`;
  const hotEmail = `hot-${id}@explee-${id}.example`;

  await canon.twins.reset({
    outbound: {
      instantly: {
        campaigns: [{ id: `camp-inst-${id}`, name: `Instantly Campaign ${id}`, status: 1 }],
      },
      smartlead: {
        campaigns: [{ id: "777", name: `Smartlead Campaign ${id}`, status: "ACTIVE" }],
      },
      explee: {
        projects: [{ id: 42, domain: "twin.example" }],
        hotLeads: [
          {
            personId: `exp_${id}_1`,
            campaignId: 42,
            name: `Taylor Hot ${id}`,
            email: hotEmail,
            jobTitle: "CRO",
            companyName: `Explee Co ${id}`,
            companyDomain: `explee-${id}.example`,
            whyHot: "We are actively evaluating CRMs this month — let's talk Tuesday.",
          },
        ],
      },
    },
  });

  // Seed a contact for sequencer push & BCC email log.
  const acc = await canon.crm.upsertAccount({ name: `Seq Account ${id}`, domain: `seq-${id}.example` }, `seq-acc-${id}`);
  await canon.crm.upsertContact(
    { fullName: `Morgan Lead ${id}`, email: leadEmail, title: "VP Sales", accountId: acc.ids[0] },
    `seq-con-${id}`,
  );

  // 1. Instantly: connect -> list campaigns -> create audience -> push -> verify in twin state.
  await canon.outbound.connectSequencer({ provider: "instantly", apiKey: `inst_key_${id}` });
  const instCampaigns = (await canon.outbound.campaigns("instantly")) as Array<{ id: string; name: string }>;
  assert.ok(instCampaigns.some((c) => c.id === `camp-inst-${id}`), "listed Instantly campaign from twin");

  const audienceId = (await canon.outbound.createAudience({
    name: `Twin Audience ${id}`,
    filter: [{ field: "email", op: "eq", value: leadEmail }],
  })) as string;
  const pushed = await canon.outbound.pushAudience({
    audienceId,
    campaignId: `camp-inst-${id}`,
    expectToSend: 1,
    provider: "instantly",
  });
  assert.equal(pushed.sent, 1, "pushed 1 contact to Instantly twin");

  const outState = await canon.twins.state("outbound");
  assert.ok(
    outState.instantly.leads.some((l: { email: string; campaignId: string }) => l.email === leadEmail && l.campaignId === `camp-inst-${id}`),
    "lead stored in Instantly twin",
  );

  // 2. Smartlead: connect -> list campaigns -> push same audience to Smartlead.
  await canon.outbound.connectSequencer({ provider: "smartlead", apiKey: `sl_key_${id}` });
  const slCampaigns = (await canon.outbound.campaigns("smartlead")) as Array<{ id: string; name: string }>;
  assert.ok(slCampaigns.some((c) => c.id === "777"), "listed Smartlead campaign from twin");
  const pushedSl = await canon.outbound.pushAudience({
    audienceId,
    campaignId: "777",
    expectToSend: 1,
    provider: "smartlead",
  });
  assert.equal(pushedSl.sent, 1, "pushed 1 contact to Smartlead twin");

  // 3. Explee: connect -> sync hot leads -> contact created in Canon -> incremental sync picks up new lead.
  await canon.outbound.connectExplee(`explee_key_${id}`);
  const importedHot = await canon.eventually(
    "Explee hot lead imported into Canon contacts",
    async () => (await canon.crm.findContacts(hotEmail)).find((c) => c.email === hotEmail),
    60_000,
  );
  assert.ok(importedHot);

  // 4. Postmark inbound BCC email logging: get user's BCC address -> deliver inbound webhook from twin -> 200!
  let logInfo = (await canon.email.loggingMine()) as { address?: string | null } | null;
  if (!logInfo?.address) {
    await canon.email.regenerateLogging();
    logInfo = (await canon.email.loggingMine()) as { address?: string | null } | null;
  }
  assert.ok(logInfo?.address, "workspace member has a BCC email-logging address");

  const pmWebhook = await canon.twins.postmarkDeliverInbound({
    from: "founder@fullstackgtm.demo",
    to: leadEmail,
    bcc: logInfo.address,
    subject: `Proposal ${id}`,
    textBody: "Attached is the Q1 proposal we discussed.",
  });
  assert.equal(pmWebhook.status, 200, `Postmark inbound webhook failed: ${pmWebhook.body}`);

  // Unauthorized Postmark webhook must be refused with 401.
  const badPm = await canon.twins.postmarkDeliverInbound({
    from: "founder@fullstackgtm.demo",
    to: leadEmail,
    bcc: logInfo.address,
    subject: "Bad Auth",
    textBody: "Should fail",
    secret: "wrong_secret",
  });
  assert.equal(badPm.status, 401, "wrong EMAIL_LOG_SECRET refused");

  await canon.outbound.disconnectSequencer("instantly");
  await canon.outbound.disconnectSequencer("smartlead");
  await canon.outbound.disconnectExplee();
});
