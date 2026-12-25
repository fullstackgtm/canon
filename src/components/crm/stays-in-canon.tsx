"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { api } from "../../../convex/_generated/api";
import { CRM_NAME } from "@/components/records/crm-note";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";
import { storedGet, storedSet } from "@/lib/safeStorage";
import { useOptionalQuery } from "@/lib/use-optional-query";

/**
 * Said once to each person, where they first log something with a CRM connected: the CRM doesn't get it. Saving or
 * "Got it" is the last they see of it, until another CRM is connected.
 */
export function useStaysInCanon(open: boolean) {
  const { me } = useViewerSnapshot();
  const crms = useOptionalQuery(api.crmEntries.keptFrom, open ? {} : "skip");
  const key = me && crms?.length ? `canon-stays:${me.orgId}:${me._id}:${crms.join("+")}` : null;
  const [told, setTold] = useState(true);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (key) setTold(storedGet(key) !== null);
  }, [key]);
  const done = () => {
    if (!key) return;
    storedSet(key, "1");
    setTold(true);
  };
  return { done, note: open && key && crms && !told ? <StaysInCanon crms={crms} onDone={done} /> : null };
}

function StaysInCanon({ crms, onDone }: { crms: ReadonlyArray<"hubspot" | "salesforce">; onDone: () => void }) {
  const names = crms.map((c) => CRM_NAME[c]);
  return (
    <p role="note" className="border-l-2 border-primary pl-3 text-xs text-muted-foreground" data-testid="stays-in-canon">
      What you log here is saved in Canon. {names.join(" and ")} {names.length > 1 ? "don’t" : "doesn’t"} get it, so colleagues who work there won’t see it.{" "}
      <Link className="underline hover:text-foreground" href={`/dashboard/integrations/${crms[0]}`}>What goes where</Link>{" · "}
      <button type="button" className="underline hover:text-foreground" onClick={onDone}>Got it</button>
    </p>
  );
}
