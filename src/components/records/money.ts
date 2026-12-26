"use client";

import { useQuery } from "convex/react";
import { api } from "../../../convex/_generated/api";
import { writesMonthFirst } from "../../../convex/lib/objects/cellFormats";
import { dayOrder, type DayOrder } from "../../../convex/lib/region";
import { dealMoney } from "../../../convex/lib/pipelines";
import { currencyCode, formatMoney, moneyDecimals } from "../../../modules/kernel/text";

/** How a workspace shows money: its currency code and decimal places (Settings, Workspace). */
export type Money = { currency: string; decimals: number };

export const DEFAULT_MONEY: Money = { currency: "USD", decimals: 2 };

/** The signed-in workspace's money settings; the default until they load. */
export function useWorkspaceMoney(): Money {
  const org = useQuery(api.shell.organization);
  return org ? { currency: currencyCode(org.defaultCurrency), decimals: moneyDecimals(org.currencyDecimals) } : DEFAULT_MONEY;
}

/** Whether the workspace writes dates month first, which settles a file that doesn't say. */
export function useAmericanDates(): boolean {
  const org = useQuery(api.shell.organization);
  return writesMonthFirst(currencyCode(org?.defaultCurrency), org?.timezone);
}

/** How the workspace's country writes 11/01; null where that doesn't settle it. */
export function useDayOrder(): DayOrder | null {
  return dayOrder(useQuery(api.shell.organization) ?? null);
}

/** Cents as money: in `currency` when the record names its own (a deal's), else the workspace's. */
export const moneyText = (cents: number, money: Money, currency?: string | null): string => formatMoney(cents, currency || money.currency, money.decimals);

export function dealAmountText(amount: unknown, currency: unknown, money: Money): string {
  const price = dealMoney({ amount, currency });
  return price ? moneyText(price.cents, money, price.currency) : "";
}
