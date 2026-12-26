/**
 * What the server, the approval page and Convex must agree on when an assistant connects to an own install by signing
 * in (docs/remote-mcp.md, "Signing in on an own install"). Pure.
 */

/** An access token of a connected assistant. Every other surface looks fsgtm_ tokens up elsewhere and refuses it. */
export const CONNECTION_TOKEN_PREFIX = "fsgtm_mcp_";

/** Older Cursor versions take the answer at this address instead of a loopback one. No other app address is taken. */
const CURSOR_CALLBACK = "cursor://anysphere.cursor-mcp/oauth/callback";
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const MAX_ADDRESS = 512;

export const isLoopbackHost = (hostname: string) => LOOPBACK.has(hostname);

/** The address an app wants its answer at, or null when Canon would never send one there. */
export function redirectAddress(raw: unknown): URL | null {
  if (typeof raw !== "string" || raw.length > MAX_ADDRESS || !/^[\x21-\x7e]+$/.test(raw) || raw.includes("#") || raw.includes("\\")) return null;
  let url: URL;
  try { url = new URL(raw); } catch { return null; }
  if (raw === CURSOR_CALLBACK) return url;
  if (url.username || url.password || !url.hostname) return null;
  return url.protocol === "https:" || (url.protocol === "http:" && isLoopbackHost(url.hostname)) ? url : null;
}

/** An asked address is the registered one exactly. Only an app on this computer may come back on another port (RFC 8252 §7.3). */
export function sameRedirect(registered: string, asked: string): boolean {
  if (registered === asked) return redirectAddress(asked) !== null;
  const [a, b] = [redirectAddress(registered), redirectAddress(asked)];
  if (!a || !b || a.protocol !== "http:" || b.protocol !== "http:") return false;
  a.port = b.port = "";
  return a.href === b.href;
}

/** A SHA-256 in base64url: the only PKCE challenge taken. */
export const isCodeChallenge = (value: string) => /^[A-Za-z0-9_-]{43}$/.test(value);
export const isHash = (value: string) => /^[a-f0-9]{64}$/.test(value);

export type ConnectionRequest = { name: string; clientHash: string; redirectUri: string; codeChallenge: string; state?: string };

export const isState = (value: string) => /^[\x20-\x7e]*$/.test(value);

/** What an app asked for, as one address parameter: it holds nothing secret and grants nothing. */
export function packRequest(request: ConnectionRequest): string {
  const bytes = new TextEncoder().encode(JSON.stringify(request));
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** The longest that a sign-in on the way still brings back (src/lib/localSignIn.ts). It leaves an app about 1,000 characters of state. */
const MAX_PACKED = 1_900;
export const isPackedRequest = (value: string) => value.length <= MAX_PACKED && /^[A-Za-z0-9_-]+$/.test(value);

/** Anyone can write a link to the approval page, so everything in it is checked again here. */
export function unpackRequest(value: string): ConnectionRequest | null {
  if (!isPackedRequest(value)) return null;
  try {
    const bytes = Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
    const { name, clientHash, redirectUri, codeChallenge, state } = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (typeof name !== "string" || typeof clientHash !== "string" || !isHash(clientHash) || !redirectAddress(redirectUri) ||
        typeof codeChallenge !== "string" || !isCodeChallenge(codeChallenge) || (state !== undefined && (typeof state !== "string" || !isState(state)))) return null;
    return { name, clientHash, redirectUri, codeChallenge, ...(state === undefined ? {} : { state }) };
  } catch { return null; }
}

/** Where the person's browser goes with the answer. `iss` lets the app check which Canon answered (RFC 9207). */
export function answerAddress(request: Pick<ConnectionRequest, "redirectUri" | "state">, issuer: string, answer: { code: string } | { error: "access_denied" }): string {
  const url = new URL(request.redirectUri);
  for (const [key, value] of Object.entries({ ...answer, ...(request.state === undefined ? {} : { state: request.state }), iss: issuer })) url.searchParams.set(key, value);
  return url.href;
}
