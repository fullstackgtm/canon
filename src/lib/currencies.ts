/** The money of the most people who sell in more than one country, listed first in a currency picker. */
const COMMON = ["USD", "EUR", "GBP", "CAD", "AUD", "CHF", "SEK", "NOK", "DKK", "PLN", "INR", "JPY", "SGD", "NZD", "BRL", "ZAR"];
/** Codes that are not money anyone is paid in: withdrawn notes and accounting units. */
const NOT_SPENT = new Set(["XDR", "XSU", "XUA", "CUC", "HRK", "SLL", "ZWL", "ANG"]);

/** Every currency the browser knows, the common ones first, with the saved one kept if it isn't listed. */
export function currencyOptions(current: string) {
  const names = new Intl.DisplayNames("en", { type: "currency" });
  const known = typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("currency").filter((c) => !NOT_SPENT.has(c)) : [];
  return [...new Set([...COMMON, ...known, ...(current ? [current] : [])])].map((code) => {
    const name = names.of(code) ?? code;
    return { value: code, label: name === code ? code : `${code} · ${name}`, group: COMMON.includes(code) ? "Common" : "All currencies", keywords: [code, name] };
  });
}
