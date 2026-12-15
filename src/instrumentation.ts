import { SELFHOST_CONVEX_ORIGINS } from "./lib/nextSecurityConfig.ts";

export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { configureConvexProxyHeaders } = await import("./lib/convexProxyHeaders.ts");
    configureConvexProxyHeaders(process.env.NEXT_PUBLIC_CANON_SELFHOST === "true" ? SELFHOST_CONVEX_ORIGINS : null);
  }
}
