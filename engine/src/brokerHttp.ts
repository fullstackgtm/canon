import { ipIsLoopback } from "./portable/ipAddress.ts";

export async function postBrokerJson(
  broker: { baseUrl: string; accessToken: string },
  path: "/api/cli/run" | "/api/cli/integration",
  payload: unknown,
  signal: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  const base = new URL(broker.baseUrl);
  const host = base.hostname.replace(/^\[|\]$/g, "");
  const loopback = host === "localhost" || ipIsLoopback(host);
  if (
    (base.protocol !== "https:" && !(base.protocol === "http:" && loopback)) ||
    base.username || base.password || base.search || base.hash
  ) throw new Error("Broker requests require HTTPS or a local loopback HTTP URL without credentials.");

  return fetchImpl(`${base.toString().replace(/\/+$/, "")}${path}`, {
    method: "POST",
    redirect: "manual",
    headers: { Authorization: `Bearer ${broker.accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal,
  });
}
