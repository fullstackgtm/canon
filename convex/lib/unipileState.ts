/**
 * The signed state of a login on Unipile's hosted page. It rides in Unipile's `name` field and comes back on the notify
 * callback, which carries nothing else Canon can trust. Keyed off Canon's Unipile API key under the login's own purpose,
 * so one kind of login's state never verifies as another's.
 *
 * Pure and runtime-neutral (Web Crypto only).
 */
import { hmacSha256Hex, sha256Hex } from "./webCrypto.ts";

/** A login is good for this long; Unipile's hosted page expires sooner on its own. */
export const HOSTED_LOGIN_MS = 2 * 60 * 60_000;

type Purpose = "canon-email/state" | "canon-calendar/state";
const b64url = (s: string) => btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64url = (s: string) => atob(s.replace(/-/g, "+").replace(/_/g, "/"));
const signature = async (apiKey: string, purpose: Purpose, body: string) => (await hmacSha256Hex(body, await hmacSha256Hex(purpose, apiKey))).slice(0, 43);

export async function signHostedState(apiKey: string, purpose: Purpose, fields: ReadonlyArray<string | number>): Promise<string> {
  const body = b64url(JSON.stringify(fields));
  return `${body}.${await signature(apiKey, purpose, body)}`;
}

/** The fields, if Canon signed them for this purpose. The caller checks what they are, and when they expire. */
export async function openHostedState(apiKey: string, purpose: Purpose, token: string): Promise<unknown[] | null> {
  const [body, sig, extra] = token.split(".");
  if (!body || !sig || extra !== undefined || token.length > 1000) return null;
  const [x, y] = await Promise.all([sha256Hex(await signature(apiKey, purpose, body)), sha256Hex(sig)]);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
  if (diff !== 0) return null;
  try {
    const parsed: unknown = JSON.parse(unb64url(body));
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}
