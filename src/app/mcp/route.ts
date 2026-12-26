import { PAIRED_CLIENT_PREFIX } from "../../../convex/lib/agents/attribution.ts";
import { failedAuthLimit, rateLimitResponse } from "../../lib/failedAuthLimit.ts";
import { CONNECTION_TOKEN_PREFIX } from "../../../convex/lib/agents/connect.ts";
import { connectOrigin, ownInstall } from "../../lib/ownInstall.ts";
import type { RateKind } from "../api/v1/_rateLimit.ts";

/**
 * Remote MCP endpoint (streamable HTTP) with Clerk OAuth — FEATURE-FLAGGED.
 *
 * Until MCP_REMOTE_ENABLED=true this route (and its protected-resource
 * metadata sibling) is a plain 404: nothing is advertised that isn't live,
 * and none of the MCP/Clerk machinery is even imported. Flipping the flag
 * requires Clerk Dashboard prerequisites (OAuth + Dynamic Client
 * Registration) — see docs/remote-mcp.md for the exact steps, the DCR abuse
 * surface, and the rollout checklist.
 *
 * Callers authenticate with a Clerk OAuth access token (MCP clients, `canon
 * login`) or a paired CLI token (headless agents). A self-hosted install
 * (CANON_AUTH=local or convex) has no Clerk: it serves /mcp without the flag, to assistants that
 * signed in on the install itself (docs/remote-mcp.md) and to paired CLI tokens. Canon tools (./_canonTools.ts)
 * then run as that user through a short-lived service JWT, so normal role and
 * org checks apply. A connection can do what its user can do in the dashboard.
 */

export const dynamic = "force-dynamic";

type RouteHandler = (request: Request) => Response | Promise<Response>;

const cachedHandlers = new Map<string, RouteHandler>();

// Last time each user+client was recorded as agent-connected, so /mcp writes
// to Convex at most once per window per process.
const RECORD_INTERVAL_MS = 10 * 60 * 1000;
const lastRecorded = new Map<string, number>();

async function buildHandler(requestedMode: "automatic" | "agent" | "elicitation" | "browser", dangerousTools: boolean): Promise<RouteHandler> {
  // Imported lazily so the module graph (MCP server, Clerk server SDK) only
  // loads when the feature is actually enabled.
  const [{ withMcpAuth }, { createCanonMcpHandler }, jwt, { ConvexHttpClient }, { api }, limits] =
    await Promise.all([
      import("./_auth.ts"),
      import("./_handler.ts"),
      import("../../lib/canonServiceJwt.ts"),
      import("convex/browser"),
      import("../../../convex/_generated/api.js"),
      import("../api/v1/_rateLimit.ts"),
    ]);
  const convexUrl = () => {
    const url = process.env.NEXT_PUBLIC_CONVEX_URL;
    if (!url) throw new Error("NEXT_PUBLIC_CONVEX_URL is not configured");
    return url;
  };

  // Marks the user as agent-connected (it unlocks the dashboard). Never fails the request.
  const recordConnection = async (who: { clerkUserId: string; clerkOrgId?: string | null; cliTokenId?: string; expiresAt?: number }, clientId: string | undefined) => {
    const key = `${who.clerkUserId}|${who.clerkOrgId ?? ""}|${clientId ?? ""}`;
    const now = Date.now();
    if (now - (lastRecorded.get(key) ?? 0) < RECORD_INTERVAL_MS) return;
    const config = jwt.serviceJwtConfig();
    if (!config) return;
    lastRecorded.set(key, now);
    try {
      const convex = new ConvexHttpClient(convexUrl());
      convex.setAuth(jwt.signServiceJwt(config, { clerkUserId: who.clerkUserId, clerkOrgId: who.clerkOrgId, cliTokenId: who.cliTokenId, expiresAt: who.expiresAt, clientId }));
      await convex.mutation(api.agentConnections.record, {});
    } catch {
      lastRecorded.delete(key);
    }
  };

  type Caller = { token?: string; clientId?: string; extra?: Record<string, unknown> };
  const budgetFor = (caller: Caller | undefined, kind: RateKind) => {
    const userId = caller?.extra?.clerkUserId;
    const token = caller?.token;
    // A connected assistant's token changes every hour, so its limit follows the pairing.
    const credential = token?.startsWith("fsgtm_") && !token.startsWith(CONNECTION_TOKEN_PREFIX) ? limits.tokenKey(token) : `mcp:${userId}:${caller?.clientId ?? ""}`;
    const budget = limits.limitsFrom(process.env);
    return limits.apiLimiter.admit([
      { key: `${credential}:${kind}`, limit: budget.token[kind] },
      { key: `user:${userId}:${kind}`, limit: budget.workspace[kind] },
    ], Date.now());
  };
  const handler = createCanonMcpHandler({
    budgetFor, requestedMode, dangerousTools,
    clientFor(caller) {
      const config = jwt.serviceJwtConfig();
      const who = caller?.extra as { clerkUserId?: string; clerkOrgId?: string | null; cliTokenId?: string; expiresAt?: number } | undefined;
      if (!config || !who?.clerkUserId) throw new Error("Canon tools are not configured on this deployment.");
      const convex = new ConvexHttpClient(convexUrl());
      convex.setAuth(jwt.signServiceJwt(config, { clerkUserId: who.clerkUserId, clerkOrgId: who.clerkOrgId, cliTokenId: who.cliTokenId, expiresAt: who.expiresAt, clientId: caller?.clientId }));
      return convex;
    },
  });

  const authenticated = withMcpAuth(
    handler.fetch,
    async (_request, token) => {
      // No bearer -> no auth info; withMcpAuth turns that into an RFC 9728
      // 401 pointing at our protected-resource metadata.
      if (!token) return undefined;
      const ids = new URL(_request.url).searchParams.getAll("workspace");
      const workspace = ids[0];
      if (ids.length && (ids.length !== 1 || !workspace?.trim())) return Response.json({ error: "Supply one workspace id." }, { status: 400 });
      if (token.startsWith("fsgtm_agent_")) return undefined;
      if (token.startsWith("fsgtm_")) {
        // A connected assistant's access token, which only this server may look up, or a paired CLI token (headless agents).
        const connected = token.startsWith(CONNECTION_TOKEN_PREFIX);
        if (connected && !ownInstall()) return undefined;
        const who = connected
          // An assistant drops its sign-in on a 401, so a backend that is only restarting must not answer one.
          ? await (await import("../api/cli/_lib.ts")).authBrokerClient().action(api.agentIdentity.resolveConnection, { cliToken: token, workspace }).catch(() => "unavailable" as const)
          : await new ConvexHttpClient(convexUrl()).action(api.agentIdentity.resolveCliToken, { cliToken: token, workspace });
        if (!who) return undefined;
        if (who === "unavailable" || !who.cliTokenId) return Response.json(
          { error: "temporarily_unavailable", error_description: jwt.PAIRING_UNAVAILABLE.message },
          { status: 503, headers: jwt.PAIRING_UNAVAILABLE.headers },
        );
        const clientId = PAIRED_CLIENT_PREFIX + who.cliTokenId;
        await recordConnection(who, clientId);
        return { token, clientId, scopes: ["canon"], extra: { ...who, researchRequest: _request } };
      }
      if (ownInstall()) return undefined;
      const [{ verifyClerkToken }, { auth }] = await Promise.all([import("./_auth.ts"), import("@clerk/nextjs/server")]);
      const clerkAuth = await auth({ acceptsToken: "oauth_token" });
      const info = verifyClerkToken(clerkAuth, token);
      const userId = (info?.extra as { userId?: string } | undefined)?.userId;
      if (!info || !userId) return undefined;
      let clerkOrgId: string | null = null;
      if (workspace !== undefined) {
        const config = jwt.serviceJwtConfig();
        if (!config) return undefined;
        const convex = new ConvexHttpClient(convexUrl());
        convex.setAuth(jwt.signServiceJwt(config, { clerkUserId: userId, clientId: info.clientId }));
        const target = await convex.query(api.agentIdentityData.workspace, { workspaceId: workspace });
        if (!target) return Response.json({ error: "Workspace unavailable." }, { status: 403 });
        clerkOrgId = target.clerkOrgId;
      }
      await recordConnection({ clerkUserId: userId, clerkOrgId }, info.clientId);
      return { ...info, extra: { ...info.extra, clerkUserId: userId, clerkOrgId, researchRequest: _request } };
    },
    {
      required: true,
      resourceMetadataPath: "/.well-known/oauth-protected-resource/mcp",
      // Keep the challenge on the same public origin as discovery metadata.
      // Strict clients reject cross-origin resource_metadata URLs.
      resourceUrl: process.env.NEXT_PUBLIC_SITE_URL?.replace(/\/+$/, "") || undefined,
    },
  );
  return async (request) => {
    const failures = failedAuthLimit(request, "mcp");
    // An assistant's first request carries nothing and learns here where to sign in. Strangers sending the same must not shut that.
    const opening = ownInstall() && !request.headers.has("authorization");
    if (!opening && failures.exhausted()) return rateLimitResponse();
    const token = request.headers.get("authorization")?.match(/^Bearer\s+(fsgtm_\S+)$/i)?.[1];
    if (token) {
      const tokenBudget = limits.limitsFrom(process.env).token;
      const key = limits.tokenKey(token);
      const now = Date.now();
      if (limits.apiLimiter.exhausted(`${key}:read`, tokenBudget.read, now) &&
          limits.apiLimiter.exhausted(`${key}:write`, tokenBudget.write, now)) return rateLimitResponse();
      const lookup = limits.apiLimiter.admit([{ key: `mcp:lookup:${key}`, limit: tokenBudget.read + tokenBudget.write }], now);
      if (!lookup.allowed) return rateLimitResponse(lookup);
    }
    const response = await authenticated(request);
    if (response.status === 401 && !opening) failures.record();
    if (!ownInstall() || response.status !== 401) return response;
    const origin = connectOrigin();
    return Response.json({ error: "invalid_token", error_description: `${origin ? "Sign in through your MCP client, or pair" : "Pair"} a token with canon login, then send Authorization: Bearer <token>.` }, {
      status: 401,
      headers: { "WWW-Authenticate": origin ? `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp", scope="canon"` : 'Bearer realm="canon"' },
    });
  };
}

async function route(request: Request): Promise<Response> {
  if (!ownInstall() && process.env.MCP_REMOTE_ENABLED !== "true") {
    return new Response(null, { status: 404 });
  }
  const params = new URL(request.url).searchParams;
  const approval = params.get("approval");
  if (approval !== null && !["automatic", "agent", "elicitation", "browser"].includes(approval)) return Response.json({ error: "Use approval=automatic|agent|elicitation|browser" }, { status: 400 });
  const mode = approval as "automatic" | "agent" | "elicitation" | "browser" | null ?? "automatic";
  const dangerous = params.get("dangerous_tools") !== "false";
  const key = `${mode}:${dangerous}`;
  let handler = cachedHandlers.get(key);
  if (!handler) { handler = await buildHandler(mode, dangerous); cachedHandlers.set(key, handler); }
  return handler(request);
}

export { route as GET, route as POST, route as DELETE };
