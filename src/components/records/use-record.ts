"use client";

import { useQuery } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { useEffect, useState } from "react";
import { useViewerSession } from "@/components/shell/viewer-session";
import { useLostRead } from "./use-visible-refresh";
import { api } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";

type Shown = FunctionReturnType<typeof api.objects.get>;

/**
 * One ledger record, live. The live read can't tell whether a role some records are hidden from may have a meeting's
 * words (convex/lib/meetingWords.ts), so it leaves them out and says `withheld`: objects.read can, and is asked at each
 * version. Until it has answered the record is loading. Between versions it stays as last read, while the same person
 * looks at it and it is with the same people: linked to someone else, it is loading again. Still `withheld` after that,
 * the words are not theirs to read.
 */
export function useRecord(id: string): Shown | undefined {
  const live = useQuery(api.objects.get, { streamId: id as Id<"canonEntities"> });
  const session = useViewerSession();
  const [read, setRead] = useState<{ session: typeof session; id: string; links: string; record: Shown }>();
  const { round, failed } = useLostRead();
  const version = live?.withheld ? live.version : null;
  // Its links are among these; the words that would change with every edit are left out of a withheld record.
  const links = live?.withheld ? JSON.stringify(Object.entries(live.values).filter(([field, value]) => typeof value === "string" && field !== "outcome" && field !== "ownerId").sort()) : "";
  useEffect(() => {
    if (version === null) return;
    let on = true;
    void session.run((client) => client.action(api.objects.read, { id }), (record) => { if (on) setRead({ session, id, links, record: record as Shown }); },
      (cause) => {
        if (!on) return;
        console.warn("Record:", cause);
        // The rest of the record still stands, without the words. A dropped connection says nothing of whether they are theirs.
        failed(cause);
        setRead({ session, id, links, record: null });
      });
    return () => { on = false; };
  }, [session, id, version, links, round, failed]);
  if (!live?.withheld) return live;
  return read?.session === session && read.id === id && read.links === links ? read.record ?? live : undefined;
}
