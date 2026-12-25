"use client";

import { useMemo, useState, type Dispatch, type SetStateAction } from "react";
import { useQueries, useQuery, type RequestForQueries } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { Loader2 } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import type { PickedRecord } from "../records/lookup-field";
import type { Details } from "@/components/crm/add-records/box";
import type { Met } from "@/components/crm/add-records/met";
import { Head, pad, ScreenDialog } from "@/components/crm/add-records/shell";
import type { CsvStart } from "@/components/records/csv-import";
import { useObjectLabels } from "@/components/records/object-labels";
import { resolveFillPrefill } from "@/lib/fill-prefill";
import { lazyPart, PartFailed } from "@/lib/lazy-part";

const screenPart = lazyPart(() => import("@/components/crm/add-records/add-screen"));
/** The import a chosen or pasted file goes on to. */
const importPart = lazyPart(() => import("@/components/records/csv-import"));
/** Start downloading what the dialog holds, when the pointer or focus reaches a button that opens it. */
export const warmAddRecords = screenPart.warm;

/** Changes as the workspace's latest fill makes progress: a dependency for reloading a record list. */
export function useFillTick(): string | null | undefined {
  return useQuery(api.shell.fillTick);
}

export type AddObject = "account" | "contact";
/** What a screen says it is for, to a reader who can't see the box. */
const PURPOSE: Record<AddObject, string> = {
  account: "Add companies by name or website.",
  contact: "Add people by name, number, email or LinkedIn URL.",
};
const LOADING = <p role="status" className={`${pad} flex items-center gap-2 text-sm text-muted-foreground`}><Loader2 className="size-4 animate-spin" />Loading…</p>;

/**
 * What the dialog holds. `form` is what was filled in under the box, for the text it was filled in for. `met`: the
 * person just added or found, while what was said is written.
 */
/** `form.of`: the text its details were typed for, however much that text was corrected since. */
export type AddDraft = { text: string; form: { text: string; of: string; details: Details }; met: Met | null };
export const newDraft = (text = "", details: Details = {}): AddDraft => ({ text, form: { text: text.trim(), of: text.trim(), details }, met: null });

/** Whether `next` is `was` with more words after it, or a letter or two typed, removed or corrected: the same person or company, not another one. */
function corrected(was: string, next: string): boolean {
  if (!was || !next) return false;
  // A surname a phone's keyboard adds in one go.
  if (next.startsWith(`${was} `) && !next.includes("\n")) return true;
  let start = 0;
  while (start < Math.min(was.length, next.length) && was[start] === next[start]) start++;
  let end = 0;
  while (end < Math.min(was.length, next.length) - start && was.at(-1 - end) === next.at(-1 - end)) end++;
  const changed = Math.max(was.length, next.length) - start - end;
  return changed <= 2 && start + end > changed;
}

/**
 * The draft with `next` in the box. The form under it is for the text it was filled in for: other text starts an empty
 * one, a corrected name doesn't. An emptied box starts over, so the next person of that name gets nothing of the last one.
 */
export function retyped(was: AddDraft, next: string, object: AddObject): AddDraft {
  if (!next.trim()) return newDraft(next);
  return { ...was, text: next, form: object === "contact" && corrected(was.form.of, next.trim()) ? { ...was.form, text: next.trim() } : was.form };
}

/**
 * Add accounts or people. One company or person is added at once and only fills what a record is missing; a list goes
 * through a review, and so does everything a search finds. Searches need an admin or manager. The frame, what was typed
 * and the workspace's ICPs are here; what the frame holds downloads the first time it opens.
 */
export function AddRecordsDialog({ open, onOpenChange, object = "account", icpId, onAdded, picker, held }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  object?: AddObject;
  picker?: { text: string; company?: string; select: (picked: PickedRecord) => void };
  /** Open on this active ICP's search. An unavailable key refuses instead of using defaults. */
  icpId?: string;
  /** A record was written directly: the page can reload. */
  onAdded?: () => void;
  /** The draft, where its page keeps it longer than the dialog is there. Otherwise it is the dialog's own. */
  held?: [AddDraft, Dispatch<SetStateAction<AddDraft>>];
}) {
  const names = useObjectLabels();
  // What was typed outlives the dialog, so closing it by accident loses nothing.
  const own = useState<AddDraft>(() => newDraft(picker?.text ?? "", picker?.company ? { company: picker.company } : {}));
  const [{ text, form, met }, setDraft] = held ?? own;
  const setText = (next: string) => setDraft((was) => retyped(was, next, object));
  const setForm = (next: AddDraft["form"]) => setDraft((was) => ({ ...was, form: next }));
  const entry = text.trim();
  const clear = () => setDraft(newDraft());
  const [file, setFile] = useState<CsvStart | null>(null);
  const { part: screen, failed } = screenPart.usePart(open);
  // The dialog stays until the import is there to take its place.
  const { part: csv, failed: noImport } = importPart.usePart(file !== null);
  const waiting = file !== null && !csv;
  const explicit = icpId !== undefined;
  const queries = useMemo<RequestForQueries>(() => open ? {
    context: { query: api.addRecords.context, args: {} },
    ...(explicit ? { source: { query: api.icpsInterface.list, args: {} } } : {}),
  } : {}, [open, explicit]);
  // useQueries returns errors as values so an explicit link can refuse inside the dialog.
  const results = useQueries(queries);
  const ctx = results.context as FunctionReturnType<typeof api.addRecords.context> | undefined | Error;
  const source = results.source as FunctionReturnType<typeof api.icpsInterface.list> | undefined | Error;
  const prefill = resolveFillPrefill(icpId, source, ctx);
  const nouns = { account: names("account")!.pluralLabel.toLowerCase(), contact: names("contact")!.pluralLabel.toLowerCase() };
  const title = `Add ${nouns[object]}`;
  // Someone nothing more was written about is done with, so the next opening starts with an empty box.
  const change = (next: boolean) => { if (!next && met && !met.typed) clear(); onOpenChange(next); };
  const close = () => change(false);
  return (
    <>
      <ScreenDialog open={open || waiting} onOpenChange={(next) => { if (!next) setFile(null); change(next); }} purpose={PURPOSE[object]}>
          {waiting ? <><Head title={title} />{noImport ? <PartFailed name="The import" /> : LOADING}</> : open && (prefill.status === "refused" ? (
            <><Head title={title} /><p role="alert" className={`${pad} text-sm text-destructive`}>{prefill.reason}</p></>
          ) : ctx instanceof Error || ctx === null ? (
            <><Head title={title} /><p role="alert" className={`${pad} text-sm text-destructive`}>Your workspace could not be loaded. Close this dialog and try again.</p></>
          ) : failed ? (
            <><Head title={title} /><PartFailed name={title} /></>
          ) : ctx === undefined || prefill.status === "loading" || !screen ? (
            <><Head title={title} />{LOADING}</>
          ) : (
            <screen.AddScreen key={JSON.stringify([object, prefill.status === "ready" ? prefill.revision : null])} title={title} object={object} ctx={ctx} nouns={nouns}
              initial={prefill.status === "ready" ? { name: ctx.icps.find((i) => i.key === prefill.icp.key)?.name ?? title, spec: prefill.icp.spec, key: prefill.icp.key } : undefined}
              text={text} onText={setText} details={form.text === entry ? form.details : picker?.company ? { company: picker.company } : {}} onDetails={(details) => setForm({ text: entry, of: entry, details })}
              met={met} onMet={picker ? undefined : (next) => setDraft((was) => (next && next.id === was.met?.id ? { ...was, met: next } : { ...newDraft(), met: next && { ...next, at: Date.now() } }))}
              picker={picker} onAdded={onAdded} onClear={clear} onDone={close}
              onImport={(picked, review) => { setFile({ file: picked, review }); close(); }} />
          ))}
      </ScreenDialog>
      {file && csv && <csv.CsvImportDialog object={object} label={nouns[object]} start={file} onStarted={clear} onClose={() => setFile(null)} />}
    </>
  );
}
