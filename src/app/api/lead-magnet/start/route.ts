import { readBoundedJson } from "../../../../lib/readBoundedJson.ts";
import { ConvexError } from "convex/values";
import { api } from "../../../../../convex/_generated/api.js";
import { clientIp, authBrokerClient, rateLimit, sha256, tooManyRequests } from "../../cli/_lib.ts";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  if (!rateLimit(request, "/api/lead-magnet/start", 10, 60_000)) return tooManyRequests();
  const body = await readBoundedJson(request, 16 * 1024);
  if (body instanceof Response) return body;
  const domain = typeof body.domain === "string" ? body.domain : "";
  if (!domain.trim()) return Response.json({ error: "Enter a company domain." }, { status: 400 });
  const website = typeof body.website === "string" ? body.website : undefined;
  const salt = process.env.RESEARCH_IP_SALT ?? process.env.CLERK_SECRET_KEY ?? "fsgtm-research";
  const ipHash = sha256(`${salt}:${clientIp(request)}`).slice(0, 32);
  try {
    const { token, cached } = await authBrokerClient().action(api.researchSessions.startFromServer, { domain, ipHash, website, example: body.example === true });
    return Response.json(
      { token, cached, url: `/start/${token}${body.example === true ? "?replay=1" : ""}` },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    const message = error instanceof ConvexError ? String(error.data) : "Could not start research. Try again.";
    const status = /too many|capacity|already running/i.test(message) ? 429 : 400;
    return Response.json({ error: message }, { status });
  }
}
