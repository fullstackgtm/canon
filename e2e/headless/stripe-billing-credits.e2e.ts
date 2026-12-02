// CanonCRM Billing + Metronome Credits end-to-end & Stripe Webhook Race Conditions:
// - Credit pack Checkout -> Stripe twin marks session paid -> real HMAC-SHA256 signed webhook ->
//   Canon re-fetches session from Stripe twin, grants credits in ledger AND commits to Metronome twin.
// - Duplicate concurrent webhook race: two identical checkout.session.completed webhooks delivered
//   concurrently grant credits EXACTLY ONCE (idempotent ledger + Metronome 409 uniqueness_key).
// - Out-of-order subscription webhook race: a stale canceled event and an active event converge on
//   Stripe's authoritative current subscription state because Canon always re-reads from Stripe.
// - Unsigned/tampered webhook is refused with HTTP 400.
// - Billing Portal session creation succeeds against Stripe twin.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createDriver } from "./driver.ts";

test("Stripe billing credits purchase, Metronome commit, duplicate webhook race, and subscription convergence", { timeout: 120_000 }, async () => {
  const canon = createDriver();
  await canon.twins.reset({ stripe: {}, metronome: { preseedCatalog: true } });

  const before = await canon.stripe.creditsSummary();
  assert.ok(before && before.configured, "billing + metronome configured in E2E twin mode");
  const pack = before.packs[0];
  assert.ok(pack, "at least one credit pack defined");

  // 1. Start credit pack purchase -> creates Stripe Customer (with idempotency key) + Checkout Session.
  const { url } = await canon.stripe.buyCredits(pack.price);
  assert.ok(url && url.startsWith("https://checkout.stripe.com/"), "buyCredits returned Stripe checkout URL");

  const stripeState = await canon.twins.state("stripe");
  const session = stripeState.checkoutSessions.at(-1);
  assert.ok(session, "Checkout session recorded on Stripe twin");
  assert.equal(session.mode, "payment");
  assert.equal(session.payment_status, "unpaid");

  // 2. Tampered webhook signature MUST be rejected with 400.
  const badWebhook = await canon.twins.stripeDeliverWebhook({
    type: "checkout.session.completed",
    object: { id: session.id, object: "checkout.session" },
    signatureOverride: "t=1700000000,v1=0000000000000000000000000000000000000000000000000000000000000000",
  });
  assert.equal(badWebhook.status, 400, "invalid Stripe-Signature is rejected");

  // 3. Mark session paid on Stripe twin and fire TWO concurrent duplicate webhooks (race condition!).
  await canon.twins.stripePayCheckout(session.id, { webhookUrl: "" }); // mark paid only first
  const [w1, w2] = await Promise.all([
    canon.twins.stripeDeliverWebhook({
      type: "checkout.session.completed",
      object: { id: session.id, object: "checkout.session" },
    }),
    canon.twins.stripeDeliverWebhook({
      type: "checkout.session.completed",
      object: { id: session.id, object: "checkout.session" },
    }),
  ]);
  assert.equal(w1.status, 200);
  assert.equal(w2.status, 200);

  // Credits must be granted EXACTLY ONCE (not doubled by the concurrent duplicate webhooks!).
  const after = await canon.stripe.creditsSummary();
  assert.ok(after);
  assert.equal(after.balance - before.balance, pack.credits, "concurrent duplicate webhooks grant credits exactly once");

  // Metronome twin must hold the workspace's customer, contract, and exactly one prepaid commit for this session.
  const metroState = await canon.twins.state("metronome");
  assert.ok(metroState.customers.length >= 1, "Metronome customer created");
  assert.ok(metroState.contracts.length >= 1, "Metronome contract created");
  const commits = metroState.contracts.flatMap((c: { commits: Array<{ uniquenessKey: string; amount: number }> }) => c.commits);
  const matchingCommits = commits.filter((cm: { uniquenessKey: string }) => cm.uniquenessKey === session.id);
  assert.equal(matchingCommits.length, 1, "Metronome recorded exactly one prepaid commit despite duplicate webhooks");
  assert.equal(matchingCommits[0].amount, pack.credits);

  // 4. Out-of-order Stripe subscription webhooks converge on Stripe's live authoritative state.
  const customerId = session.customer as string;
  const sub = await canon.twins.stripeAddSubscription({ customer: customerId, status: "active", priceId: "price_starter" });
  const subEvent = await canon.twins.stripeDeliverWebhook({
    type: "customer.subscription.updated",
    object: { id: sub.id, status: "canceled" }, // stale body; Canon MUST re-read live "active" from Stripe twin
  });
  assert.equal(subEvent.status, 200);
  const billingActive = await canon.stripe.billingSummary();
  assert.equal(billingActive?.status, "active", "Canon converged on Stripe live state rather than trusting stale event body");

  // Now cancel in Stripe twin and deliver webhook -> Canon updates cleanly to canceled.
  await canon.twins.stripePatchSubscription(sub.id, { status: "canceled" });
  const cancelEvent = await canon.twins.stripeDeliverWebhook({
    type: "customer.subscription.deleted",
    object: { id: sub.id },
  });
  assert.equal(cancelEvent.status, 200);
  const billingCanceled = await canon.stripe.billingSummary();
  assert.equal(billingCanceled?.status, "canceled");

  // 5. Billing Portal session opens cleanly against Stripe twin.
  const portal = await canon.stripe.openPortal();
  assert.ok(portal.url && portal.url.startsWith("https://billing.stripe.com/"), "Billing portal session created on Stripe twin");
});
