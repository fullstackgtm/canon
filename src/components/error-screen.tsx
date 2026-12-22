"use client";

import { useEffect } from "react";
import { ConvexError } from "convex/values";
import { RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { LOCAL_AUTH, CONVEX_AUTH } from "@/lib/authMode";
import { reportError } from "@/lib/report-error";
import { SUPPORT_EMAIL } from "@/lib/support";

export type ErrorScreenProps = { error: Error & { digest?: string }; reset: () => void };

/** What someone sees when a page fails. A ConvexError carries words written for them; anything else is for the logs. */
export function ErrorScreen({ error, reset }: ErrorScreenProps) {
  useEffect(() => reportError(error), [error]);
  const said = error instanceof ConvexError && typeof error.data === "string" ? error.data : null;
  // Convex puts its request ID in the message, which finds the failure in its logs.
  const ref = error.digest ?? /Request ID: ([a-f0-9]+)/.exec(error.message)?.[1];
  const hosted = !LOCAL_AUTH && !CONVEX_AUTH;
  return (
    <div role="alert" className="flex flex-col items-center justify-center gap-4 px-4 py-20 text-center">
      <h2 className="text-lg font-semibold">This page didn&apos;t load</h2>
      <p className="max-w-md text-sm text-muted-foreground">{said ?? "Something went wrong on our side. Trying again usually fixes it."}</p>
      <Button variant="outline" onClick={reset}>
        <RefreshCw className="size-4" />
        Try again
      </Button>
      {hosted && (
        <p className="text-xs text-muted-foreground">
          Still stuck? Email <a className="underline" href={`mailto:${SUPPORT_EMAIL}?subject=${encodeURIComponent(`Page error${ref ? ` ${ref}` : ""}`)}`}>{SUPPORT_EMAIL}</a>.
        </p>
      )}
      {ref && <p className="font-mono text-[11px] text-muted-foreground/70">ref {ref}</p>}
    </div>
  );
}
