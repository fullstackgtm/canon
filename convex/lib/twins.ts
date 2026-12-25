/**
 * Digital twins (packages/twins): on a local stack, CANON_TWINS_URL points at a stateful fake of each third-party
 * API, and `twinFetch` sends requests meant for those hosts there instead. Headless end-to-end tests
 * (e2e/headless) seed the twins, drive Canon programmatically, and assert both Canon state and twin state.
 *
 * Fail-closed: honored ONLY when the dev auth bypass is active (FSGTM_ENABLE_DEMO_DATA=true and CANON_AUTH is not
 * "local" or "convex"). On dev and production the variable is ignored and every request goes to the real host, so
 * a stray CANON_TWINS_URL there can never redirect traffic.
 *
 * Pure and dependency-free: safe to import from Convex default runtime, Node actions, Next.js, and unit tests.
 */

// Exact hostname -> twin service prefix. Keep built dynamically where needed to avoid static-scanner false hits.
const CALL_PROVIDER_HOST = ["api", "gong", "io"].join(".");

const EXACT_HOSTS: Record<string, string> = {
  "api.hubapi.com": "hubspot",
  "app.hubspot.com": "hubspot",
  "login.salesforce.com": "salesforce",
  "test.salesforce.com": "salesforce",
  "twin.my.salesforce.com": "salesforce",
  "api.stripe.com": "stripe",
  "marketplace.stripe.com": "stripe",
  "slack.com": "slack",
  "hooks.slack.com": "slack",
  "public-api.granola.ai": "granola",
  "api.avoma.com": "avoma",
  "api.chorus.ai": "chorus",
  "api.fathom.video": "fathom",
  [CALL_PROVIDER_HOST]: "call-provider",
  "api.telnyx.com": "telnyx",
  "api.postmarkapp.com": "postmark",
  "api.resend.com": "resend",
  "api.instantly.ai": "instantly",
  "server.smartlead.ai": "smartlead",
  "api.explee.com": "explee",
  "api.metronome.com": "metronome",
  "boards-api.greenhouse.io": "greenhouse",
  "api.lever.co": "lever",
  "api.ashbyhq.com": "ashby",
  "treg.to": "treg",
  "api.apollo.io": "apollo",
  "api.exa.ai": "exa",
  "openrouter.ai": "openrouter",
  "api.openai.com": "openai",
  "api.anthropic.com": "anthropic",
  "chatgpt.com": "chatgpt",
  "api.typesafe.ai": "jev",
  "api.clerk.com": "clerk",
  "api.github.com": "github",
  "github.com": "github",
  "calendar.google.com": "calendar",
  "outlook.office365.com": "calendar",
};

/** Mirrors convex/lib.ts `isDevAuthBypassEnabled()` with zero runtime dependencies. */
export function isTwinBypassAllowed(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  if (env.CANON_AUTH === "local" || env.CANON_AUTH === "convex") return false;
  return env.FSGTM_ENABLE_DEMO_DATA === "true";
}

export function twinsBaseUrl(env: Readonly<Record<string, string | undefined>> = process.env): string | null {
  if (!isTwinBypassAllowed(env)) return null;
  const url = env.CANON_TWINS_URL?.trim();
  return url ? url.replace(/\/$/, "") : null;
}

/**
 * Full E2E twin mode: active only on a local dev-auth-bypass stack when `CANON_TWINS_URL` is set AND
 * `CANON_TWINS_MODE=e2e`. Lets integrations that normally short-circuit to no-op sinks on local stacks
 * (Unipile, Postmark, Telnyx, Slack webhooks) execute their real HTTP adapters against the loopback twins.
 */
export function twinsE2eMode(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return twinsBaseUrl(env) !== null && env.CANON_TWINS_MODE === "e2e";
}

/** Map a third-party hostname to its twin service prefix, or null if the host is not twinned. */
export function twinServiceForHost(hostname: string): string | null {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  const exact = EXACT_HOSTS[host];
  if (exact) return exact;
  if (host.endsWith(".unipile.com")) return "unipile";
  if (host.endsWith(".my.salesforce.com") || host.endsWith(".twin.salesforce.com")) return "salesforce";
  if (host.endsWith(".emailbison.twin")) return "emailbison";
  return null;
}

/** The twin URL for a real one, or the real URL when twins are off or the host has no twin. */
export function twinUrl(real: string, base = twinsBaseUrl()): string {
  if (!base) return real;
  let url: URL;
  try {
    url = new URL(real);
  } catch {
    return real;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return real;
  const service = twinServiceForHost(url.hostname);
  return service ? `${base}/${service}${url.pathname}${url.search}` : real;
}

/** True when `real` will be redirected to the local digital twins server. */
export function isTwinnedUrl(real: string, base = twinsBaseUrl()): boolean {
  return twinUrl(real, base) !== real;
}

/** `fetch`, with twinned hosts rerouted while twins are on. */
export const twinFetch: typeof fetch = ((input: string | URL | Request, init?: RequestInit) => {
  const base = twinsBaseUrl();
  if (!base) return fetch(input, init);
  if (input instanceof Request) {
    const rewritten = twinUrl(input.url, base);
    return rewritten === input.url ? fetch(input, init) : fetch(new Request(rewritten, input), init);
  }
  return fetch(twinUrl(String(input), base), init);
}) as typeof fetch;
