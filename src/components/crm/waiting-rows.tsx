"use client";

import { useCallback, useState } from "react";
import { RefreshCw } from "lucide-react";
import type { ProjectedThrough } from "../../../convex/lib/objects/listSpec";
import { useProjectedRead } from "@/components/records/use-projected-read";
import type { ViewerClient } from "@/lib/viewer-session";

export type WaitingRows<R> = { rows: readonly R[]; failed: boolean; /** Who waits is known, or could not be read. */ ready: boolean; reload: () => Promise<void> };

/**
 * The buyers one of Home's reasons lists. `live` is the ids that wait, from a live query that names nobody; `read`
 * says who they are to this viewer. Nothing is read while none waits, and a new one arrives by itself. `live` is
 * undefined while it loads, and null when it could not be read.
 */
export function useWaitingRows<R>(live: readonly string[] | null | undefined, read: (client: ViewerClient) => Promise<{ rows: readonly R[]; projectedThrough: ProjectedThrough | null }>, idsOf: (row: R) => readonly string[]): WaitingRows<R> {
  const ids = (live ?? []).join();
  const { value, failed, load } = useProjectedRead(useCallback(async (client: ViewerClient) => ({ ...(ids ? await read(client) : { rows: [], projectedThrough: null }), of: ids }), [ids, read]));
  const reload = useCallback(() => load(), [load]);
  return { rows: (value?.rows ?? []).filter((r) => idsOf(r).some((id) => live?.includes(id))), failed: failed && ids !== "", ready: live !== undefined && (!ids || failed || value?.of === ids), reload };
}

/** Rows someone is still busy with, writing up a call or putting a new meeting in a calendar, kept where they were: a list moves a buyer just met or called down, or takes them off. `same`: another row about the same buyer waits until theirs is let go. */
export function useHeld<R extends { id: string }>(same?: (held: R, row: R) => boolean) {
  const [held, setHeld] = useState<ReadonlyArray<{ row: R; at: number }>>([]);
  return {
    keep(rows: readonly R[]): R[] {
      const kept = rows.filter((r) => held.some(({ row }) => row.id === r.id) || !held.some(({ row }) => same?.(row, r)));
      for (const { row, at: place } of held) {
        const at = kept.findIndex((r) => r.id === row.id);
        kept.splice(place, 0, at < 0 ? row : kept.splice(at, 1)[0]);
      }
      return kept;
    },
    hold: (row: R, at: number) => (open: boolean) => setHeld((all) => [...all.filter((h) => h.row.id !== row.id), ...(open ? [{ row, at }] : [])].sort((a, b) => a.at - b.at)),
  };
}

export function WaitingFailed({ waiting, what }: { waiting: Pick<WaitingRows<unknown>, "failed" | "reload">; what: string }) {
  return waiting.failed ? (
    <div className="mb-2 flex flex-wrap items-center gap-2 border border-border p-4 text-sm" role="alert">
      Couldn’t load {what}.
      <button type="button" className="view-action" onClick={() => void waiting.reload()}><RefreshCw className="size-3" /> Retry</button>
    </div>
  ) : null;
}
