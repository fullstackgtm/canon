import type {
  CanonicalAccount,
  CanonicalContact,
  CanonicalDeal,
  CanonicalGtmSnapshot,
  GtmConnector,
  PatchOperation,
  PatchOperationResult,
} from "../types.ts";
import type {
  StripeRevenueCustomer,
  StripeRevenueInvoice,
  StripeRevenueLine,
  StripeRevenueSubscription,
} from "../revenueContracts.ts";
import { STRIPE_SNAPSHOT_STAGES, type ProgressEmitter } from "../progress.ts";

const DEFAULT_API_BASE_URL = "https://api.stripe.com";

export type StripeConnectorOptions = {
  /** Stripe secret key (sk_...) or restricted key. */
  getApiKey: () => string | Promise<string>;
  apiBaseUrl?: string;
  /** Injectable fetch for testing. */
  fetchImpl?: typeof fetch;
  /**
   * Shared progress vocabulary (src/progress.ts): the snapshot pull emits a
   * `stage` per collection (customers, subscriptions) and an `items`
   * heartbeat per page. Presentation-only — errors are swallowed.
   */
  progress?: ProgressEmitter;
};

// Module-scope request/list (parameterized by options) so the connector
// factory and fetchStripeRevenue share one implementation.
async function stripeRequest(options: StripeConnectorOptions, path: string): Promise<any> {
  const baseUrl = (options.apiBaseUrl ?? DEFAULT_API_BASE_URL).replace(/\/$/, "");
  const fetchImpl = options.fetchImpl ?? fetch;
  const apiKey = await options.getApiKey();
  const response = await fetchImpl(`${baseUrl}${path}`, {
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  if (!response.ok) {
    // Status line only — the body can echo request details bound to a live
    // billing key, and these errors land in scheduled-run records.
    await response.text().catch(() => undefined);
    throw new Error(`Stripe API error ${response.status}. Check the restricted key and request.`);
  }
  return response.json();
}

/** Stripe list pagination: follow `has_more` with `starting_after=<last id>`. */
async function stripeList(
  options: StripeConnectorOptions,
  path: string,
  onPage?: (fetched: number) => void,
): Promise<any[]> {
  const results: any[] = [];
  let startingAfter: string | undefined;
  do {
    const separator = path.includes("?") ? "&" : "?";
    const data = await stripeRequest(
      options,
      `${path}${startingAfter ? `${separator}starting_after=${encodeURIComponent(startingAfter)}` : ""}`,
    );
    const page: any[] = data.data ?? [];
    results.push(...page);
    try {
      onPage?.(results.length);
    } catch {
      // progress is presentation-only; never let it fail a pull
    }
    startingAfter =
      data.has_more === true && page.length > 0 ? String(page.at(-1).id) : undefined;
  } while (startingAfter);
  return results;
}

/**
 * Read-only billing connector for Stripe — the first non-CRM connector,
 * proving the GtmConnector contract generalizes to billing systems.
 *
 * Semantics:
 * - READ-ONLY: `applyOperation` always returns a `skipped` result and never
 *   writes to Stripe; `readField` is intentionally not implemented, so apply
 *   orchestration treats every field as unreadable rather than guessing.
 * - Customers map to canonical accounts, plus a canonical contact when the
 *   customer has an email address.
 * - Subscriptions map to canonical deals: active/trialing subscriptions are
 *   closed-won, canceled/incomplete_expired/unpaid are closed-lost, and
 *   anything else (e.g. past_due, incomplete) is still open.
 * - Stripe amounts are minor units (cents); the canonical model uses major
 *   units, so amounts are divided by 100 at this boundary.
 * - Billing systems have no sales users and no activities, so both
 *   collections are always empty.
 */
export function createStripeConnector(options: StripeConnectorOptions): GtmConnector {
  const list = (path: string, onPage?: (fetched: number) => void) =>
    stripeList(options, path, onPage);
  // Shared progress vocabulary: stage per collection, items per page.
  const pullStage = (stage: (typeof STRIPE_SNAPSHOT_STAGES)[number]) =>
    options.progress?.stage(
      stage,
      STRIPE_SNAPSHOT_STAGES.indexOf(stage),
      STRIPE_SNAPSHOT_STAGES.length,
    );
  const pullItems = (fetched: number) => options.progress?.items(fetched);

  async function assembleSnapshot(createdGte?: number): Promise<CanonicalGtmSnapshot> {
    // Stripe filters list endpoints on the integer `created` field via
    // created[gte]=<unix seconds>; omitted on a full snapshot.
    const createdFilter =
      createdGte === undefined ? "" : `&created[gte]=${createdGte}`;
    pullStage("customers");
    const customers = await list(`/v1/customers?limit=100${createdFilter}`, pullItems);
    const accounts: CanonicalAccount[] = [];
    const contacts: CanonicalContact[] = [];
    for (const customer of customers) {
      if (!customer.id) continue;
      const id = String(customer.id);
      const email = stringOrUndefined(customer.email);
      // The email domain is the cross-system match key: mergeSnapshots
      // collapses this billing account onto the same company's CRM account
      // by domain, so revenue data lands on the right merged record.
      const domain = email?.includes("@") ? email.split("@").at(-1)!.toLowerCase() : undefined;
      accounts.push({
        id,
        provider: "stripe",
        crmId: id,
        identities: [{ provider: "stripe", externalId: id }],
        name: stringOrUndefined(customer.name) ?? email ?? `Customer ${id}`,
        domain,
        raw: customer,
      });
      if (email) {
        // Stripe customers carry a single billing email, not split names;
        // name parts stay undefined so merge-by-email can fill them in.
        contacts.push({
          id: `${id}_contact`,
          provider: "stripe",
          crmId: id,
          identities: [{ provider: "stripe", externalId: id }],
          accountId: id,
          email,
          raw: customer,
        });
      }
    }

    pullStage("subscriptions");
    const subscriptions = await list(
      `/v1/subscriptions?status=all&limit=100${createdFilter}`,
      pullItems,
    );
    const deals: CanonicalDeal[] = subscriptions
      .filter((subscription) => subscription.id)
      .map((subscription) => {
        const id = String(subscription.id);
        const items: any[] = subscription.items?.data ?? [];
        const firstPrice = items[0]?.price;
        const status = stringOrUndefined(subscription.status);
        const isWon = status === "active" || status === "trialing";
        const isLost =
          status === "canceled" || status === "incomplete_expired" || status === "unpaid";
        // Stripe prices are minor units (cents); canonical amounts are major
        // units. Metered/tiered prices have a null unit_amount — their value
        // isn't knowable from the subscription alone, so leave the amount
        // undefined rather than understating it as 0 (an amountless deal the
        // audit can flag, instead of a silently wrong number).
        const hasUnpricedItem = items.some(
          (item) => numberOrUndefined(item.price?.unit_amount) === undefined,
        );
        const amountCents = hasUnpricedItem
          ? undefined
          : items.reduce(
              (sum, item) =>
                sum +
                (numberOrUndefined(item.price?.unit_amount) ?? 0) *
                  (numberOrUndefined(item.quantity) ?? 1),
              0,
            );
        return {
          id,
          provider: "stripe",
          crmId: id,
          identities: [{ provider: "stripe", externalId: id }],
          accountId: stringOrUndefined(subscription.customer),
          name: `Subscription ${firstPrice?.nickname ?? firstPrice?.id ?? id}`,
          amount: amountCents === undefined ? undefined : amountCents / 100,
          currency: stringOrUndefined(firstPrice?.currency)?.toUpperCase(),
          stage: status,
          isClosed: isWon || isLost,
          isWon,
          closeDate:
            typeof subscription.start_date === "number"
              ? new Date(subscription.start_date * 1000).toISOString().split("T")[0]
              : undefined,
          raw: subscription,
        };
      });

    // Deliver any throttled trailing items heartbeat before the pull returns.
    options.progress?.flush();

    return {
      generatedAt: new Date().toISOString(),
      provider: "stripe",
      // Billing systems have neither sales users nor activities.
      users: [],
      accounts,
      contacts,
      deals,
      activities: [],
    };
  }

  async function fetchSnapshot(): Promise<CanonicalGtmSnapshot> {
    return assembleSnapshot();
  }

  /**
   * Customers and subscriptions created since `sinceIso`. Stripe filters on the
   * integer `created` field (unix seconds), so the ISO timestamp is converted
   * to unix seconds for the `created[gte]` query param. Note this catches
   * newly-created records only, not status changes on existing ones.
   */
  async function fetchChanges(sinceIso: string): Promise<CanonicalGtmSnapshot> {
    const sinceMs = Date.parse(sinceIso);
    if (!Number.isFinite(sinceMs)) throw new Error(`Invalid since timestamp: ${sinceIso}`);
    return assembleSnapshot(Math.floor(sinceMs / 1000));
  }

  async function applyOperation(operation: PatchOperation): Promise<PatchOperationResult> {
    return {
      operationId: operation.id,
      status: "skipped",
      detail: "The stripe connector is read-only.",
    };
  }

  return {
    provider: "stripe",
    fetchSnapshot,
    fetchChanges,
    applyOperation,
  };
}

function isoDay(seconds: unknown): string | undefined {
  const value = numberOrUndefined(seconds);
  return value === undefined ? undefined : new Date(value * 1000).toISOString().split("T")[0];
}

function customerFields(customerField: unknown, flat: { name?: unknown; email?: unknown }): StripeRevenueCustomer {
  const customer = customerField as any;
  const isObject = typeof customer === "object" && customer !== null;
  const customerId = typeof customer === "string" ? customer : stringOrUndefined(customer?.id);
  const customerName = (isObject ? stringOrUndefined(customer.name) : undefined) ?? stringOrUndefined(flat.name);
  const customerEmail = (isObject ? stringOrUndefined(customer.email) : undefined) ?? stringOrUndefined(flat.email);
  const customerDomain = customerEmail?.includes("@") ? customerEmail.split("@").at(-1)!.toLowerCase() : undefined;
  return { customerId, customerName, customerEmail, customerDomain };
}

/**
 * Read-only pull of every subscription and invoice (all statuses, customer
 * expanded) for the revenue contract import (src/revenueContracts.ts).
 * Amounts are converted from minor to major units here.
 */
export async function fetchStripeRevenue(
  options: StripeConnectorOptions,
  opts: { onPage?: (fetched: number) => void } = {},
): Promise<{ subscriptions: StripeRevenueSubscription[]; invoices: StripeRevenueInvoice[] }> {
  const rawSubscriptions = await stripeList(
    options,
    "/v1/subscriptions?status=all&limit=100&expand[]=data.customer",
    opts.onPage,
  );
  const subscriptions: StripeRevenueSubscription[] = rawSubscriptions
    .filter((subscription) => subscription?.id)
    .map((subscription) => {
      const items: any[] = subscription.items?.data ?? [];
      const lines: StripeRevenueLine[] = items.map((item) => {
        const price = item.price ?? {};
        // A metered price's unit_amount is a usage rate, not a fixed
        // commitment: its monthly amount is unknown, never the rate.
        const metered = price.recurring?.usage_type === "metered";
        const unitCents = metered ? undefined : numberOrUndefined(price.unit_amount);
        const product = price.product;
        return {
          priceId: stringOrUndefined(price.id),
          product:
            (typeof product === "object" && product !== null ? stringOrUndefined(product.name) : undefined) ??
            stringOrUndefined(price.nickname) ??
            (typeof product === "string" ? product : undefined),
          quantity: numberOrUndefined(item.quantity) ?? 1,
          unitAmount: unitCents === undefined ? undefined : unitCents / 100,
          interval: stringOrUndefined(price.recurring?.interval),
          intervalCount: numberOrUndefined(price.recurring?.interval_count),
        };
      });
      return {
        ...customerFields(subscription.customer, {}),
        id: String(subscription.id),
        status: stringOrUndefined(subscription.status) ?? "unknown",
        startDate: isoDay(subscription.start_date),
        endDate: isoDay(subscription.ended_at) ?? isoDay(subscription.cancel_at),
        currency: stringOrUndefined(subscription.currency ?? items[0]?.price?.currency)?.toUpperCase(),
        lines,
      };
    });

  const rawInvoices = await stripeList(options, "/v1/invoices?limit=100&expand[]=data.customer", opts.onPage);
  const invoices: StripeRevenueInvoice[] = rawInvoices
    .filter((invoice) => invoice?.id)
    .map((invoice) => {
      const subscription = invoice.subscription ?? invoice.parent?.subscription_details?.subscription;
      const cents = (value: unknown) => (numberOrUndefined(value) ?? 0) / 100;
      // An invoice marked paid outside Stripe (paid_out_of_band: a wire, a check) reports amount_paid 0 and keeps its
      // amount_remaining; it was still collected in full.
      const paid = invoice.status === "paid";
      const amountDue = cents(invoice.amount_due);
      return {
        ...customerFields(invoice.customer, { name: invoice.customer_name, email: invoice.customer_email }),
        id: String(invoice.id),
        number: stringOrUndefined(invoice.number),
        subscriptionId:
          typeof subscription === "string" ? subscription : stringOrUndefined(subscription?.id),
        status: stringOrUndefined(invoice.status),
        amountDue,
        amountPaid: paid ? Math.max(cents(invoice.amount_paid), amountDue) : cents(invoice.amount_paid),
        amountRemaining: paid ? 0 : cents(invoice.amount_remaining),
        ...recurringAmountOf(invoice),
        currency: stringOrUndefined(invoice.currency)?.toUpperCase(),
        periodStart: isoDay(invoice.lines?.data?.[0]?.period?.start ?? invoice.period_start),
        periodEnd: isoDay(invoice.lines?.data?.[0]?.period?.end ?? invoice.period_end),
        dueDate: isoDay(invoice.due_date),
        paidAt: isoDay(invoice.status_transitions?.paid_at),
        createdAt: isoDay(invoice.created),
        hostedInvoiceUrl: stringOrUndefined(invoice.hosted_invoice_url),
        description: stringOrUndefined(invoice.description),
      };
    });
  return { subscriptions, invoices };
}

/**
 * An invoice's recurring subscription charges, in major units: its lines for a
 * recurring price that are not prorations (older API versions mark these
 * `type: "subscription"`, `proration`; newer ones `parent.subscription_item_details`).
 * Line amounts are before tax. Absent when the invoice listed no lines, or
 * only its first page of lines and none of them recurring.
 */
function recurringAmountOf(invoice: any): { recurringAmount?: number } {
  const lines: any[] = Array.isArray(invoice?.lines?.data) ? invoice.lines.data : [];
  if (!lines.length) return {};
  let total = 0;
  for (const line of lines) {
    const item = line?.parent?.subscription_item_details;
    const recurring = line?.type === "subscription" || item != null || line?.price?.recurring != null;
    const proration = line?.proration === true || item?.proration === true;
    if (recurring && !proration) total += (numberOrUndefined(line.amount) ?? 0) / 100;
  }
  if (total === 0 && invoice?.lines?.has_more === true) return {};
  return { recurringAmount: Math.round(total * 100) / 100 };
}

function stringOrUndefined(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  return String(value);
}

function numberOrUndefined(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const parsed = typeof value === "number" ? value : Number.parseFloat(String(value));
  return Number.isFinite(parsed) ? parsed : undefined;
}
