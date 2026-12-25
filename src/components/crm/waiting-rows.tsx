"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import { projectedPast } from "../../../convex/lib/objects/views";
import type { ProjectedThrough } from "../../../convex/lib/objects/listSpec";
import { waitForList } from "@/components/records/list-operations";
import { useRecordsSaved } from "@/components/records/record-context";
import { useViewerSession } from "@/components/shell/viewer-session";
import type { ViewerClient } from "@/lib/viewer-session";
import type { Save } from "./log-activity";

/** How long to wait for a save made on the page to reach a list, and how often to look. */
const CATCH_UP_MS = 10_000;
const CATCH_UP_POLL_MS = 1_000;

/** Read a list again until it reflects these saves, or waiting is no longer worth it. */
export async function readPast<T extends { projectedThrough: ProjectedThrough } | null>(client: ViewerClient, saves: readonly Save[], read: () => Promise<T>, current: () => boolean): Promise<T> {
  const started = Date.now();
  for (;;) {
    const next = await read();
    if (!next || !saves.length || !current() || projectedPast(next.projectedThrough, saves) || Date.now() - started > CATCH_UP_MS) return next;
    await waitForList(client, CATCH_UP_POLL_MS);
  }
}

export type WaitingRows<R> = { rows: readonly R[]; failed: boolean; reload: () => Promise<void> };

/**
 * The buyers one of Home's reasons lists. `live` is the ids that wait, from a live query that names nobody; `read`
 * says who they are to this viewer. Nothing is read while none waits, and a new one arrives by itself.
 */
export function useWaitingRows<R>(live: readonly string[], read: (client: ViewerClient, saves: readonly Save[], current: () => boolean) => Promise<readonly R[]>, idsOf: (row: R) => readonly string[]): WaitingRows<R> {
  const session = useViewerSession();
  const [rows, setRows] = useState<readonly R[]>([]);
  const [failed, setFailed] = useState(false);
  const latest = useRef(0);
  /** Saves no list shown yet is known to include. */
  const saves = useRef<readonly Save[]>([]);
  const ids = live.join();
  const load = useCallback(async (saved: readonly Save[]) => {
    const id = ++latest.current;
    const wanted = saves.current = [...saves.current, ...saved];
    await session.run((client) => read(client, wanted, () => id === latest.current),
      (next) => { if (id === latest.current) { saves.current = []; setRows(next); setFailed(false); } },
      () => { if (id === latest.current) setFailed(true); });
  }, [session, read]);
  useEffect(() => { if (ids) void load([]); }, [load, ids]);
  useRecordsSaved((saved) => { if (ids && !saved.provisional) void load(saved); });
  const reload = useCallback(() => load([]), [load]);
  return { rows: rows.filter((r) => idsOf(r).some((id) => live.includes(id))), failed: failed && live.length > 0, reload };
}

export function WaitingFailed({ waiting, what }: { waiting: WaitingRows<unknown>; what: string }) {
  return waiting.failed ? (
    <div className="mb-2 flex flex-wrap items-center gap-2 border border-border p-4 text-sm" role="alert">
      Couldn’t load {what}.
      <button type="button" className="view-action" onClick={() => void waiting.reload()}><RefreshCw className="size-3" /> Retry</button>
    </div>
  ) : null;
}
