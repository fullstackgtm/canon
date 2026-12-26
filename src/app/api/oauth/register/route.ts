import { isJsonContentType } from "../../../../lib/httpOrigin.ts";
import { connectOrigin } from "../../../../lib/ownInstall.ts";
import { readBoundedJson } from "../../../../lib/readBoundedJson.ts";
import { rateLimit, tooManyRequests } from "../../cli/_lib.ts";
import { publicGtmApi } from "../../gtm/_lib.ts";
import { clientIdFor, registration } from "../_connect.ts";
import { oauthError } from "../_lib.ts";

export const dynamic = "force-dynamic";

/**
 * Dynamic client registration (RFC 7591) on an own install. It stores nothing and fetches nothing: the client id it
 * answers with carries the name and addresses. Every client is public (PKCE, no secret), whatever it asks for.
 */
export const POST = publicGtmApi(async (request) => {
  if (!connectOrigin()) return new Response(null, { status: 404 });
  if (!rateLimit(request, "/api/oauth/register", 30)) return tooManyRequests();
  if (!isJsonContentType(request)) return oauthError("invalid_client_metadata", "Send the registration as application/json");
  const body = await readBoundedJson(request, 8 * 1024);
  if (body instanceof Response) return oauthError("invalid_client_metadata", "Send one JSON object of at most 8 KB", body.status);
  const client = registration(body);
  if (!client) return oauthError("invalid_redirect_uri", "Give redirect_uris: up to 10 addresses of at most 512 characters, https or on this computer");
  return Response.json({
    client_id: clientIdFor(client),
    client_id_issued_at: Math.floor(Date.now() / 1000),
    client_name: client.name,
    redirect_uris: client.redirectUris,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  }, { status: 201, headers: { "Cache-Control": "no-store" } });
});
