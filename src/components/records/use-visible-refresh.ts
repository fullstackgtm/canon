import { useCallback, useEffect, useState } from "react";
import { ConnectionLost } from "../../lib/connection-lost.ts";

const BACKGROUND_REFRESH_MS = 30_000;
/** How often a lost read is asked again before it is left as it is. */
const LOST_ROUNDS = 10;

/**
 * Read again every `everyMs` while the tab is visible, and on returning to a tab hidden for 30 s or more. `key` names
 * what is on screen: another key restarts the timer, and null stops it. `refresh` must be stable.
 */
export function useVisibleRefresh(key: string | null, refresh: () => unknown, everyMs = BACKGROUND_REFRESH_MS) {
  useEffect(() => {
    if (!key) return;
    let hiddenAt = document.visibilityState === "visible" ? 0 : Date.now();
    const onVisibility = () => {
      if (document.visibilityState !== "visible") {
        hiddenAt = Date.now();
      } else {
        const wasHidden = hiddenAt;
        hiddenAt = 0;
        if (wasHidden && Date.now() - wasHidden >= BACKGROUND_REFRESH_MS) void refresh();
      }
    };
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void refresh();
    }, everyMs);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [key, refresh, everyMs]);
}

/**
 * For a read whose place on the page has no Retry: one the connection cut off every time is asked again while the tab is
 * visible, up to LOST_ROUNDS times. Read again when `round` changes, and give `failed` what each read failed with.
 */
export function useLostRead() {
  const [{ round, lost }, setState] = useState({ round: 0, lost: false });
  const again = useCallback(() => setState((s) => ({ round: s.round + 1, lost: false })), []);
  const failed = useCallback((cause: unknown) => { if (cause instanceof ConnectionLost && cause.repeatable) setState((s) => ({ ...s, lost: true })); }, []);
  useVisibleRefresh(lost && round < LOST_ROUNDS ? String(round) : null, again);
  return { round, failed };
}
