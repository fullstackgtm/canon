/**
 * A record page's own reads of its row, followed until the register has caught up. A by-id read (objects.list) can
 * come from Convex ahead of the register, a merge or its undo just written (`registerVersion`, the version the register
 * row itself reports, is on the row then): what only the register derives from the write, a company's fit, is not in it
 * yet. Every read the page shows goes through `applyRead`, the first one when the page opens included (the survivor of a
 * merge, opened next): one that trails starts a short backoff of reads (pending-edits.ts Reread) until one does not.
 * The reads belong to `key`, the record on screen: another key starts with none, and a read sent for it is dropped.
 */
import { useCallback, useMemo, useState } from "react";
import { addRereads, afterReread, nextExpiry, type Reread } from "./pending-edits.ts";
import type { ViewerClient } from "@/lib/viewer-session";
import { useDueReads } from "./use-due-reads.ts";

/** A read of the record's row: its version, and the register's own while the register trails it. */
export type SettledRow = { version: number; registerVersion?: number };

export function useSettledRead<R extends { row: SettledRow | null }>(key: string, read: (client: ViewerClient) => Promise<R>, show: (read: R) => void) {
  const [held, setHeld] = useState<{ key: string; rereads: Reread[] }>({ key, rereads: [] });
  const rereads = useMemo(() => (held.key === key ? held.rereads : []), [held, key]);
  const settle = useCallback((forKey: string, next: (r: Reread[]) => Reread[]) =>
    setHeld((h) => ({ key: forKey, rereads: next(h.key === forKey ? h.rereads : []) })), []);
  /** Show a read, and keep reading while the register trails it. */
  const applyRead = useCallback((r: R) => {
    show(r);
    const trails = r.row?.registerVersion !== undefined;
    settle(key, (current) => (trails && r.row ? addRereads(current, [{ id: key, version: r.row.version }], performance.now()) : current));
  }, [key, settle, show]);
  const caughtUp = (r: R) => (rid: string) => (rid === key && r.row ? { version: r.row.registerVersion ?? r.row.version } : undefined);
  useDueReads(nextExpiry(rereads), key, read,
    (r, now) => { show(r); settle(key, (current) => afterReread(current, caughtUp(r), now)); },
    (now) => settle(key, (current) => afterReread(current, null, now)));
  return { applyRead, settling: rereads.length > 0 };
}
