"use client";

import { api } from "../../../convex/_generated/api";
import { Switch } from "@/components/ui/switch";
import { cn, getErrorMessage } from "@/lib/utils";
import { viewerToast } from "@/lib/viewer-toast";
import { useViewerSession } from "./viewer-session";
import { useViewerSnapshot } from "./viewer-snapshot";

/** One of Canon's own emails, on or off for the reader: a part of the morning one (convex/overnightEmail.ts), or the one about enquiries. */
export function EmailSwitch({ choice, label, often = ", at most once a day", className }: { choice: { moduleId: string; on: boolean }; label: string; often?: string; className?: string }) {
  const session = useViewerSession();
  const { mine } = useViewerSnapshot();
  return (
    <label className={cn("flex items-center gap-3 text-xs text-muted-foreground", className)}>
      <Switch checked={choice.on} disabled={!!mine.preview} aria-label={label} onCheckedChange={(on) => {
        if (mine.preview) return;
        void session.run(
          (client) => client.mutation(api.outbound.setEmailChoice, { moduleId: choice.moduleId, mode: on ? "digest" : "off" }),
          () => {},
          (cause) => { void viewerToast(session).error(getErrorMessage(cause)); },
        );
      }} />
      {label}{often}
    </label>
  );
}
