export function normalizeDomain(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed.length > 253) throw new Error("Enter a company domain, like acme.com.");
  let host: string;
  try {
    host = new URL(/^https?:\/\//.test(trimmed) ? trimmed : `https://${trimmed}`).hostname;
  } catch {
    throw new Error(`"${raw}" is not a valid company domain.`);
  }
  host = host.replace(/^www\./, "").replace(/\.$/, "");
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host)) throw new Error(`"${raw}" is not a valid company domain.`);
  if (/^\d+(\.\d+){3}$/.test(host) || host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) {
    throw new Error(`"${raw}" is not a public company domain.`);
  }
  return host;
}
