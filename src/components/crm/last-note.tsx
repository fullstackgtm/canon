"use client";

import { useCallback } from "react";
import { api } from "../../../convex/_generated/api";
import type { DraftSource } from "../../../convex/lib/email/history";
import { useProjectedRead } from "@/components/records/use-projected-read";
import type { ViewerClient } from "@/lib/viewer-session";
import { sentOn } from "./unanswered";

/** One entry of the timeline: what it was, its day and its words. */
export function SourceLine({ source: { label, at, words } }: { source: DraftSource }) {
  return <><span className="font-medium text-foreground">{label}</span>, {sentOn(at)}{words ? <>: <span className="break-words">“{words}”</span></> : ", with no text kept"}</>;
}

/** The latest call, meeting or note about the person, or the deal, or the one they came from to write about, in view beside the message to write from. */
export function LastNote({ contactId, dealId, about }: { contactId: string; dealId?: string; about?: string }) {
  const read = useCallback((client: ViewerClient) => client.action(api.emailHistory.lastNote, { contactId, ...(dealId && { dealId }), ...(about && { about }) }), [contactId, dealId, about]);
  const note = useProjectedRead(read).value?.note;
  if (!note) return null;
  return (
    <div className="border border-border bg-muted/30 p-3 text-sm" data-testid="compose-last-note">
      <p>{note.label}, {sentOn(note.at)}</p>
      <blockquote className="mt-2 max-h-48 overflow-y-auto whitespace-pre-wrap break-words border-l-2 border-border pl-3 text-xs text-muted-foreground">{note.words}</blockquote>
    </div>
  );
}
