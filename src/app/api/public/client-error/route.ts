import { readBoundedJson } from "../../../../lib/readBoundedJson.ts";
import { reportServerError } from "../../../../lib/server-error-report.ts";
import { rateLimit, tooManyRequests } from "../../cli/_lib.ts";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** A page failed in someone's browser (src/lib/report-error.ts). Public, because sign-up and research pages can fail too. */
export async function POST(request: Request) {
  // Another website can't use its visitors to post here, each from an address of their own.
  if (request.headers.get("sec-fetch-site") !== "same-origin") return new Response(null, { status: 403 });
  if (!rateLimit(request, "/api/public/client-error", 20, 60_000)) return tooManyRequests();
  const body = await readBoundedJson(request, 8 * 1024);
  if (body instanceof Response) return body;
  if (typeof body.path !== "string" || typeof body.message !== "string" || !body.message.trim()) return new Response(null, { status: 400 });
  void reportServerError("browser", body.path, { message: body.message, at: typeof body.at === "string" ? body.at : undefined });
  return new Response(null, { status: 202 });
}
