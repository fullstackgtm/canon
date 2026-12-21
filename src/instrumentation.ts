import type { Instrumentation } from "next";
import { SELFHOST_CONVEX_ORIGINS } from "./lib/nextSecurityConfig.ts";

export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { configureConvexProxyHeaders } = await import("./lib/convexProxyHeaders.ts");
    configureConvexProxyHeaders(process.env.NEXT_PUBLIC_CANON_SELFHOST === "true" ? SELFHOST_CONVEX_ORIGINS : null);
  }
}

/** A page or route that threw on the server. What a browser meets is reported by src/lib/report-error.ts. */
export const onRequestError: Instrumentation.onRequestError = async (error, _request, context) => {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const [{ reportServerError }, { errorReport }] = await Promise.all([import("./lib/server-error-report.ts"), import("./lib/error-report.ts")]);
  // Next waits for this function before it answers, so the report goes on without it.
  void reportServerError("server", context.routePath, errorReport(error));
};
