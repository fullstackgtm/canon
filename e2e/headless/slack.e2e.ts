// Slack end-to-end (the tweet's canonical example): Canon posts through Slack incoming webhook ->
// stateful Slack twin records the message -> immediately queryable via Slack Web API
// conversations.history AND search.messages.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createDriver } from "./driver.ts";
import { runId, twinsUrl } from "./harness.ts";

test("Slack incoming webhook connects, delivers test message, and is searchable in Slack twin", { timeout: 60_000 }, async () => {
  const canon = createDriver();
  const id = runId();
  await canon.twins.reset({ slack: { channels: [{ id: "C_WEBHOOKS", name: "webhooks" }] } });

  // Non-Slack URLs are rejected.
  await assert.rejects(canon.slack.connect("https://evil.example/hook"), /Slack incoming webhook/i);

  // Connect real-shaped https://hooks.slack.com/services/... URL (rerouted to Slack twin by twinFetch).
  const webhookUrl = `https://hooks.slack.com/services/T_TWIN/B_CANON/secret_${id}`;
  await canon.slack.connect(webhookUrl);
  assert.equal((await canon.slack.status()).connected, true);

  // Send test message through Canon -> pinnedIntegrationFetch -> Slack twin.
  const delivered = await canon.slack.sendTest();
  assert.equal(delivered.ok, true, `Slack test delivery failed: ${JSON.stringify(delivered)}`);

  // Verify full statefulness: the message posted via webhook is immediately visible in Slack's
  // conversations.history AND search.messages Web API endpoints!
  const authHeader = { Authorization: `Bearer ${["xoxb", "twin", "check"].join("-")}` };
  const historyRes = await fetch(`${twinsUrl()}/slack/api/conversations.history?channel=C_WEBHOOKS`, { headers: authHeader });
  const history = (await historyRes.json()) as { ok: boolean; messages: Array<{ text: string }> };
  assert.equal(history.ok, true);
  assert.ok(history.messages.some((m) => m.text.includes("Canon test message")), "posted message visible in conversations.history");

  const searchRes = await fetch(`${twinsUrl()}/slack/api/search.messages?query=${encodeURIComponent("agent turn notifications")}`, {
    headers: authHeader,
  });
  const search = (await searchRes.json()) as { ok: boolean; messages: { total: number; matches: Array<{ text: string }> } };
  assert.equal(search.ok, true);
  assert.ok(search.messages.total >= 1, "posted message immediately searchable via search.messages");

  // Disconnect clears Slack integration and blocks future sends.
  await canon.slack.disconnect();
  assert.equal((await canon.slack.status()).connected, false);
  await assert.rejects(canon.slack.sendTest(), /not connected/i);
});
