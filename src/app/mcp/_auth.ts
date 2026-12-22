import { internalClientId } from "../../../convex/lib/agents/attribution.ts";
import type { AuthInfo } from "@modelcontextprotocol/server";

type ClerkOAuthAuth = {
  isAuthenticated: boolean;
  tokenType: string | null;
  clientId?: string | null;
  scopes?: string[] | null;
  userId?: string | null;
};

export function verifyClerkToken(auth: ClerkOAuthAuth, token: string): AuthInfo | undefined {
  if (!token || !auth.isAuthenticated) return undefined;
  if (auth.tokenType !== "oauth_token") throw new Error("Expected Clerk OAuth authentication");
  if (!auth.clientId || internalClientId(auth.clientId) || !auth.scopes || !auth.userId) return undefined;
  return { token, clientId: auth.clientId, scopes: auth.scopes, extra: { userId: auth.userId } };
}

export function withMcpAuth(
  handler: (request: Request, options: { authInfo: AuthInfo }) => Promise<Response>,
  verify: (request: Request, token?: string) => Promise<AuthInfo | Response | undefined>,
  options: { required: true; resourceMetadataPath?: string; resourceUrl?: string },
) {
  return async (request: Request) => {
    const token = request.headers.get("authorization")?.match(/^Bearer\s+(\S+)$/i)?.[1];
    let info: AuthInfo | Response | undefined;
    try { info = await verify(request, token); } catch { /* Invalid or rejected credentials receive the same challenge. */ }
    if (info instanceof Response) return info;
    if (info) return handler(request, { authInfo: info });
    const origin = new URL(options.resourceUrl || request.url).origin;
    const metadata = new URL(options.resourceMetadataPath || "/.well-known/oauth-protected-resource/mcp", origin);
    return Response.json({ error: "invalid_token", error_description: "A valid bearer token is required." }, {
      status: 401,
      headers: { "WWW-Authenticate": `Bearer resource_metadata="${metadata.href}"` },
    });
  };
}

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "*",
  "Access-Control-Max-Age": "86400",
};

export function protectedResourceHandlerClerk({ resource }: { resource: string }) {
  return (_request: Request) => {
    const key = process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY;
    if (!key) throw new Error("Missing NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY");
    const host = Buffer.from(key.replace(/^pk_(test|live)_/, ""), "base64").toString("utf8").replace(/\$/, "");
    const issuer = `https://${host}`;
    return Response.json({
      resource,
      authorization_servers: [issuer],
      token_types_supported: ["urn:ietf:params:oauth:token-type:access_token"],
      token_introspection_endpoint: `${issuer}/oauth/token`,
      token_introspection_endpoint_auth_methods_supported: ["client_secret_post", "client_secret_basic"],
      jwks_uri: `${issuer}/.well-known/jwks.json`,
      authorization_data_types_supported: ["oauth_scope"],
      authorization_data_locations_supported: ["header", "body"],
      key_challenges_supported: [{ challenge_type: "urn:ietf:params:oauth:pkce:code_challenge", challenge_algs: ["S256"] }],
      service_documentation: "https://clerk.com/docs",
    }, { headers: { ...corsHeaders, "Cache-Control": "max-age=3600" } });
  };
}

export function metadataCorsOptionsRequestHandler() {
  return () => new Response(null, { status: 200, headers: corsHeaders });
}
