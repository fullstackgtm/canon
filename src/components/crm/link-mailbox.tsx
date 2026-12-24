"use client";

import { Loader2, Mail } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import { useViewerTask } from "@/components/shell/use-viewer-task";

export type MailboxProvider = "google" | "microsoft";

/** Open the hosted Google or Microsoft sign-in. With `contactId`, it returns to that person's page, else to Integrations. */
export function useLinkMailbox(contactId?: string) {
  const { busy, run } = useViewerTask();
  const link = (provider: MailboxProvider) => void run(
    (client) => client.action(api.emailActions.startConnect, { provider, ...(contactId ? { contactId } : {}) }),
    ({ url }) => { if (url) window.location.assign(url); },
  );
  return { busy, link };
}

export function LinkMailboxButtons({ contactId, disabled }: { contactId?: string; disabled?: boolean }) {
  const { busy, link } = useLinkMailbox(contactId);
  return (
    <div className="flex flex-wrap gap-2">
      {(["google", "microsoft"] as const).map((provider) => (
        <button key={provider} type="button" disabled={busy || disabled} onClick={() => link(provider)} data-testid={`link-${provider}`}
          className="inline-flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50">
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Mail className="h-4 w-4" />} {provider === "google" ? "Link Gmail" : "Link Outlook"}
        </button>
      ))}
    </div>
  );
}
