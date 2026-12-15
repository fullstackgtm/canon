import { formatCurrency } from "./utils.ts";

type DealFields = { amount?: unknown; currency?: unknown };
type DealMoney = { cents: number; currency: string };

export function dealMoney({ amount, currency }: DealFields): DealMoney | null {
  const code = typeof currency === "string" ? currency.trim() : "";
  if (typeof amount !== "number" || !Number.isFinite(amount) || !/^[a-zA-Z]{3}$/.test(code)) return null;
  return { cents: amount, currency: code.toUpperCase() };
}

export function formatDealAmount(deal: DealFields) {
  const money = dealMoney(deal);
  return money && formatCurrency(money.cents, money.currency);
}

export function formatWholeDealAmount({ cents, currency }: DealMoney): string {
  return new Intl.NumberFormat("en-US", { style: "currency", currency, maximumFractionDigits: 0, minimumFractionDigits: 0 }).format(cents / 100);
}

export function dealTotal(deals: ReadonlyArray<{ money: DealMoney | null }>): string {
  const totals = new Map<string, number>();
  for (const { money } of deals) {
    if (money) totals.set(money.currency, (totals.get(money.currency) ?? 0) + money.cents);
  }
  return [...totals].map(([currency, cents]) => formatWholeDealAmount({ cents, currency })).join(" · ") || "—";
}
