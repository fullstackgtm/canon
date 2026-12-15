"use client";

import { createContext, createElement, useContext, useLayoutEffect, useState, type ReactNode } from "react";
import { createViewerSession, type ViewerSession, type ViewerTransport } from "../../lib/viewer-session.ts";

const ViewerContext = createContext<ViewerSession | null>(null);

export function useViewerSession(): ViewerSession {
  const session = useContext(ViewerContext);
  if (!session) throw new Error("useViewerSession requires a ViewerSessionProvider");
  return session;
}

type Binding = { client: ViewerTransport; signal: AbortSignal };
type ViewerProps = Binding & { children: ReactNode };

/** Abort the signal at the observed identity change, even if React batches the switch and return into one render. */
export function ViewerSessionProvider({ viewerKey, ...props }: ViewerProps & { viewerKey: string }) {
  if (!viewerKey) throw new Error("ViewerSessionProvider requires a viewer key");
  return createElement(ViewerLifetime, { ...props, key: viewerKey });
}

function ViewerLifetime({ client, signal, children }: ViewerProps) {
  const [binding, setBinding] = useState<(Binding & { session: ViewerSession }) | null>(null);
  useLayoutEffect(() => {
    if (signal.aborted) return;
    const { session, revoke } = createViewerSession(client, signal);
    const clear = () => setBinding(current => current?.session === session ? null : current);
    signal.addEventListener("abort", clear, { once: true });
    // Strict Mode replays setup and cleanup before this turn ends. Only publish the surviving session.
    queueMicrotask(() => {
      if (session.isActive()) setBinding({ client, signal, session });
    });
    return () => {
      signal.removeEventListener("abort", clear);
      revoke();
    };
  }, [client, signal]);

  if (binding?.client !== client || binding.signal !== signal || !binding.session.isActive()) return null;
  return createElement(ViewerContext.Provider, { value: binding.session }, children);
}
