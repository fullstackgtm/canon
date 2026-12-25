"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { ProjectedThrough } from "../../../convex/lib/objects/listSpec";
import { projectedPast } from "../../../convex/lib/objects/views";
import { useViewerSession } from "@/components/shell/viewer-session";
import type { ViewerClient } from "@/lib/viewer-session";
import type { Save } from "./use-object-list";
import { waitForList } from "./list-operations";
import { useRecordsSaved } from "./record-context";

/** How long to wait for a save made on the page to reach the list, and how often to look. */
const CATCH_UP_MS = 10_000;
const CATCH_UP_POLL_MS = 1_000;

/** Read a list again until it reflects these saves, or waiting is no longer worth it. */
async function readPast<T extends { projectedThrough: ProjectedThrough | null }>(client: ViewerClient, saves: readonly Save[], read: (client: ViewerClient) => Promise<T | null>, current: () => boolean): Promise<{ next: T | null; behind: boolean }> {
  const started = Date.now();
  for (;;) {
    const next = await read(client);
    const behind = Boolean(next?.projectedThrough && saves.length && !projectedPast(next.projectedThrough, saves));
    if (!behind || !current() || Date.now() - started > CATCH_UP_MS) return { next, behind };
    await waitForList(client, CATCH_UP_POLL_MS);
  }
}

/**
 * One of Home's lists: read on arrival and again after each save on the page, until it shows that save. `read` keeps
 * its identity until something it asks for changes. The value is undefined until the first answer, and null when the
 * viewer may not see the list. Nothing is asked while `read` is null. An answer whose "projectedThrough" is null has nothing to wait for.
 * `behind`: waiting was no longer worth it, and the value may miss a save. The next read waits for that save again.
 */
export function useProjectedRead<T extends { projectedThrough: ProjectedThrough | null }>(read: ((client: ViewerClient) => Promise<T | null>) | null) {
  const session = useViewerSession();
  const [value, setValue] = useState<T | null>();
  const [failed, setFailed] = useState(false);
  const [behind, setBehind] = useState(false);
  // The last read asked for is the one shown.
  const latest = useRef(0);
  /** Saves no answer shown yet is known to include. */
  const waiting = useRef<Save[]>([]);
  const load = useCallback(async (saved: readonly Save[] = []) => {
    if (!read) return;
    const id = ++latest.current;
    const saves = waiting.current = [...waiting.current, ...saved];
    await session.run((client) => readPast(client, saves, read, () => id === latest.current),
      ({ next, behind }) => { if (id === latest.current) { if (!behind) waiting.current = []; setValue(next); setBehind(behind); setFailed(false); } }, () => { if (id === latest.current) setFailed(true); });
  }, [session, read]);
  useEffect(() => { void load(); }, [load]);
  useRecordsSaved((saves) => { if (!saves.provisional) void load(saves); });
  return { value, failed, behind, load };
}

/** How long to leave a list that is slow to show a save before asking again. */
const READ_AGAIN_MS = 15_000;

/** Ask again for as long as the value may miss a save. */
export function useReadAgain({ value, behind, load }: Pick<ReturnType<typeof useProjectedRead>, "behind" | "load"> & { value: unknown }) {
  useEffect(() => {
    if (!behind) return;
    const again = setTimeout(() => void load(), READ_AGAIN_MS);
    return () => clearTimeout(again);
  }, [behind, value, load]);
}
