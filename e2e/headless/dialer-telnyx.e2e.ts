// Telnyx Dialer end-to-end: real Telnyx Call Control v2 API calls routed to Telnyx twin + real
// Ed25519-signed Call Control webhooks delivered to `/telnyx/webhook` (and tampered signature
// rejected with 401).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createDriver } from "./driver.ts";
import { runId } from "./harness.ts";

test("Telnyx dialer places calls against twin and verifies Ed25519-signed call lifecycle webhooks", { timeout: 90_000 }, async () => {
  const canon = createDriver();
  const id = runId();
  const suffix = String(Number(id.slice(-4)) || 1234).padStart(4, "0");
  const callerNumber = `+1415555${suffix}`;

  await canon.twins.reset({ telnyx: {} });

  // End any leftover session from an earlier run.
  await canon.dialer.endSession().catch(() => {});

  // Add a workspace caller ID number if needed and start a phone session.
  const initialState = (await canon.dialer.state()) as { numbers?: Array<{ _id: string; number: string }> };
  let numberId = initialState?.numbers?.[0]?._id;
  if (!numberId) {
    numberId = (await canon.dialer.addNumber(callerNumber, `Twin Line ${id}`)) as string;
  }

  await canon.dialer.startSession({ agentPhone: "+14155550199", numberId, audio: "phone" });

  // Wait for Canon's scheduled dialAgent action to place POST /v2/calls on the Telnyx twin.
  const agentCall = await canon.eventually(
    "Telnyx twin received agent leg POST /v2/calls",
    async () => {
      const st = await canon.twins.state("telnyx");
      return st.calls.find((c: { to: string }) => c.to === "+14155550199");
    },
    30_000,
  );
  assert.ok(agentCall.call_control_id, "Telnyx twin created agent call leg");
  assert.ok(agentCall.client_state, "Canon attached encoded LegState in client_state");

  // 1. Tampered Ed25519 signature MUST be rejected with 401.
  const tampered = await canon.twins.telnyxDeliverWebhook({
    eventType: "call.answered",
    callControlId: agentCall.call_control_id,
    tamperSignature: true,
  });
  assert.equal(tampered.status, 401, "tampered Telnyx Ed25519 signature rejected");

  // 2. Valid Ed25519-signed call.answered transitions the dialer session to ready!
  const answered = await canon.twins.telnyxDeliverWebhook({
    eventType: "call.answered",
    callControlId: agentCall.call_control_id,
  });
  assert.equal(answered.status, 200, `valid Telnyx webhook failed: ${answered.body}`);

  const readyState = await canon.eventually(
    "dialer session ready after agent answered",
    async () => {
      const st = (await canon.dialer.state()) as { session?: { status: string } | null };
      return st?.session?.status === "ready" ? st : null;
    },
    15_000,
  );
  assert.ok(readyState);

  // 3. End session -> Canon calls POST /v2/calls/:id/actions/hangup on Telnyx twin -> deliver hangup webhook.
  await canon.dialer.endSession();
  await canon.eventually(
    "Telnyx twin received hangup command",
    async () => {
      const st = await canon.twins.state("telnyx");
      const leg = st.calls.find((c: { call_control_id: string }) => c.call_control_id === agentCall.call_control_id);
      return leg?.status === "hung_up" ? leg : null;
    },
    15_000,
  );
  const hungUp = await canon.twins.telnyxDeliverWebhook({
    eventType: "call.hangup",
    callControlId: agentCall.call_control_id,
    hangupCause: "normal_clearing",
  });
  assert.equal(hungUp.status, 200);
});
