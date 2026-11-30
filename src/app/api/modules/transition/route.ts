import { isAllowedOrigin, isJsonContentType } from "../../../../lib/httpOrigin.ts";
import { readBoundedJson } from "../../../../lib/readBoundedJson.ts";
import { serverSession } from "../../../../lib/serverSession.ts";
import { ConvexHttpClient } from "convex/browser";
import { ConvexError } from "convex/values";
import { api } from "../../../../../convex/_generated/api.js";
import { evidenceSigner, requestIp, signEvidence } from "../../../../lib/moduleEvidence.ts";

export const dynamic = "force-dynamic";

/**
 * A module transition that records where the person ran it (docs/modules.md, "Evidence"). The page posts the
 * transition here instead of to Convex: this server reads the request's IP address and browser, signs them for this
 * one transition, and runs it as the signed-in person with their own Convex token. Convex checks the signature, so
 * the evidence on the doc's history is this server's word, never the browser's or module code's.
 */
export async function POST(request: Request) {
  // Only Canon's own pages post here: JSON (which a form on another site can't send without asking first), from this origin.
  if (!isJsonContentType(request) || !isAllowedOrigin(request)) {
    return Response.json({ error: "Run it from Canon." }, { status: 403 });
  }
  const body = await readBoundedJson(request, 128 * 1024);
  if (body instanceof Response) return body;
  if (body.args !== undefined && (!body.args || typeof body.args !== "object" || Array.isArray(body.args))) {
    return Response.json({ error: "Transition arguments must be an object." }, { status: 400 });
  }
  const str = (k: string) => (typeof body?.[k] === "string" ? (body[k] as string) : null);
  const [module, machine, name, key] = [str("module"), str("machine"), str("name"), str("key")];
  const expect = typeof body.expect === "number" && Number.isSafeInteger(body.expect) ? body.expect : null;
  if (!module || !machine || !name || !key || expect === null) return Response.json({ error: "Name the module, machine, transition, doc and its version." }, { status: 400 });
  const signer = evidenceSigner();
  if (!signer) return Response.json({ error: "This server can't sign evidence: it has no service key." }, { status: 503 });

  const client = new ConvexHttpClient(process.env.NEXT_PUBLIC_CONVEX_URL!);
  const session = await serverSession();
  if (!session) return Response.json({ error: "Sign in first." }, { status: 401 });
  if (session.token) client.setAuth(session.token);
  const subject = session.subject;
  const evidence = signEvidence(signer, { module, machine, name, key, expect }, { ip: requestIp(request.headers), userAgent: request.headers.get("user-agent") }, subject);
  try {
    const args = body?.args && typeof body.args === "object" ? (body.args as Record<string, unknown>) : undefined;
    const result = await client.mutation(api.modules.transition, { module, machine, name, key, expect, ...(args ? { args } : {}), ...(str("reason") ? { reason: str("reason")! } : {}), evidence });
    return Response.json(result);
  } catch (error) {
    return Response.json({ error: error instanceof ConvexError && typeof error.data === "string" ? error.data : "That didn't run. Try again." }, { status: 400 });
  }
}
