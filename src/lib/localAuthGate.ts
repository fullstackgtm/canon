import { publicOrigin } from "./httpOrigin.ts";
import { isPublicPath } from "../publicPaths.ts";
import { LOCAL_SESSION_COOKIE, localAuthPublicPath } from "./authMode.ts";
import { localSignInPath } from "./cliPairing.ts";
import { configuredSiteUrls } from "./localAuthOrigin.ts";

export async function localAuthGate(request: Request, resolveSession: (token: string | undefined) => Promise<unknown>) {
  const url = new URL(request.url);
  if (localAuthPublicPath(url.pathname) || isPublicPath(url.pathname) || (url.pathname === "/mcp" || url.pathname === "/report-view")) return null;
  const cookie = request.headers.get("cookie")?.split(";").map((part) => part.trim()).find((part) => part.startsWith(`${LOCAL_SESSION_COOKIE}=`));
  const token = cookie?.slice(LOCAL_SESSION_COOKIE.length + 1);
  if (await resolveSession(token)) return null;
  if (url.pathname.startsWith("/api/")) return Response.json({ error: "Sign in first" }, { status: 401 });
  const path = request.method === "GET" ? localSignInPath(url) : "/sign-in";
  // Send the code to the runtime install even when the image was built with a different public URL.
  const origin = path === "/sign-in" ? publicOrigin(request) : configuredSiteUrls()[0]?.origin ?? url.origin;
  return new Response(null, {
    status: 307,
    headers: { Location: new URL(path, origin).href, "Cache-Control": "no-store" },
  });
}
