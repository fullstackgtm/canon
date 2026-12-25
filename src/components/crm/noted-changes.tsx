"use client";

import { useEffect, useState } from "react";
import { useQuery } from "convex/react";
import { api } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import type { NotedChange } from "../../../convex/callNotesActions";
import { announceRecordsSaved, RecordLink } from "@/components/records/record-context";
import { useViewerSession } from "@/components/shell/viewer-session";
import { useTaskWrite } from "@/components/tasks/use-task-write";
import { dayOf } from "@/lib/day-words";
import { getErrorMessage } from "@/lib/utils";
import { viewerToast } from "@/lib/viewer-toast";

const FIELD: Record<NotedChange["field"], string> = { nextStep: "Next step", closeDate: "Close date", title: "Job title" };
const said = (field: NotedChange["field"], value: string) => (field === "closeDate" ? dayOf(value) : value);

/** What a call's notes would change, read on the viewer's ChatGPT plan, each quoting their words. Nothing changes until they press Save on it. */
export function NotedChanges({ callId, day }: { callId: string; day: string }) {
  const session = useViewerSession();
  const connected = useQuery(api.chatgptAuth.status)?.status === "connected";
  const [changes, setChanges] = useState<readonly NotedChange[] | null>(null);
  const [failed, setFailed] = useState(false);
  // One save at a time: the next one goes over the version the last one made.
  const [saving, setSaving] = useState(false);
  const [made, setMade] = useState<{ id: string; version: number } | null>(null);
  useEffect(() => {
    if (!connected) return;
    let live = true;
    void session.run((client) => client.action(api.callNotesActions.read, { callId: callId as Id<"canonEntities">, day }),
      (r) => { if (live) setChanges(r); }, () => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [session, callId, day, connected]);
  if (!connected) return null;
  if (failed) return <p className="text-muted-foreground">ChatGPT couldn’t read your notes this time. They are saved.</p>;
  if (!changes) return <p className="text-muted-foreground" role="status">Reading your notes for changes to suggest…</p>;
  if (!changes.length) return null;
  return (
    <div className="grid gap-2" data-testid="noted-changes">
      <p className="font-medium">From your notes</p>
      {changes.map((c) => <NotedChangeRow key={`${c.id}-${c.field}`} change={c} saving={saving} setSaving={setSaving} made={made?.id === c.id ? made.version : 0}
        onSettled={(version) => { if (version) setMade({ id: c.id, version }); setChanges((held) => held && held.filter((x) => x !== c)); }} />)}
    </div>
  );
}

function NotedChangeRow({ change: c, saving, setSaving, made, onSettled }: { change: NotedChange; saving: boolean; setSaving: (saving: boolean) => void; /** The version the last save here made, which `live` can trail. */ made: number; onSettled: (version?: number) => void }) {
  const session = useViewerSession();
  const write = useTaskWrite();
  // Another change here, or the stage above, can have saved the deal since the notes were read.
  const live = useQuery(api.objects.get, c.object === "deal" ? { streamId: c.id as Id<"canonEntities"> } : "skip");
  const now = live ? live.values[c.field] : c.from;
  const from = typeof now === "string" && now ? now : null;
  function save() {
    setSaving(true);
    const id = c.object === "deal" ? { streamId: c.id as Id<"canonEntities"> } : { id: c.id };
    void write({ object: c.object, ...id, expectedVersion: Math.max(live?.version ?? c.version, made), values: { [c.field]: c.to } }, (r) => {
      setSaving(false);
      if (r.status === "invalid") return void viewerToast(session).error(r.errors.map((e) => e.message).join("; "));
      if (r.status !== "applied" && r.status !== "proposed" && r.status !== "unchanged") return void viewerToast(session).error(`${c.name} changed elsewhere. Open it to change it.`);
      if (r.status === "applied" && "shard" in r) {
        // A person nobody had worked on gets their stream from this save, which their open page follows from now on.
        const edits = c.object === "contact" ? [{ object: c.object, id: c.id, key: crypto.randomUUID(), values: { [c.field]: c.to }, version: r.version, stream: r.streamId }] : undefined;
        announceRecordsSaved(session, [{ shard: r.shard, seq: r.seq }], undefined, edits);
      }
      void viewerToast(session).success(r.status === "proposed" ? "Change proposed for review" : `${FIELD[c.field]} saved`);
      onSettled(r.status === "applied" ? r.version : undefined);
    }, (cause) => { setSaving(false); void viewerToast(session).error(getErrorMessage(cause)); });
  }
  const what = `${FIELD[c.field]} of ${c.name}`;
  return (
    <div className="grid gap-1 border-l-2 border-border pl-2">
      <p className="min-w-0 break-words">
        <RecordLink object={c.object} id={c.id} className="underline">{c.name}</RecordLink>, {FIELD[c.field].toLowerCase()}: <span className="font-medium">{said(c.field, c.to)}</span>
        {from && <span className="text-muted-foreground"> (now {said(c.field, from)})</span>}
      </p>
      <p className="min-w-0 break-words text-muted-foreground">You wrote “{c.quote}”</p>
      <div className="flex gap-2">
        <button type="button" className="view-action view-action-primary" disabled={saving} aria-label={`Save ${what}`} onClick={save}>Save</button>
        <button type="button" className="view-action" disabled={saving} aria-label={`Skip ${what}`} onClick={() => onSettled()}>Skip</button>
      </div>
    </div>
  );
}
