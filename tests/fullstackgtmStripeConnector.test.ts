import assert from "node:assert/strict";
import test from "node:test";
// createStripeConnector is not exported from the package index yet, so import
// it from the module directly.
import {
  createStripeConnector,
  fetchStripeRevenue,
} from "../engine/src/connectors/stripe.ts";
import { mergeSnapshots, type CanonicalGtmSnapshot } from "../engine/src/index.ts";

type StubCall = { url: string; init?: RequestInit };

function stubFetch() {
  const calls: StubCall[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });

    const respond = (body: unknown) =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });

    if (url.includes("/v1/customers")) {
      if (url.includes("starting_after=cus_2")) {
        // Second customers page, reached via has_more pagination.
        return respond({
          data: [{ id: "cus_3", name: null, email: "ops@Initech.com" }],
          has_more: false,
        });
      }
      return respond({
        data: [
          { id: "cus_1", name: "Globex Billing", email: "hank@globex.com" },
          // No email: must still become an account, but no contact, no domain.
          { id: "cus_2", name: null, email: null },
        ],
        has_more: true,
      });
    }
    if (url.includes("/v1/subscriptions")) {
      return respond({
        data: [
          {
            id: "sub_1",
            customer: "cus_1",
            status: "active",
            start_date: 1767225600, // 2026-01-01T00:00:00Z
            items: {
              data: [
                {
                  quantity: 2,
                  price: { id: "price_pro", nickname: "Pro Plan", unit_amount: 5000, currency: "usd" },
                },
                // No quantity: defaults to 1.
                { price: { id: "price_addon", nickname: null, unit_amount: 990, currency: "usd" } },
              ],
            },
          },
          {
            id: "sub_2",
            customer: "cus_3",
            status: "canceled",
            start_date: null,
            items: {
              data: [{ quantity: 1, price: { id: "price_basic", nickname: null, unit_amount: 1500, currency: "eur" } }],
            },
          },
        ],
        has_more: false,
      });
    }
    return new Response("no stub", { status: 404 });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

function makeConnector() {
  const { fetchImpl, calls } = stubFetch();
  const connector = createStripeConnector({ getApiKey: () => "sk_test_123", fetchImpl });
  return { connector, calls };
}

test("stripe connector maps customers and subscriptions with has_more pagination", async () => {
  const { connector, calls } = makeConnector();

  const snapshot = await connector.fetchSnapshot();

  assert.equal(snapshot.provider, "stripe");
  assert.deepEqual(snapshot.users, []);
  assert.deepEqual(snapshot.activities, []);

  // Pagination followed has_more with starting_after=<last id>.
  const customerCalls = calls.filter((call) => call.url.includes("/v1/customers"));
  assert.equal(customerCalls.length, 2);
  assert.match(customerCalls[1].url, /starting_after=cus_2/);
  assert.equal(snapshot.accounts.length, 3);

  const [globex, noEmail, initech] = snapshot.accounts;
  assert.equal(globex.id, "cus_1");
  assert.equal(globex.name, "Globex Billing");
  assert.equal(globex.domain, "globex.com");
  assert.deepEqual(globex.identities, [{ provider: "stripe", externalId: "cus_1" }]);
  assert.equal(noEmail.name, "Customer cus_2");
  assert.equal(initech.name, "ops@Initech.com"); // falls back to email
  assert.equal(initech.domain, "initech.com"); // domain lowercased

  // One contact per customer with an email.
  assert.equal(snapshot.contacts.length, 2);
  assert.equal(snapshot.contacts[0].id, "cus_1_contact");
  assert.equal(snapshot.contacts[0].accountId, "cus_1");
  assert.equal(snapshot.contacts[0].email, "hank@globex.com");
  assert.equal(snapshot.contacts[0].firstName, undefined);
  assert.equal(snapshot.contacts[0].lastName, undefined);

  assert.equal(snapshot.deals.length, 2);
  const [active, canceled] = snapshot.deals;
  assert.equal(active.name, "Subscription Pro Plan");
  assert.equal(active.accountId, "cus_1");
  // (5000 * 2 + 990 * 1) cents = 109.90 major units.
  assert.equal(active.amount, 109.9);
  assert.equal(active.currency, "USD");
  assert.equal(active.stage, "active");
  assert.equal(active.isClosed, true);
  assert.equal(active.isWon, true);
  assert.equal(active.closeDate, "2026-01-01");

  assert.equal(canceled.name, "Subscription price_basic"); // nickname missing -> price id
  assert.equal(canceled.amount, 15);
  assert.equal(canceled.currency, "EUR");
  assert.equal(canceled.isClosed, true);
  assert.equal(canceled.isWon, false);
  assert.equal(canceled.closeDate, undefined);

  assert.equal(
    calls.every(
      (call) =>
        (call.init?.headers as Record<string, string>).Authorization === "Bearer sk_test_123" &&
        call.url.startsWith("https://api.stripe.com/"),
    ),
    true,
  );
});

test("stripe customer without email yields an account but no contact and no domain", async () => {
  const { connector } = makeConnector();

  const snapshot = await connector.fetchSnapshot();
  const account = snapshot.accounts.find((candidate) => candidate.id === "cus_2");

  assert.ok(account);
  assert.equal(account.domain, undefined);
  assert.equal(
    snapshot.contacts.some((contact) => contact.accountId === "cus_2"),
    false,
  );
});

test("stripe connector skips every operation without calling the API", async () => {
  const { connector, calls } = makeConnector();

  const result = await connector.applyOperation!({
    id: "op_1",
    objectType: "deal",
    objectId: "sub_1",
    operation: "set_field",
    field: "stage",
    beforeValue: "active",
    afterValue: "canceled",
    reason: "test",
    riskLevel: "low",
    approvalRequired: true,
  });

  assert.deepEqual(result, {
    operationId: "op_1",
    status: "skipped",
    detail: "The stripe connector is read-only.",
  });
  assert.equal(calls.length, 0);
});

test("stripe fetchChanges sends created[gte] in unix seconds on list calls", async () => {
  const { fetchImpl, calls } = stubFetch();
  const connector = createStripeConnector({ getApiKey: () => "sk_test_123", fetchImpl });

  // 2026-01-01T00:00:00.000Z -> 1767225600 unix seconds.
  const since = "2026-01-01T00:00:00.000Z";
  const expectedGte = Math.floor(Date.parse(since) / 1000);
  assert.equal(expectedGte, 1767225600);

  const snapshot = await connector.fetchChanges!(since);
  assert.equal(snapshot.provider, "stripe");

  const customerCalls = calls.filter((call) => call.url.includes("/v1/customers"));
  const subscriptionCalls = calls.filter((call) => call.url.includes("/v1/subscriptions"));
  assert.ok(customerCalls.length >= 1);
  assert.ok(subscriptionCalls.length >= 1);

  // created[gte] is URL-encoded as created%5Bgte%5D; assert on the decoded form.
  for (const call of [...customerCalls, ...subscriptionCalls]) {
    const decoded = decodeURIComponent(call.url);
    assert.ok(
      decoded.includes(`created[gte]=${expectedGte}`),
      `expected created[gte]=${expectedGte} in ${decoded}`,
    );
  }
});

test("stripe fetchChanges rejects an invalid timestamp before any network call", async () => {
  const fetchBomb = (async () => {
    throw new Error("must not be called");
  }) as unknown as typeof fetch;
  const connector = createStripeConnector({ getApiKey: () => "sk_test_123", fetchImpl: fetchBomb });

  await assert.rejects(connector.fetchChanges!("not-a-date"), /Invalid since timestamp/);
});

test("stripe fetchSnapshot does not send a created filter", async () => {
  const { connector, calls } = makeConnector();
  await connector.fetchSnapshot();
  assert.equal(
    calls.every((call) => !call.url.includes("created")),
    true,
  );
});

// ---------------------------------------------------------------------------
// fetchStripeRevenue (the revenue contract import and `backfill stripe` read path)

test("fetchStripeRevenue reads every subscription and invoice, cents to major units, dates as days", async () => {
  const calls: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    const respond = (data: unknown[]) => new Response(JSON.stringify({ data, has_more: false }), { status: 200 });
    if (url.includes("/v1/subscriptions")) {
      return respond([
        {
          id: "sub_1",
          status: "canceled",
          start_date: 1767225600,
          ended_at: 1782864000,
          customer: { id: "cus_1", name: "Globex", email: "a@Globex.com" },
          items: { data: [
            { quantity: 3, price: { id: "price_1", unit_amount: 2500, currency: "usd", product: { name: "Seat" }, recurring: { interval: "month", interval_count: 1 } } },
            { price: { id: "price_m", unit_amount: 200, currency: "usd", nickname: "API calls", recurring: { interval: "month", usage_type: "metered" } } },
          ] },
        },
      ]);
    }
    return respond([
      // Newer API versions move the subscription under parent.subscription_details.
      { id: "in_1", parent: { subscription_details: { subscription: "sub_1" } }, status: "open", amount_due: 7500, amount_paid: 0, amount_remaining: 7500, currency: "usd", created: 1767225600, due_date: 1768435200, customer: "cus_1", customer_name: "Globex", customer_email: "a@globex.com" },
      // Marked paid outside Stripe (a wire): Stripe reports amount_paid 0 and keeps amount_remaining.
      { id: "in_2", lines: { data: [{ type: "subscription", amount: 5000, proration: false }, { type: "invoiceitem", amount: 2500 }] }, status: "paid", paid_out_of_band: true, amount_due: 7500, amount_paid: 0, amount_remaining: 7500, currency: "usd", created: 1769904000, customer: "cus_1" },
      { amount_due: 1 },
    ]);
  }) as typeof fetch;

  const { subscriptions, invoices } = await fetchStripeRevenue({ getApiKey: () => "rk_test", fetchImpl });
  assert.ok(calls.some((url) => url.includes("/v1/subscriptions?status=all")));
  assert.ok(calls.some((url) => url.includes("/v1/invoices?limit=100")));
  assert.equal(calls.some((url) => url.includes("status=paid")), false, "every invoice status, not only paid");
  assert.deepEqual(subscriptions, [
    {
      customerId: "cus_1",
      customerName: "Globex",
      customerEmail: "a@Globex.com",
      customerDomain: "globex.com",
      id: "sub_1",
      status: "canceled",
      startDate: "2026-01-01",
      endDate: "2026-07-01",
      currency: "USD",
      lines: [
        { priceId: "price_1", product: "Seat", quantity: 3, unitAmount: 25, interval: "month", intervalCount: 1 },
        // Metered: the 2.00 usage rate is not a monthly commitment.
        { priceId: "price_m", product: "API calls", quantity: 1, unitAmount: undefined, interval: "month", intervalCount: undefined },
      ],
    },
  ]);
  assert.equal(invoices.length, 2);
  assert.deepEqual([invoices[1].amountPaid, invoices[1].amountRemaining, invoices[1].recurringAmount], [75, 0, 50]);
  assert.equal(invoices[0].subscriptionId, "sub_1");
  assert.equal(invoices[0].amountDue, 75);
  assert.equal(invoices[0].amountRemaining, 75);
  assert.equal(invoices[0].dueDate, "2026-01-15");
  assert.equal(invoices[0].customerDomain, "globex.com");
});

test("stripe snapshot merges with a CRM snapshot by account domain", async () => {
  const { connector } = makeConnector();
  const stripeSnapshot = await connector.fetchSnapshot();

  const hubspotSnapshot: CanonicalGtmSnapshot = {
    generatedAt: "2026-06-09T00:00:00.000Z",
    provider: "hubspot",
    users: [],
    accounts: [
      {
        id: "1001",
        provider: "hubspot",
        crmId: "1001",
        identities: [{ provider: "hubspot", externalId: "1001" }],
        name: "Globex",
        domain: "globex.com",
      },
    ],
    contacts: [],
    deals: [],
    activities: [],
  };

  const { snapshot: merged, report } = mergeSnapshots([hubspotSnapshot, stripeSnapshot]);

  // hubspot:1001 absorbed stripe:cus_1; cus_2 and cus_3 stay separate.
  assert.equal(merged.accounts.length, 3);
  const globex = merged.accounts.find((account) => account.id === "hubspot:1001");
  assert.ok(globex);
  assert.equal(globex.identities?.length, 2);
  assert.deepEqual(globex.identities, [
    { provider: "hubspot", externalId: "1001" },
    { provider: "stripe", externalId: "cus_1" },
  ]);
  assert.equal(
    report.matches.some(
      (match) => match.type === "account" && match.matchedBy === "domain",
    ),
    true,
  );
  // The stripe subscription deal re-points at the merged account.
  const dealForGlobex = merged.deals.find((deal) => deal.id === "stripe:sub_1");
  assert.equal(dealForGlobex?.accountId, "hubspot:1001");
});

test("bookingDeal names the deal by customer, books MRR in cents and skips free-mail domains", async () => {
  const { bookingDeal, bookingCompany } = await import("../engine/src/revenueContracts.ts");
  const base = { customerName: "Acme", customerDomain: "acme.io", startDate: "2026-03-01", currency: "usd", mrr: 2500.5, arr: 30006, billingInterval: "month" };
  const out = bookingDeal(base);
  assert.ok(out.ok);
  assert.deepEqual(out.deal, { name: "Acme · Stripe monthly subscription", closeDate: "2026-03-01", dealType: "new_business", currency: "USD", amountCents: 250050, mrrCents: 250050, arrCents: 3000600 });
  assert.equal(bookingDeal({ ...base, billingInterval: "3 month" }).ok && (bookingDeal({ ...base, billingInterval: "3 month" }) as { deal: { name: string } }).deal.name, "Acme · Stripe every 3 months subscription");
  assert.equal((bookingDeal({ ...base, endDate: "2027-03-01" }) as { deal: { contractLengthMonths?: number } }).deal.contractLengthMonths, 12);
  assert.deepEqual(bookingDeal({ ...base, startDate: undefined }), { ok: false, reason: "The subscription has no start date" });
  assert.deepEqual(bookingCompany({ customerName: "Jo", customerDomain: "gmail.com" }), { name: "Jo" });
  assert.deepEqual(bookingCompany({ customerDomain: "acme.io" }), { name: "acme.io", domain: "acme.io" });
});

test("booking follows what was sold and paid: opening MRR, invoices marked paid, overlapping one-off invoices, renewals", async () => {
  const { buildRevenueContracts, bookingDeal } = await import("../engine/src/revenueContracts.ts");
  const sub = (id: string, startDate: string, endDate: string | undefined, unitAmount: number) => ({
    id, status: endDate ? "canceled" : "active", customerId: "cus_c", customerName: "Convoso", startDate, endDate,
    lines: [{ quantity: 1, unitAmount, interval: "month" }],
  });
  const inv = (id: string, periodStart: string, amountDue: number, subscriptionId?: string, status = "paid") => ({
    id, customerId: "cus_c", customerName: "Convoso", subscriptionId, status, amountDue, amountPaid: status === "paid" ? amountDue : 0, amountRemaining: status === "paid" ? 0 : amountDue, periodStart,
  });
  const { contracts, unattached } = buildRevenueContracts(
    [sub("sub_old", "2024-05-23", "2024-07-01", 5500), sub("sub_new", "2026-03-06", "2026-10-09", 5000)],
    [
      inv("in_1", "2024-05-24", 5500, "sub_old"),
      inv("in_2", "2026-03-06", 25000, "sub_new"),
      inv("in_3", "2026-04-06", 25000, "sub_new"),
      inv("in_4", "2026-06-06", 15000), // no subscription, inside sub_new's term
      inv("in_5", "2024-08-22", 5500), // no subscription, after sub_old ended
      inv("in_6", "2026-07-06", 25000, "sub_new", "void"),
    ],
  );
  const byId = Object.fromEntries(contracts.map((c) => [c.stripeSubscriptionId, c]));
  // Sold at $25,000/mo though the price today is $5,000.
  assert.equal(byId.sub_new!.mrr, 25000);
  assert.equal(byId.sub_new!.collected, 65000);
  assert.ok(byId.sub_new!.invoiceIds.includes("in_4"));
  assert.deepEqual(unattached.map((i) => i.id), ["in_5"]);
  assert.equal(byId.sub_old!.renewal, false);
  assert.equal(byId.sub_new!.renewal, true);
  const deal = bookingDeal(byId.sub_new!);
  assert.ok(deal.ok);
  assert.equal(deal.deal.dealType, "renewal");
  assert.equal(deal.deal.amountCents, 2500000);
});

test("opening MRR counts recurring lines only: a setup fee or a proration-only first invoice is not monthly revenue", async () => {
  const { buildRevenueContracts } = await import("../engine/src/revenueContracts.ts");
  const sub = { id: "sub_s", status: "active", customerId: "cus_s", startDate: "2026-01-01", lines: [{ quantity: 1, unitAmount: 100, interval: "month" }] };
  const paid = (id: string, periodStart: string, amountDue: number, recurringAmount: number) =>
    ({ id, subscriptionId: "sub_s", customerId: "cus_s", status: "paid", amountDue, amountPaid: amountDue, amountRemaining: 0, recurringAmount, periodStart });
  const { contracts } = buildRevenueContracts([sub], [paid("in_a", "2026-01-01", 40, 0), paid("in_b", "2026-01-15", 300, 100)]);
  assert.equal(contracts[0]!.mrr, 100);
});
