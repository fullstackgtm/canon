import { api } from "../../../../../convex/_generated/api.js";
import { connectOrigin } from "../../../../lib/ownInstall.ts";
import { authBrokerClient, rateLimit, sha256, tooManyRequests } from "../../cli/_lib.ts";
import { publicGtmApi } from "../../gtm/_lib.ts";
import { callerIdentity, oauthError, readOauthBody, unavailable } from "../_lib.ts";

export const dynamic = "force-dynamic";

/** RFC 7009 on an own install: an assistant that signs out ends its pairing. An unknown token answers the same 200. */
export const POST = publicGtmApi(async (request) => {
  if (!connectOrigin()) return new Response(null, { status: 404 });
  const { token, client_id: clientId } = await readOauthBody(request);
  if (!rateLimit(request, "/api/oauth/revoke", 60, 60_000, callerIdentity(request, clientId))) return tooManyRequests();
  if (!token || !clientId) return oauthError("invalid_request", "token and client_id are required");
  try {
    await authBrokerClient().mutation(api.cliAuth.disconnect, { tokenHash: sha256(token), clientHash: sha256(clientId) });
  } catch { return unavailable(); }
  return new Response(null, { status: 200, headers: { "Cache-Control": "no-store" } });
});
