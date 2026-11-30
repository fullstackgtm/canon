"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useAction, useQuery } from "convex/react";
import { Check, Download, Loader2 } from "lucide-react";
import { api } from "../../../../../convex/_generated/api";
import type { BookingRow } from "../../../../../convex/stripeBookings";
import { IntegrationPage } from "../integration-ui";
import { toast } from "@/lib/toast";
import { getErrorMessage } from "@/lib/utils";

function money(amount: number | undefined, currency: string | undefined): string {
  if (amount === undefined) return "Metered";
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency: (currency ?? "USD").toUpperCase(), maximumFractionDigits: 0 }).format(amount);
  } catch {
    return `${Math.round(amount)} ${currency ?? ""}`.trim();
  }
}

function companyLabel(row: BookingRow): { text: string; tone: "ok" | "new" | "warn" } {
  switch (row.company.kind) {
    case "linked":
      return { text: row.company.name, tone: "ok" };
    case "create":
      return { text: `New: ${row.company.name}${row.company.domain ? ` (${row.company.domain})` : ""}`, tone: "new" };
    case "ambiguous":
      return { text: `${row.company.count} companies named ${row.company.name}`, tone: "warn" };
    default:
      return { text: "No company", tone: "warn" };
  }
}

/**
 * Stripe import (docs/revenue-contracts.md): pull subscriptions and invoices,
 * then review the bookings they propose (one closed-won deal per
 * subscription, never per invoice) and approve the ones to create.
 */
export default function StripeImportPage() {
  const status = useQuery(api.stripe.status);
  const contracts = useQuery(api.revenueContracts.list);
  const importRevenue = useAction(api.stripeActions.importRevenue);
  const preview = useAction(api.stripeBookings.preview);
  const approve = useAction(api.stripeBookings.approve);
  const [rows, setRows] = useState<BookingRow[] | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<"import" | "approve" | null>(null);

  const load = useCallback(async () => {
    try {
      const next = await preview({});
      setRows(next);
      setSelected(new Set(next.filter((r) => r.deal.ok && r.company.kind !== "ambiguous").map((r) => r.stripeSubscriptionId)));
    } catch (cause) {
      void toast.error(getErrorMessage(cause));
      setRows([]);
    }
  }, [preview]);

  useEffect(() => {
    if (status?.connected) void load();
  }, [status?.connected, load]);

  const booked = useMemo(() => (contracts?.contracts ?? []).filter((c) => c.dealId), [contracts]);
  const bookable = (r: BookingRow) => r.deal.ok && r.company.kind !== "ambiguous";

  async function runImport() {
    setBusy("import");
    try {
      const result = await importRevenue({});
      void toast.success(
        `Read ${result.contracts} subscriptions and ${result.invoices} invoices from Stripe` +
          (result.bookingsUpdated ? `; updated ${result.bookingsUpdated} booked ${result.bookingsUpdated === 1 ? "deal" : "deals"}` : ""),
      );
      await load();
    } catch (cause) {
      void toast.error(getErrorMessage(cause));
    } finally {
      setBusy(null);
    }
  }

  async function runApprove() {
    setBusy("approve");
    try {
      const result = await approve({ subscriptionIds: [...selected] });
      void toast.success(
        `Booked ${result.booked} closed-won ${result.booked === 1 ? "deal" : "deals"}` +
          (result.companiesCreated ? `, created ${result.companiesCreated} ${result.companiesCreated === 1 ? "company" : "companies"}` : ""),
      );
      for (const f of result.failed.slice(0, 3)) void toast.error(`${f.subscriptionId}: ${f.message}`);
      await load();
    } catch (cause) {
      void toast.error(getErrorMessage(cause));
    } finally {
      setBusy(null);
    }
  }

  return (
    <IntegrationPage integration="stripe">
      <div className="space-y-8" data-testid="stripe-import-page">
        {status === undefined ? null : !status.connected ? (
          <p className="text-sm text-muted-foreground">
            Connect Stripe first from <Link className="underline" href="/dashboard/integrations?selected=stripe">Integrations</Link>.
          </p>
        ) : (
          <>
            <section className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="text-base font-semibold">Import from Stripe</h2>
                  <p className="text-sm text-muted-foreground">
                    Reads subscriptions and invoices. Nothing is created in Canon until you approve it below.
                  </p>
                </div>
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => void runImport()}
                  className="inline-flex items-center gap-2 rounded-lg border border-input px-3 py-2 text-sm hover:bg-muted disabled:opacity-50"
                >
                  {busy === "import" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />} Import from Stripe
                </button>
              </div>
            </section>

            <section className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="text-base font-semibold">Review bookings</h2>
                  <p className="text-sm text-muted-foreground">
                    One closed-won deal per subscription: close date is the start date, amount is the monthly booking, open ended until
                    canceled. Invoices attach to it and never create deals.
                  </p>
                </div>
                <button
                  type="button"
                  disabled={busy !== null || selected.size === 0}
                  onClick={() => void runApprove()}
                  className="inline-flex items-center gap-2 rounded-lg bg-primary px-3 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
                >
                  {busy === "approve" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />} Approve {selected.size}
                </button>
              </div>
              {rows === null ? (
                <p className="text-sm text-muted-foreground">Loading…</p>
              ) : rows.length === 0 ? (
                <p className="text-sm text-muted-foreground">Nothing to review. Import from Stripe to find subscriptions not booked yet.</p>
              ) : (
                <div className="overflow-x-auto rounded-lg border border-border">
                  <table className="w-full text-sm">
                    <thead className="bg-muted/50 text-left text-xs text-muted-foreground">
                      <tr>
                        <th className="w-8 px-3 py-2">
                          <input
                            type="checkbox"
                            aria-label="Select all"
                            checked={rows.filter(bookable).length > 0 && rows.filter(bookable).every((r) => selected.has(r.stripeSubscriptionId))}
                            onChange={(e) => setSelected(new Set(e.target.checked ? rows.filter(bookable).map((r) => r.stripeSubscriptionId) : []))}
                          />
                        </th>
                        <th className="px-3 py-2">Deal</th>
                        <th className="px-3 py-2">Company</th>
                        <th className="px-3 py-2">Start → end</th>
                        <th className="px-3 py-2 text-right">MRR</th>
                        <th className="px-3 py-2 text-right">Invoices</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border">
                      {rows.map((r) => {
                        const company = companyLabel(r);
                        return (
                          <tr key={r.stripeSubscriptionId} data-testid="stripe-booking-row">
                            <td className="px-3 py-2">
                              <input
                                type="checkbox"
                                aria-label={`Approve ${r.customerName ?? r.stripeSubscriptionId}`}
                                disabled={!bookable(r)}
                                checked={selected.has(r.stripeSubscriptionId)}
                                onChange={(e) => {
                                  const next = new Set(selected);
                                  if (e.target.checked) next.add(r.stripeSubscriptionId);
                                  else next.delete(r.stripeSubscriptionId);
                                  setSelected(next);
                                }}
                              />
                            </td>
                            <td className="px-3 py-2">
                              <div className="font-medium">{r.deal.ok ? r.deal.deal.name : r.customerName ?? r.stripeSubscriptionId}</div>
                              <div className="text-xs text-muted-foreground">
                                {r.deal.ok ? `Closed won · ${r.deal.deal.dealType === "renewal" ? "renewal" : "new business"} · ${r.stripeStatus}` : r.deal.reason} · {r.stripeSubscriptionId}
                              </div>
                            </td>
                            <td className={company.tone === "warn" ? "px-3 py-2 text-amber-700 dark:text-amber-400" : company.tone === "new" ? "px-3 py-2 text-muted-foreground" : "px-3 py-2"}>
                              {company.text}
                            </td>
                            <td className="px-3 py-2 tabular-nums">{r.startDate ?? "?"} → {r.endDate ?? "open"}</td>
                            <td className="px-3 py-2 text-right tabular-nums">{money(r.mrr, r.currency)}</td>
                            <td className="px-3 py-2 text-right tabular-nums">
                              {r.invoiceCount} · {money(r.collected, r.currency)}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </section>

            <section className="space-y-3">
              <h2 className="text-base font-semibold">Booked</h2>
              {booked.length === 0 ? (
                <p className="text-sm text-muted-foreground">No Stripe contracts booked yet.</p>
              ) : (
                <ul className="divide-y divide-border rounded-lg border border-border text-sm">
                  {booked.map((c) => (
                    <li key={c._id} className="flex flex-wrap items-baseline justify-between gap-2 px-3 py-2">
                      <Link href={c.dealStreamId ? `/dashboard/records/deal/${c.dealStreamId}` : "/dashboard/deals"} className="font-medium hover:underline">
                        {c.customerName ?? c.customerDomain ?? c.stripeSubscriptionId}
                      </Link>
                      <span className="text-xs tabular-nums text-muted-foreground">
                        {money(c.mrr, c.currency)}/mo · {c.startDate ?? "?"} → {c.endDate ?? "open"} · {c.invoiceCount} invoices ·{" "}
                        {money(c.collected, c.currency)} collected
                        {c.outstanding > 0 ? ` · ${money(c.outstanding, c.currency)} open` : ""}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
              {contracts && contracts.unattachedInvoices.length > 0 ? (
                <p className="text-xs text-muted-foreground">
                  {contracts.unattachedInvoices.length} invoice{contracts.unattachedInvoices.length === 1 ? "" : "s"} with no subscription, not booked.
                </p>
              ) : null}
            </section>
          </>
        )}
      </div>
    </IntegrationPage>
  );
}
