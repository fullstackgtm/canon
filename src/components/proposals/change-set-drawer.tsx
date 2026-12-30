"use client";

/**
 * One change set (convex/workspaceProposals.ts), reviewed in a drawer: what it changes, item by item, read live from
 * the change each item wraps. Its creator sends or discards it; an admin or manager picks the items to apply and
 * approves or rejects it. After an approval each item says whether it applied, was skipped or failed, and why.
 */
import { useState } from "react";
import { useQuery } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { Loader2 } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { useViewerTask } from "@/components/shell/use-viewer-task";
import type { ViewerClient } from "@/lib/viewer-session";
import { runApproval, runText } from "@/lib/run-approval";
import { viewerToast } from "@/lib/viewer-toast";
import { cn } from "@/lib/utils";

type ChangeSet = NonNullable<FunctionReturnType<typeof api.workspaceProposals.get>>;
type Item = ChangeSet["items"][number];

const btn = "inline-flex items-center gap-1 border border-border px-2 py-1 text-xs font-medium hover:bg-muted disabled:opacity-50";
const primary = cn(btn, "border-primary bg-primary text-primary-foreground hover:bg-primary/90");
const pill = "inline-flex items-center border px-1.5 py-0.5 text-[11px] font-medium";

const STATUS: Record<ChangeSet["status"], { label: string; tone: string }> = {
  draft: { label: "Draft", tone: "border-border text-muted-foreground" },
  submitted: { label: "Waiting for review", tone: "border-amber-500/50 text-amber-700 dark:text-amber-300" },
  approved: { label: "Applied", tone: "border-emerald-500/50 text-emerald-700 dark:text-emerald-300" },
  partially_applied: { label: "Partly applied", tone: "border-amber-500/50 text-amber-700 dark:text-amber-300" },
  rejected: { label: "Rejected", tone: "border-destructive/50 text-destructive" },
  discarded: { label: "Discarded", tone: "border-border text-muted-foreground" },
};
const OUTCOME: Record<Item["status"], { label: string; tone: string } | null> = {
  pending: null,
  applied: { label: "Applied", tone: "border-emerald-500/50 text-emerald-700 dark:text-emerald-300" },
  skipped: { label: "Skipped", tone: "border-border text-muted-foreground" },
  failed: { label: "Failed", tone: "border-destructive/50 text-destructive" },
};
const SURFACE: Record<Item["kind"], string> = { page_layer: "page", automation_version: "automation", mcp_approval: "action" };

export function changeSetStatus(status: ChangeSet["status"]) {
  return STATUS[status];
}

export function ChangeSetDrawer({ id, onClose }: { id: Id<"workspaceProposals"> | null; onClose: () => void }) {
  return (
    <Sheet open={id !== null} onOpenChange={(open) => { if (!open) onClose(); }}>
      <SheetContent side="right" className="w-full gap-0 overflow-y-auto sm:max-w-lg">
        {id && <ChangeSetBody id={id} onClose={onClose} />}
      </SheetContent>
    </Sheet>
  );
}

function ChangeSetBody({ id, onClose }: { id: Id<"workspaceProposals">; onClose: () => void }) {
  const set = useQuery(api.workspaceProposals.get, { id });
  const { session, busy, run } = useViewerTask();
  const [note, setNote] = useState("");
  const [rejecting, setRejecting] = useState(false);

  function decide(change: (client: ViewerClient) => Promise<unknown>, done: string, close = false) {
    void run(change, () => {
      void viewerToast(session).success(done);
      if (close) onClose();
    });
  }

  if (set === undefined) return <div className="flex flex-1 items-center justify-center p-8"><Loader2 className="size-5 animate-spin text-muted-foreground" /></div>;
  if (set === null) {
    return (
      <SheetHeader>
        <SheetTitle>Change set</SheetTitle>
        <SheetDescription>This change set isn&apos;t here, or isn&apos;t yours to read.</SheetDescription>
      </SheetHeader>
    );
  }
  const { viewer } = set;
  const chosen = set.items.filter((i) => i.selected && i.status === "pending").length;
  const status = STATUS[set.status];
  const source = [set.sourceContext?.pageTarget, set.sourceContext?.object && `${set.sourceContext.object}${set.sourceContext.recordId ? ` ${set.sourceContext.recordId}` : ""}`].filter(Boolean).join(" · ");
  const mayApprove = viewer.mayDecide || viewer.mayApproveOwn;

  return (
    <>
      <SheetHeader className="border-b border-border">
        <div className="flex flex-wrap items-center gap-2 pr-8">
          <SheetTitle className="min-w-0 break-words">{set.title}</SheetTitle>
          <span className={cn(pill, status.tone)} data-testid="change-set-status">{status.label}</span>
        </div>
        <SheetDescription className="text-xs">
          From {viewer.isCreator ? "you" : set.creatorName}{source ? ` · ${source}` : ""}
          {set.decidedByName && set.status !== "draft" && set.status !== "submitted" ? ` · decided by ${set.decidedByName}` : ""}
        </SheetDescription>
        {set.summary && <p className="text-sm">{set.summary}</p>}
        {set.decisionNote && <p className="border-l-2 border-border pl-2 text-xs text-muted-foreground">{set.decisionNote}</p>}
      </SheetHeader>

      <ul className="divide-y divide-border" aria-label="Changes">
        {set.items.map((item) => (
          <ItemRow key={item.id} item={item} editable={viewer.mayEdit && item.status === "pending" && !busy}
            onToggle={(selected) => decide((client) => client.mutation(api.workspaceProposals.toggleItem, { id, itemId: item.id, selected }), selected ? "Included" : "Left out")} />
        ))}
      </ul>

      <div className="space-y-2 border-t border-border p-4">
        {mayApprove ? (
          rejecting ? (
            <div className="space-y-2">
              <textarea value={note} onChange={(e) => setNote(e.target.value)} rows={2} maxLength={500} placeholder="Why (optional, the requester sees it)"
                aria-label="Why you reject it" className="w-full resize-none border border-input bg-background px-2 py-1 text-sm" />
              <div className="flex flex-wrap gap-2">
                <button type="button" disabled={busy} className={btn} onClick={() => decide((client) => client.mutation(api.workspaceProposals.reject, { id, ...(note.trim() ? { note } : {}) }), "Change set rejected", true)}>Reject</button>
                <button type="button" disabled={busy} className={btn} onClick={() => setRejecting(false)}>Back</button>
              </div>
            </div>
          ) : (
            <div className="flex flex-wrap gap-2">
              <button type="button" disabled={busy || chosen === 0} className={primary}
                onClick={() => decide(async (client) => {
                  const result = await client.action(api.workspaceProposals.approve, { id });
                  if (result.status === "submitted") throw new Error("Nothing applied: each item says why.");
                  const failed: string[] = [];
                  for (const item of set.items) {
                    if (item.kind !== "mcp_approval" || result.items.find((i) => i.id === item.id)?.status !== "applied" || item.status !== "pending") continue;
                    const run = await client.step((signal) => runApproval(item.approvalId, signal));
                    if (run.status !== "ran") failed.push(runText(run, item.summary, "the agent that sent it"));
                  }
                  if (failed.length) throw new Error(failed.join(" "));
                }, chosen === 1 ? "Applied 1 change" : `Applied ${chosen} changes`)}>
                {busy && <Loader2 className="size-3.5 animate-spin" />} Approve &amp; apply {chosen} {chosen === 1 ? "item" : "items"}
              </button>
              {viewer.mayDecide && <button type="button" disabled={busy} className={btn} onClick={() => setRejecting(true)}>Reject</button>}
              {viewer.isCreator && <button type="button" disabled={busy} className={btn} onClick={() => decide((client) => client.mutation(api.workspaceProposals.discard, { id }), "Change set discarded", true)}>Discard</button>}
            </div>
          )
        ) : viewer.isCreator && set.status === "draft" ? (
          <div className="flex flex-wrap gap-2">
            <button type="button" disabled={busy || chosen === 0} className={primary} onClick={() => decide((client) => client.mutation(api.workspaceProposals.submit, { id }), "Sent to your admins")}>Send to admin</button>
            <button type="button" disabled={busy} className={btn} onClick={() => decide((client) => client.mutation(api.workspaceProposals.discard, { id }), "Change set discarded", true)}>Discard</button>
          </div>
        ) : viewer.isCreator && set.status === "submitted" ? (
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs text-muted-foreground">Pending admin review</span>
            <button type="button" disabled={busy} className={btn} onClick={() => decide((client) => client.mutation(api.workspaceProposals.discard, { id }), "Change set discarded", true)}>Discard</button>
          </div>
        ) : null}
      </div>
    </>
  );
}

function ItemRow({ item, editable, onToggle }: { item: Item; editable: boolean; onToggle: (selected: boolean) => void }) {
  const outcome = OUTCOME[item.status];
  const live = item.live;
  const scope = item.kind === "page_layer" ? (item.promoteTarget?.kind === "role" ? `role: ${item.promoteTarget.roleKey}` : item.promoteTarget?.kind === "team" ? `team: ${item.teamName ?? "removed"}` : "everyone") : null;
  return (
    <li className="space-y-1.5 px-4 py-3" data-change-set-item={item.id}>
      <div className="flex items-start gap-2">
        <input type="checkbox" checked={item.selected} disabled={!editable} onChange={(e) => onToggle(e.target.checked)}
          aria-label={`Apply ${item.summary}`} className="mt-0.5 size-4 shrink-0" />
        <div className="min-w-0 flex-1 space-y-1">
          <p className="break-words text-sm font-medium">{item.summary}</p>
          <div className="flex flex-wrap gap-1">
            <span className={cn(pill, "border-border text-muted-foreground")}>{SURFACE[item.kind]}</span>
            {scope && <span className={cn(pill, "border-border text-muted-foreground")}>{scope}</span>}
            {item.risk && <span className={cn(pill, item.risk === "dangerous" ? "border-destructive/50 text-destructive" : "border-border text-muted-foreground")}>{item.risk}</span>}
            {item.cost && <span className={cn(pill, "border-amber-500/50 text-amber-700 dark:text-amber-300")} title={item.cost}>costs credits</span>}
            {outcome && <span className={cn(pill, outcome.tone)}>{outcome.label}</span>}
          </div>
        </div>
      </div>
      <div className="space-y-1 pl-6 text-xs text-muted-foreground">
        {/* Promotion consumes a personal page, so an applied one is gone by design. */}
        {!live.exists ? (item.status === "applied" ? null : <p>The change this names is gone.</p>) : <LiveDetail item={item} />}
        {item.cost && <p>{item.cost}</p>}
        {item.detail && <p className={cn(item.status === "failed" && "text-destructive")}>{item.detail}</p>}
      </div>
    </li>
  );
}

function LiveDetail({ item }: { item: Item }) {
  if (item.kind === "page_layer" && item.live.exists) {
    return <p>{item.live.ownerName}&apos;s version of {item.live.target}, revision {item.live.revision}</p>;
  }
  if (item.kind === "automation_version" && item.live.exists) {
    const { sentence, replay, costNotes, stale, status } = item.live;
    return (
      <>
        <p className="text-foreground">{sentence}</p>
        {status !== "proposed" && <p>This proposal was already {status}.</p>}
        {stale && <p className="text-destructive">The rule changed since this was proposed; approving it will fail.</p>}
        {replay && <p>Over the last two weeks it would have run {replay.wouldRun} {replay.wouldRun === 1 ? "time" : "times"}{replay.partial ? " (partial replay)" : ""}.</p>}
        {replay?.notes.slice(0, 2).map((n) => <p key={n}>{n}</p>)}
        {costNotes.map((n) => <p key={n} className="text-amber-700 dark:text-amber-300">{n}</p>)}
      </>
    );
  }
  if (item.kind === "mcp_approval" && item.live.exists) {
    const { status, tool, action, ownerName, agentName, mayDecide, method, args } = item.live;
    return (
      <>
        <p>{tool}{action ? ` ${action}` : ""} · {status}{method ? ` · ${method.label} (${method.risk})` : ""}</p>
        {agentName && <p>Requested by {agentName}</p>}
        {!mayDecide && <p>Only {ownerName} can approve this held call.</p>}
        <details>
          <summary className="cursor-pointer">Arguments</summary>
          <pre className="mt-1 max-h-48 overflow-auto bg-muted p-2 font-mono text-[11px] whitespace-pre-wrap break-all">{args}</pre>
        </details>
      </>
    );
  }
  return null;
}
