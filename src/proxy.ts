import { dashboardScriptTrial } from "./lib/nextSecurityConfig.ts";
import { smokeBypassAllowed } from "./lib/smokeBypass.ts";
import { runtimeAuthMode } from "./lib/authMode";
import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { visitHeaders, visitFileHeaders } from "./lib/visitHeaders.ts";
import { isClerkContextOnlyPath, isPublicPath } from "./publicPaths.ts";

const DEV_MODE = process.env.NODE_ENV !== "production" &&
  (!process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY || process.env.NEXT_PUBLIC_FSGTM_UI_SMOKE_BYPASS === "true");

function continueApp(request: NextRequest) {
  const policy = dashboardScriptTrial(request);
  if (!policy) return NextResponse.next();

  const forwarded = new Headers(request.headers);
  // Next reads the enforced request header first when choosing its script nonce.
  forwarded.delete("Content-Security-Policy");
  forwarded.set("Content-Security-Policy-Report-Only", policy);
  const response = NextResponse.next({ request: { headers: forwarded } });
  response.headers.set("Content-Security-Policy-Report-Only", policy);
  return response;
}

export async function proxy(request: NextRequest) {
  const path = request.nextUrl.pathname;
  if (process.env.NEXT_PUBLIC_CANON_SELFHOST === "true" &&
      (path === "/convex" || path.startsWith("/convex/") || path === "/convex-site" || path.startsWith("/convex-site/"))) {
    return NextResponse.next();
  }
  if (path === "/f" || path.startsWith("/f/") || path === "/api/forms/submit" || path.startsWith("/api/forms/submit/") ||
      path === "/r" || path.startsWith("/r/") || path === "/api/visit" || path.startsWith("/api/visit/")) {
    const nonce = btoa(crypto.randomUUID());
    const headers = path === "/api/visit/file" ? visitFileHeaders() : visitHeaders(nonce, process.env.NODE_ENV !== "production");
    const forwarded = new Headers(request.headers);
    forwarded.set("Content-Security-Policy", headers["Content-Security-Policy"]);
    forwarded.set("x-nonce", nonce);
    if (isPublicPath(path)) {
      const response = NextResponse.next({ request: { headers: forwarded } });
      for (const [key, value] of Object.entries(headers)) response.headers.set(key, value);
      return response;
    }
    return new NextResponse(null, { status: 404, headers });
  }
  const isSmokeBypass = smokeBypassAllowed(request.headers);

  if (runtimeAuthMode() === "convex") {
    const { convexAuthNextjsMiddleware, nextjsMiddlewareRedirect } = await import("@convex-dev/auth/nextjs/server");
    const handler = convexAuthNextjsMiddleware(async (req, { convexAuth }) => {
      const path = req.nextUrl.pathname;
      if (isPublicPath(path) || isClerkContextOnlyPath(path)) return NextResponse.next();
      if (await convexAuth.isAuthenticated()) return NextResponse.next();
      if (path.startsWith("/api/")) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
      return nextjsMiddlewareRedirect(req, "/sign-in");
    }, { shouldHandleCode: (req) => req.nextUrl.pathname.startsWith("/sign-in") || req.nextUrl.pathname.startsWith("/sign-up") });
    return handler(request, {} as any);
  }

  if (runtimeAuthMode() === "local") {
    const [{ localAuthGate }, { sessionForToken }] = await Promise.all([import("./lib/localAuthGate.ts"), import("./lib/localAuth.ts")]);
    return (await localAuthGate(request, sessionForToken)) ?? NextResponse.next();
  }

  if (DEV_MODE || isSmokeBypass || isPublicPath(request.nextUrl.pathname)) {
    return continueApp(request);
  }

  const { clerkMiddleware } = await import("@clerk/nextjs/server");

  const handler = clerkMiddleware(async (auth, req) => {
    // /mcp needs Clerk's middleware CONTEXT (so the route can verify OAuth
    // access tokens via auth({acceptsToken:"oauth_token"})) but must not be
    // session-gated — withMcpAuth in the route answers unauthenticated
    // clients with the RFC 9728 401 + resource_metadata discovery hint.
    if (isClerkContextOnlyPath(req.nextUrl.pathname)) return;
    await auth.protect();
    return continueApp(req);
  });

  try {
    return await handler(request, {} as any);
  } catch (error) {
    // A stale or oversized Clerk cookie from an old session made the auth
    // check throw, which nginx and Cloudflare show as a 500/502 until the user
    // clears cookies by hand. Expire the auth cookies and start sign-in again.
    console.error("clerk middleware failed; clearing auth cookies", error);
    return clearAuthCookies(request);
  }
}

const CLERK_COOKIE = /^(__session|__client_uat|__clerk_db_jwt|__clerk_handshake|__refresh)(_.*)?$/;

function clearAuthCookies(request: NextRequest) {
  const isApi = request.nextUrl.pathname.startsWith("/api/");
  const response = isApi
    ? NextResponse.json({ error: "Not authenticated" }, { status: 401 })
    : NextResponse.redirect(new URL("/sign-in", request.url));
  const host = request.nextUrl.hostname;
  const parent = host.split(".").slice(-2).join(".");
  for (const { name } of request.cookies.getAll()) {
    if (!CLERK_COOKIE.test(name)) continue;
    response.headers.append("Set-Cookie", `${name}=; Path=/; Max-Age=0; Secure; SameSite=Lax`);
    if (parent !== host) response.headers.append("Set-Cookie", `${name}=; Path=/; Domain=${parent}; Max-Age=0; Secure; SameSite=Lax`);
  }
  return response;
}

export const config = {
  matcher: [
    "/((?!_next|[^?]*\\.(?:html?|css|js(?!on)|jpe?g|webp|png|gif|svg|ttf|woff2?|ico|csv|docx?|xlsx?|zip|webmanifest)).*)",
    "/(api|trpc)(.*)",
  ],
};
