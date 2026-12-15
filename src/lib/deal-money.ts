import { formatCurrency } from "./utils.ts";
import { centsToUnits, dealMoney, type DealFields, type DealMoney } from "../../convex/lib/pipelines.ts";

export { dealMoney };

export function formatDealAmount(deal: DealFields) {
  const money = dealMoney(deal);
  return money && formatCurrency(money.cents, money.currency);
}

export function formatExactDealAmount(deal: DealFields, currencyDisplay: "code" | "symbol") {
  const money = dealMoney(deal);
  if (!money) return null;
  const { cents, currency } = money;
  const formatter = new Intl.NumberFormat("en-US", { style: "currency", currency, currencyDisplay, minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (!Number.isSafeInteger(cents)) return formatter.format(cents / 100);
  const [whole, fraction] = centsToUnits(cents).split(".");
  return formatter.formatToParts(Number(whole)).map(part => part.type === "fraction" ? fraction : part.value).join("");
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
