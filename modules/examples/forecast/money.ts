type Price = { currency?: string | null; amount?: number | null };

export function currencyOf(value: unknown) {
  return typeof value === "string" && /^[A-Z]{3}$/.test(value) ? value : null;
}

/** A missing key can be a role restriction. Neither it nor an unpriced deal is a zero. */
export function amountIn(price: Price, currency: string | null) {
  return currency && price.currency === currency && Number.isSafeInteger(price.amount) ? price.amount! : null;
}

export function addMoney(a: number, b: number) {
  const sum = a + b;
  if (!Number.isSafeInteger(sum)) throw new Error("This forecast is too large to total exactly.");
  return sum;
}

/** Canon stores hundredths for every currency. The page's money formatter always uses today's workspace unit. */
export function moneyText(currency: string | null, minor: unknown) {
  if (typeof minor !== "number" || !Number.isSafeInteger(minor)) return "—";
  const units = Math.floor(Math.abs(minor) / 100).toLocaleString("en-US");
  const value = `${minor < 0 ? "−" : ""}${units}.${String(Math.abs(minor) % 100).padStart(2, "0")}`;
  return currency ? `${currency} ${value}` : `${value} (currency unverified)`;
}

export function nativePrice(price: Price) {
  const currency = currencyOf(price.currency);
  const amount = amountIn(price, currency);
  return { currency, amount, amountText: amount === null ? "Unavailable" : moneyText(currency, amount) };
}

export function subtotal() {
  return { sum: 0, included: 0, excluded: 0 };
}
type Subtotal = ReturnType<typeof subtotal>;

export function countAmount(total: Subtotal, amount: number | null) {
  if (amount === null) total.excluded++;
  else {
    total.sum = addMoney(total.sum, amount);
    total.included++;
  }
}

export function sumOf(total: Subtotal) {
  return total.excluded && !total.included ? null : total.sum;
}

export function scopeOf(currency: string | null) {
  return { currency, excludedCurrencies: {} as Record<string, number>, unavailableCount: 0 };
}
export type Scope = ReturnType<typeof scopeOf>;

export function exclude(scope: Scope, price: Price) {
  const unit = currencyOf(price.currency);
  if (unit && unit !== scope.currency && amountIn(price, unit) !== null) {
    scope.excludedCurrencies[unit] = (scope.excludedCurrencies[unit] ?? 0) + 1;
  } else scope.unavailableCount++;
}

export function describe({ currency, excludedCurrencies, unavailableCount }: Scope) {
  const other = Object.entries(excludedCurrencies).sort(([a], [b]) => a.localeCompare(b));
  const excludedCount = other.reduce((n, [, count]) => n + count, unavailableCount);
  const reasons = other.map(([unit, count]) => `${count} ${unit}`);
  if (unavailableCount) reasons.push(`${unavailableCount} without a visible amount and currency`);
  const exclusions = excludedCount ? `${excludedCount} excluded (${reasons.join(", ")}).` : "";
  const scope = currency
    ? [`${currency} only, from deals you can see.`, exclusions, "No currency conversion."].filter(Boolean).join(" ")
    : "Workspace currency unavailable. Totals withheld.";
  return { currency, excludedCount, excludedCurrencies, unavailableCount, exclusions, scope };
}

export function totals(currency: string | null) {
  return {
    ...scopeOf(currency), won: subtotal(), commit: subtotal(), bestCase: subtotal(), pipeline: subtotal(),
    open: subtotal(), openCount: 0, incomplete: null as "empty" | "fields" | null,
  };
}
export type Totals = ReturnType<typeof totals>;

export function merge(a: Totals, b: Totals): Totals {
  if (a.currency !== b.currency) throw new Error("Forecast currencies differ.");
  const result = totals(a.currency);
  for (const key of ["won", "commit", "bestCase", "pipeline", "open"] as const) {
    result[key] = {
      sum: addMoney(a[key].sum, b[key].sum),
      included: a[key].included + b[key].included,
      excluded: a[key].excluded + b[key].excluded,
    };
  }
  result.openCount = a.openCount + b.openCount;
  result.incomplete = a.incomplete || b.incomplete;
  result.unavailableCount = a.unavailableCount + b.unavailableCount;
  result.excludedCurrencies = { ...a.excludedCurrencies };
  for (const [unit, count] of Object.entries(b.excludedCurrencies)) {
    result.excludedCurrencies[unit] = (result.excludedCurrencies[unit] ?? 0) + count;
  }
  return result;
}

export function numbersOf(t: Totals) {
  const value = (bucket: Subtotal) => t.incomplete || !t.currency ? null : sumOf(bucket);
  const summary = describe(t);
  if (t.incomplete) summary.scope = "Totals unavailable. Forecast needs visible owners, dates and categories for the deals in this period.";
  if (t.incomplete === "empty") summary.scope = "No visible deals in this period. Totals unavailable.";
  return {
    ...summary, won: value(t.won), commit: value(t.commit), bestCase: value(t.bestCase),
    pipeline: value(t.pipeline), open: value(t.open), openCount: t.incomplete ? null : t.openCount,
    wonComplete: !t.incomplete && !!t.currency && !t.won.excluded, commitComplete: !t.incomplete && !!t.currency && !t.commit.excluded,
    wonExcluded: t.won.excluded,
  };
}
