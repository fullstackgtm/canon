"use client";

import { useViewerTask } from "./use-viewer-task";
import { useViewerSnapshot } from "./viewer-snapshot";
import { viewerToast } from "@/lib/viewer-toast";
import { Eye, Loader2 } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import { getErrorMessage } from "@/lib/utils";

/** While an admin previews a member (Settings, Permissions, "View as"), every page says so and offers the way out. */
export function AccessPreviewBanner() {
  const { mine } = useViewerSnapshot();
  const { busy, run, session } = useViewerTask();
  if (!mine.preview) return null;
  const exit = () => run(
    (client) => client.mutation(api.permissions.stopPreview, {}),
    undefined,
    (cause) => { void viewerToast(session).error(getErrorMessage(cause) || "Couldn't exit the preview. Try again."); },
  );
  return (
    <div role="status" className="sticky top-0 z-30 flex items-center gap-3 border-b border-amber-500/40 bg-amber-100 px-4 py-2 text-sm text-amber-950 dark:bg-amber-950 dark:text-amber-100">
      <Eye className="h-4 w-4" />
      <span>Viewing as <strong>{mine.preview.asName}</strong>. You see what they see; changes are off.</span>
      <button type="button" disabled={busy} onClick={() => void exit()} className="ml-auto inline-flex items-center gap-1 border border-current px-2 py-0.5 text-xs font-medium disabled:opacity-60">
        {busy && <Loader2 className="h-3 w-3 animate-spin" />}Exit preview
      </button>
    </div>
  );
}
