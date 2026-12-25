/** An amount short enough for a chart axis or a summary line: $1.25M, $40k, $900. */
export function money(cents: number, currency: string): string {
  const n = cents / 100;
  const millions = Math.abs(n) >= 1e6;
  const thousands = Math.abs(n) >= 1e3;
  const digits = millions ? 2 : 0;
  const value = n / (millions ? 1e6 : thousands ? 1e3 : 1);
  return new Intl.NumberFormat("en-US", { style: "currency", currency, minimumFractionDigits: digits, maximumFractionDigits: digits }).format(value)
    + (millions ? "M" : thousands ? "k" : "");
}
