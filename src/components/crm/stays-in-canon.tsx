"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { api } from "../../../convex/_generated/api";
import type { FunctionReturnType } from "convex/server";
import { CRM_NAME } from "@/components/records/crm-note";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";
import { storedGet, storedSet } from "@/lib/safeStorage";
import { useOptionalQuery } from "@/lib/use-optional-query";

const ENTRIES = [["call", "calls"], ["note", "notes"], ["meeting", "meetings"]] as const;
/** Deals are told of where one is changed (deal-in-crm.tsx). */
const isEntryKind = (kind: string) => ENTRIES.some(([entry]) => entry === kind);
export const and = new Intl.ListFormat("en", { type: "conjunction" });
export const entriesOf = (kinds: readonly string[], written: boolean) => ENTRIES.flatMap(([kind, name]) => (kinds.includes(kind) === written ? [name] : []));

/**
 * Said once to each person, where they first log something with a CRM connected: the CRM doesn't get it, or
 * which kinds it gets. Saving or "Got it" is the last they see of it, until another CRM is connected or an admin changes
 * what is written there.
 */
export function useStaysInCanon(open: boolean) {
  const { me } = useViewerSnapshot();
  const crms = useOptionalQuery(api.crmEntries.keptFrom, open ? {} : "skip");
  const key = me && crms?.length ? `canon-stays:${me.orgId}:${me._id}:${crms.map((c) => [c.crm, ...c.writes.filter(isEntryKind)].join(",")).join("+")}` : null;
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

function StaysInCanon({ crms, onDone }: { crms: FunctionReturnType<typeof api.crmEntries.keptFrom>; onDone: () => void }) {
  const names = crms.map((c) => CRM_NAME[c.crm]);
  const writer = crms.find((c) => c.writes.some(isEntryKind));
  return (
    <p role="note" className="border-l-2 border-primary pl-3 text-xs text-muted-foreground" data-testid="stays-in-canon">
      What you log here is saved in Canon. {writer
        ? `${CRM_NAME[writer.crm]} gets a copy of ${and.format(entriesOf(writer.writes, true))} a few minutes later. ${and.format([...entriesOf(writer.writes, false), "tasks"]).replace(/^./, (c) => c.toUpperCase())} stay here, so colleagues who work there won’t see them.`
        : `${names.join(" and ")} ${names.length > 1 ? "don’t" : "doesn’t"} get it, so colleagues who work there won’t see it.`}{" "}
      <Link className="underline hover:text-foreground" href={`/dashboard/integrations/${crms[0].crm}`}>What goes where</Link>{" · "}
      <button type="button" className="underline hover:text-foreground" onClick={onDone}>Got it</button>
    </p>
  );
}
