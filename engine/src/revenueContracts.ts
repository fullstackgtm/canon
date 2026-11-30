/**
 * Revenue contracts from Stripe (docs/revenue-contracts.md).
 *
 * The rule this module encodes: ONE booking per commitment, never one per
 * invoice. Each Stripe subscription becomes one contract (start date, monthly
 * amount, open-ended until it is canceled or ends). Every invoice attaches to
 * the contract of its subscription. An invoice with no subscription attaches
 * to the same customer's contract whose term covers its date; otherwise it is
 * listed for review and never becomes a booking on their own. A contract's MRR
 * is what it was sold at: its first paid invoice per month, not today's price.
 *
 * Pure: no I/O, no Node-only imports. Amounts are major units.
 */
import { FREE_EMAIL_DOMAINS } from "./freeEmailDomains.ts";

/** One recurring or one-off price on a subscription. */
export type StripeRevenueLine = {
  priceId?: string;
  product?: string;
  quantity: number;
  /** Major units per interval; undefined for metered or tiered prices. */
  unitAmount?: number;
  /** "day" | "week" | "month" | "year"; undefined for one-off prices. */
  interval?: string;
  intervalCount?: number;
};

export type StripeRevenueCustomer = {
  customerId?: string;
  customerName?: string;
  customerEmail?: string;
  /** Lowercased domain of the billing email. */
  customerDomain?: string;
};

export type StripeRevenueSubscription = StripeRevenueCustomer & {
  id: string;
  /** Stripe status: active, trialing, past_due, canceled, unpaid, incomplete, incomplete_expired, paused. */
  status: string;
  /** YYYY-MM-DD */
  startDate?: string;
  /** YYYY-MM-DD: ended_at, else cancel_at. Absent = open ended. */
  endDate?: string;
  currency?: string;
  lines: StripeRevenueLine[];
};

export type StripeRevenueInvoice = StripeRevenueCustomer & {
  id: string;
  number?: string;
  subscriptionId?: string;
  /** draft, open, paid, void, uncollectible */
  status?: string;
  amountDue: number;
  amountPaid: number;
  amountRemaining: number;
  /** The invoice's recurring subscription charges before tax, without prorations, setup fees or one-off items. Absent when the lines weren't read. */
  recurringAmount?: number;
  currency?: string;
  /** YYYY-MM-DD */
  periodStart?: string;
  periodEnd?: string;
  dueDate?: string;
  paidAt?: string;
  createdAt?: string;
  hostedInvoiceUrl?: string;
  description?: string;
};

export type RevenueContractStatus = "active" | "canceled" | "ended" | "pending";

export type RevenueContract = StripeRevenueCustomer & {
  /** The Stripe subscription id: the contract's identity. */
  stripeSubscriptionId: string;
  status: RevenueContractStatus;
  stripeStatus: string;
  startDate?: string;
  /** Absent = open ended. */
  endDate?: string;
  currency?: string;
  /** Monthly booking amount; undefined when any recurring line is metered or tiered. */
  mrr?: number;
  arr?: number;
  /** The billing interval of the first recurring line, e.g. "month", "3 month", "year". */
  billingInterval?: string;
  /** The same customer has a contract that started earlier: this one books as a renewal. */
  renewal: boolean;
  lines: StripeRevenueLine[];
  invoiceIds: string[];
  billed: number;
  collected: number;
  outstanding: number;
  firstInvoiceAt?: string;
  lastInvoiceAt?: string;
};

export type RevenueImport = {
  contracts: RevenueContract[];
  /** Every invoice, with the contract it attaches to (by subscription id, else by customer and term) or none. */
  invoices: Array<StripeRevenueInvoice & { contractSubscriptionId?: string }>;
  /** Invoices no contract covers: listed for review, never booked. */
  unattached: StripeRevenueInvoice[];
};

const MONTHS_PER: Record<string, number> = {
  day: 12 / 365,
  week: 12 / 52,
  month: 1,
  year: 12,
};

/** A recurring line's amount per month, or undefined when it can't be known. */
export function monthlyAmount(line: StripeRevenueLine): number | undefined {
  if (!line.interval) return 0;
  const months = MONTHS_PER[line.interval];
  if (months === undefined || line.unitAmount === undefined) return undefined;
  const count = line.intervalCount && line.intervalCount > 0 ? line.intervalCount : 1;
  return (line.unitAmount * line.quantity) / (months * count);
}

/** Cents-safe rounding for money in major units. */
function money(value: number): number {
  return Math.round(value * 100) / 100;
}

function contractStatus(subscription: StripeRevenueSubscription): RevenueContractStatus {
  switch (subscription.status) {
    case "active":
    case "trialing":
    case "past_due":
    case "unpaid":
    case "paused":
      return "active";
    case "canceled":
      return subscription.endDate ? "ended" : "canceled";
    case "incomplete_expired":
      return "canceled";
    default:
      return "pending";
  }
}

/**
 * Group subscriptions and invoices into contracts. Deterministic: the result
 * depends only on the sets of subscriptions and invoices, not their order.
 */
export function buildRevenueContracts(
  subscriptions: StripeRevenueSubscription[],
  invoices: StripeRevenueInvoice[],
): RevenueImport {
  const sortedSubscriptions = [...new Map(subscriptions.map((s) => [s.id, s])).values()].sort((a, b) =>
    a.id.localeCompare(b.id),
  );
  const sortedInvoices = [...new Map(invoices.map((i) => [i.id, i])).values()].sort((a, b) =>
    a.id.localeCompare(b.id),
  );
  const known = new Set(sortedSubscriptions.map((s) => s.id));
  const contractOf = new Map<string, string>();
  for (const invoice of sortedInvoices) {
    const id = invoice.subscriptionId && known.has(invoice.subscriptionId)
      ? invoice.subscriptionId
      : coveringSubscription(sortedSubscriptions, invoice);
    if (id) contractOf.set(invoice.id, id);
  }
  const bySubscription = new Map<string, StripeRevenueInvoice[]>();
  for (const invoice of sortedInvoices) {
    const id = contractOf.get(invoice.id);
    if (!id) continue;
    bySubscription.set(id, [...(bySubscription.get(id) ?? []), invoice]);
  }

  const contracts: RevenueContract[] = sortedSubscriptions.map((subscription) => {
    const recurring = subscription.lines.filter((line) => line.interval);
    const monthly = recurring.map(monthlyAmount);
    const priced = monthly.some((value) => value === undefined)
      ? undefined
      : money(monthly.reduce<number>((sum, value) => sum + (value ?? 0), 0));
    const first = recurring[0];
    const billingInterval = first?.interval
      ? `${first.intervalCount && first.intervalCount > 1 ? `${first.intervalCount} ` : ""}${first.interval}`
      : undefined;
    const all = bySubscription.get(subscription.id) ?? [];
    const attached = all.filter((i) => i.status !== "void" && i.status !== "draft");
    // What it was sold at: the first paid invoice of the subscription itself, per month of its interval.
    // Its recurring lines only: a setup fee, tax or a prorated first period is not monthly revenue. An invoice with
    // no full recurring charge (a proration alone) is skipped for the next one.
    const recurringOf = (i: StripeRevenueInvoice) => i.recurringAmount ?? i.amountDue;
    const opening = attached
      .filter((i) => i.subscriptionId === subscription.id && i.status === "paid" && recurringOf(i) > 0)
      .sort((a, b) => dayOf(a).localeCompare(dayOf(b)) || a.id.localeCompare(b.id))[0];
    const months = first?.interval ? (MONTHS_PER[first.interval] ?? 0) * (first.intervalCount && first.intervalCount > 0 ? first.intervalCount : 1) : 0;
    const mrr = priced === undefined ? undefined : opening && months > 0 ? money(recurringOf(opening) / months) : priced;
    const dates = attached.map(dayOf).filter(Boolean).sort();
    return {
      customerId: subscription.customerId,
      customerName: subscription.customerName,
      customerEmail: subscription.customerEmail,
      customerDomain: subscription.customerDomain,
      stripeSubscriptionId: subscription.id,
      status: contractStatus(subscription),
      stripeStatus: subscription.status,
      startDate: subscription.startDate,
      endDate: subscription.endDate,
      currency: subscription.currency,
      mrr,
      arr: mrr === undefined ? undefined : money(mrr * 12),
      billingInterval,
      renewal: sortedSubscriptions.some(
        (other) => other.id !== subscription.id && sameCustomer(other, subscription) && startsBefore(other, subscription),
      ),
      lines: subscription.lines,
      invoiceIds: all.map((i) => i.id),
      billed: money(attached.reduce((sum, i) => sum + i.amountDue, 0)),
      collected: money(attached.reduce((sum, i) => sum + i.amountPaid, 0)),
      outstanding: money(attached.reduce((sum, i) => sum + i.amountRemaining, 0)),
      firstInvoiceAt: dates[0],
      lastInvoiceAt: dates.at(-1),
    };
  });

  return {
    contracts,
    invoices: sortedInvoices.map((invoice) => {
      const id = contractOf.get(invoice.id);
      return { ...invoice, ...(id ? { contractSubscriptionId: id } : {}) };
    }),
    unattached: sortedInvoices.filter((invoice) => !contractOf.has(invoice.id)),
  };
}

/** The day an invoice is for: its service period's start, else when it was created. */
function dayOf(invoice: StripeRevenueInvoice): string {
  return invoice.periodStart ?? invoice.createdAt ?? "";
}

function customerKey(c: StripeRevenueCustomer): string | undefined {
  if (c.customerId) return `id:${c.customerId}`;
  const name = c.customerName?.trim().toLowerCase();
  return name ? `name:${name}` : undefined;
}

function sameCustomer(a: StripeRevenueCustomer, b: StripeRevenueCustomer): boolean {
  const ka = customerKey(a);
  return ka !== undefined && ka === customerKey(b);
}

/** Earlier start, ties broken by id, so exactly one of two same-day contracts is the renewal. */
function startsBefore(a: StripeRevenueSubscription, b: StripeRevenueSubscription): boolean {
  const sa = a.startDate ?? "";
  const sb = b.startDate ?? "";
  return sa < sb || (sa === sb && a.id < b.id);
}

/**
 * The subscription an invoice with no (known) subscription belongs to: the
 * same customer's whose term covers the invoice's day, the latest-started
 * one when several do. None when nothing covers it.
 */
function coveringSubscription(subscriptions: StripeRevenueSubscription[], invoice: StripeRevenueInvoice): string | undefined {
  const day = dayOf(invoice);
  if (!day) return undefined;
  const covering = subscriptions.filter(
    (s) => sameCustomer(s, invoice) && s.startDate !== undefined && s.startDate <= day && (s.endDate === undefined || day <= s.endDate),
  );
  covering.sort((a, b) => (startsBefore(a, b) ? 1 : -1));
  return covering[0]?.id;
}

/** Contracts that are a real booking: they started (not incomplete) or collected money. */
export function bookableContracts(contracts: RevenueContract[]): RevenueContract[] {
  return contracts.filter(
    (contract) =>
      contract.collected > 0 || contract.stripeStatus === "active" || contract.stripeStatus === "trialing" || contract.stripeStatus === "past_due",
  );
}

/** The closed-won deal a contract books: one per subscription, never one per invoice. */
export type BookingDeal = {
  name: string;
  /** YYYY-MM-DD: the subscription's start. */
  closeDate: string;
  currency: string;
  /** Whole cents: the monthly booking amount; absent when MRR is unknown (metered). */
  amountCents?: number;
  mrrCents?: number;
  arrCents?: number;
  /** Months between start and end, when the contract has an end. */
  contractLengthMonths?: number;
  /** A later contract with a customer who had one before. */
  dealType: "new_business" | "renewal";
};

/**
 * The company a contract books under: the customer's name (else its billing
 * domain) and the billing domain when it is a company's, not a free mailbox's.
 */
export function bookingCompany(
  contract: Pick<RevenueContract, "customerName" | "customerDomain" | "customerEmail">,
): { name: string; domain?: string } | undefined {
  const raw = contract.customerDomain?.trim().toLowerCase();
  const domain = raw && !FREE_EMAIL_DOMAINS.has(raw) ? raw : undefined;
  const name = contract.customerName?.trim() || domain || contract.customerEmail?.trim();
  return name ? { name, ...(domain ? { domain } : {}) } : undefined;
}

/**
 * The deal for one contract, or why it can't be booked. The amount is the
 * monthly booking (MRR), so later invoices never inflate it.
 */
export function bookingDeal(
  contract: Pick<RevenueContract, "customerName" | "customerDomain" | "customerEmail" | "startDate" | "endDate" | "currency" | "mrr" | "arr" | "billingInterval"> & { renewal?: boolean },
): { ok: true; deal: BookingDeal } | { ok: false; reason: string } {
  if (!contract.startDate || !/^\d{4}-\d{2}-\d{2}$/.test(contract.startDate)) return { ok: false, reason: "The subscription has no start date" };
  const company = bookingCompany(contract)?.name;
  const cents = (value: number | undefined) => (value === undefined ? undefined : Math.round(value * 100));
  const mrrCents = cents(contract.mrr);
  let contractLengthMonths: number | undefined;
  if (contract.endDate && /^\d{4}-\d{2}-\d{2}$/.test(contract.endDate)) {
    const [sy, sm] = contract.startDate.split("-").map(Number);
    const [ey, em] = contract.endDate.split("-").map(Number);
    const months = (ey - sy) * 12 + (em - sm);
    if (months > 0) contractLengthMonths = months;
  }
  const label = contract.billingInterval ? `${contract.billingInterval}ly`.replace("dayly", "daily").replace(/^(\d+) (\w+)ly$/, "every $1 $2s") : "subscription";
  return {
    ok: true,
    deal: {
      name: `${company ?? "Stripe customer"} · Stripe ${label === "subscription" ? "subscription" : `${label} subscription`}`.slice(0, 200),
      closeDate: contract.startDate,
      dealType: contract.renewal ? "renewal" : "new_business",
      currency: (contract.currency ?? "usd").toUpperCase(),
      ...(mrrCents !== undefined ? { amountCents: mrrCents, mrrCents, arrCents: cents(contract.arr) ?? mrrCents * 12 } : {}),
      ...(contractLengthMonths !== undefined ? { contractLengthMonths } : {}),
    },
  };
}
