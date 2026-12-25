"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePaginatedQuery, useQuery } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { Undo2 } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { useViewerTask } from "@/components/shell/use-viewer-task";
import { useViewerSession } from "@/components/shell/viewer-session";
import { cn, getErrorMessage } from "@/lib/utils";
import { useObjectLabels, type ObjectNames } from "./object-labels";
import { announceRecordsSaved } from "./record-context";

export type ImportFile = NonNullable<FunctionReturnType<typeof api.importUndo.forJob>>;
type Part = ImportFile["parts"][number];
type Numbers = FunctionReturnType<typeof api.importUndo.preview>;
type JobId = Id<"backgroundJobs">;

const btn = "inline-flex items-center justify-center gap-1 whitespace-nowrap border border-border px-2 py-1 text-xs font-medium hover:bg-muted disabled:opacity-50 max-sm:min-h-11 max-sm:px-3";
const n = (x: number) => x.toLocaleString("en-US");
/** Biggest things first, as the sidebar has them. */
const ORDER = ["account", "contact", "deal"];
const at = (object: string) => (ORDER.indexOf(object) + ORDER.length + 1) % (ORDER.length + 1);

function useCounted() {
  const names = useObjectLabels();
  return (counts: Record<string, number>) => {
    const said = Object.entries(counts).filter(([, count]) => count > 0).sort(([a], [b]) => at(a) - at(b)).map(([object, count]) => {
      const of: ObjectNames | undefined = names(object);
      return `${n(count)} ${(count === 1 ? of?.label ?? "record" : of?.pluralLabel ?? "records").toLowerCase()}`;
    });
    return said.length ? new Intl.ListFormat("en-US").format(said) : null;
  };
}

/** What one part of a file did, and where its undo stands, in one line each. */
function PartLine({ part }: { part: Part }) {
  const counted = useCounted();
  const created = counted(part.created);
  const changed = counted(part.changed);
  const undo = part.undo;
  const archived = undo && counted(undo.archived);
  const restored = undo && counted(undo.restored);
  const back = undo && [archived && `archived ${archived}`, restored && `put back ${restored}`].filter(Boolean).join(", ");
  return (
    <div className="min-w-0 text-xs text-muted-foreground">
      <p>
        {[created && `Created ${created}`, changed && `${created ? "changed" : "Changed"} ${changed}`].filter(Boolean).join(", ") || (part.status === "running" ? "Importing…" : "Changed nothing")}
        {part.status === "running" && Object.keys({ ...part.created, ...part.changed }).length > 0 && " so far. Importing…"}
        {part.membersAdded > 0 && `, added ${n(part.membersAdded)} team ${part.membersAdded === 1 ? "member" : "members"}`}
        {part.status === "stopped" && ". The import stopped before the end"}
      </p>
      {undo?.state === "running" && <p className="text-foreground" role="status">Undoing… {n(undo.done)}{undo.total ? ` of ${n(undo.total)}` : ""} records</p>}
      {undo?.state === "done" && <p className="text-foreground">Undone{undo.together ? " with other parts of this file" : ""}{back ? `: ${back}${undo.together ? " in all" : ""}` : ""}{part.kept > 0 ? `. ${n(part.kept)} kept` : ""}</p>}
      {undo?.state === "stopped" && <p className="text-destructive">Undo stopped{back ? ` after it ${back}` : ""}. {undo.error} Undo again to finish.</p>}
    </div>
  );
}

/** One imported file: what each import of it did, with undo for the whole file and for each part. */
export function ImportFileParts({ file, compact }: { file: ImportFile; compact?: boolean }) {
  const names = useObjectLabels();
  const session = useViewerSession();
  const [asking, setAsking] = useState<{ jobId: JobId; only: boolean } | null>(null);
  const [showing, setShowing] = useState<{ jobId: JobId; kept: boolean } | null>(null);
  const running = file.parts.some((p) => p.undo?.state === "running");
  const was = useRef(running);
  // Lists behind this read again once the records they show are gone.
  useEffect(() => {
    if (was.current && !running) announceRecordsSaved(session, []);
    was.current = running;
  }, [running, session]);
  const open = file.parts.filter((p) => p.mayUndo);
  // The same file imported again changes nothing, which is no news beside what the first import did.
  const did = file.parts.filter((p) => p.status === "running" || p.undo || Object.keys({ ...p.created, ...p.changed }).length > 0 || p.membersAdded > 0);
  const parts = did.length ? did : file.parts.slice(0, 1);
  return (
    <div className="space-y-2">
      {open.length > 1 && (
        <button type="button" className={btn} onClick={() => setAsking({ jobId: open[0].jobId, only: false })}><Undo2 className="size-3" aria-hidden /> Undo the whole file</button>
      )}
      <ul className="divide-y divide-border border border-border">
        {parts.map((part) => (
          <li key={part.jobId} className="space-y-2 px-3 py-2">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0 flex-1 basis-56">
                <p className="text-sm font-medium">
                  {names(part.object)?.pluralLabel ?? "Activities"}
                  {(!compact || parts.some((p) => p !== part && p.object === part.object)) && <time className="ml-2 text-xs font-normal text-muted-foreground" dateTime={new Date(part.startedAt).toISOString()}>{new Date(part.startedAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}</time>}
                </p>
                <PartLine part={part} />
              </div>
              <div className="flex gap-2">
                {Object.keys({ ...part.created, ...part.changed }).length > 0 && (
                  <button type="button" className={btn} aria-expanded={showing?.jobId === part.jobId}
                    onClick={() => setShowing(showing?.jobId === part.jobId ? null : { jobId: part.jobId, kept: part.undo?.state === "done" && part.kept > 0 })}>
                    {showing?.jobId === part.jobId ? "Hide records" : part.undo?.state === "done" && part.kept > 0 ? "What was kept" : "Records"}
                  </button>
                )}
                {part.mayUndo && <button type="button" className={btn} onClick={() => setAsking({ jobId: part.jobId, only: true })}><Undo2 className="size-3" aria-hidden /> {part.undo ? "Undo again" : "Undo"}</button>}
              </div>
            </div>
            {showing?.jobId === part.jobId && <ImportRecords jobId={part.jobId} kept={showing.kept} />}
          </li>
        ))}
      </ul>
      {asking && <UndoDialog {...asking} onClose={() => setAsking(null)} />}
    </div>
  );
}

const STATE = { active: null, undone: "Undone", kept: "Kept" } as const;

function ImportRecords({ jobId, kept }: { jobId: JobId; kept: boolean }) {
  const { results, status, loadMore } = usePaginatedQuery(api.importUndo.records, { jobId, ...(kept ? { kept: true } : {}) }, { initialNumItems: 25 });
  if (status === "LoadingFirstPage") return <p className="text-xs text-muted-foreground">Loading…</p>;
  return (
    <div className="space-y-2">
      <ul className="max-h-64 overflow-y-auto border-t border-border text-xs">
        {results.map((r) => (
          <li key={r.id} className="flex flex-wrap items-baseline gap-x-2 border-b border-border py-1.5">
            <Link className="min-w-0 truncate font-medium underline" href={r.href}>{r.name}</Link>
            <span className="text-muted-foreground">
              {[r.created ? "Created" : "Changed", STATE[r.state], r.reason && `${r.reason}${r.detail ? ` (${r.detail})` : ""}`].filter(Boolean).join(" · ")}
            </span>
          </li>
        ))}
      </ul>
      {status === "CanLoadMore" && <button type="button" className={btn} onClick={() => loadMore(50)}>Show more</button>}
      {status === "LoadingMore" && <p className="text-xs text-muted-foreground">Loading…</p>}
    </div>
  );
}

/** The confirmation: what the undo will do, in numbers, read before the button works. */
function UndoDialog({ jobId, only, onClose }: { jobId: JobId; only: boolean; onClose: () => void }) {
  const session = useViewerSession();
  const { busy, run } = useViewerTask();
  const counted = useCounted();
  const [numbers, setNumbers] = useState<Numbers | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const asked = useRef(false);
  useEffect(() => {
    if (asked.current) return;
    asked.current = true;
    void session.run((client) => client.action(api.importUndo.preview, { jobId, only }), (out) => { setNumbers(out); }, (cause) => { setProblem(getErrorMessage(cause)); });
  }, [session, jobId, only]);
  const archive = numbers && counted(numbers.archive);
  const restore = numbers && counted(numbers.restore);
  const nothing = numbers !== null && !archive && !restore && !numbers.partly;
  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      <DialogContent className="max-h-[85vh] overflow-y-auto rounded-none sm:max-w-md">
        <DialogTitle className="text-base">{only ? "Undo this import?" : "Undo the whole file?"}</DialogTitle>
        <DialogDescription className="text-xs">Nothing changes until you confirm.</DialogDescription>
        {problem ? <p role="alert" className="text-sm text-destructive">{problem}</p> : !numbers ? (
          <p role="status" className="text-sm">Checking what changed since the import… A large file takes a few minutes.</p>
        ) : (
          <div className="space-y-2 text-sm">
            {archive && <p><strong>Archive {archive}</strong> the import added. You can restore them from the Archived list.</p>}
            {restore && <p><strong>Put back {restore}</strong> to the values from before the import.</p>}
            {nothing && numbers.keep === 0 && <p>There is nothing left to undo: what this import did was archived or changed back already.</p>}
            {numbers.keep > 0 && (
              <div>
                <p><strong>Keep {n(numbers.keep)}</strong> {nothing ? "as they are:" : "with what changed since:"}</p>
                <ul className="mt-1 list-disc pl-5 text-xs text-muted-foreground">
                  {numbers.reasons.map((r) => <li key={r.reason}>{n(r.count)}: {r.reason}</li>)}
                </ul>
              </div>
            )}
            {numbers.partly > 0 && <p>{numbers.partly === numbers.keep ? (numbers.keep === 1 ? "It still gets" : "They still get") : `${n(numbers.partly)} of them still ${numbers.partly === 1 ? "gets" : "get"}`} back the values nothing changed since.</p>}
            {numbers.membersAdded > 0 && <p>{n(numbers.membersAdded)} team {numbers.membersAdded === 1 ? "member" : "members"} the import added will stay.</p>}
            {numbers.fieldsMade.length > 0 && <p>The {numbers.fieldsMade.length === 1 ? "field" : "fields"} it added ({numbers.fieldsMade.join(", ")}) will stay, so a corrected file can fill {numbers.fieldsMade.length === 1 ? "it" : "them"}. An admin can archive {numbers.fieldsMade.length === 1 ? "it" : "them"} under Customization, Data model.</p>}
            {numbers.crm.length > 0 && <p className="text-xs text-muted-foreground">This changes nothing in {new Intl.ListFormat("en-US").format(numbers.crm)}.</p>}
          </div>
        )}
        <div className="flex justify-end gap-2">
          <button type="button" className={btn} autoFocus disabled={busy} onClick={onClose}>{problem || nothing ? "Close" : "Cancel"}</button>
          {!problem && !nothing && (
            <button type="button" className={cn(btn, "border-destructive bg-destructive text-white hover:bg-destructive/90")} disabled={busy || !numbers}
              onClick={() => void run((client) => client.action(api.importUndo.start, { jobId, only }), () => { onClose(); }, (cause) => { setProblem(getErrorMessage(cause)); })}>
              {busy ? "Starting…" : "Undo import"}
            </button>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** An import's own last step: what the file did so far, with its undo. Nothing for an import whose changes weren't recorded. */
export function ImportResult({ jobId }: { jobId: JobId }) {
  const file = useQuery(api.importUndo.forJob, { jobId });
  return file ? <ImportFileParts file={file} compact /> : null;
}
