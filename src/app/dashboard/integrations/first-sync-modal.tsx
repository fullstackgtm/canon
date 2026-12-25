"use client";

import { useState } from "react";
import Link from "next/link";
import { useQuery } from "convex/react";
import { api } from "../../../../convex/_generated/api";
import { CrmHistory } from "@/components/crm/crm-history";
import { ProgressChip, StageTimeline } from "@/components/dashboard";
import { CRM_SYNC_STAGES } from "../../../../engine/src/progress";
import { cn } from "@/lib/utils";
import { chipProgress, SyncObjectBars } from "./sync-object-bars";
import { SyncResult } from "./sync-result";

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
  // A first HubSpot sync writes the open deals before the companies it is still reading (convex/hubspotActions.ts).
  const early = syncing && !run.objects?.find((o) => o.object === "accounts")?.finished ? run.objects?.find((o) => o.object === "deals")?.done : 0;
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
        {!syncing && candidateProvider && (
          <>
            {failed && <p className="mt-3 text-sm text-muted-foreground">The connection is saved. Sync now is in the sync settings.</p>}
            <SyncResult run={run} provider={candidateProvider} className="mt-3" />
            {!failed && <CrmHistory provider={candidateProvider} className="mt-3" />}
          </>
        )}
        {!failed && <div className="mt-6 rounded-xl border border-border bg-background/60 p-4">
          {run.status === "in_progress" ? (
            <>
              <ProgressChip status={run.status} progress={chipProgress(run.progress, run.objects, candidateProvider ?? "hubspot")} startedAt={run.startedAt} />
              <div className="mt-4">
                {run.objects?.length ? <SyncObjectBars objects={run.objects} provider={candidateProvider ?? "hubspot"} /> : <StageTimeline progress={run.progress} stages={CRM_SYNC_STAGES} />}
              </div>
              {Boolean(early) && (
                <p className="mt-4 text-sm">
                  Your open deals and their companies come first. {early!.toLocaleString()} {early === 1 ? "deal is" : "deals are"} in. <Link href="/dashboard/deals" className="underline">See them</Link>
                </p>
              )}
            </>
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
        </div>}
        <div className="mt-6 flex flex-wrap justify-end gap-3">
          <button onClick={dismiss} className="rounded-lg border border-border px-4 py-2 text-sm hover:bg-muted">Dismiss</button>
          <button
            onClick={() => {
              if (!syncing) dismiss();
              window.location.href = failed || syncing ? `/dashboard/integrations/${run.provider}` : "/dashboard/home";
            }}
            className="rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground"
          >
            {failed ? "Open sync settings" : syncing ? "View sync progress" : "See who to call first"}
          </button>
        </div>
      </div>
    </div>
  );
}
