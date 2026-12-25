"use client";

import { useState } from "react";
import dynamic from "next/dynamic";
import { useViewerSession } from "@/components/shell/viewer-session";
import { api } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import { useDealStageSaved } from "./record-context";
import type { ClosedDeal } from "./deal-closed-dialog";

const DealClosedDialog = dynamic(() => import("./deal-closed-dialog").then((m) => m.DealClosedDialog), { ssr: false });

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
