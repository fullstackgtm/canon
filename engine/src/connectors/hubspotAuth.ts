import { randomBytes } from "node:crypto";
import { HUBSPOT_SYNC_SCOPES, missingHubspotScopes } from "./hubspotScopes.ts";

/**
 * HubSpot CLI authentication.
 *
 * Two paths, ordered by how little web they need:
 * 1. A service key, or the token of a private app from before HubSpot stopped making new ones (2026-10-26):
 *    no OAuth at all; made once in HubSpot.
 * 2. Bring-your-own-app OAuth with an RFC 8252 loopback redirect — the
 *    browser is used for exactly one thing (the consent grant); the CLI
 *    captures the code on 127.0.0.1 and performs the exchange itself.
 *
 * HubSpot does not support the device-authorization grant or PKCE-only
 * public clients, so the loopback flow requires the user's own app client
 * id/secret, which are kept locally for silent refresh.
 */

const HS_AUTH_URL = "https://app.hubspot.com/oauth/authorize";
const HS_TOKEN_URL = "https://api.hubapi.com/oauth/v1/token";
const HS_API_URL = "https://api.hubapi.com";

export const DEFAULT_OAUTH_SCOPES = [
  "crm.objects.deals.read",
  "crm.objects.owners.read",
  "crm.objects.companies.read",
  "crm.objects.contacts.read",
  "crm.objects.deals.write",
];

export const DEFAULT_LOOPBACK_PORT = 8763;

/**
 * OAuth error responses can echo request parameters (client_secret, code).
 * Surface only the standard `error`/`error_description` fields, never the raw
 * body, so secrets never reach logs.
 */
async function safeTokenError(response: Response): Promise<string> {
  let description: string | undefined;
  try {
    const data = await response.json();
    description = data?.error_description ?? data?.error ?? data?.message;
  } catch {
    // Non-JSON body — withhold it entirely.
  }
  return description
    ? `${response.status} (${String(description).slice(0, 200)})`
    : `HTTP ${response.status} ${response.statusText}`.trim();
}

export type HubspotTokenSet = {
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
};

/**
 * The scopes HubSpot says a private-app token has, or null when it won't say: HubSpot documents this only for private
 * apps, not for service keys.
 */
export async function privateAppScopes(token: string, fetchImpl: typeof fetch): Promise<string[] | null> {
  try {
    const response = await fetchImpl(`${HS_API_URL}/oauth/v2/private-apps/get/access-token-info`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tokenKey: token }),
    });
    if (!response.ok) return null;
    const data = await response.json();
    return Array.isArray(data?.scopes) ? data.scopes.filter((scope: unknown) => typeof scope === "string") : null;
  } catch {
    return null;
  }
}

/** One small read per scope. The owners read is the sync's own first call. */
const SCOPE_READS: Record<string, string> = {
  "crm.objects.owners.read": "/crm/v3/owners?limit=1",
  "crm.objects.companies.read": "/crm/v3/objects/companies?limit=1",
  "crm.objects.contacts.read": "/crm/v3/objects/contacts?limit=1",
  "crm.objects.deals.read": "/crm/v3/objects/deals?limit=1",
  "sales-email-read": "/crm/v3/objects/emails?limit=1",
  "files.read": "/files/v3/files/search?limit=1",
};

/**
 * Whether a service key or private-app token can run the sync, found by reading one record of each kind it reads, so
 * a key that can't is refused up front, naming every missing scope, instead of failing the first sync one 403 at a
 * time. `reason` says what to change, and holds nothing of the key or of HubSpot's answer.
 */
export async function checkHubspotKey(
  token: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true; scopes: string[] } | { ok: false; reason: string }> {
  if (/[*•]/.test(token)) return { ok: false, reason: "That is the hidden form of the key: in HubSpot, choose Show first, then Copy, and paste it again." };
  if (!/^[\x21-\x7e]+$/.test(token)) return { ok: false, reason: "That has characters a HubSpot key never has: copy it again with the Copy button in HubSpot." };
  const [listed, ...reads] = await Promise.all([
    privateAppScopes(token, fetchImpl),
    ...Object.entries(SCOPE_READS).map(async ([scope, path]) => {
      const status = await fetchImpl(`${HS_API_URL}${path}`, { headers: { Authorization: `Bearer ${token}` } }).then((response) => response.status, () => 0);
      return { scope, status };
    }),
  ]);
  if (reads.some((read) => read.status === 401)) {
    return { ok: false, reason: "HubSpot doesn't accept this key: open it in HubSpot, choose Show, then Copy, and paste it again, or make a new one if it has expired." };
  }
  const needed = reads.filter((read) => HUBSPOT_SYNC_SCOPES.includes(read.scope));
  const readable = reads.filter((read) => read.status >= 200 && read.status < 300).map((read) => read.scope);
  // What HubSpot refused is missing, whatever its list says. Anything else it did not answer says nothing about the key.
  const refused = needed.filter((read) => read.status === 403).map((read) => read.scope);
  const scopes = [...new Set([...(listed ?? []).filter((scope) => !refused.includes(scope)), ...readable])];
  if (refused.length) return { ok: false, reason: missingHubspotScopes([...scopes, ...needed.map((read) => read.scope).filter((scope) => !refused.includes(scope))])! };
  const silent = needed.find((read) => !readable.includes(read.scope));
  if (silent) {
    const why = silent.status ? `HubSpot didn't answer (HTTP ${silent.status})` : "Canon couldn't reach HubSpot at api.hubapi.com";
    return { ok: false, reason: `${why}, so the key could not be checked. Nothing was saved. Try again in a minute.` };
  }
  return { ok: true, scopes };
}

async function tokenRequest(
  params: Record<string, string>,
  fetchImpl: typeof fetch,
): Promise<HubspotTokenSet> {
  const response = await fetchImpl(HS_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params).toString(),
  });
  if (!response.ok) {
    throw new Error(`HubSpot token request failed: ${await safeTokenError(response)}`);
  }
  const data = await response.json();
  if (!data.access_token) throw new Error("HubSpot token response had no access_token.");
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresAt: Date.now() + (data.expires_in ?? 1800) * 1000,
  };
}

export async function exchangeHubspotCode(options: {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  code: string;
  fetchImpl?: typeof fetch;
}): Promise<HubspotTokenSet> {
  return tokenRequest(
    {
      grant_type: "authorization_code",
      client_id: options.clientId,
      client_secret: options.clientSecret,
      redirect_uri: options.redirectUri,
      code: options.code,
    },
    options.fetchImpl ?? fetch,
  );
}

export async function refreshHubspotToken(options: {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  fetchImpl?: typeof fetch;
}): Promise<HubspotTokenSet> {
  return tokenRequest(
    {
      grant_type: "refresh_token",
      client_id: options.clientId,
      client_secret: options.clientSecret,
      refresh_token: options.refreshToken,
    },
    options.fetchImpl ?? fetch,
  );
}

export type LoopbackLoginOptions = {
  clientId: string;
  clientSecret: string;
  /** Must match a redirect URL registered on the HubSpot app: http://localhost:<port>/callback */
  port?: number;
  scopes?: string[];
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  /** Receives the authorize URL; default prints it and best-effort opens a browser. */
  openUrl?: (url: string) => void | Promise<void>;
  log?: (message: string) => void;
};

/**
 * RFC 8252 loopback OAuth: serve one request on 127.0.0.1, send the user to
 * the provider consent page, capture the code locally, exchange it directly.
 */
export async function runHubspotLoopbackLogin(
  options: LoopbackLoginOptions,
): Promise<HubspotTokenSet> {
  const port = options.port ?? DEFAULT_LOOPBACK_PORT;
  const scopes = options.scopes ?? DEFAULT_OAUTH_SCOPES;
  const log = options.log ?? ((message: string) => console.error(message));
  const redirectUri = `http://localhost:${port}/callback`;
  const state = randomBytes(16).toString("hex");
  // Deferred: `node:http` transitively compiles node's bundled undici on
  // import (~10ms+, 12% of a demo-audit run's CPU profile). This module is in
  // the eager graph of every CLI invocation via help.ts/auth.ts, but the
  // server is only needed during the interactive OAuth loopback login.
  const { createServer } = await import("node:http");

  const code = await new Promise<string>((resolve, reject) => {
    const server = createServer((request, response) => {
      const url = new URL(request.url ?? "/", `http://localhost:${port}`);
      if (url.pathname !== "/callback") {
        response.writeHead(404).end();
        return;
      }
      const receivedState = url.searchParams.get("state");
      const receivedCode = url.searchParams.get("code");
      const error = url.searchParams.get("error");
      response.writeHead(200, { "Content-Type": "text/html" });
      response.end(
        "<html><body><p>CanonCRM CLI login complete. You can close this tab.</p></body></html>",
      );
      server.close();
      clearTimeout(timer);
      if (error) {
        reject(new Error(`HubSpot authorization failed: ${error}`));
      } else if (receivedState !== state) {
        reject(new Error("OAuth state mismatch; aborting login."));
      } else if (!receivedCode) {
        reject(new Error("HubSpot redirected without an authorization code."));
      } else {
        resolve(receivedCode);
      }
    });

    const timer = setTimeout(() => {
      server.close();
      reject(new Error("Timed out waiting for the OAuth redirect."));
    }, options.timeoutMs ?? 5 * 60 * 1000);

    server.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });

    server.listen(port, "127.0.0.1", () => {
      const authorizeUrl =
        `${HS_AUTH_URL}?` +
        new URLSearchParams({
          response_type: "code",
          client_id: options.clientId,
          redirect_uri: redirectUri,
          scope: scopes.join(" "),
          state,
        }).toString();
      log(`Open this URL to authorize (waiting on ${redirectUri}):\n\n  ${authorizeUrl}\n`);
      void (options.openUrl ?? openInBrowser)(authorizeUrl);
    });
  });

  return exchangeHubspotCode({
    clientId: options.clientId,
    clientSecret: options.clientSecret,
    redirectUri,
    code,
    fetchImpl: options.fetchImpl,
  });
}

export async function openInBrowser(url: string) {
  // Headless contexts (agent sandboxes, CI, tests) suppress the OS browser;
  // every flow that opens a URL also prints it for manual use.
  if (process.env.FSGTM_NO_BROWSER) return;
  // The URL may come from an external source (e.g. a broker deployment's
  // verification URL). Only ever hand a well-formed http(s) URL to the OS
  // opener — this prevents a leading `-` from being read as a flag by
  // xdg-open and refuses non-web schemes outright.
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return;
  }
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && parsed.hostname === "127.0.0.1")) return;
  if (parsed.username || parsed.password) return;
  const safeUrl = parsed.toString();

  const { spawn } = await import("node:child_process");
  try {
    if (process.platform === "darwin") {
      spawn("open", [safeUrl], { stdio: "ignore", detached: true }).on("error", () => {});
    } else if (process.platform === "win32") {
      spawn("rundll32.exe", ["url.dll,FileProtocolHandler", safeUrl], { stdio: "ignore", detached: true }).on("error", () => {});
    } else {
      // `--` ends option parsing so the URL is never treated as a flag.
      spawn("xdg-open", ["--", safeUrl], { stdio: "ignore", detached: true }).on("error", () => {});
    }
  } catch {
    // Printing the URL is the contract; opening a browser is best-effort.
  }
}
