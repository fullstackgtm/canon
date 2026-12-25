"use client";

import { createContext, useContext, useState, type ReactNode } from "react";
import type { FunctionReturnType } from "convex/server";
import { api } from "../../../convex/_generated/api";
import { useViewerSession } from "@/components/shell/viewer-session";
import { useOptionalQuery } from "@/lib/use-optional-query";
import { getErrorMessage } from "@/lib/utils";
import { viewerToast } from "@/lib/viewer-toast";

type Status = FunctionReturnType<typeof api.crmEntries.statuses>[number];
const Statuses = createContext<ReadonlyMap<string, Status>>(new Map());

/** Reads once, for a whole timeline, where its calls, notes and meetings are with HubSpot. */
export function CrmEntryStatuses({ items, children }: { items: ReadonlyArray<{ kind: string; id?: string }>; children: ReactNode }) {
  const ids = items.flatMap((item) => (item.id && (item.kind === "call" || item.kind === "note" || item.kind === "meeting") ? [item.id] : []));
  const found = useOptionalQuery(api.crmEntries.statuses, ids.length ? { ids } : "skip");
  return <Statuses.Provider value={new Map(found?.map((s) => [s.id, s]))}>{children}</Statuses.Provider>;
}

const RECORD = { account: "company", contact: "person", deal: "deal" } as const;
const or = new Intl.ListFormat("en", { type: "disjunction" });

function words(s: Status): string {
  if (s.state === "waiting") return "Waiting for HubSpot";
  if (s.state === "out") return `Not in HubSpot: ${s.reason}`;
  if (s.state === "unsure") return "HubSpot didn’t confirm it. Look for it there: Canon can check again, but won’t send it twice";
  return [`In HubSpot${s.leftOff.length ? `, but not on the ${or.format(s.leftOff.map((o) => RECORD[o]))}, which it doesn’t have` : ""}`, s.changedSince && "It has the entry as first written"].filter(Boolean).join(". ");
}

/** Whether an entry is in HubSpot, under the entry. Nothing for one that was never meant to go there. */
export function CrmEntryStatus({ id }: { id: string }) {
  const status = useContext(Statuses).get(id);
  const session = useViewerSession();
  const [busy, setBusy] = useState(false);
  if (!status) return null;
  const again = () => {
    setBusy(true);
    void session.run((client) => client.mutation(api.crmEntries.tryAgain, { id }), () => { setBusy(false); return undefined; }, (error) => {
      setBusy(false);
      void viewerToast(session).error(getErrorMessage(error));
    });
  };
  return (
    <div className="text-xs text-muted-foreground" data-testid="crm-entry-status">
      {words(status)}.
      {status.mayRetry && <>{" "}<button type="button" className="underline hover:text-foreground" disabled={busy} onClick={again}>Try again</button></>}
    </div>
  );
}
