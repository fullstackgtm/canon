"use client";

import { useId, useLayoutEffect } from "react";
import { toast } from "sonner";
import { Toaster } from "@/components/ui/sonner";
import { bindViewerToasts } from "@/lib/viewer-toast";
import { useViewerSession } from "./viewer-session";
import { useViewerSnapshot } from "./viewer-snapshot";

export function ViewerToaster() {
  const session = useViewerSession();
  const { signal } = useViewerSnapshot();
  const target = useId();
  useLayoutEffect(() => bindViewerToasts(session, signal, target, toast), [session, signal, target]);
  return <Toaster id={target} richColors position="bottom-right" />;
}
