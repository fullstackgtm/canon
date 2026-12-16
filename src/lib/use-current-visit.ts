"use client";

import { useCallback, useLayoutEffect, useMemo, useRef } from "react";
import type { ViewerSession } from "./viewer-session";

/** A delayed navigation belongs to one committed visit, even if the same URL is opened again. */
export function useCurrentVisit(session: ViewerSession, pathname: string, search: string) {
  const visit = useMemo(() => ({ pathname, search }), [pathname, search]);
  const current = useRef<typeof visit | null>(null);
  useLayoutEffect(() => {
    current.current = visit;
    return () => { current.current = null; };
  }, [visit]);
  return useCallback(() => session.isActive() && current.current === visit, [session, visit]);
}
