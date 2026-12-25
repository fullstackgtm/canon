"use client";

import { useEffect, useState } from "react";
import { Loader2, Mail } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import { useViewerSession } from "@/components/shell/viewer-session";
import { useViewerTask } from "@/components/shell/use-viewer-task";
import { viewerToast } from "@/lib/viewer-toast";

export type MailboxProvider = "google" | "microsoft";

/** Open the hosted Google or Microsoft sign-in. With `contactId` or `dealId`, it returns to that person's or deal's page, else to the Gmail and Outlook page. */
export function useLinkMailbox(contactId?: string, dealId?: string) {
  const { busy, run } = useViewerTask();
  const link = (provider: MailboxProvider) => void run(
    (client) => client.action(api.emailActions.startConnect, { provider, ...(contactId ? { contactId } : {}), ...(dealId ? { dealId } : {}) }),
    ({ url }) => { if (url) window.location.assign(url); },
  );
  return { busy, link };
}

/** The hosted sign-in returns to the page it started from with `?gmail=connected` or `failed` (emailActions.startConnect). */
const returnedFromLink = () => new URLSearchParams(window.location.search).get("gmail");

/** Whether a sign-in just came back to this page, whoever reads its answer. */
export const cameBackFromLink = () => typeof window !== "undefined" && returnedFromLink() !== null;

/** How the sign-in the person just came back from ended, or null. Use it only in what is drawn after hydration. */
export function useMailboxReturn(): string | null {
  const session = useViewerSession();
  const [returned] = useState(returnedFromLink);
  useEffect(() => {
    if (!returnedFromLink()) return;
    const url = new URL(window.location.href);
    url.searchParams.delete("gmail");
    window.history.replaceState(null, "", url);
    if (returned === "failed") void viewerToast(session).error("The mailbox wasn't linked. Try again.");
  }, [returned, session]);
  return returned;
}

export function LinkMailboxButtons({ contactId, dealId, disabled }: { contactId?: string; dealId?: string; disabled?: boolean }) {
  const { busy, link } = useLinkMailbox(contactId, dealId);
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
