"use client";

import { Suspense, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { CreateOrganization, OrganizationSwitcher, UserButton, useAuth, useClerk, useOrganization } from "@clerk/nextjs";
import { useConvex, useConvexAuth } from "convex/react";
import { observeConvexAuth } from "@/components/convex-auth-lifetime";
import { ConvexUserButton } from "@/components/convex-sign-in";
import { LocalUserButton } from "@/components/local-auth-controls";
import { PreviewArrival, PreviewIntentProvider } from "./preview-intent";
import { viewerObserver, type ViewerAuth } from "./viewer-observer";
import { useViewerSession, ViewerSessionProvider } from "./viewer-session";
import { useViewerSnapshot, ViewerSnapshot } from "./viewer-snapshot";
import { ViewerToaster } from "./viewer-toaster";
import { api } from "../../../convex/_generated/api";
import { can } from "../../../convex/lib/capabilities";
import { workspaceOf } from "../../../convex/lib/workspaceLink";
import { CONVEX_AUTH, LOCAL_AUTH } from "@/lib/authMode";
import { SUPPORT_EMAIL } from "@/lib/support";
import { useOptionalQuery } from "@/lib/use-optional-query";
import { viewerToast } from "@/lib/viewer-toast";

type GateProps = { mode: ViewerAuth["mode"]; children: ReactNode };

function Loading() {
  return <p role="status" className="p-6 text-sm text-muted-foreground">Checking workspace access…</p>;
}

/** How often a page in use says so, for the morning email (convex/homeMorning.ts). */
const OPEN_AGAIN_MS = 5 * 60_000;
const SETUP_WAIT_MS = 60_000;

/** The first seconds of a new workspace. The page opens by itself; past a minute something is wrong, so say so. */
function Joining() {
  const ended = useOptionalQuery(api.users.accessEnded);
  const [late, setLate] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setLate(true), SETUP_WAIT_MS);
    return () => clearTimeout(timer);
  }, []);
  // Someone turned off here can still have the workspace open in Clerk; nothing is on its way for them.
  if (late || ended) return <Unavailable mode="clerk" />;
  if (ended === undefined) return <Loading />;
  return (
    <main role="status" className="flex h-dvh flex-col items-center justify-center gap-2 bg-background p-6 text-center">
      <h1 className="text-lg font-semibold">Setting up your workspace</h1>
      <p className="text-sm text-muted-foreground">This usually takes a few seconds. The page opens by itself.</p>
    </main>
  );
}

function Unavailable({ mode }: { mode?: ViewerAuth["mode"] }) {
  return (
    <main className="mx-auto max-w-lg space-y-4 p-6 text-sm">
      <h1 className="font-semibold">We couldn't verify your workspace access</h1>
      {LOCAL_AUTH || CONVEX_AUTH
        ? <p>Refresh this page or sign in again. If that doesn't help, ask your administrator to upgrade Canon CRM.</p>
        : <p>Refresh this page or sign in again. If that doesn't help, email <a className="underline" href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a>.</p>}
      <div className="flex items-center gap-4">
        <button type="button" className="underline" onClick={() => window.location.reload()}>Refresh</button>
        {mode === "clerk" && <><OrganizationSwitcher afterSelectOrganizationUrl="/dashboard" /><UserButton /></>}
        {mode === "local" && <LocalUserButton collapsed />}
        {mode === "convex" && <ConvexUserButton collapsed />}
        {!mode && <Link href="/sign-in">Sign in</Link>}
      </div>
    </main>
  );
}

function WorkspaceVisit() {
  const session = useViewerSession();
  const pathname = usePathname();
  const org = useOptionalQuery(api.shell.organization);
  const { me, mine } = useViewerSnapshot();
  useEffect(() => {
    if (!(org?.nightlyEmailOwner || org?.nightlyPeopleOwner) || Date.now() - (org.memberVisitAt ?? 0) < 3_600_000) return;
    void session.run(client => client.mutation(api.nightlyEmails.visit, {}), () => undefined, () => undefined);
  }, [session, pathname, org?.nightlyEmailOwner, org?.nightlyPeopleOwner, org?.memberVisitAt]);
  useEffect(() => {
    if (!followed || !org || (followed.opened && followed.id !== org.clerkOrgId)) return;
    const { opened } = followed;
    followed = null;
    void (opened ? viewerToast(session).message(`That link is for ${org.name}, so Canon switched to it.`)
      : viewerToast(session).error("That link is for a workspace you can't open. You are still in this one."));
  }, [session, org]);
  // Whoever has Canon open hears of what waits there from the next morning.
  const told = useRef(0);
  useEffect(() => {
    if (mine.preview) return;
    const tell = () => {
      if (document.visibilityState !== "visible" || Date.now() - told.current < OPEN_AGAIN_MS) return;
      told.current = Date.now();
      void session.run(client => client.mutation(api.homeMorning.opened, {}), () => undefined, () => { told.current = 0; });
    };
    tell();
    document.addEventListener("visibilitychange", tell);
    return () => document.removeEventListener("visibilitychange", tell);
  }, [session, pathname, mine.preview]);
  // A workspace nobody has chosen a clock or currency for takes them from the browser it is opened in.
  const undecided = Boolean(org?.regionSource && [org.regionSource.timezone, org.regionSource.currency].includes("default"));
  useEffect(() => {
    if (!undecided || mine.preview || !can(me, "workspace.edit")) return;
    const here = { timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, languages: [...navigator.languages] };
    void session.run(client => client.mutation(api.organizations.startInRegion, here), () => undefined, () => undefined);
  }, [session, undecided, me, mine.preview]);
  return null;
}

function ObservedViewer({ auth, children }: { auth: ViewerAuth; children: ReactNode }) {
  const client = useConvex();
  const store = useMemo(() => viewerObserver(client, auth, invalidate => observeConvexAuth(client, invalidate)), [client, auth]);
  const viewer = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getServerSnapshot);
  if (viewer.kind === "loading") return <Loading />;
  if (viewer.kind === "joining") return <Joining />;
  if (viewer.kind !== "ready") return <Unavailable mode={auth.mode} />;

  const caller = JSON.stringify([viewer.callerKey, viewer.me.role, [...new Set(viewer.me.capabilities)].sort()]);
  return (
    <PreviewIntentProvider key={caller}>
      <ViewerSessionProvider client={client} signal={viewer.signal} viewerKey={viewer.viewerKey}>
        <ViewerSnapshot.Provider value={viewer}>
          <ViewerToaster />
          <Suspense><WorkspaceVisit /></Suspense>
          <Suspense><PreviewArrival /></Suspense>
          <Suspense>{children}</Suspense>
        </ViewerSnapshot.Provider>
      </ViewerSessionProvider>
    </PreviewIntentProvider>
  );
}

/** Someone let off the waitlist opens the workspace made from their research; anyone else names an empty one. */
function FirstWorkspace() {
  const router = useRouter();
  const invitation = useOptionalQuery(api.researchSessions.myInvitation);
  useEffect(() => {
    if (invitation) router.replace(`/start/${invitation.token}/claim`);
  }, [invitation, router]);
  if (invitation === undefined || invitation) return <Loading />;
  return (
    <div className="flex h-dvh items-center justify-center bg-background p-4">
      <CreateOrganization afterCreateOrganizationUrl="/dashboard" skipInvitationScreen />
    </div>
  );
}

/** The workspace a link led to, until its page has said so. */
let followed: { id: string; opened: boolean } | null = null;

/** Opens the workspace a link in an email is for, before anything of the one that was open last, also when there is none or it can't be opened any more. */
function FollowLink({ id, page }: { id: string; page: string }) {
  const clerk = useClerk();
  const router = useRouter();
  useEffect(() => {
    const to = page + window.location.hash;
    followed = { id, opened: true };
    clerk.setActive({ organization: id, redirectUrl: to }).catch(() => {
      followed = { id, opened: false };
      router.replace(to);
    });
  }, [id, page, clerk, router]);
  return <Loading />;
}

function ClerkViewer({ children }: { children: ReactNode }) {
  const clerk = useClerk();
  const router = useRouter();
  const pathname = usePathname(), params = useSearchParams();
  const { isLoaded, isSignedIn, userId, sessionId, orgId } = useAuth();
  const { isLoaded: orgLoaded, organization } = useOrganization();
  const { isLoading, isAuthenticated } = useConvexAuth();
  const auth = useMemo(() => userId && sessionId && orgId
    ? { mode: "clerk", clerk, userId, sessionId, organizationId: orgId } as const
    : null, [clerk, userId, sessionId, orgId]);

  const link = workspaceOf(pathname, params), here = link?.id === orgId ? link?.page : undefined;
  useEffect(() => {
    if (here) router.replace(here + window.location.hash);
  }, [here, router]);

  if (!isLoaded || !orgLoaded) return <Loading />;
  if (!isSignedIn) return <Unavailable />;
  if (link && !here) return <FollowLink {...link} />;
  if (!organization && !orgId) return isLoading ? <Loading /> : <FirstWorkspace />;
  if (isLoading) return <Loading />;
  if (!isAuthenticated || !auth || organization?.id !== orgId) return <Unavailable mode="clerk" />;
  return <ObservedViewer auth={auth}>{children}</ObservedViewer>;
}

const modes = { local: { mode: "local" }, convex: { mode: "convex" }, dev: { mode: "dev" } } as const;

function SignedInViewer({ mode, children }: GateProps & { mode: "local" | "convex" }) {
  const { isLoading, isAuthenticated } = useConvexAuth();
  if (isLoading) return <Loading />;
  if (!isAuthenticated) return <Unavailable />;
  return <ObservedViewer auth={modes[mode]}>{children}</ObservedViewer>;
}

export function ViewerGate({ mode, children }: GateProps) {
  if (mode === "clerk") return <Suspense fallback={<Loading />}><ClerkViewer>{children}</ClerkViewer></Suspense>;
  if (mode === "dev") return <ObservedViewer auth={modes.dev}>{children}</ObservedViewer>;
  return <SignedInViewer mode={mode}>{children}</SignedInViewer>;
}
