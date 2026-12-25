"use client";

import { RecordActionControl } from "@/components/ui/record-action-control";
import { CapabilityGate } from "@/components/integration-gate";

import { useState } from "react";
import { useViewerTask } from "@/components/shell/use-viewer-task";
import { api } from "../../../convex/_generated/api";
import { viewerToast } from "@/lib/viewer-toast";
import { cn } from "@/lib/utils";
import { useLookupLimitToast } from "./lookup-limit";

const btn = "border border-border px-2 py-0.5 text-xs font-medium hover:bg-muted disabled:opacity-50";

/**
 * "Find email" / "Find phone" for one contact: runs records.findEmail or
 * records.findPhone (the lookup writes what it finds onto the contact), says
 * when nothing was found, and calls `onFound` so the page rereads the row.
 */
function FindContactInfoEnabled({ kind, accountId, contactId, name, onFound, onMiss, className, label, disabled, menu }: {
  menu?: boolean;
  kind: "email" | "phone";
  /** The page's label for it, from the recipe. */
  label?: string;
  disabled?: boolean;
  accountId: string;
  contactId: string;
  name: string;
  onFound: () => unknown;
  /** Nothing was found: what the page offers instead. */
  onMiss?: () => void;
  className?: string;
}) {
  const { busy, run, session } = useViewerTask();
  const sayLimit = useLookupLimitToast();
  const [missed, setMissed] = useState(false);

  function find() {
    void run(async (client) => {
      const r = kind === "email"
        ? await client.action(api.records.findEmail, { accountId, contactId })
        : await client.action(api.records.findPhone, { accountId, contactId });
      if (r.status !== "limit_reached" && r.status !== "not_found") await client.step(async () => onFound());
      return r;
    }, (r) => {
      if (r.status === "limit_reached") sayLimit(r);
      else if (r.status === "not_found") {
        setMissed(true);
        onMiss?.();
        void viewerToast(session).error(`No ${kind === "email" ? "work email" : "phone number"} found for ${name}.`);
      }
    });
  }

  if (missed) return <span className={cn("text-xs text-muted-foreground", className)}>No {kind === "email" ? "work email" : "phone number"} found. You can still type it in yourself.</span>;
  return (
    <RecordActionControl menu={menu} onClick={() => void find()} disabled={busy || disabled} className={cn(btn, className)} data-testid={`find-${kind}`}>
      {busy ? "Finding…" : label ?? (kind === "email" ? "Find email" : "Find phone")}
    </RecordActionControl>
  );
}

export function FindContactInfo(props: React.ComponentProps<typeof FindContactInfoEnabled>) {
  return <CapabilityGate capability={props.kind === "email" ? "email.find" : "phone.find"}><FindContactInfoEnabled {...props} /></CapabilityGate>;
}

/** An address in a list of people, and whether it is one that doesn't work (their emailStatus). */
export function EmailOnFile({ email, status }: { email: string; status?: string | null }) {
  return status === "invalid" ? <><span className="text-muted-foreground line-through">{email}</span> <span className="whitespace-nowrap text-xs text-destructive">Doesn’t work</span></> : <>{email}</>;
}
