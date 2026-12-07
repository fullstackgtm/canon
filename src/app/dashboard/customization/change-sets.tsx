"use client";

/**
 * Change sets on Customization → Your workspace (convex/workspaceProposals.ts): the ones waiting for review, and the
 * viewer's own. A row opens its drawer, where its creator sends or discards it and a decider approves or rejects it.
 */
import { useState, type ReactNode } from "react";
import { useQuery } from "convex/react";
import { api } from "../../../../convex/_generated/api";
import type { Id } from "../../../../convex/_generated/dataModel";
import { ChangeSetDrawer, changeSetStatus } from "@/components/proposals/change-set-drawer";
import { cn } from "@/lib/utils";

const SURFACES: Record<string, string> = { page_layer: "pages", automation_version: "automations", mcp_approval: "actions" };

export function ChangeSets({ list, Layer }: {
  list: string;
  Layer: (props: { tone: string; title: string; who: string; count?: number; note?: string; children?: ReactNode }) => ReactNode;
}) {
  const rows = useQuery(api.workspaceProposals.list);
  const [open, setOpen] = useState<Id<"workspaceProposals"> | null>(null);
  // Waiting for review, and the viewer's own drafts; a decided change set drops off this list.
  const shown = (rows ?? []).filter((r) => r.status === "submitted" || (r.isOwn && r.status === "draft"));
  // The drawer stays mounted after its change set leaves the list, so an approval's per-item outcomes stay on screen.
  if (!shown.length) return <ChangeSetDrawer id={open} onClose={() => setOpen(null)} />;
  const waiting = shown.filter((r) => r.status === "submitted").length;
  return (
    <>
      <Layer tone="border-l-amber-500" title="Change sets" who="Waiting for an admin or manager" count={shown.length}
        note={waiting ? `${waiting} waiting for review. Open one to see each change before it applies.` : undefined}>
        <ul className={list}>
          {shown.map((r) => {
            const status = changeSetStatus(r.status);
            return (
              <li key={r._id}>
                <button type="button" onClick={() => setOpen(r._id)}
                  className="grid w-full gap-x-3 gap-y-1 px-4 py-3 text-left hover:bg-muted sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center">
                  <span className="min-w-0">
                    <span className="block break-words text-sm font-medium">{r.title}</span>
                    <span className="block text-xs text-muted-foreground">
                      {r.isOwn ? "You" : r.creatorName} · {r.selectedCount} of {r.itemCount} {r.itemCount === 1 ? "change" : "changes"} · {r.kinds.map((k) => SURFACES[k] ?? k).join(", ")}
                    </span>
                  </span>
                  <span className={cn("inline-flex w-fit items-center border px-1.5 py-0.5 text-[11px] font-medium", status.tone)}>{status.label}</span>
                </button>
              </li>
            );
          })}
        </ul>
      </Layer>
      <ChangeSetDrawer id={open} onClose={() => setOpen(null)} />
    </>
  );
}
