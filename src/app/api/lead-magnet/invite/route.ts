import { publicOrigin } from "../../../../lib/httpOrigin.ts";
import { api } from "../../../../../convex/_generated/api";
import { plainConvexClient, rateLimit, tooManyRequests } from "../../cli/_lib";

export const runtime = "nodejs";
export async function GET(request: Request) {
  if (!rateLimit(request, "/api/lead-magnet/invite", 20, 60_000)) return tooManyRequests();
  const query = new URL(request.url).searchParams;
  const token = query.get("token");
  if (!token || !/^[a-f0-9]{32}$/.test(token))
    return Response.json({ error: "Invalid invitation." }, { status: 400 });
  let session;
  try {
    session = await plainConvexClient().query(api.researchSessions.get, { token });
  } catch {
    return new Response(
      '<main><h1>We couldn’t check your invitation.</h1><a href="">Try again</a></main>',
      { status: 503, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } },
    );
  }
  if (!session?.invited)
    return Response.json(
      { error: "An invitation is required." },
      { status: 403 },
    );
  const signup = new URL("/sign-up", publicOrigin(request));
  signup.searchParams.set("research", token);
  signup.searchParams.set("redirect_url", `/start/${token}/claim`);
  // An emailed Clerk invitation arrives through /sign-up with its ticket, which admits them while sign-up is invite-only.
  for (const key of ["__clerk_ticket", "__clerk_status"]) {
    const value = query.get(key);
    if (value) signup.searchParams.set(key, value);
  }
  const response = Response.redirect(signup, 303);
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "no-store");
  headers.append(
    "Set-Cookie",
    `fsgtm_invite=${token}; Path=/sign-up; Max-Age=3600; HttpOnly; SameSite=Lax${process.env.NODE_ENV === "production" ? "; Secure" : ""}`,
  );
  return new Response(null, { status: 303, headers });
}
