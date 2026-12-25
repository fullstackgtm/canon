import { NextResponse, type NextRequest } from "next/server";
import type { LandingToken } from "./dashboardLanding.ts";

/**
 * Sends a signed-in person who opens /dashboard straight to the page it opens on, or null to go on as before. Only for a
 * full page load: Next's own requests for /dashboard, from an open dashboard, come without `text/html`, and the menu
 * there already knows the answer. A query (a preview arriving, an integration returning) is for the page to read.
 */
export async function landOn(request: NextRequest, token: LandingToken): Promise<NextResponse | null> {
  const { pathname, search } = request.nextUrl;
  if (request.method !== "GET" || pathname !== "/dashboard" || search || !request.headers.get("accept")?.includes("text/html")) return null;
  const { dashboardLanding } = await import("./dashboardLanding.ts");
  const href = await dashboardLanding(token);
  return href ? NextResponse.redirect(new URL(href, request.nextUrl), { headers: { "Cache-Control": "no-store" } }) : null;
}
