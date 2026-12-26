"use client";

import { useState } from "react";
import type { ListRow } from "../../../convex/lib/objects/listSpec";
import { meetingState } from "../../../convex/lib/meetings";
import { lazyPart, PartFailed } from "@/lib/lazy-part";

/** Its code downloads, and it reads, when a meeting first shows it. */
const briefPart = lazyPart(() => import("./meeting-brief").then((m) => m.MeetingBrief));

export function MeetingBriefPart({ id }: { id: string }) {
  const { part: Brief, failed } = briefPart.usePart(true);
  if (Brief) return <Brief id={id} />;
  return failed ? <PartFailed name="What Canon has for this meeting" /> : <p role="status" className="text-sm text-muted-foreground">Reading what Canon has…</p>;
}

/** On the meeting's own page, until someone has said how it went. */
export function MeetingPageBrief({ id, record }: { id: string; record: Pick<ListRow, "createdAt" | "values"> }) {
  const [openedAt] = useState(() => Date.now());
  return meetingState(record, openedAt) !== "settled" && <div className="mb-6"><MeetingBriefPart id={id} /></div>;
}
