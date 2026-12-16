/**
 * The one timer a page keeps for what it holds before its reads show it (pending-edits.ts): when the earliest held item
 * is due, read again, then hand the read to the page. Its rules, each of which once broke on a page that kept its own copy:
 *
 * - `mounted` is set on every mount, not only the first: React runs an effect's cleanup and the effect again on a remount
 *   that keeps state (Strict Mode does it on mount), and a read answered after that must still land.
 * - The time handed on is never before `due`: a timer can fire a fraction of a millisecond early, and an item not yet due
 *   would keep its time and never be read again.
 * - The timer follows only `due` and `key`: a live row or a callback that changes on every render never restarts it, and a
 *   read already sent is never dropped by one.
 * - A read answers for the `key` it was sent for (the record or list on screen): one that answers after the page moved to
 *   another key, or unmounted, is dropped.
 */
import { useEffect, useLayoutEffect, useRef } from "react";
import type { ViewerClient } from "@/lib/viewer-session";
import { useViewerSession } from "../shell/viewer-session.ts";

export function useDueReads<V>(
  due: number | null,
  key: string,
  read: (client: ViewerClient) => Promise<V>,
  onRead: (value: V, now: number) => void,
  onFail: (now: number) => void,
): void {
  const session = useViewerSession();
  const mounted = useMounted();
  const latest = useRef({ read, onRead, onFail, key });
  useLayoutEffect(() => { latest.current = { read, onRead, onFail, key }; });
  useEffect(() => {
    if (due === null) return;
    const timer = setTimeout(() => {
      const now = () => Math.max(performance.now(), due);
      const current = () => mounted.current && latest.current.key === key;
      if (!current()) return;
      void session.run(latest.current.read,
        (value) => { if (current()) latest.current.onRead(value, now()); },
        () => { if (current()) latest.current.onFail(now()); },
      );
    }, Math.ceil(Math.max(0, due - performance.now())));
    return () => clearTimeout(timer);
  }, [session, due, key, mounted]);
}

/** Whether the component is mounted now: set on every mount, so a Strict Mode remount counts. For an action's answer that lands after a click. */
export function useMounted() {
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  return mounted;
}
