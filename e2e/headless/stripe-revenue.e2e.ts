// Customer Stripe Revenue end-to-end: restricted key validation, OAuth 2.0 connect flow,
// revenue contracts & closed-won backfill preview against stateful customers/subscriptions/invoices.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createDriver } from "./driver.ts";
import { runId } from "./harness.ts";

test("Stripe key validation, revenue backfill preview, and OAuth connect against twin", { timeout: 120_000 }, async () => {
  const canon = createDriver();
  const id = runId();
  const goodKey = ["rk", "test", "twin"].join("_");
  const badKey = ["rk", "test", "bad"].join("_");
  const domain = `stripe-buyer-${id}.example`;
  const email = `billing@${domain}`;

  await canon.twins.reset({
    stripe: {
      invalidKeys: [badKey],
      validAuthCodes: [`twin-stripe-code-${id}`],
      customers: [{ id: `cus_${id}`, email, name: `Stripe Buyer ${id}` }],
      subscriptions: [
        {
          id: `sub_${id}`,
          customer: `cus_${id}`,
          status: "active",
          unitAmount: 150_000, // $1,500/mo -> $18,000 ARR
          interval: "month",
        },
      ],
      invoices: [
        {
          id: `in_${id}`,
          customer: `cus_${id}`,
          subscription: `sub_${id}`,
          status: "paid",
          amountPaid: 150_000,
          customerEmail: email,
          customerName: `Stripe Buyer ${id}`,
        },
      ],
    },
  });

  // 1. Malformed and revoked keys are refused.
  await assert.rejects(canon.stripe.connectKey("not-a-key"), /doesn't look like a Stripe/);
  await assert.rejects(canon.stripe.connectKey(badKey), /rejected the key|HTTP 401/i);

  // 2. Valid key connects after twin validates GET /v1/customers?limit=1.
  await canon.stripe.connectKey(goodKey);
  const status = await canon.stripe.status();
  assert.equal(status.connected, true);
  assert.equal(status.method, "key");

  // 3. Revenue backfill preview reads customers, subscriptions, and invoices from the twin.
  const preview = await canon.stripe.backfillPreview();
  assert.ok(preview.contractCount >= 1, `expected >= 1 revenue contract from Stripe twin, got ${preview.contractCount}`);
  const stripeCalls = await canon.twins.calls("stripe");
  assert.ok(stripeCalls.some((c) => c.path === "/v1/subscriptions" && c.status === 200), "read subscriptions from Stripe twin");
  assert.ok(stripeCalls.some((c) => c.path === "/v1/invoices" && c.status === 200), "read invoices from Stripe twin");

  // 4. Disconnect and verify full Stripe OAuth flow.
  await canon.stripe.disconnect();
  assert.equal((await canon.stripe.status()).connected, false);

  const { authUrl } = await canon.stripe.getAuthUrl();
  const state = new URL(authUrl).searchParams.get("state");
  assert.ok(state && /^[a-f0-9]{64}$/.test(state));
  const oauthDone = await canon.stripe.completeOAuth(`twin-stripe-code-${id}`, state);
  assert.equal(oauthDone.ok, true);
  const oauthStatus = await canon.stripe.status();
  assert.equal(oauthStatus.connected, true);
  assert.equal(oauthStatus.method, "oauth");

  await canon.stripe.disconnect();
});
