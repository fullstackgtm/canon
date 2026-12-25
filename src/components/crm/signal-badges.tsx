import { GROWTH_KINDS, GROWTH_LABEL, type GrowthKind } from "../../../convex/lib/signals/growth";
import { cn } from "@/lib/utils";

const TONE: Record<string, string> = { burning: "text-orange-600", warm: "text-amber-600", cool: "text-muted-foreground" };
const LABEL: Record<string, string> = { burning: "Burning", warm: "Warm", cool: "Cool" };

/** The account's heat from its recent signals (convex/lib/signals/heat.ts), or a dash when it has none. */
export function HeatBadge({ heat }: { heat?: { score: number; label: string; count: number } }) {
  if (!heat || heat.label === "none") return <span className="text-muted-foreground">—</span>;
  return (
    <span className={cn("inline-flex items-center gap-1.5 text-xs", TONE[heat.label])} title={`${heat.count} recent signal${heat.count === 1 ? "" : "s"}, heat ${heat.score} out of 100`}>
      <span className="w-7 text-right tabular-nums">{heat.score}</span>
      {LABEL[heat.label]}
    </span>
  );
}

/** How many kinds of growth the account shows (convex/lib/signals/growth.ts), named on hover, or a dash for none. */
export function GrowthBadge({ growth }: { growth?: readonly string[] }) {
  if (!growth?.length) return <span className="text-muted-foreground">—</span>;
  const names = growth.map((g) => GROWTH_LABEL[g as GrowthKind] ?? g).join(", ");
  return (
    <span className="inline-flex items-center gap-1.5 text-xs" title={names}>
      <span className="tabular-nums">{growth.length}/{GROWTH_KINDS.length}</span>
      <span className="max-w-[10rem] truncate text-muted-foreground">{names}</span>
    </span>
  );
}
