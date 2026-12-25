"use client";

import type { ComponentProps, ReactNode } from "react";
import { useQuery } from "convex/react";
import { Loader2 } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import { IntegrationGate } from "@/components/integration-gate";
import { lazyPart, PartFailed } from "@/lib/lazy-part";
import { dimensionLabel, levelsFor, METRIC_LABEL, valueLabel, zoomOut } from "@/lib/tam-levels";
import type { TamExplorer } from "./tam-explorer";

const explorerPart = lazyPart(() => import("./tam-explorer"));
/** Start downloading the treemap, when the pointer or focus reaches its tab. */
export const warmMarket = explorerPart.warm;

const icon = <span className="size-3 shrink-0" />;
/** The room one of the explorer's controls takes (view-controls.tsx): its name, then what it is set to. */
const Room = ({ name, children }: { name: string; children?: ReactNode }) => (
  <span className="invisible inline-flex h-8 items-center gap-2 border px-2.5 text-xs"><span className="font-medium">{name}</span>{children}{icon}</span>
);

/** The market treemap, downloaded when its tab is first shown. */
export function MarketTab(props: ComponentProps<typeof TamExplorer>) {
  const { part: explorer, failed } = explorerPart.usePart(true);
  const icps = useQuery(api.icpsInterface.list);
  if (explorer) return <explorer.TamExplorer {...props} />;
  const { pivot, starterSegments } = props;
  const levels = levelsFor([], false);
  const active = icps?.icps.filter((i) => i.active) ?? [];
  const overlay = active.find((i) => i.isDefault) ?? active[0];
  // The explorer's rows and box as it first draws them, wrapping as its controls do, so the accounts below stay where they are.
  return (
    <div {...(failed ? {} : { role: "status", "aria-label": "Loading the market chart" })} className="mb-3">
      <div aria-hidden className="mb-3 flex flex-wrap items-start justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Room name="Group by"><span className="max-w-64 truncate">{dimensionLabel(levels[Math.max(0, levels.indexOf(pivot.group))])}</span></Room>
          <Room name="Values"><span>{pivot.values.map((m) => METRIC_LABEL[m]).join(" + ")}</span></Room>
          {pivot.filters.map(({ dim, values }) => (
            <Room key={dim} name={dimensionLabel(dim)}>
              <span className="max-w-48 truncate">{values.length === 0 ? "Any" : values.length === 1 ? valueLabel(dim, values[0], { starterSegments }) : `${values.length} selected`}</span>
              {icon}
            </Room>
          ))}
          {levels.some((d) => !pivot.filters.some((f) => f.dim === d)) && <Room name="Filter" />}
        </div>
        <div className="flex items-center gap-2">
          {overlay && <span className="invisible flex h-8 items-center gap-1.5 border px-2">{icon}<span className="flex max-w-44 items-center gap-2 px-2.5 text-sm"><span className="truncate">{overlay.name}</span><span className="size-4 shrink-0" /></span></span>}
          {icps?.canEdit && pivot.filters.length > 0 && <Room name="Save as ICP" />}
          {zoomOut(pivot, levels) !== pivot && <Room name="Zoom out" />}
          <IntegrationGate feature={["chatgpt", "openrouter"]}><div className="h-[30px] w-24" /></IntegrationGate>
        </div>
      </div>
      <div className="mb-3 h-5" />
      <div className="flex h-[clamp(216px,calc(20vw+12px),300px)] items-center justify-center border border-border bg-background text-muted-foreground">
        {failed ? <PartFailed name="The market chart" /> : <Loader2 className="size-5 animate-spin" />}
      </div>
    </div>
  );
}
