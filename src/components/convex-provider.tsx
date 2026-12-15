"use client";

import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { ConvexProvider, ConvexProviderWithAuth, ConvexReactClient, useConvexAuth, useMutation } from "convex/react";
import { ConvexProviderWithClerk } from "convex/react-clerk";
import { ClerkProvider, useAuth, useSession } from "@clerk/nextjs";
import { api } from "../../convex/_generated/api";
import { ConvexAuthNextjsProvider } from "@convex-dev/auth/nextjs";
import { useAuthToken } from "@convex-dev/auth/react";
import { LOCAL_AUTH, CONVEX_AUTH } from "@/lib/authMode";
import { convexClientLifetime, unverifiedSubject, type AuthSource } from "./convex-auth-lifetime";

async function fetchLocalAccessToken() {
  const response = await fetch("/api/local-auth", { cache: "no-store" });
  if (!response.ok) throw new Error("Could not refresh your session");
  const { token } = await response.json();
  return typeof token === "string" ? token : null;
}

function useLocalAuth() {
  const [state, setState] = useState({ isLoading: true, isAuthenticated: false });
  useEffect(() => {
    let current = true;
    void fetchLocalAccessToken().catch(() => null).then(token => {
      if (current) setState({ isLoading: false, isAuthenticated: Boolean(token) });
    });
    return () => { current = false; };
  }, []);
  return { ...state, fetchAccessToken: fetchLocalAccessToken };
}

const DEV_MODE =
  (process.env.NODE_ENV !== "production" &&
    !process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY) ||
  (process.env.NODE_ENV !== "production" && process.env.NEXT_PUBLIC_FSGTM_UI_SMOKE_BYPASS === "true");

const convexUrl =
  process.env.NEXT_PUBLIC_CANON_SELFHOST === "true" && typeof window !== "undefined"
    ? `${window.location.origin}/convex`
    : process.env.NEXT_PUBLIC_CONVEX_URL || "https://placeholder.convex.cloud";
const devClient = DEV_MODE && !CONVEX_AUTH && !LOCAL_AUTH ? new ConvexReactClient(convexUrl) : null;

const clerkRedirects = {
  signInUrl: "/sign-in",
  signUpUrl: "/sign-up",
  signInFallbackRedirectUrl: "/dashboard",
  signUpFallbackRedirectUrl: "/dashboard",
};

function DevDataBootstrapper() {
  const ensureWorkspace = useMutation(api.devSeed.ensureWorkspace);
  const hasRun = useRef(false);

  useEffect(() => {
    if (hasRun.current) return;
    hasRun.current = true;
    ensureWorkspace().catch((error) => {
      console.warn("Dev demo workspace was not seeded", error);
    });
  }, [ensureWorkspace]);

  return null;
}

/**
 * Hold the tree until Convex knows who is signed in. Queries re-run once auth
 * arrives, but an action fired from a mount effect while Clerk is still loading
 * goes out without a token and fails with "Not authenticated".
 */
function AwaitConvexAuth({ children, retry, waitForAuth = true, selfHosted }: {
  children: React.ReactNode;
  retry?: () => void;
  waitForAuth?: boolean;
  selfHosted?: { readonly authSignal?: AbortSignal };
}) {
  const { isLoading, isAuthenticated } = useConvexAuth();
  useEffect(() => {
    if (!retry || isLoading || isAuthenticated) return;
    window.addEventListener("online", retry);
    return () => window.removeEventListener("online", retry);
  }, [isLoading, isAuthenticated, retry]);
  // Convex renders the signed-out state before its effect clears the previous client's queries.
  if (!isAuthenticated && selfHosted?.authSignal) return null;
  if (!waitForAuth) return children;
  if (isLoading) return null;
  if (retry && !isAuthenticated) {
    return (
      <p role="alert">
        Could not verify your session. <button type="button" className="underline" onClick={retry}>Try again</button>
      </p>
    );
  }
  return <>{children}</>;
}

type LoadedAuth = Extract<ReturnType<typeof useAuth>, { isLoaded: true }>;

function useSessionClient(source: AuthSource) {
  const createOwner = () => convexClientLifetime(convexUrl, source);
  const [owner, setOwner] = useState(createOwner);
  const client = useSyncExternalStore(owner.subscribe, owner.current, owner.current);
  // A replacement viewer can submit work in a layout effect, before the SDK's passive cleanup.
  useLayoutEffect(() => () => {
    if (client.authSignal) void client.close();
  }, [client]);
  const retry = () => setOwner(current => current === owner ? createOwner() : current);
  return { client, retry };
}

function HostedSession({ auth, session, children }: {
  auth: LoadedAuth;
  session: ReturnType<typeof useSession>["session"];
  children: React.ReactNode;
}) {
  const { client, retry } = useSessionClient(auth.isSignedIn
    ? { userId: auth.userId, sessionId: auth.sessionId, orgId: auth.orgId }
    : null);
  const currentSession = useRef(session);
  useLayoutEffect(() => { currentSession.current = session; }, [session]);

  // Clerk's useAuth().getToken reads the current session, and template JWTs can omit sid.
  const getToken: LoadedAuth["getToken"] = async options => {
    const active = currentSession.current;
    if (!active) return null;
    const matches = () => active.id === auth.sessionId && active.user?.id === auth.userId;
    if (!matches()) return null;
    const token = await active.getToken({ ...options, organizationId: auth.orgId ?? undefined });
    return matches() ? token : null;
  };
  return (
    <ConvexProviderWithClerk key={client.generation} client={client} useAuth={() => ({ ...auth, getToken })}>
      <AwaitConvexAuth retry={auth.isSignedIn ? retry : undefined}>{children}</AwaitConvexAuth>
    </ConvexProviderWithClerk>
  );
}

function HostedProvider({ children }: { children: React.ReactNode }) {
  const auth = useAuth();
  const { session } = useSession();
  if (!auth.isLoaded) return null;
  const { userId, sessionId, orgId } = auth;
  if (auth.isSignedIn) {
    if (!userId || !sessionId || session?.id !== sessionId || session.user?.id !== userId) return null;
  } else if (userId || sessionId || orgId) return null;
  return <HostedSession key={JSON.stringify([userId, sessionId, orgId])} auth={auth} session={session}>{children}</HostedSession>;
}

type SelfHostedProps = { children: React.ReactNode; waitForAuth: boolean };

function ConvexAuthSession(props: SelfHostedProps) {
  // Convex Auth can replace the token without changing its signed-in flag or token fetcher.
  const token = useAuthToken();
  const [previous, setPrevious] = useState<string | null>(null);
  const subject = token === null ? null : unverifiedSubject(token) ?? previous ?? "";
  if (subject !== previous) setPrevious(subject);
  return <SelfHostedProvider key={JSON.stringify(subject)} {...props} />;
}

function SelfHostedProvider({ children, waitForAuth }: SelfHostedProps) {
  const { client, retry } = useSessionClient("self-hosted");
  const content = (
    <AwaitConvexAuth selfHosted={client} retry={client.needsRetry ? retry : undefined} waitForAuth={LOCAL_AUTH || waitForAuth}>
      {children}
    </AwaitConvexAuth>
  );
  if (CONVEX_AUTH) {
    return <ConvexAuthNextjsProvider key={client.generation} client={client}>{content}</ConvexAuthNextjsProvider>;
  }
  return <ConvexProviderWithAuth key={client.generation} client={client} useAuth={useLocalAuth}>{content}</ConvexProviderWithAuth>;
}

export function ConvexClientProvider({
  children,
  waitForAuth = true,
}: {
  children: React.ReactNode;
  waitForAuth?: boolean;
}) {
  if (CONVEX_AUTH) {
    return <ConvexAuthSession waitForAuth={waitForAuth}>{children}</ConvexAuthSession>;
  }
  if (LOCAL_AUTH) {
    return <SelfHostedProvider waitForAuth={waitForAuth}>{children}</SelfHostedProvider>;
  }
  if (devClient) {
    return <ConvexProvider client={devClient}><DevDataBootstrapper />{children}</ConvexProvider>;
  }
  return <ClerkProvider {...clerkRedirects}><HostedProvider>{children}</HostedProvider></ClerkProvider>;
}

export function ClerkAuthProvider({
  children,
}: {
  children: React.ReactNode;
}) {
  if (LOCAL_AUTH || CONVEX_AUTH) return <>{children}</>;
  if (DEV_MODE) {
    return <>{children}</>;
  }

  return <ClerkProvider {...clerkRedirects}>{children}</ClerkProvider>;
}
