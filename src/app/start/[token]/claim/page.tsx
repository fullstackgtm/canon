"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useMutation, useQuery } from "convex/react";
import { useAuthState } from "@/components/crm/use-auth-state";
import {
  CreateOrganization,
  OrganizationList,
  useAuth,
  useClerk,
  useOrganizationList,
} from "@clerk/nextjs";
import { Loader2 } from "lucide-react";
import { api } from "../../../../../convex/_generated/api";
import { getErrorMessage } from "@/lib/utils";
import { CONVEX_AUTH, LOCAL_AUTH } from "@/lib/authMode";

const DEV_MODE =
  (process.env.NODE_ENV !== "production" &&
    !process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY) ||
  (process.env.NODE_ENV !== "production" && process.env.NEXT_PUBLIC_FSGTM_UI_SMOKE_BYPASS === "true");

const RETRY_MS = 2500;
const MAX_ATTEMPTS = 16;
const CLERK_HOSTED = !CONVEX_AUTH && !LOCAL_AUTH && !DEV_MODE;

function SwitchAccount({ token }: { token: string }) {
  const { signOut } = useClerk();
  const back = `/start/${encodeURIComponent(token)}/claim`;
  return (
    <button
      type="button"
      className="underline"
      onClick={() => void signOut({ redirectUrl: back })}
    >
      Switch account
    </button>
  );
}

/** Switching workspace remounts this page (HostedProvider), so the choice is kept in the URL. */
const chosenWorkspace = () => typeof window === "undefined" ? null : new URLSearchParams(window.location.search).get("workspace");
function chooseWorkspace(id: string, existing: boolean) {
  window.history.replaceState(null, "", `?workspace=${encodeURIComponent(id)}${existing ? "&existing=1" : ""}`);
}

function WorkspaceProvisioner({
  name,
  returnPath,
  claimed,
  onReady,
  onError,
}: {
  name: string;
  returnPath: string;
  claimed: boolean;
  onReady: (ready: boolean) => void;
  onError: (message: string) => void;
}) {
  const { orgId } = useAuth();
  const { isLoaded, createOrganization, setActive, userMemberships } =
    useOrganizationList({ userMemberships: { infinite: true } });
  const started = useRef(false);
  const [failed, setFailed] = useState(false);
  const [creating, setCreating] = useState(false);
  const [busy, setBusy] = useState(false);
  // A claim is permanent, so someone who already has a workspace says where the research goes.
  const mustChoose =
    !claimed && !creating && (Boolean(orgId) || (userMemberships.data?.length ?? 0) > 0);

  useEffect(() => {
    if (!isLoaded) return;
    if (mustChoose) {
      if (orgId && chosenWorkspace() === orgId) onReady(true);
      return;
    }
    if (orgId) {
      onReady(true);
      return;
    }
    if (
      userMemberships.isLoading ||
      started.current ||
      (userMemberships.data?.length ?? 0) > 1
    )
      return;
    started.current = true;
    void (async () => {
      const existing = userMemberships.data?.[0]?.organization;
      if (!existing && claimed) {
        onError("This research belongs to an existing workspace. Ask a member for access.");
        return;
      }
      if (!existing) setCreating(true);
      const organization = existing ?? (await createOrganization({ name }));
      chooseWorkspace(organization.id, Boolean(existing));
      await setActive({ organization: organization.id });
    })().catch(() => {
      if (claimed) onError("Could not open the workspace that claimed this research.");
      else setFailed(true);
    });
  }, [
    isLoaded,
    orgId,
    userMemberships.isLoading,
    userMemberships.data,
    createOrganization,
    setActive,
    name,
    claimed,
    mustChoose,
    onReady,
    onError,
  ]);

  async function open(organization: () => Promise<string>, existing: boolean) {
    setBusy(true);
    try {
      const id = await organization();
      chooseWorkspace(id, existing);
      if (id === orgId) onReady(true);
      else await setActive!({ organization: id });
    } catch {
      onError("Could not open that workspace. Reload this page to try again.");
    }
  }

  if (isLoaded && mustChoose && orgId && chosenWorkspace() === orgId) return null;
  if (isLoaded && mustChoose)
    return (
      <div className="w-full space-y-3 text-sm">
        <p className="font-medium">Where should this research go?</p>
        <button
          type="button"
          disabled={busy}
          className="block w-full border border-border px-4 py-3 text-left"
          onClick={() => void open(async () => (await createOrganization({ name })).id, false)}
        >
          A new workspace for {name}
        </button>
        {userMemberships.data?.map(({ organization }) => (
          <button
            key={organization.id}
            type="button"
            disabled={busy}
            className="block w-full border border-border px-4 py-3 text-left"
            onClick={() => void open(async () => organization.id, true)}
          >
            Add it to {organization.name}
          </button>
        ))}
        {userMemberships.hasNextPage && (
          <button type="button" className="underline" onClick={() => userMemberships.fetchNext?.()}>
            Show more workspaces
          </button>
        )}
      </div>
    );

  if (!orgId && (userMemberships.data?.length ?? 0) > 1)
    return (
      <OrganizationList
        hidePersonal
        afterSelectOrganizationUrl={returnPath}
        afterCreateOrganizationUrl={returnPath}
      />
    );

  return failed && !claimed ? (
    <CreateOrganization
      afterCreateOrganizationUrl={returnPath}
      skipInvitationScreen
    />
  ) : null;
}

export default function ClaimPage() {
  const { token } = useParams<{ token: string }>();
  const router = useRouter();
  const { isAuthenticated, isLoading } = useAuthState();
  const session = useQuery(api.researchSessions.get, { token });
  const allowed = useQuery(
    api.researchSessions.claimAccess,
    isAuthenticated ? { token } : "skip",
  );
  const claim = useMutation(api.researchSessions.claim);
  const [error, setError] = useState("");
  const [workspaceReady, setWorkspaceReady] = useState(!CLERK_HOSTED);
  const canClaim =
    allowed === true || ((LOCAL_AUTH || DEV_MODE) && session?.claimed === true);
  const ready =
    !isLoading &&
    isAuthenticated &&
    canClaim &&
    session?.status === "ready" &&
    (session.invited || session.claimed);
  const attempts = useRef(0);
  const started = useRef(false);

  useEffect(() => {
    if (!ready || !workspaceReady || started.current) return;
    started.current = true;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const attempt = async () => {
      if (cancelled) return;
      attempts.current += 1;
      try {
        const existing = CLERK_HOSTED && new URLSearchParams(window.location.search).get("existing") === "1";
        const result = await claim(existing ? { token, existingWorkspace: true } : { token });
        if (cancelled) return;
        router.replace(result.redirect);
      } catch (cause) {
        if (cancelled) return;
        const message = getErrorMessage(cause);
        if (
          /not authenticated/i.test(message) &&
          attempts.current < MAX_ATTEMPTS
        ) {
          timer = setTimeout(attempt, RETRY_MS);
          return;
        }
        setError(message);
      }
    };
    void attempt();
    return () => {
      cancelled = true;
      started.current = false;
      if (timer) clearTimeout(timer);
    };
  }, [claim, token, router, ready, workspaceReady]);

  useEffect(() => {
    if (
      session === null ||
      (session &&
        (session.status !== "ready" || (!session.invited && !session.claimed)))
    )
      router.replace(`/start/${token}`);
  }, [session, router, token]);

  if (
    session === undefined ||
    isLoading ||
    (isAuthenticated && !canClaim && allowed === undefined)
  )
    return (
      <main className="mx-auto max-w-md px-6 py-24">
        <p role="status">Checking your invitation…</p>
        <Link className="mt-4 inline-block underline" href={`/start/${token}`}>
          Back to your research
        </Link>
      </main>
    );

  if (!session || (!session.invited && !session.claimed))
    return (
      <main className="mx-auto max-w-md px-6 py-24">
        <h1 className="font-display text-2xl">
          Your workspace opens by invitation.
        </h1>
        <Link
          className="mt-4 inline-block underline"
          href={`/start/${token}?phase=waitlist`}
        >
          Join the waitlist and keep your research
        </Link>
      </main>
    );

  if (!isAuthenticated) {
    const back = `/start/${token}/claim`;
    return (
      <main className="mx-auto max-w-md px-6 py-24 text-center">
        <h1 className="font-display text-2xl font-semibold">
          Sign in to keep your TAM
        </h1>
        <div className="mt-6 flex justify-center gap-4">
          {session.invited && (
            <Link
              className="bg-primary px-5 py-2.5 text-xs font-medium text-primary-foreground"
              href={`/api/lead-magnet/invite?token=${token}`}
            >
              Sign up
            </Link>
          )}
          <Link
            className="px-5 py-2.5 text-sm underline"
            href={`/sign-in?redirect_url=${encodeURIComponent(back)}`}
          >
            Sign in
          </Link>
        </div>
      </main>
    );
  }

  if (!canClaim)
    return (
      <main className="mx-auto max-w-md px-6 py-24">
        <h1 className="font-display text-2xl">
          Sign in with the verified email on your invitation.
        </h1>
        <div className="mt-4 flex flex-wrap items-center gap-4 text-sm">
          {CLERK_HOSTED && <SwitchAccount token={token} />}
          <Link className="underline" href={`/start/${token}`}>
            Back to your research
          </Link>
          <Link className="underline" href="/dashboard/accounts">
            Go to my accounts
          </Link>
        </div>
      </main>
    );

  return (
    <main className="mx-auto max-w-lg px-6 py-24 text-center">
      {error ? (
        <>
          <h1 className="font-display text-2xl font-semibold">
            Could not add this TAM
          </h1>
          <p className="mt-2 text-sm text-destructive">{error}</p>
          <div className="mt-6 flex justify-center gap-4 text-sm">
            {CLERK_HOSTED && !session.claimed && (
              <button type="button" className="underline" onClick={() => window.location.replace(`/start/${encodeURIComponent(token)}/claim`)}>
                Choose another workspace
              </button>
            )}
            <Link className="underline" href={`/start/${token}`}>
              Back to results
            </Link>
            <Link className="underline" href="/dashboard/accounts">
              Go to my TAM
            </Link>
          </div>
        </>
      ) : (
        <>
          {workspaceReady && <Loader2 className="mx-auto h-6 w-6 animate-spin" />}
          <h1 className="mt-4 font-display text-2xl font-semibold">
            {workspaceReady ? "Setting up your workspace…" : "Opening your workspace"}
          </h1>
          {workspaceReady && (
            <p className="mt-2 text-sm text-muted-foreground">
              Copying your TAM in. You will land on your fit-sorted accounts.
            </p>
          )}
          {CLERK_HOSTED && ready && (
            <div className="mt-8 flex justify-center text-left">
              <WorkspaceProvisioner
                name={session.companyFinding?.name || session.domain}
                returnPath={`/start/${token}/claim`}
                claimed={session.claimed}
                onReady={setWorkspaceReady}
                onError={setError}
              />
            </div>
          )}
        </>
      )}
    </main>
  );
}
