"use client";

import { useState } from "react";
import { useQuery } from "convex/react";
import { AlertTriangle } from "lucide-react";
import { api } from "../../../../convex/_generated/api";
import { ProgressChip, StageTimeline } from "@/components/dashboard";
import { CRM_SYNC_STAGES } from "../../../../engine/src/progress";
import { cn } from "@/lib/utils";
import { chipProgress, SyncObjectBars } from "./sync-object-bars";

/** After the first OAuth connect of a CRM: live progress, then how many fixes Canon found. Shown once per run. */
export function FirstSyncModal() {
  const workspace = useQuery(api.integrations.context);
  const syncRuns = workspace?.syncRuns;
  const [dismissedKeys, setDismissedKeys] = useState<Set<string>>(new Set());

  const candidate = syncRuns?.find((run) => {
    if ((run.provider !== "hubspot" && run.provider !== "salesforce") || run.trigger !== "oauth") return false;
    if (!workspace?.[run.provider]?.isActive || syncRuns.find((other) => other.provider === run.provider) !== run) return false;
    return run.status === "in_progress" || Boolean(run.finishedAt);
  });
  const candidateProvider =
    candidate?.provider === "hubspot" || candidate?.provider === "salesforce" ? candidate.provider : null;
  const hasPriorFinishedRun = useQuery(
    api.integrations.hasFinishedSyncRunBefore,
    candidate && candidateProvider ? { provider: candidateProvider, startedAt: candidate.startedAt } : "skip",
  );
  const run = hasPriorFinishedRun === false ? candidate : undefined;
  const summary = useQuery(
    api.healthSnapshots.forSync,
    run?.finishedAt && run.status !== "error" ? { syncRunId: run._id } : "skip",
  );
  const storageKey = run ? `fsgtm:first-sync:${run.provider}:${run._id}` : null;
  const show = Boolean(
    run &&
      storageKey &&
      !dismissedKeys.has(storageKey) &&
      (typeof window === "undefined" || window.localStorage.getItem(storageKey) !== "dismissed"),
  );
  if (!show || !run) return null;

  const displayName =
    run.provider === "hubspot" ? (workspace?.hubspot?.displayName ?? "HubSpot") : (workspace?.salesforce?.displayName ?? "Salesforce");
  const failed = run.status === "error";
  const partial = run.status === "partial";
  const syncing = run.status === "in_progress";
  const status = { in_progress: "Syncing", success: "Sync complete", error: "Sync failed", partial: "Partial sync" };

  function dismiss() {
    if (!storageKey) return;
    window.localStorage.setItem(storageKey, "dismissed");
    setDismissedKeys((prev) => new Set(prev).add(storageKey));
  }

  return (
    <div className="fixed inset-0 z-50 flex overflow-y-auto bg-background/95 p-3 sm:p-6 backdrop-blur">
      <div className="m-auto w-full max-w-2xl rounded-2xl border border-border bg-card p-4 sm:p-8 shadow-2xl">
        <div className={cn("eyebrow", failed ? "text-destructive" : partial ? "text-warning" : "text-primary")}>
          {status[run.status]}
        </div>
        <h1 className="mt-3 break-words text-2xl font-bold sm:text-3xl">
          {displayName}
        </h1>
        {(run.status === "success" || partial) && run.provider === "hubspot" && run.counts && (
          <p className="mt-3 text-sm text-muted-foreground">
            HubSpot records synced · Companies {run.counts.accounts} · Contacts {run.counts.contacts} · Deals {run.counts.deals}
            <br />Companies that share a domain can appear as one account in Canon.
          </p>
        )}
        {partial && <p className="mt-3 text-sm text-warning">{run.error ?? "Some records could not be synced."}</p>}
        {failed && <p className="mt-3 text-muted-foreground">The connection is saved. Check the details below, then open sync settings and choose Sync now.</p>}
        <div className="mt-6 rounded-xl border border-border bg-background/60 p-4">
          {run.status === "in_progress" ? (
            <>
              <ProgressChip status={run.status} progress={chipProgress(run.progress, run.objects, candidateProvider ?? "hubspot")} startedAt={run.startedAt} />
              <div className="mt-4">
                {run.objects?.length ? <SyncObjectBars objects={run.objects} provider={candidateProvider ?? "hubspot"} /> : <StageTimeline progress={run.progress} stages={CRM_SYNC_STAGES} />}
              </div>
            </>
          ) : failed ? (
            <div className="flex gap-3 rounded-lg border border-destructive/30 bg-destructive/10 p-4 text-sm text-destructive">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <div>
                <div className="font-medium">First sync did not complete.</div>
                <p className="mt-1 text-destructive/90">
                  {run.error ?? "Retry the sync after checking scopes, permissions, and provider availability."}
                </p>
              </div>
            </div>
          ) : summary === undefined ? (
            <div className="h-16 animate-pulse rounded-lg bg-muted" />
          ) : summary && !summary.complete ? (
            <p className="text-sm text-muted-foreground">{summary.message}</p>
          ) : !summary ? (
            <p className="text-sm text-muted-foreground">Health results are not available yet.</p>
          ) : summary.findings > 0 ? (
            <div>
              <div className="text-4xl font-bold">{summary.findings}</div>
              <p className="mt-1 text-sm text-muted-foreground">
                {summary.findings === 1 ? "issue" : "issues"} across {summary.categories} workspace {summary.categories === 1 ? "check" : "checks"}.
              </p>
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">Your accounts are ready to explore.</p>
          )}
          {!partial && summary?.complete && summary.notes?.map(note => <p key={note} className="mt-2 text-sm text-muted-foreground">{note}</p>)}
        </div>
        <div className="mt-6 flex flex-wrap justify-end gap-3">
          <button onClick={dismiss} className="rounded-lg border border-border px-4 py-2 text-sm hover:bg-muted">Dismiss</button>
          <button
            onClick={() => {
              if (!syncing) dismiss();
              window.location.href = failed || syncing ? `/dashboard/integrations/${run.provider}` : "/dashboard/accounts";
            }}
            className="rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground"
          >
            {failed ? "Open sync settings" : syncing ? "View sync progress" : "Explore accounts"}
          </button>
        </div>
      </div>
    </div>
  );
}
