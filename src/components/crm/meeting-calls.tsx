"use client";

import { useState } from "react";
import { api } from "../../../convex/_generated/api";
import type { RecordedCall } from "../../../convex/callImports";
import { announceRecordsSaved, useRecordsSaved } from "@/components/records/record-context";
import { Marked, useFoundEntry } from "@/components/records/found-entry";
import { useViewerSession } from "@/components/shell/viewer-session";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { useScopedQuery } from "@/lib/use-scoped-query";
import { getErrorMessage } from "@/lib/utils";
import { viewerToast } from "@/lib/viewer-toast";
import { BringCall } from "./bring-call";

/** What was said in a meeting that is over: its transcript or notes, read when it is opened, or a way to add them. */
export function MeetingCalls({ id, title }: { id: string; title: string }) {
  const { entry, words } = useFoundEntry();
  const [open, setOpen] = useState(entry === id);
  const [saves, setSaves] = useState(0);
  useRecordsSaved(() => setSaves((n) => n + 1));
  const calls = useScopedQuery(api.callImports.forMeetingLive, api.callImports.forMeetingScoped, open ? { meetingId: id } : "skip", saves);
  return (
    <div className="text-sm">
      <button type="button" className="text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground" aria-expanded={open} aria-label={`${open ? "Hide what was said" : "What was said"}: ${title}`} onClick={() => setOpen(!open)}>{open ? "Hide what was said" : "What was said"}</button>
      {open && (!calls ? <p role="status" className="mt-1 text-xs text-muted-foreground">Loading…</p>
        : calls.length ? calls.map((c) => <Words key={c.id} call={c} words={entry === id ? words : ""} />)
        : <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">No transcript or notes added yet. <BringCall about={{ object: "meeting", id }} named={title} /></div>)}
    </div>
  );
}

function Words({ call, words }: { call: RecordedCall; words: string }) {
  const session = useViewerSession();
  const [busy, setBusy] = useState(false);
  const [confirm, ask] = useConfirm();
  const kind = call.kind === "notes" ? "notes" : "transcript";
  async function remove() {
    if (!(await ask({ title: `Remove the ${kind}?`, description: "The text and what it still suggests are deleted, and so is the meeting, unless that was here without it. Companies, people, deals and changes you accepted stay.", confirmLabel: "Remove", destructive: true }))) return;
    setBusy(true);
    void session.run((client) => client.mutation(api.callImports.remove, { callId: call.id }), (r) => {
      setBusy(false);
      void viewerToast(session).success(call.kind === "notes" ? "Removed the notes" : "Removed the transcript");
      announceRecordsSaved(session, r.save ? [r.save] : []);
    }, (cause) => { setBusy(false); void viewerToast(session).error(getErrorMessage(cause)); });
  }
  return (
    <div className="mt-1 grid gap-1">
      {confirm}
      {call.withheld ? <p className="text-xs text-muted-foreground">The {kind} {call.kind === "notes" ? "are" : "is"} left out: your role doesn’t show everyone this meeting is with.</p>
        : <div tabIndex={0} role="region" aria-label={`The ${kind} of ${call.title}`} className="max-h-96 overflow-y-auto whitespace-pre-wrap break-words border border-border bg-muted/30 p-3 text-sm">{words ? <Marked text={call.text} q={words} /> : call.text}</div>}
      {call.canRemove && <button type="button" disabled={busy} className="justify-self-start text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground disabled:opacity-50" onClick={() => void remove()}>Remove the {kind}</button>}
    </div>
  );
}
