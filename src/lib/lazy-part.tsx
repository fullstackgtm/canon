"use client";

import { useEffect, useEffectEvent, useLayoutEffect, useSyncExternalStore } from "react";
import { reportError } from "@/lib/report-error";

type Loaded<T> = { part: T; failed: false } | { part: null; failed: boolean };

/**
 * A part of the dashboard shell that downloads the first time someone wants it. Unlike `next/dynamic` it never suspends
 * or throws: the shell draws the frame around it at once, and a file that is gone after a deploy shows `PartFailed` in
 * that frame instead of taking the page down.
 */
export function lazyPart<T>(load: () => Promise<T>) {
  let state: Loaded<T> = { part: null, failed: false };
  let loading = false;
  const listeners = new Set<() => void>();
  const settle = (next: Loaded<T>) => {
    state = next;
    loading = false;
    listeners.forEach((listener) => listener());
  };
  function start() {
    if (loading || state.part) return;
    // Opened again after a failure: try once more, without the old message.
    if (state.failed) settle({ part: null, failed: false });
    loading = true;
    load().then((part) => settle({ part, failed: false }), (error) => {
      reportError(error);
      settle({ part: null, failed: true });
    });
  }
  /** Start the download, on hover or focus, before the part is opened. After a failure only opening it tries again. */
  const warm = () => { if (!state.failed) start(); };
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  };
  const get = () => state;
  function usePart(wanted: boolean): Loaded<T> {
    useLayoutEffect(() => { if (wanted) start(); }, [wanted]);
    return useSyncExternalStore(subscribe, get, get);
  }
  return { warm, usePart };
}

/** Escape while a part that isn't drawn until it has loaded is on its way: it doesn't open. */
export function useEscape(loading: boolean, cancel: () => void) {
  const onEscape = useEffectEvent(cancel);
  useEffect(() => {
    if (!loading) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onEscape(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [loading]);
}

/** What a part's frame shows when its file didn't download. */
export function PartFailed({ name }: { name: string }) {
  return (
    <div role="alert" className="space-y-2 p-4 text-sm">
      <p>{name} didn&apos;t load. Canon may have been updated since you opened this page.</p>
      <button type="button" onClick={() => window.location.reload()} className="border border-current px-2 py-1 text-xs">Reload page</button>
    </div>
  );
}
