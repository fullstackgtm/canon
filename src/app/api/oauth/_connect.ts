/**
 * Signing an assistant in on an own install (docs/remote-mcp.md, "Signing in on an own install"): the client ids and
 * tokens it is given. Nothing is stored until a member approves: a client id carries its own registration, sealed.
 */
import { createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import { CONNECTION_TOKEN_PREFIX, redirectAddress, sameRedirect } from "../../../../convex/lib/agents/connect.ts";
import { pairingLabel } from "../../../../convex/lib/agents/attribution.ts";
import { evidenceSigner } from "../../../lib/moduleEvidence.ts";

const MAX_CLIENT_ID = 5000;

/** Derived from the install's own service key, which only its app server holds. */
function seal(purpose: "client" | "refresh" | "access", value: string): Buffer {
  const signer = evidenceSigner();
  if (!signer) throw new Error("Service JWT signing is not configured");
  const key = Buffer.from(hkdfSync("sha256", signer.privateKeyPem, "", `canon-connect-${purpose}`, 32));
  return createHmac("sha256", key).update(value).digest();
}

export type Client = { name: string; redirectUris: string[] };

export function clientIdFor({ name, redirectUris }: Client): string {
  const body = Buffer.from(JSON.stringify([name, redirectUris, randomBytes(9).toString("base64url")])).toString("base64url");
  return `${body}.${seal("client", body).toString("base64url")}`;
}

export function readClientId(clientId: string): Client | null {
  if (clientId.length > MAX_CLIENT_ID) return null;
  const [body, mac, ...rest] = clientId.split(".");
  if (!body || !mac || rest.length) return null;
  const [given, expected] = [Buffer.from(mac, "base64url"), seal("client", body)];
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  const [name, redirectUris] = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as [string, string[]];
  return { name, redirectUris };
}

/** The address this app asked for its answer at, or null when it registered another. One that registered a single address may leave it out. */
export function registeredRedirect({ redirectUris }: Client, asked: string | null | undefined): string | null {
  const uri = asked ?? (redirectUris.length === 1 ? redirectUris[0]! : "");
  return redirectUris.some((registered) => sameRedirect(registered, uri)) ? uri : null;
}

/** What Canon keeps of a registration request, or null when it names no address Canon would answer at. */
export function registration(body: Record<string, unknown>): Client | null {
  const asked = body.redirect_uris;
  if (!Array.isArray(asked) || asked.length > 10) return null;
  const redirectUris = [...new Set(asked.filter((uri): uri is string => redirectAddress(uri) !== null))].slice(0, 5);
  return redirectUris.length ? { name: pairingLabel(typeof body.client_name === "string" ? body.client_name.slice(0, 500) : undefined), redirectUris } : null;
}

const REFRESH_TOKEN_PREFIX = "canon_renew_";
export const newRefreshToken = () => REFRESH_TOKEN_PREFIX + randomBytes(32).toString("hex");
/** The same spent token always gives the same next one, so a renewal asked twice because its answer was lost makes one successor. */
export const nextRefreshToken = (spent: string) => REFRESH_TOKEN_PREFIX + seal("refresh", spent).toString("hex");
export const accessTokenFor = (refreshToken: string) => CONNECTION_TOKEN_PREFIX + seal("access", refreshToken).toString("hex");

/** RFC 8707: the token is for this install's /mcp. Its query (?approval=) and a trailing slash name the same place. */
export function isThisMcp(resource: string | null | undefined, origin: string): boolean {
  if (!resource) return true;
  try {
    const url = new URL(resource);
    return !url.hash && !url.username && !url.password && url.origin + url.pathname.replace(/\/$/, "") === `${origin}/mcp`;
  } catch { return false; }
}
