import { runtimeAuthMode } from "@/lib/authMode";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { SignUp } from "@clerk/nextjs";
import { api } from "../../../../convex/_generated/api";
import { plainConvexClient } from "../../api/cli/_lib";
import { ClerkAuthProvider } from "@/components/convex-provider";

export const dynamic = "force-dynamic";

const DEV_MODE =
  process.env.NODE_ENV !== "production" &&
  !process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY;

export default async function SignUpPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  if (runtimeAuthMode() === "convex") {
    const { ConvexSignInPage } = await import("@/components/convex-sign-in-page");
    return <ConvexSignInPage />;
  }
  if (runtimeAuthMode() === "local") {
    const { LocalSignIn } = await import("@/components/local-sign-in");
    return <LocalSignIn invite={typeof params.invite === "string" ? params.invite : undefined} />;
  }
  const inviteCookie = (await cookies()).get("fsgtm_invite")?.value;
  const candidate = typeof params.research === "string" ? params.research : inviteCookie;
  const research = candidate && /^[a-f0-9]{32}$/.test(candidate) ? candidate : undefined;
  const session = research
    ? await Promise.resolve().then(() => plainConvexClient().query(api.researchSessions.get, { token: research })).catch(() => undefined)
    : null;
  if (research && session === undefined && !params.__clerk_ticket)
    return (
      <main className="mx-auto max-w-md px-6 py-24">
        <h1 className="font-display text-2xl">We couldn’t check your invitation.</h1>
        <a className="mt-4 inline-block underline" href={`/sign-up?research=${research}`}>
          Try again
        </a>
      </main>
    );
  // The invite route sets the cookie and redirect_url, so a browser that drops the cookie isn't sent there again.
  // Clerk's own parameters: the ticket in its emailed invitation, and what the browser's session makes of it.
  const clerk = Object.fromEntries(
    ["__clerk_ticket", "__clerk_status"].flatMap((key) => (typeof params[key] === "string" ? [[key, params[key]]] : [])),
  );
  if (session?.invited && research && inviteCookie !== research && !params.redirect_url)
    redirect(`/api/lead-magnet/invite?${new URLSearchParams({ token: research, ...clerk })}`);
  // They followed the emailed invitation while signed in: nothing to sign up for.
  if (session?.invited && params.__clerk_status === "complete") redirect(`/start/${research}/claim`);
  if (!params.__clerk_ticket && !session?.invited)
    redirect(research ? `/start/${research}?phase=waitlist` : "/");
  if (DEV_MODE) {
    redirect("/dashboard");
  }
  // A workspace invite (users.invite) lands here. Clerk marks an invitee who already has an account with
  // __clerk_status=sign_in: their ticket is redeemed by signing in, so hand the same query to /sign-in.
  if (params.__clerk_status === "sign_in") {
    const query = new URLSearchParams(
      Object.entries(params).flatMap(([k, v]) =>
        typeof v === "string" ? [[k, v]] : [],
      ),
    );
    if (session?.invited && params.research === research) query.set("redirect_url", `/start/${research}/claim`);
    redirect(`/sign-in?${query}`);
  }

  return (
    <ClerkAuthProvider>
      <div className="flex min-h-screen items-center justify-center bg-background">
        <SignUp
          routing="hash"
          forceRedirectUrl={
            session?.invited ? `/start/${research}/claim` : undefined
          }
        />
      </div>
    </ClerkAuthProvider>
  );
}
