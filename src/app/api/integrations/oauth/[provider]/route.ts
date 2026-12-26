import { ConvexHttpClient } from "convex/browser";
import { api } from "../../../../../../convex/_generated/api.js";
import type { SignInProvider } from "../../../../../../convex/lib/email/ownMailbox.ts";
import { SIGN_IN, whyParam } from "../../../../../../convex/lib/email/signIn.ts";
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

/** Back from Google or Microsoft with a mailbox to link or a calendar to connect, or a refusal, to the page the person started on (convex/mailboxSignInActions.ts finishLink). */
async function mailboxReturn(request: Request, provider: SignInProvider) {
  const base = publicOrigin(request);
  const given = new URL(request.url).searchParams;
  const back = (page: string, why: string | null, calendar = false) => {
    const url = new URL(page, base);
    url.searchParams.set(calendar ? "calendar" : "gmail", why ? "failed" : "connected");
    if (why) url.searchParams.set("why", whyParam(provider, why));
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
    const { page, why, calendar } = await client.action(api.mailboxSignInActions.finishLink, {
      // The provider's own words go no further than this.
      provider, state, ...(error ? { refused: SIGN_IN[provider].refusalOf(error, given.get("error_description") ?? "") } : code ? { code } : {}),
    });
    return back(page, why, calendar);
  } catch {
    return back(home, "failed");
  }
}

export async function GET(request: Request, { params }: { params: Promise<{ provider: string }> }) {
  const { provider: name } = await params;
  if (name === "google" || name === "microsoft") return mailboxReturn(request, name);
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
