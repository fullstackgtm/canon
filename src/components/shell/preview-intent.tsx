"use client";

import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, type ReactNode, type RefObject } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { api } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import { safeInternalPath } from "@/lib/safeUrl";
import { getErrorMessage } from "@/lib/utils";
import { viewerToast } from "@/lib/viewer-toast";
import { useViewerSession } from "./viewer-session";
import { useViewerSnapshot } from "./viewer-snapshot";

type Request = { asUserId: Id<"users">; to: string | null };
type Intent = Request & { generation: number; source: string };
const IntentContext = createContext<RefObject<Intent | null> | null>(null);

export function PreviewIntentProvider({ children }: { children: ReactNode }) {
  const pendingRef = useRef<Intent | null>(null);
  return <IntentContext.Provider value={pendingRef}>{children}</IntentContext.Provider>;
}

function usePreviewIntent() {
  const pendingRef = useContext(IntentContext);
  const session = useViewerSession();
  const { generation, mine } = useViewerSnapshot();
  const source = usePathname() + "?" + useSearchParams().toString();
  const router = useRouter();
  if (!pendingRef) throw new Error("Preview requires a caller boundary");

  function arrive(intent: Intent) {
    if (!session.isActive() || pendingRef?.current !== intent) return;
    pendingRef.current = null;
    const preview = mine.preview;
    if (source !== intent.source || !preview || preview.asUserId !== intent.asUserId) return;
    void viewerToast(session).success("Viewing as " + preview.asName + ". Changes are off until you exit.");
    if (intent.to) router.push(intent.to);
  }
  return { pendingRef, session, generation, source, arrive, preview: mine.preview };
}

/** Only the next observed viewer can consume the destination. Never navigate from the old promise. */
export function PreviewArrival() {
  const { pendingRef, generation, source, arrive } = usePreviewIntent();
  // The preceding viewer toaster subscribes in a passive effect. Sonner does not replay earlier notices.
  useEffect(() => {
    const intent = pendingRef.current;
    if (!intent) return;
    if (source !== intent.source || generation > intent.generation + 1) pendingRef.current = null;
    else if (generation === intent.generation + 1) arrive(intent);
  }, [pendingRef, generation, source, arrive]);
  return null;
}

export function useStartPreview() {
  const { pendingRef, session, generation, source, arrive, preview } = usePreviewIntent();
  const owner = useRef<Intent | null>(null);
  const visit = useMemo(() => ({ source }), [source]);
  const current = useRef<{ visit: typeof visit; arrive: typeof arrive; preview: typeof preview } | null>(null);
  useLayoutEffect(() => { current.current = { visit, arrive, preview }; });
  useLayoutEffect(() => () => {
    current.current = null;
    if (session.isActive() && pendingRef.current === owner.current) pendingRef.current = null;
  }, [session, visit, pendingRef]);

  return ({ asUserId, to }: Request) => {
    if (!session.isActive() || current.current?.visit !== visit) return;
    const intent = { generation, source, asUserId, to: safeInternalPath(to) };
    pendingRef.current = owner.current = intent;
    return session.run(
      (client) => client.mutation(api.permissions.startPreview, { asUserId }),
      () => {
        const live = current.current;
        if (live?.visit === visit && live.preview?.asUserId === asUserId) live.arrive(intent);
      },
      (cause) => {
        if (pendingRef.current !== intent) return;
        pendingRef.current = null;
        void viewerToast(session).error(getErrorMessage(cause));
      },
    );
  };
}
