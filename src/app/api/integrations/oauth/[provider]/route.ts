import { ConvexHttpClient } from "convex/browser";
import { api } from "../../../../../../convex/_generated/api.js";
import { refusalOf } from "../../../../../../convex/lib/email/microsoft.ts";
import { publicOrigin } from "../../../../../lib/httpOrigin.ts";
import { serverSession } from "../../../../../lib/serverSession.ts";

const callbacks = {
  hubspot: api.hubspotActions.completeOAuth,
  salesforce: api.salesforceActions.completeOAuth,
  stripe: api.stripeActions.completeOAuth,
};

const redirect = (url: URL) => new Response(null, {
  status: 302,
  headers: { Location: url.href, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" },
});

/** Back from Microsoft with a mailbox to link, or its refusal, to the page the person started on (convex/microsoftMailboxActions.ts finishLink). */
async function microsoftReturn(request: Request) {
  const base = publicOrigin(request);
  const given = new URL(request.url).searchParams;
  const back = (page: string, why: string | null) => {
    const url = new URL(page, base);
    url.searchParams.set("gmail", why ? "failed" : "connected");
    if (why) url.searchParams.set("why", why);
    return redirect(url);
  };
  const state = given.get("state"), code = given.get("code"), error = given.get("error");
  const home = "/dashboard/integrations/gmail";
  if (!state || !/^[a-f0-9]{64}$/.test(state)) return back(home, "failed");
  try {
    const session = await serverSession();
    if (!session?.token) return back(home, "ended");
    const client = new ConvexHttpClient(process.env.NEXT_PUBLIC_CONVEX_URL!);
    client.setAuth(session.token);
    const { page, why } = await client.action(api.microsoftMailboxActions.finishLink, {
      // Microsoft's own words go no further than this.
      state, ...(error ? { refused: refusalOf(error, given.get("error_description") ?? "") } : code ? { code } : {}),
    });
    return back(page, why);
  } catch {
    return back(home, "failed");
  }
}

export async function GET(request: Request, { params }: { params: Promise<{ provider: string }> }) {
  const { provider: name } = await params;
  if (name === "microsoft") return microsoftReturn(request);
  if (name !== "hubspot" && name !== "salesforce" && name !== "stripe") return new Response(null, { status: 404 });
  const base = publicOrigin(request);
  const back = new URL("/dashboard/integrations", base);
  if (name === "stripe") back.searchParams.set("selected", name);
  const fail = (error: string) => {
    back.searchParams.set("error", error);
    return redirect(back);
  };

  const paramsIn = new URL(request.url).searchParams;
  if (paramsIn.has("error")) return fail(`${name}_oauth_failed`);
  const code = paramsIn.get("code");
  const state = paramsIn.get("state");
  if (!code || !state || !/^[a-f0-9]{64}$/.test(state)) return fail("invalid_callback");

  try {
    const session = await serverSession();
    if (!session?.token) return fail("invalid_state");
    const client = new ConvexHttpClient(process.env.NEXT_PUBLIC_CONVEX_URL!);
    client.setAuth(session.token);
    const result = await client.action(callbacks[name], { code, state });
    if ("error" in result && result.error) return fail(result.error);
    if ("cliLogin" in result && result.cliLogin) return redirect(new URL(`/oauth/${name}?connected=1`, base));
    back.searchParams.set("connected", name);
    return redirect(back);
  } catch {
    return fail(`${name}_oauth_failed`);
  }
}
