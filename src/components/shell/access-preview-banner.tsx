"use client";

import { useState } from "react";
import { useMutation, useQuery } from "convex/react";
import { Eye, Loader2 } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import { toast } from "@/lib/toast";
import { getErrorMessage } from "@/lib/utils";

/** While an admin previews a member (Settings, Permissions, "View as"), every page says so and offers the way out. */
export function AccessPreviewBanner() {
  const mine = useQuery(api.permissions.mine);
  const stop = useMutation(api.permissions.stopPreview);
  const [busy, setBusy] = useState(false);
  if (!mine?.preview) return null;
  const exit = async () => {
    setBusy(true);
    try { await stop({}); } catch (e) { void toast.error(getErrorMessage(e) || "Couldn't exit the preview. Try again."); } finally { setBusy(false); }
  };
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
