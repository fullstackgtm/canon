import { RateLimiter, rateHeaders, tokenKey, type Decision } from "../app/api/v1/_rateLimit.ts";
import { trustedClientIp } from "./clientIp.ts";

const failures = new RateLimiter(60_000);
const limit = 30;

export function rateLimitResponse(decision?: Decision): Response {
  return Response.json({ error: "Too many requests" }, {
    status: 429,
    headers: { "Cache-Control": "no-store", ...(decision ? rateHeaders(decision) : { "Retry-After": "60" }) },
  });
}

export function failedAuthLimit(request: Request, scope: string) {
  const ip = trustedClientIp(request.headers);
  const authorization = request.headers.get("authorization");
  // Without trusted ingress, one caller must not exhaust the budget for other credentials.
  const identity = ip ?? (authorization ? tokenKey(authorization) : "anonymous");
  const key = `${scope}:${identity}`;
  return {
    exhausted: () => failures.exhausted(key, limit, Date.now()),
    record: () => failures.admit([{ key, limit }], Date.now()),
  };
}
