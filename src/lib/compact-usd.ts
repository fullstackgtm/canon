export const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });
export const formatUsd = (n: number) => `$${compact.format(n)}`;
