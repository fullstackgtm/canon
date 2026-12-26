"use client";

import { useState } from "react";
import Link from "next/link";
import { useAction, useMutation, useQuery } from "convex/react";
import { ExternalLink, History, KeyRound, Loader2, RefreshCw, Square, Unplug } from "lucide-react";
import { api } from "../../../../convex/_generated/api";
import { DataTable, EmptyState, LoadingRows, ProgressChip, StageTimeline } from "@/components/dashboard";
import { CrmHistory } from "@/components/crm/crm-history";
import { Panel } from "@/components/salesforce-sync/ui";
import { HUBSPOT_OPTIONAL_SCOPES, HUBSPOT_SYNC_SCOPES, HUBSPOT_WRITE_SCOPES } from "../../../../engine/src/connectors/hubspotScopes";
import { CRM_SYNC_STAGES } from "../../../../engine/src/progress";
import { CopyButton } from "@/components/shell/copy-button";
import { toast } from "@/lib/toast";
import { cn, getErrorMessage } from "@/lib/utils";
import { formatRelativeTime, statusMeta } from "./call-provider-card";
import { SelectField } from "@/components/ui/select";
import { chipProgress, OBJECT_LABEL, SyncObjectBars } from "./sync-object-bars";
import { runCount, sharedDomainNote, SyncResult } from "./sync-result";
import { useIntegrationAvailable } from "@/components/integration-gate";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { useOptionalQuery } from "@/lib/use-optional-query";
import { safeHttpUrl } from "@/lib/safeUrl";

export type CrmProvider = "hubspot" | "salesforce";

const NAME: Record<CrmProvider, string> = { hubspot: "HubSpot", salesforce: "Salesforce" };
const primary =
  "inline-flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50";
const secondary =
  "inline-flex items-center gap-2 rounded-lg border border-border px-4 py-2 text-sm font-medium transition-colors hover:bg-muted disabled:opacity-50";
type Schedule = "manual" | "hourly" | "daily" | "weekly" | "monthly";
const SCHEDULES: Array<{ value: Schedule; label: string }> = [
  { value: "manual", label: "Manual" },
  { value: "hourly", label: "Hourly" },
  { value: "daily", label: "Daily" },
  { value: "weekly", label: "Weekly" },
];

/**
 * Open a provider's sign-in in a new tab. The tab opens in the click itself, before the sign-in link is fetched:
 * Safari and Firefox block a tab opened after an await. It loses its opener, and closes again if the link fails.
 * With popups blocked outright, this tab goes to the sign-in instead.
 */
async function openAuthTab(getUrl: () => Promise<string>) {
  const tab = window.open("about:blank", "_blank");
  if (tab) tab.opener = null;
  try {
    const url = safeHttpUrl(await getUrl());
    if (!url) throw new Error("The sign-in link was not a web address. Try again.");
    if (tab) tab.location.href = url;
    else window.location.assign(url);
  } catch (error) {
    tab?.close();
    throw error;
  }
}

/** The provider's connection and sync runs, from the one integrations query. */
export function useCrm(provider: CrmProvider) {
  const workspace = useQuery(api.integrations.context);
  const connection = workspace === undefined ? undefined : (workspace[provider] ?? null);
  const runs = workspace?.syncRuns.filter((run) => run.provider === provider);
  return { connection, runs, inFlight: runs?.find((run) => run.status === "in_progress") };
}

/** Last sync, schedule, live progress, Sync now and (for HubSpot) Full resync and Disconnect. */
export function CrmSyncPanel({ provider, canDisconnect = false }: { provider: CrmProvider; canDisconnect?: boolean }) {
  const { connection, runs, inFlight } = useCrm(provider);
  const syncHubspot = useAction(api.hubspotActions.syncAll);
  const syncSalesforce = useAction(api.salesforceActions.syncAll);
  const disconnectHubspot = useAction(api.hubspot.disconnectWithRevocation);
  const stopSync = useMutation(api.integrations.stopSync);
  const updateSettings = useMutation(api.integrations.updateSettings);
  const [busy, setBusy] = useState<"sync" | "full" | "stop" | "disconnect" | "schedule" | null>(null);
  const [asking, setAsking] = useState<"full" | "disconnect" | null>(null);

  if (!connection?.isActive) return null;
  const finished = runs?.[0]?.finishedAt ? runs[0] : undefined;
  const status = statusMeta(connection.lastSyncStatus);
  const StatusIcon = status.icon;
  const schedule: Schedule = connection.syncConfig?.schedule ?? "manual";
  // Monthly is no longer offered; a connection still on it keeps showing it until changed.
  const scheduleOptions = SCHEDULES.some((option) => option.value === schedule) ? SCHEDULES : [...SCHEDULES, { value: schedule, label: "Monthly" }];

  async function sync(full = false) {
    setBusy(full ? "full" : "sync");
    try {
      if (provider === "hubspot") {
        const result = await syncHubspot(full ? { full: true } : {});
        // A large sync goes on in steps after this call returns; the panel shows its progress.
        if (result.continuing) toast.info("HubSpot sync is still running in the background. Its progress shows here until it finishes.");
        else toast.info("HubSpot sync finished. See Recent sync runs for the result.");
      } else {
        const result = await syncSalesforce({});
        if (result.continuing) toast.info("Salesforce sync is still running in the background. Its progress shows here until it finishes.");
        // The counts leave out skipped opportunities; only the saved run says whether the sync was complete.
        else toast.info("Salesforce sync finished. See Recent sync runs for the result.");
      }
    } catch (error) {
      toast.error(getErrorMessage(error));
    } finally {
      setBusy(null);
    }
  }

  async function saveSchedule(next: string) {
    setBusy("schedule");
    try {
      await updateSettings({ provider, schedule: next as Schedule });
      toast.success(`${NAME[provider]} sync schedule set to ${next}`);
    } catch (error) {
      toast.error(getErrorMessage(error));
    } finally {
      setBusy(null);
    }
  }

  async function stop() {
    setBusy("stop");
    try {
      await stopSync({ provider });
      toast.success(`${NAME[provider]} sync stopped`);
    } catch (error) {
      toast.error(getErrorMessage(error));
    } finally {
      setBusy(null);
    }
  }

  async function disconnect() {
    setBusy("disconnect");
    try {
      await disconnectHubspot({});
      toast.success(`${NAME[provider]} disconnected`);
    } catch (error) {
      toast.error(getErrorMessage(error));
    } finally {
      setBusy(null);
    }
  }

  return (
    <Panel title="Sync" testId={`${provider}-sync`}>
      <div className="flex flex-wrap items-start justify-between gap-4">
        <dl className="grid grid-cols-2 gap-x-8 gap-y-1 text-sm sm:grid-cols-5">
          <div>
            <dt className="text-xs text-muted-foreground">Account</dt>
            <dd className="font-medium">{connection.displayName ?? NAME[provider]}</dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">Status</dt>
            <dd className="inline-flex items-center gap-1.5 font-medium">
              <StatusIcon className={cn("h-3.5 w-3.5", connection.lastSyncStatus === "in_progress" && "animate-spin")} />
              {status.label}
            </dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">Last sync</dt>
            <dd className="font-medium">{formatRelativeTime(connection.lastSyncAt)}</dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">Total {OBJECT_LABEL[provider].deals.toLowerCase()}</dt>
            <dd className="font-medium tabular-nums">{connection.lastSyncDealCount ?? "—"}</dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">Schedule</dt>
            <dd>
              <SelectField
                aria-label="Sync schedule"
                value={schedule}
                onValueChange={(next) => void saveSchedule(next)}
                disabled={busy === "schedule"}
                className="w-32"
                options={scheduleOptions}
              />
            </dd>
          </div>
        </dl>
        <div className="flex flex-wrap gap-2">
          <button onClick={() => void sync()} disabled={busy !== null || connection.lastSyncStatus === "in_progress"} className={primary}>
            {busy === "sync" ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
            Sync now
          </button>
          {provider === "hubspot" && (
            <button onClick={() => setAsking("full")} disabled={busy !== null || connection.lastSyncStatus === "in_progress"} className={secondary}>
              {busy === "full" ? <Loader2 className="h-4 w-4 animate-spin" /> : <History className="h-4 w-4" />}
              Full resync
            </button>
          )}
          {connection.lastSyncStatus === "in_progress" && (
            <button onClick={() => void stop()} disabled={busy === "stop" || busy === "disconnect"} className={secondary}>
              {busy === "stop" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Square className="h-4 w-4" />}
              Stop sync
            </button>
          )}
          {canDisconnect && (
            <button onClick={() => setAsking("disconnect")} disabled={busy !== null} className={secondary}>
              {busy === "disconnect" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Unplug className="h-4 w-4" />}
              Disconnect
            </button>
          )}
        </div>
      </div>
      {/* The connection's own trouble (a lapsed sign-in, say), when the last sync does not say it already. */}
      {connection.lastSyncError && connection.lastSyncError !== finished?.error && (
        <div className="mt-4 border border-warning/40 bg-warning/15 p-3 text-sm text-warning">{connection.lastSyncError}</div>
      )}
      {finished && (
        <div className="mt-4 border-t border-border/70 pt-4">
          <SyncResult run={finished} provider={provider} />
          {finished.status !== "error" && (
            <div className="mt-3 flex flex-wrap gap-x-4 gap-y-2 text-sm">
              <Link href="/dashboard/accounts" className="text-primary underline-offset-2 hover:underline">See your accounts</Link>
              <Link href="/dashboard/deals" className="text-primary underline-offset-2 hover:underline">See your opportunities</Link>
              <Link href="/dashboard/home" className="text-primary underline-offset-2 hover:underline">See who to call first</Link>
            </div>
          )}
        </div>
      )}
      <CrmHistory provider={provider} className="mt-4" />
      {inFlight && (
        <div className="mt-4 border border-border/70 bg-background/40 px-3 py-2">
          <ProgressChip status={inFlight.status} progress={chipProgress(inFlight.progress, inFlight.objects, provider)} startedAt={inFlight.startedAt} />
          {inFlight.objects?.length
            ? <SyncObjectBars objects={inFlight.objects} provider={provider} className="mt-3" />
            : <StageTimeline stages={CRM_SYNC_STAGES} progress={inFlight.progress} className="mt-2" />}
        </div>
      )}
      {asking === "full" && (
        <ConfirmDialog title="Run a full resync?" description={`It reads every ${NAME[provider]} record again rather than only those changed since the last sync, so it takes longer.`} confirmLabel="Full resync"
          onConfirm={() => void sync(true)} onClose={() => setAsking(null)} />
      )}
      {asking === "disconnect" && (
        <ConfirmDialog title={`Disconnect ${NAME[provider]}?`} description="Sync stops until you reconnect." confirmLabel="Disconnect" destructive
          onConfirm={() => void disconnect()} onClose={() => setAsking(null)} />
      )}
    </Panel>
  );
}

/** The CRM no longer lets Canon in, for someone who can fix that; undefined while it does. */
export const useStopped = (provider: CrmProvider) => useOptionalQuery(api.connectionStops.open, {})?.find((stop) => stop.kind === provider && stop.canFix);

/** What a stopped CRM needs, above the ways to connect it. */
function SignInAgain({ provider, since }: { provider: CrmProvider; since: number }) {
  return <p role="alert" className="mb-4 text-sm">{NAME[provider]} no longer lets Canon in. Changes made there since {new Date(since).toLocaleDateString(undefined, { month: "short", day: "numeric" })} may be missing here. Connect again and Canon brings them in; nothing here is lost.</p>;
}

const outside = "text-primary underline underline-offset-2";

function Scope({ name, note }: { name: string; note?: string }) {
  return (
    <li className="flex flex-wrap items-center gap-x-2 gap-y-1">
      <code className="break-all text-foreground">{name}</code>
      <CopyButton text={name} />
      {note && <span>{note}</span>}
    </li>
  );
}

/** Where a HubSpot key is made, by whom, and what it may read: the scopes are the ones the check on connect asks for. */
function HubspotKeySteps() {
  return (
    <ol className="list-decimal space-y-2 pl-5 text-sm text-muted-foreground">
      <li>In HubSpot, open Development, then Keys, then Service keys. Choose Create service key and name it Canon. You need to be a super admin there, or have the Developer tools access permission.</li>
      <li>
        Choose Add new scope. Search for each of these {HUBSPOT_SYNC_SCOPES.length} and tick it:
        <ul className="mt-1 space-y-1">{HUBSPOT_SYNC_SCOPES.map((scope) => <Scope key={scope} name={scope} />)}</ul>
      </li>
      <li>
        If you want more than that, tick these too:
        <ul className="mt-1 space-y-1">{HUBSPOT_OPTIONAL_SCOPES.map(({ scope, adds }) => <Scope key={scope} name={scope} note={`adds ${adds}`} />)}</ul>
      </li>
      <li>
        If an admin here may later turn on writing to HubSpot, which is off until then, tick what it is for:
        <ul className="mt-1 space-y-1">{Object.values(HUBSPOT_WRITE_SCOPES).map(({ scope, lets }) => <Scope key={scope} name={scope} note={`lets Canon ${lets}`} />)}</ul>
      </li>
      <li>Choose Update, then Create. Open the key, choose Show, then Copy, and paste it here.</li>
    </ol>
  );
}

/** HubSpot isn't connected yet, or stopped (`since`): OAuth where this deployment has an app, or a key made in HubSpot. */
export function HubspotConnectPanel({ since }: { since?: number }) {
  const available = useQuery(api.integrationsAvailable.status);
  const getAuthUrl = useAction(api.hubspotActions.getAuthUrl);
  const connectWithToken = useAction(api.hubspotActions.connectWithToken);
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState<"oauth" | "token" | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (!available) return <LoadingRows count={3} />;
  // Dev can serve this page a few minutes before the backend that answers for HubSpot. Until then, sign-in stays.
  const oauth = available.hubspot !== false;

  async function run(kind: "oauth" | "token", work: () => Promise<void>) {
    setBusy(kind);
    setError(null);
    try {
      await work();
    } catch (cause) {
      if (kind === "token") setError(getErrorMessage(cause));
      else toast.error(getErrorMessage(cause));
    } finally {
      setBusy(null);
    }
  }

  return (
    <Panel title={since ? "Sign in again" : "Connect"} testId="hubspot-connect">
      {since && <SignInAgain provider="hubspot" since={since} />}
      {oauth && (
        <button
          onClick={() => void run("oauth", () => openAuthTab(async () => (await getAuthUrl({})).authUrl))}
          disabled={busy !== null}
          className={primary}
        >
          {busy === "oauth" ? <Loader2 className="h-4 w-4 animate-spin" /> : <ExternalLink className="h-4 w-4" />}
          {since ? "Sign in to HubSpot" : "Connect HubSpot"}
        </button>
      )}
      <form
        className={cn("max-w-2xl space-y-3", oauth && "mt-4 border-t border-border/70 pt-4")}
        onSubmit={(event) => {
          event.preventDefault();
          if (!token.trim()) return;
          void run("token", async () => {
            await connectWithToken({ token: token.trim() });
            setToken("");
            toast.success("HubSpot connected. Initial sync has started.");
          });
        }}
      >
        <p className="text-sm text-muted-foreground">
          {oauth ? "Or connect with a service key you make in HubSpot." : "Connect with a service key you make in HubSpot, once."} The sync only reads: it writes nothing to HubSpot.
        </p>
        {oauth ? (
          <details>
            <summary className="cursor-pointer text-sm">How to make one</summary>
            <div className="mt-2"><HubspotKeySteps /></div>
          </details>
        ) : <HubspotKeySteps />}
        <div className="flex max-w-xl gap-2">
          <input
            type="password"
            autoComplete="off"
            aria-label="HubSpot service key"
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? "hubspot-key-error" : undefined}
            value={token}
            onChange={(event) => setToken(event.target.value)}
            placeholder="pat-na1-..."
            className="h-10 min-w-0 flex-1 rounded-lg border border-input bg-background px-3 text-sm outline-none focus:border-primary"
          />
          <button type="submit" disabled={busy !== null || !token.trim()} className={oauth ? secondary : primary}>
            {busy === "token" ? <Loader2 className="h-4 w-4 animate-spin" /> : <KeyRound className="h-4 w-4" />}
            Connect
          </button>
        </div>
        {error && <p id="hubspot-key-error" role="alert" className="text-sm text-destructive">{error}</p>}
        <p className="text-xs text-muted-foreground">
          A private app you already have works too: paste its access token. HubSpot no longer makes new ones. If its menus look different, see{" "}
          <a className={outside} href="https://developers.hubspot.com/docs/apps/developer-platform/build-apps/authentication/account-service-keys" target="_blank" rel="noreferrer">HubSpot&apos;s guide to service keys</a>.
        </p>
      </form>
    </Panel>
  );
}

/** Salesforce isn't connected yet, or stopped (`since`): the workspace's own app key (client-credentials flow), or OAuth when this deployment has an app. */
export function SalesforceConnectPanel({ since }: { since?: number }) {
  const oauthAvailable = useIntegrationAvailable("salesforce");
  const getAuthUrl = useAction(api.salesforceActions.getAuthUrl);
  const connectWithKey = useAction(api.salesforceActions.connectWithClientCredentials);
  const [domainUrl, setDomainUrl] = useState("");
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [busy, setBusy] = useState<"oauth" | "key" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const ready = domainUrl.trim() && clientId.trim() && clientSecret.trim();
  const input = "h-10 rounded-lg border border-input bg-background px-3 text-sm outline-none focus:border-primary";

  async function run(kind: "oauth" | "key", work: () => Promise<void>) {
    setBusy(kind);
    setError(null);
    try {
      await work();
    } catch (cause) {
      setError(getErrorMessage(cause));
    } finally {
      setBusy(null);
    }
  }

  return (
    <Panel title={since ? "Sign in again" : "Connect"} testId="sf-connect">
      {since && <SignInAgain provider="salesforce" since={since} />}
      {oauthAvailable && (
        <button
          onClick={() => void run("oauth", () => openAuthTab(async () => (await getAuthUrl({})).authUrl))}
          disabled={busy !== null}
          className={cn(primary, "mb-4")}
        >
          {busy === "oauth" ? <Loader2 className="h-4 w-4 animate-spin" /> : <ExternalLink className="h-4 w-4" />}
          {since ? "Sign in to Salesforce" : "Connect Salesforce"}
        </button>
      )}
      <form
        className={cn("grid max-w-xl grid-cols-1 gap-2", oauthAvailable && "border-t border-border/70 pt-4")}
        onSubmit={(event) => {
          event.preventDefault();
          if (!ready) return;
          void run("key", async () => {
            await connectWithKey({ domainUrl: domainUrl.trim(), clientId: clientId.trim(), clientSecret: clientSecret.trim() });
            setClientSecret("");
            toast.success("Salesforce connected. Initial sync has started.");
          });
        }}
      >
        <div className="mb-2 space-y-2 text-sm text-muted-foreground">
          <p>
            {oauthAvailable ? "Or connect with an app you make in Salesforce." : "Connect with an app you make in Salesforce."} You need a Salesforce admin, once. The import only reads: nothing is written to Salesforce.
          </p>
          <ol className="list-decimal space-y-1 pl-5">
            <li>In Salesforce, open Setup, search for External Client App Manager and choose New External Client App. Name it Canon, enter your email and leave Distribution State on Local.</li>
            <li>Under API, choose Enable OAuth. Salesforce asks for a callback address that is not used here, so any https address works. Add the scope Manage user data via APIs (api).</li>
            <li>Under Flow Enablement, choose Enable Client Credentials Flow, then Create.</li>
            <li>In the app&apos;s Policies tab, choose Edit, then Enable Client Credentials Flow again. Under Run As, enter the username it runs as, then save. That user needs the API Enabled permission, and Canon sees what they can see: accounts, contacts and opportunities.</li>
            <li>In the app&apos;s Settings tab, under OAuth Settings, choose Consumer Key and Secret. Salesforce emails you a code first. Copy both here. Your My Domain URL is in Setup, under My Domain.</li>
          </ol>
        </div>
        <input
          aria-label="Salesforce My Domain URL"
          autoComplete="off"
          value={domainUrl}
          onChange={(event) => setDomainUrl(event.target.value)}
          placeholder="https://acme.my.salesforce.com"
          className={input}
        />
        <input
          aria-label="Salesforce consumer key"
          autoComplete="off"
          value={clientId}
          onChange={(event) => setClientId(event.target.value)}
          placeholder="Consumer key"
          className={cn(input, "font-mono")}
        />
        <div className="flex gap-2">
          <input
            type="password"
            autoComplete="off"
            aria-label="Salesforce consumer secret"
            value={clientSecret}
            onChange={(event) => setClientSecret(event.target.value)}
            placeholder="Consumer secret"
            className={cn(input, "min-w-0 flex-1 font-mono")}
          />
          <button type="submit" disabled={busy !== null || !ready} className={secondary}>
            {busy === "key" ? <Loader2 className="h-4 w-4 animate-spin" /> : <KeyRound className="h-4 w-4" />}
            Connect
          </button>
        </div>
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      </form>
    </Panel>
  );
}

/** This provider's sync history. */
export function CrmSyncRunsPanel({ provider }: { provider: CrmProvider }) {
  const { runs } = useCrm(provider);
  return (
    <Panel title="Recent sync runs" testId={`${provider}-runs`}>
      {runs?.length ? (
        <p className="mb-3 text-sm text-muted-foreground">
          The first sync reads everything; later ones usually count only what changed since. Running or interrupted syncs show records read, and final counts leave out skipped {OBJECT_LABEL[provider].deals.toLowerCase()}. {sharedDomainNote(provider)}
        </p>
      ) : null}
      {runs === undefined ? (
        <LoadingRows count={3} />
      ) : runs.length === 0 ? (
        <EmptyState icon={RefreshCw} title="No sync runs yet" description={`Run a sync to see what ${NAME[provider]} sent: counts, timing and errors.`} />
      ) : (
        <DataTable
          columns={[
            {
              key: "trigger",
              header: "Trigger",
              searchValue: (run) => run.trigger,
              sortValue: (run) => run.trigger,
              render: (run) => <span className="capitalize">{run.trigger === "oauth" ? "On connect" : run.trigger}</span>,
            },
            {
              key: "status",
              header: "Status",
              sortValue: (run) => run.status,
              render: (run) => {
                const meta = statusMeta(run.status);
                const Icon = meta.icon;
                return (
                  <div className={cn("inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium", meta.className)}>
                    <Icon className={cn("h-3.5 w-3.5", run.status === "in_progress" && "animate-spin")} />
                    {meta.label}
                  </div>
                );
              },
            },
            { key: "startedAt", header: "Started", sortValue: (run) => run.startedAt, render: (run) => formatRelativeTime(run.startedAt) },
            {
              key: "finishedAt",
              header: "Finished",
              sortValue: (run) => run.finishedAt ?? 0,
              render: (run) => (run.finishedAt ? formatRelativeTime(run.finishedAt) : <span className="text-muted-foreground">In progress</span>),
            },
            ...(["accounts", "contacts", "deals"] as const).map((object) => ({
              key: object,
              header: OBJECT_LABEL[provider][object],
              sortValue: (run: (typeof runs)[number]) => runCount(run, object) ?? 0,
              render: (run: (typeof runs)[number]) => runCount(run, object) ?? <span className="text-muted-foreground">—</span>,
              className: "text-right tabular-nums",
            })),
            {
              key: "error",
              header: "Error",
              searchValue: (run) => run.error ?? "",
              render: (run) => <span className="line-clamp-2 text-xs text-muted-foreground">{run.error ?? "None"}</span>,
            },
          ]}
          data={runs}
          rowKey={(run) => run._id}
          searchPlaceholder="Search sync runs..."
          initialSort={{ key: "startedAt", direction: "desc" }}
        />
      )}
    </Panel>
  );
}
