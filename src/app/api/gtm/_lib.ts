import { api } from "../../../../convex/_generated/api.js";
import { smokeBypassAllowed } from "../../../lib/smokeBypass.ts";
import { serverSession } from "../../../lib/serverSession.ts";
import { isAllowedOrigin, isJsonContentType } from "../../../lib/httpOrigin.ts";
import { readBoundedJson } from "../../../lib/readBoundedJson.ts";
import { failedAuthLimit, rateLimitResponse } from "../../../lib/failedAuthLimit.ts";
import { apiLimiter, limitsFrom, tokenKey } from "../v1/_rateLimit.ts";
import { clientIp } from "../cli/_lib.ts";
import { ConvexHttpClient } from "convex/browser";
import { agentTokenRejection } from "../agents/_lib.ts";
import { gtmErrorEnvelope, gtmErrorStatus, type GtmErrorCode } from "../../../lib/gtm-error-envelope.ts";

export type GtmApiContext = {
  request: Request;
  client: ConvexHttpClient;
  url: URL;
};

export type GtmJsonBody = Record<string, unknown>;

export function convexClient(request: Request, requestFetch?: typeof fetch) {
  const url = process.env.NEXT_PUBLIC_CONVEX_URL;
  if (!url) {
    throw new Error("NEXT_PUBLIC_CONVEX_URL is not configured");
  }

  const client = new ConvexHttpClient(url, { logger: false, fetch: requestFetch });
  const authorization = request.headers.get("authorization");
  const token = authorization?.match(/^Bearer\s+(.+)$/i)?.[1];

  // Default-deny for the self-registered tier: agent tokens are public-read
  // only and never reach org-scoped routes, in any environment (this check
  // deliberately precedes the dev/smoke allowances below).
  const rejection = agentTokenRejection(token, request);
  if (rejection) return { error: rejection };

  if (token) {
    client.setAuth(token);
  } else if (process.env.NODE_ENV === "production" && !smokeBypassAllowed(request.headers)) {
    return { error: apiErrorResponse("UNAUTHORIZED", "Unauthorized", ["Pass a Bearer token via the Authorization header or configure FSGTM_SMOKE_BYPASS_TOKEN for smoke tests."]) };
  }

  return { client };
}

export function apiErrorResponse(code: GtmErrorCode, message: string, hints: string[] = []) {
  return Response.json(gtmErrorEnvelope(code, message, hints), {
    status: gtmErrorStatus(code),
  });
}

export function apiError(error: unknown) {
  if (error instanceof Response) return error;
  return apiErrorResponse("UPSTREAM", "The upstream request failed.", ["Run `npm run gtm -- doctor --json` to verify local configuration and upstream reachability."]);
}

export function unsupportedAction() {
  return apiErrorResponse("UNSUPPORTED_ACTION", "Unsupported action", ["Check the route documentation or run `npm run gtm -- surface --json` to inspect supported surfaces."]);
}

export async function readJsonBody(request: Request): Promise<GtmJsonBody> {
  const body = await readBoundedJson(request, 4 * 1024 * 1024);
  if (!(body instanceof Response)) return body;
  if (body.status === 413) throw body;
  return {};
}

export async function requireAction(body: GtmJsonBody, action: string) {
  return body.action && body.action !== action ? unsupportedAction() : null;
}

export function gtmApi(
  handler: (context: GtmApiContext) => Promise<Response> | Response,
  options: { verifyBearer?: boolean; browserSession?: boolean } = {},
) {
  return async function route(request: Request) {
    try {
      const url = new URL(request.url);
      const authorization = request.headers.get("authorization");
      const kind = request.method === "GET" ? "read" : "write";
      const decision = apiLimiter.admit([{
        key: `gtm:${url.pathname}:${authorization ? tokenKey(authorization) : clientIp(request)}:${kind}`,
        limit: limitsFrom(process.env).token[kind],
      }], Date.now());
      const failures = failedAuthLimit(request, url.pathname);
      if (!decision.allowed) return rateLimitResponse(decision);
      if (failures.exhausted()) return rateLimitResponse();

      let client: ConvexHttpClient;
      if (options.browserSession && !authorization) {
        if (!isAllowedOrigin(request) || !isJsonContentType(request)) return Response.json({ error: "Invalid request origin" }, { status: 403 });
        const session = await serverSession();
        if (!session?.token) {
          failures.record();
          return apiErrorResponse("UNAUTHORIZED", "Sign in first");
        }
        client = new ConvexHttpClient(process.env.NEXT_PUBLIC_CONVEX_URL!);
        client.setAuth(session.token);
      } else {
        let authStatus = 0;
        const authFetch: typeof fetch | undefined = options.verifyBearer ? async (input, init) => {
          const response = await fetch(input, init);
          authStatus = response.status;
          return response;
        } : undefined;
        const result = convexClient(request, authFetch);
        if (result.error) {
          failures.record();
          return result.error;
        }
        client = result.client;
        if (options.verifyBearer) {
          let valid = false;
          if (authorization?.match(/^Bearer\s+\S+$/i)) {
            try {
              valid = await client.query(api.users.hasAuthenticatedMembership);
            } catch (error) {
              if (authStatus !== 400 && authStatus !== 401 && authStatus !== 403) throw error;
            }
          }
          if (!valid) {
            failures.record();
            return apiErrorResponse("UNAUTHORIZED", "Invalid Bearer token");
          }
        }
      }
      return await handler({ request, client, url });
    } catch (error) {
      return apiError(error);
    }
  };
}

export function publicGtmApi(
  handler: (request: Request) => Promise<Response> | Response,
  options: { noStore?: boolean } = {},
) {
  return async function route(request: Request) {
    try {
      const response = await handler(request);
      if (options.noStore) response.headers.set("Cache-Control", "no-store");
      return response;
    } catch (error) {
      return apiError(error);
    }
  };
}
