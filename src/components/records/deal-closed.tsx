"use client";

import { useState } from "react";
import dynamic from "next/dynamic";
import type { FunctionReturnType } from "convex/server";
import { useViewerSession } from "@/components/shell/viewer-session";
import { api } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import { TASKS_CHANGED, type TaskSave } from "@/components/tasks/due-count";
import { getErrorMessage } from "@/lib/utils";
import type { ViewerSession } from "@/lib/viewer-session";
import { viewerToast } from "@/lib/viewer-toast";
import type { Save } from "./board-move";
import type { ClosedDeal } from "./deal-closed-dialog";
import { announceRecordsSaved, dispatchSaveEvent, useDealStageSaved } from "./record-context";

const DealClosedDialog = dynamic(() => import("./deal-closed-dialog").then((m) => m.DealClosedDialog), { ssr: false });

/** Tell the page what the step, or its undo, saved. `planned`: it left a task for a day to come. */
export function announceClosing(session: ViewerSession, saves: Save[], planned = false) {
  const last = saves.at(-1);
  if (!last) return;
  announceRecordsSaved(session, saves, ["deal", "task", "meeting"]);
  dispatchSaveEvent(session, new CustomEvent(TASKS_CHANGED, { detail: { ...last, planned } satisfies TaskSave }));
}

type Undone = FunctionReturnType<typeof api.dealClosing.undo>;
export const changedSince = (name: string) => `${name} has changed since. Open it to see how it stands.`;

/** Put a closed deal back as it was before, with everything the step after it did: every Undo of a close is this one. `run`: the caller's, when it keeps its buttons busy. `onUndone` gets the deal's version. */
export function undoClosing(session: ViewerSession, deal: { streamId: string; name: string; closing: number | null }, { run = session.run, onUndone }: { run?: (...args: Parameters<typeof session.run<Undone>>) => unknown; onUndone?: (version: number) => void } = {}) {
  void run((client) => client.mutation(api.dealClosing.undo, { streamId: deal.streamId as Id<"canonEntities">, closing: deal.closing }), (out) => {
    if (!out) return void viewerToast(session).error(changedSince(deal.name));
    announceClosing(session, out.saves);
    onUndone?.(out.version);
    if (!out.left.length) return void viewerToast(session).success(`${deal.name} is back as it was`);
    const stay = out.left.map((l) => `${l.name ? `“${l.name}”` : `a ${l.object} you can’t see`} (${l.why === "role" ? "your role can’t change it" : "changed since"})`);
    void viewerToast(session).error(`${deal.name} is back as it was, but this stays as it is: ${stay.join(", ")}`, { duration: 12_000 });
  }, (cause) => { void viewerToast(session).error(getErrorMessage(cause)); });
}

/**
 * The one short step after a person marks a deal won or lost, wherever they did it: every place that changes a stage
 * announces its save (announceDealStage). It opens only for the save that closed the deal, so an ordinary stage change,
 * a CRM's sync and a colleague's edit ask nothing.
 */
export function DealClosed() {
  const session = useViewerSession();
  const [asking, setAsking] = useState<{ streamId: string; deal: ClosedDeal } | null>(null);
  useDealStageSaved(({ streamId, version }) => {
    void session.run((client) => client.query(api.dealClosing.asked, { streamId }), (deal) => {
      if (deal && deal.closing === version) setAsking({ streamId, deal });
      // The deal is saved either way; not being asked about it is no reason to say something went wrong.
    }, () => undefined);
  });
  return asking && <DealClosedDialog key={`${asking.streamId}:${asking.deal.closing}`} streamId={asking.streamId as Id<"canonEntities">} deal={asking.deal} onClose={() => setAsking(null)} />;
}
