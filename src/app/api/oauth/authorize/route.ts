import { isCodeChallenge, isPackedRequest, isState, packRequest } from "../../../../../convex/lib/agents/connect.ts";
import { connectOrigin } from "../../../../lib/ownInstall.ts";
import { sha256 } from "../../cli/_lib.ts";
import { isThisMcp, readClientId, registeredRedirect } from "../_connect.ts";

export const dynamic = "force-dynamic";

/** A person reads this, so it says what to do. It repeats nothing from the address, and Canon never sends an error on to one it hasn't checked. */
function stopped(why: string): Response {
  return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Canon could not connect your assistant</title><body style="font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:12vh auto;padding:0 1.25rem"><h1 style="font-size:1.25rem">Canon could not connect your assistant</h1><p>${why}</p><p>Nothing was shared.</p></body></html>`, {
    status: 400, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'" },
  });
}

/**
 * The authorization endpoint on an own install. It checks the request and opens the approval page, which signs the person
 * in first if need be. Nothing is stored or granted here: that takes a signed-in member pressing Approve.
 */
export function GET(request: Request): Response {
  const origin = connectOrigin();
  if (!origin) return new Response(null, { status: 404 });
  const params = new URL(request.url).searchParams;
  // A parameter given twice could be read one way here and another way by the app (RFC 6749 §3.1).
  const given = ["client_id", "redirect_uri", "response_type", "code_challenge", "code_challenge_method", "state", "resource"];
  if (given.some((name) => params.getAll(name).length > 1)) return stopped("Your assistant sent a request Canon does not understand. Remove Canon from it, then add it again.");
  const client = readClientId(params.get("client_id") ?? "");
  if (!client) return stopped("This Canon does not know the app that sent you. Remove Canon from your assistant, then add it again.");
  const redirectUri = registeredRedirect(client, params.get("redirect_uri"));
  if (redirectUri === null) return stopped("Your assistant asked for its answer at an address it did not register. Remove Canon from it, then add it again.");
  const codeChallenge = params.get("code_challenge") ?? "";
  const state = params.get("state") ?? undefined;
  if (params.get("response_type") !== "code" || params.get("code_challenge_method") !== "S256" || !isCodeChallenge(codeChallenge) || (state !== undefined && !isState(state))) {
    return stopped("Your assistant asked to sign in in a way Canon does not accept. Update it, then add Canon again.");
  }
  if (!isThisMcp(params.get("resource"), origin)) return stopped(`Your assistant asked for another address than this Canon's. Add it as ${origin}/mcp.`);
  const connect = packRequest({ name: client.name, clientHash: sha256(params.get("client_id")!), redirectUri, codeChallenge, ...(state === undefined ? {} : { state }) });
  if (!isPackedRequest(connect)) return stopped("Your assistant sent more than Canon takes. Update it, then add Canon again.");
  return new Response(null, { status: 302, headers: { Location: `${origin}/dashboard/cli-auth?connect=${connect}`, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
}
