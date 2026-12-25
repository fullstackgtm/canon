"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useQuery } from "convex/react";
import { ArrowLeft } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import { LoadingCards } from "@/components/dashboard";
import { useViewerSession } from "@/components/shell/viewer-session";
import { openedName, refuseOpened } from "./opened-record";
import { recordListOf } from "./record-target";
import type { InDialog } from "./record-parts";

/**
 * A record's page until its reads answer: headed by the name of the row the person opened it from, when there is one.
 * Nothing in it takes focus, since the page replaces it: a quick view would focus its first link and lose focus with it.
 * The page's own link (record-parts.tsx Frame) is drawn as text in the same place, so nothing moves.
 */
export function RecordOpening({ object, id, inDialog }: { object: string; id: string; inDialog?: InDialog }) {
  const session = useViewerSession();
  const [name] = useState(() => openedName(session, object, id));
  // Its page holds the same subscription, so this reads nothing more.
  const desc = useQuery(api.objects.describe, { object });
  if (!name) return <div className="p-4 sm:p-8"><LoadingCards /></div>;
  const party = object === "account" || object === "contact";
  return (
    <div className={inDialog ? "record-frame" : "record-frame record-full-frame"} aria-busy="true">
      {inDialog ? <span className="record-full-page invisible" aria-hidden="true">Open full page</span>
        : <span className="mb-4 inline-flex items-center gap-1 record-meta" aria-hidden="true"><ArrowLeft className="h-3 w-3" /> {recordListOf(object, desc?.pluralLabel ?? "").label || "\u00a0"}</span>}
      <div className="record-header">
        <div>
          <div className={party ? "text-xs font-medium text-muted-foreground" : "record-label"}>{desc?.label ?? "\u00a0"}</div>
          <h1 className={party ? "font-display text-3xl font-semibold" : "record-title"}>{name}</h1>
        </div>
      </div>
      <LoadingCards />
    </div>
  );
}

/** What a record's page shows once the server has said there is none this person may read. Its clicked name is not used again. */
export function RecordMissing({ object, id }: { object: string; id: string }) {
  const session = useViewerSession();
  useEffect(() => refuseOpened(session, object, id), [session, object, id]);
  return (
    <div className="p-4 sm:p-8">
      <p className="record-value text-muted-foreground">This record doesn&apos;t exist in this workspace.</p>
      <Link href={recordListOf(object, "").href} className="mt-4 inline-block record-value underline">Back to the list</Link>
    </div>
  );
}
