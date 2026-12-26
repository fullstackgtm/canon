import { ConvexHttpClient } from "convex/browser";
import { api } from "../../convex/_generated/api.js";
import { serverSession } from "./serverSession.ts";

/** Answers with what `read` says about this self-hosted install, to its admins only. The hosted app has no such pages. */
export async function installAdminOnly(read: () => Promise<unknown>): Promise<Response> {
  const reply = (status: number, body: unknown) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
  if (process.env.APP_ENVIRONMENT !== "selfhost") return reply(404, { error: "Not found" });
  const session = await serverSession();
  if (!session) return reply(401, { error: "Sign in first." });
  const client = new ConvexHttpClient(process.env.NEXT_PUBLIC_CONVEX_URL!);
  if (session.token) client.setAuth(session.token);
  const role = (await client.query(api.shell.organizationContext))?.organization?.currentUserRole;
  if (role !== "admin") return reply(403, { error: "Only admins see this about the install." });
  return reply(200, await read());
}
