"use client";

import { useEffect, useEffectEvent, useLayoutEffect, useState, useSyncExternalStore, type RefObject } from "react";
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
  /**
   * The part, once wanted. Wanting it tries again after an earlier failure; if this try fails too, that stays this
   * caller's answer until it wants the part anew. So a retry somewhere else on the page never takes away what stands in
   * for the part here, and what a person typed in it.
   */
  function usePart(wanted: boolean): Loaded<T> {
    const [failed, setFailed] = useState(false);
    if (failed && !wanted) setFailed(false);
    useLayoutEffect(() => {
      if (!wanted) return;
      start();
      return subscribe(() => { if (state.failed) setFailed(true); });
    }, [wanted]);
    const now = useSyncExternalStore(subscribe, get, get);
    if (!wanted) return now;
    return failed || !now.part ? { part: null, failed } : now;
  }
  return { warm, usePart };
}

/** Escape while a part that isn't drawn until it has loaded is on its way: it doesn't open, and a dialog around its button stays. */
export function useEscape(loading: boolean, cancel: () => void) {
  const onEscape = useEffectEvent(cancel);
  useEffect(() => {
    if (!loading) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); onEscape(); } };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [loading]);
}

/** The same for a button whose part opens whole: it also doesn't open once the person has moved on, by a click or the keyboard. */
export function useMovedOn(loading: boolean, button: RefObject<HTMLElement | null>, cancel: () => void) {
  useEscape(loading, cancel);
  const onMove = useEffectEvent((e: Event) => {
    const [at, from] = [e.target, button.current];
    // Safari focuses what holds a pressed button, not the button.
    if (from && at instanceof Node && !from.contains(at) && !at.contains(from)) cancel();
  });
  useEffect(() => {
    if (!loading) return;
    window.addEventListener("click", onMove, true);
    window.addEventListener("focusin", onMove, true);
    return () => { window.removeEventListener("click", onMove, true); window.removeEventListener("focusin", onMove, true); };
  }, [loading]);
}

/**
 * What a part's frame shows when its file didn't download. The rest of the page still works and may hold a half-typed
 * edit, so reloading asks first.
 */
export function PartFailed({ name }: { name: string }) {
  const [asked, setAsked] = useState(false);
  const button = "border border-current px-2 py-1 text-xs";
  return (
    <div role="alert" className="space-y-2 p-4 text-sm">
      <p>{name} didn&apos;t load. Canon may have been updated since you opened this page.</p>
      {asked ? <>
        <p>Reloading discards anything on this page you haven&apos;t saved.</p>
        <div className="flex gap-2">
          <button type="button" autoFocus onClick={() => setAsked(false)} className={button}>Cancel</button>
          <button type="button" onClick={() => window.location.reload()} className={button}>Discard and reload</button>
        </div>
      </> : <button type="button" onClick={() => setAsked(true)} className={button}>Reload page</button>}
    </div>
  );
}
