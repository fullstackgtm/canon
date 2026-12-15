"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { ConvexProvider, ConvexProviderWithAuth, ConvexReactClient, useConvexAuth, useMutation } from "convex/react";
import { ConvexProviderWithClerk } from "convex/react-clerk";
import { ClerkProvider, useAuth, useSession } from "@clerk/nextjs";
import { api } from "../../convex/_generated/api";
import { ConvexAuthNextjsProvider } from "@convex-dev/auth/nextjs";
import { LOCAL_AUTH, CONVEX_AUTH } from "@/lib/authMode";
import { hostedClientLifetime } from "./hosted-convex-client";

async function fetchLocalAccessToken() {
  const response = await fetch("/api/local-auth", { cache: "no-store" });
  if (!response.ok) throw new Error("Could not refresh your session");
  const { token } = await response.json();
  return typeof token === "string" ? token : null;
}

function useLocalAuth() {
  const [state, setState] = useState({ isLoading: true, isAuthenticated: false });
  const fetchAccessToken = useCallback(async () => {
    const token = await fetchLocalAccessToken();
    setState({ isLoading: false, isAuthenticated: Boolean(token) });
    return token;
  }, []);
  useEffect(() => {
    void fetchLocalAccessToken().then((token) => setState({ isLoading: false, isAuthenticated: Boolean(token) }))
      .catch(() => setState({ isLoading: false, isAuthenticated: false }));
  }, []);
  return { ...state, fetchAccessToken };
}

const DEV_MODE =
  (process.env.NODE_ENV !== "production" &&
    !process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY) ||
  (process.env.NODE_ENV !== "production" && process.env.NEXT_PUBLIC_FSGTM_UI_SMOKE_BYPASS === "true");

const convexUrl =
  process.env.NEXT_PUBLIC_CANON_SELFHOST === "true" && typeof window !== "undefined"
    ? `${window.location.origin}/convex`
    : process.env.NEXT_PUBLIC_CONVEX_URL || "https://placeholder.convex.cloud";
const convex = CONVEX_AUTH || LOCAL_AUTH || DEV_MODE ? new ConvexReactClient(convexUrl) : null;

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
function AwaitConvexAuth({ children, retry }: { children: React.ReactNode; retry?: () => void }) {
  const { isLoading, isAuthenticated } = useConvexAuth();
  useEffect(() => {
    if (!retry || isLoading || isAuthenticated) return;
    window.addEventListener("online", retry);
    return () => window.removeEventListener("online", retry);
  }, [isLoading, isAuthenticated, retry]);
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

function HostedSession({ auth, session, children }: {
  auth: LoadedAuth;
  session: ReturnType<typeof useSession>["session"];
  children: React.ReactNode;
}) {
  const createOwner = () => hostedClientLifetime(convexUrl, auth.isSignedIn
    ? { userId: auth.userId, sessionId: auth.sessionId, orgId: auth.orgId }
    : null);
  const [owner, setOwner] = useState(createOwner);
  const retry = () => setOwner(current => current === owner ? createOwner() : current);
  const client = useSyncExternalStore(owner.subscribe, owner.current, owner.current);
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
    <ConvexProviderWithClerk client={client} useAuth={() => ({ ...auth, getToken })}>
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

export function ConvexClientProvider({
  children,
  waitForAuth = true,
}: {
  children: React.ReactNode;
  waitForAuth?: boolean;
}) {
  if (!convex) {
    return <ClerkProvider {...clerkRedirects}><HostedProvider>{children}</HostedProvider></ClerkProvider>;
  }
  if (CONVEX_AUTH) {
    return <ConvexAuthNextjsProvider client={convex}>{waitForAuth ? <AwaitConvexAuth>{children}</AwaitConvexAuth> : children}</ConvexAuthNextjsProvider>;
  }
  if (LOCAL_AUTH) {
    return <ConvexProviderWithAuth client={convex} useAuth={useLocalAuth}><AwaitConvexAuth>{children}</AwaitConvexAuth></ConvexProviderWithAuth>;
  }
  return <ConvexProvider client={convex}><DevDataBootstrapper />{children}</ConvexProvider>;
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
