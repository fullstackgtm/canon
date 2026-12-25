import { ConvexHttpClient } from "convex/browser";
import { api } from "../../../../../convex/_generated/api.js";
import { installedRelease } from "../../../../lib/releaseCheck.ts";
import { serverSession } from "../../../../lib/serverSession.ts";

export const dynamic = "force-dynamic";

/** The release this install runs and any newer one, for its admins (src/lib/releaseCheck.ts). The hosted app has no such page. */
export async function GET() {
  const reply = (status: number, body: unknown) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
  if (process.env.APP_ENVIRONMENT !== "selfhost") return reply(404, { error: "Not found" });
  const session = await serverSession();
  if (!session) return reply(401, { error: "Sign in first." });
  const client = new ConvexHttpClient(process.env.NEXT_PUBLIC_CONVEX_URL!);
  if (session.token) client.setAuth(session.token);
  const role = (await client.query(api.shell.organizationContext))?.organization?.currentUserRole;
  if (role !== "admin") return reply(403, { error: "Only admins see this install's version." });
  return reply(200, await installedRelease());
}
