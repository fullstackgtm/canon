import { createHash } from "node:crypto";
import { api } from "../../../../../convex/_generated/api.js";
import { publicGtmApi } from "../../gtm/_lib.ts";
import { connectOrigin } from "../../../../lib/ownInstall.ts";
import {
  authBrokerClient,
  newCliToken,
  plainConvexClient,
  rateLimit,
  sha256,
  tooManyRequests,
} from "../../cli/_lib.ts";
import { accessTokenFor, isThisMcp, newRefreshToken, nextRefreshToken, readClientId, registeredRedirect } from "../_connect.ts";
import {
  callerIdentity,
  DEVICE_CODE_GRANT,
  oauthError,
  pollTooFast,
  readOauthBody,
  unavailable,
} from "../_lib.ts";

export const dynamic = "force-dynamic";

// Matches cliAuth's TOKEN_TTL_MS (90 days) — the broker token the claim mints.
const TOKEN_TTL_SECONDS = 90 * 24 * 60 * 60;

/**
 * An assistant that signed in on an own install turns its one-time code, or its renewal token, into tokens for /mcp.
 * Convex decides; it only ever sees hashes.
 */
async function connectionGrant(body: Record<string, string>, origin: string): Promise<Response> {
  const code = body.grant_type === "authorization_code";
  const secret = code ? body.code : body.refresh_token;
  if (!secret || !body.client_id) return oauthError("invalid_request", `${code ? "code" : "refresh_token"} and client_id are required`);
  // Anyone can write a link to the approval page, so what the app registered is checked here again, where its code becomes a token.
  const client = readClientId(body.client_id);
  if (!client) return oauthError("invalid_client", "This server does not know this client_id. Register again.", 401);
  const redirectUri = registeredRedirect(client, body.redirect_uri);
  if (code && redirectUri === null) return oauthError("invalid_grant", "redirect_uri is not one this client registered");
  if (!isThisMcp(body.resource, origin)) return oauthError("invalid_target", `This server issues tokens for ${origin}/mcp only`);
  if (code && !/^[A-Za-z0-9._~-]{43,128}$/.test(body.code_verifier ?? "")) return oauthError("invalid_grant", "code_verifier is missing or malformed");
  const refreshToken = code ? newRefreshToken() : nextRefreshToken(secret);
  const accessToken = accessTokenFor(refreshToken);
  const hashes = { clientHash: sha256(body.client_id), accessTokenHash: sha256(accessToken), refreshTokenHash: sha256(refreshToken) };
  const broker = authBrokerClient();
  const granted = code
    ? await broker.mutation(api.cliAuth.exchangeCode, {
      ...hashes, codeHash: sha256(secret), redirectUri: redirectUri!,
      codeChallenge: createHash("sha256").update(body.code_verifier!).digest("base64url"),
      // Every pairing has a token of its own. Nobody is ever given this one.
      tokenHash: sha256(newCliToken()),
    })
    : await broker.mutation(api.cliAuth.renewConnection, { ...hashes, spentHash: sha256(secret) });
  if (!granted) return oauthError("invalid_grant", code ? "This code expired, was used or belongs to another request. Sign in again." : "This connection ended. Sign in again.");
  return Response.json(
    { access_token: accessToken, token_type: "Bearer", expires_in: granted.expiresInSeconds, refresh_token: refreshToken, scope: "canon" },
    { headers: { "Cache-Control": "no-store", Pragma: "no-cache" } },
  );
}

/**
 * RFC 8628 §3.4–3.5 token endpoint for the device-code grant. Success means
 * a human approved the pairing in the dashboard; the access token returned is
 * the SAME broker token the legacy CLI pairing issues (`fsgtm_` prefix,
 * org-scoped, revocable at /dashboard/cli-auth). Errors use the RFC shapes:
 * authorization_pending / slow_down / expired_token / access_denied.
 */
export const POST = publicGtmApi(async (request) => {
  const body = await readOauthBody(request);
  if (!rateLimit(request, "/api/oauth/token", 60, 60_000, callerIdentity(request, body.client_id))) return tooManyRequests();

  const origin = connectOrigin();
  if (origin && (body.grant_type === "authorization_code" || body.grant_type === "refresh_token")) return connectionGrant(body, origin).catch(unavailable);
  if (body.grant_type !== DEVICE_CODE_GRANT) {
    return oauthError(
      "unsupported_grant_type",
      `grant_type must be ${DEVICE_CODE_GRANT}`,
    );
  }
  const deviceCode = body.device_code;
  if (!deviceCode) {
    return oauthError("invalid_request", "device_code is required");
  }

  const deviceCodeHash = sha256(deviceCode);
  if (pollTooFast(deviceCodeHash)) {
    return oauthError(
      "slow_down",
      "Polling faster than the advertised interval; increase your poll interval by 5 seconds",
    );
  }

  const client = plainConvexClient();
  const { status } = await client.mutation(api.cliAuth.poll, { deviceCodeHash });
  if (status === "pending") {
    return oauthError(
      "authorization_pending",
      "The operator has not approved the code yet; keep polling at the advertised interval",
    );
  }
  if (status === "denied") {
    return oauthError("access_denied", "The operator denied this pairing request");
  }
  if (status === "claimed") {
    return oauthError("invalid_grant", "This device code was already redeemed");
  }
  if (status !== "approved") {
    return oauthError(
      "expired_token",
      "This device code is expired or unknown; start a new device authorization",
    );
  }

  const accessToken = newCliToken();
  try {
    await client.mutation(api.cliAuth.claim, {
      deviceCodeHash,
      tokenHash: sha256(accessToken),
    });
  } catch {
    // Concurrently claimed/expired between poll and claim — never hand back
    // a token that was not persisted. (Same guard as /api/cli/auth/poll.)
    return oauthError(
      "expired_token",
      "This device code expired or was redeemed concurrently; start a new device authorization",
    );
  }

  return Response.json(
    {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: TOKEN_TTL_SECONDS,
    },
    { headers: { "Cache-Control": "no-store", Pragma: "no-cache" } },
  );
});
