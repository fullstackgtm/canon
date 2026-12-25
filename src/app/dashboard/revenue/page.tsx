"use client";

import { ChartColumn } from "lucide-react";
import { DealQuarterAnswer } from "@/components/crm/deal-quarter";
import { ViewFrame } from "@/components/dashboard";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";

/** Whether the quarter will make it. Reports opens on the same answer; this page also holds it when Reports is a module. */
export default function QuarterPage() {
  const { mine } = useViewerSnapshot();
  return (
    <ViewFrame title="This quarter" description="What is won, what is still due, and what it depends on."
      actions={[{ id: "quarter-reports", label: "Bookings over time", icon: <ChartColumn className="size-3.5" />, href: "/dashboard/dashboards" }]}>
      <DealQuarterAnswer key={mine.scope} />
    </ViewFrame>
  );
}
