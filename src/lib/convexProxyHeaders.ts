import { subscribe, unsubscribe, type ChannelListener } from "node:diagnostics_channel";
import { ClientRequest, IncomingMessage, type IncomingHttpHeaders } from "node:http";
import { CONVEX_RESPONSE_HEADERS, type SELFHOST_CONVEX_ORIGINS } from "./nextSecurityConfig.ts";

const channel = "http.client.response.finish";
const subscription = Symbol.for("canon.selfhost.convexProxyHeaders");
const runtime = globalThis as typeof globalThis & { [subscription]?: ChannelListener };

function isModuleFile(path: string) {
  try {
    return /^\/modules\/file\/?$/i.test(decodeURIComponent(path));
  } catch {
    return false;
  }
}

function applyPolicy(headers: IncomingHttpHeaders, storage: boolean) {
  const policy = storage ? CONVEX_RESPONSE_HEADERS.storage : CONVEX_RESPONSE_HEADERS.proxy;
  for (const [name, value] of Object.entries(policy)) {
    const key = name.toLowerCase();
    const upstream = headers[key];
    if (!upstream || key === "x-content-type-options" || key === "x-frame-options") {
      headers[key] = value;
    } else if (key === "content-security-policy" && upstream !== value) {
      // A policy list enforces both sets of restrictions, including any upstream-only directives.
      headers[key] = `${upstream}, ${value}`;
    } else if (key === "referrer-policy") {
      const stricter = /(?:^|,)\s*(no-referrer|same-origin|strict-origin)\s*$/i.test(String(upstream));
      if (storage || !stricter) headers[key] = value;
    }
  }
}

// Next discards headers() on external rewrites. Node publishes the upstream
// response before Next copies its headers, even for requests queued at startup.
export function configureConvexProxyHeaders(origins: typeof SELFHOST_CONVEX_ORIGINS | null) {
  const previous = runtime[subscription];
  if (previous) {
    unsubscribe(channel, previous);
    delete runtime[subscription];
  }
  if (!origins) return;

  const onResponse = (event: unknown) => {
    if (!event || typeof event !== "object" || !("request" in event) || !("response" in event)) return;
    const { request, response } = event;
    if (!(request instanceof ClientRequest) || !(response instanceof IncomingMessage)) return;
    // Next adds x-forwarded-host. Only the actual loopback destination selects the policy.
    if (!request.hasHeader("x-forwarded-host") || request.host !== response.socket.remoteAddress) return;
    const peer = `${request.protocol}//${request.host}:${response.socket.remotePort}`;
    if (peer !== origins.api && peer !== origins.site) return;

    const path = request.path.split("?", 1)[0];
    if (peer === origins.api && !path.startsWith("/api/")) return;
    applyPolicy(response.headers, peer === origins.api ? path.startsWith("/api/storage/") : isModuleFile(path));
  };
  subscribe(channel, onResponse);
  runtime[subscription] = onResponse;
}
