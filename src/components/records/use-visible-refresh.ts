import { useEffect } from "react";

const BACKGROUND_REFRESH_MS = 30_000;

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
