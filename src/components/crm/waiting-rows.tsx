"use client";

import { useCallback, useState } from "react";
import { RefreshCw } from "lucide-react";
import type { ProjectedThrough } from "../../../convex/lib/objects/listSpec";
import { useProjectedRead } from "@/components/records/use-projected-read";
import type { ViewerClient } from "@/lib/viewer-session";

export type WaitingRows<R> = { rows: readonly R[]; failed: boolean; reload: () => Promise<void> };

/**
 * The buyers one of Home's reasons lists. `live` is the ids that wait, from a live query that names nobody; `read`
 * says who they are to this viewer. Nothing is read while none waits, and a new one arrives by itself.
 */
export function useWaitingRows<R>(live: readonly string[], read: (client: ViewerClient) => Promise<{ rows: readonly R[]; projectedThrough: ProjectedThrough | null }>, idsOf: (row: R) => readonly string[]): WaitingRows<R> {
  const ids = live.join();
  const { value, failed, load } = useProjectedRead(useCallback(async (client: ViewerClient) => (ids ? read(client) : { rows: [], projectedThrough: null }), [ids, read]));
  const reload = useCallback(() => load(), [load]);
  return { rows: (value?.rows ?? []).filter((r) => idsOf(r).some((id) => live.includes(id))), failed: failed && live.length > 0, reload };
}

/** A row whose new meeting is being put in a calendar, kept where it was: a list moves a buyer with a meeting down, or takes them off. */
export function useHeld<R extends { id: string }>() {
  const [held, setHeld] = useState<{ row: R; at: number } | null>(null);
  return {
    keep(rows: readonly R[]): R[] {
      const kept = [...rows];
      if (held) {
        const at = kept.findIndex((row) => row.id === held.row.id);
        kept.splice(held.at, 0, at < 0 ? held.row : kept.splice(at, 1)[0]);
      }
      return kept;
    },
    hold: (row: R, at: number) => (open: boolean) => setHeld(open ? { row, at } : null),
  };
}

export function WaitingFailed({ waiting, what }: { waiting: WaitingRows<unknown>; what: string }) {
  return waiting.failed ? (
    <div className="mb-2 flex flex-wrap items-center gap-2 border border-border p-4 text-sm" role="alert">
      Couldn’t load {what}.
      <button type="button" className="view-action" onClick={() => void waiting.reload()}><RefreshCw className="size-3" /> Retry</button>
    </div>
  ) : null;
}
