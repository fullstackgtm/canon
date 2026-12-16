"use client";

import { useState } from "react";
import type { ViewerClient } from "@/lib/viewer-session";
import { viewerToast } from "@/lib/viewer-toast";
import { getErrorMessage } from "@/lib/utils";
import { useViewerSession } from "./viewer-session";

/** Keep a button busy for one viewer operation and deliver its result only to that viewer. */
export function useViewerTask() {
  const session = useViewerSession();
  const [busy, setBusy] = useState(false);

  function run<T>(
    work: (client: ViewerClient) => Promise<T>,
    publish?: (value: T) => undefined,
    onError?: (cause: unknown) => undefined,
  ) {
    if (busy || !session.isActive()) return;
    setBusy(true);
    return session.run(
      work,
      (value) => {
        setBusy(false);
        publish?.(value);
      },
      (cause) => {
        setBusy(false);
        if (onError) onError(cause);
        else void viewerToast(session).error(getErrorMessage(cause));
      },
    );
  }

  return { busy, run, session };
}
