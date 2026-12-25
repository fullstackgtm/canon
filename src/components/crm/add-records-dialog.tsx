"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useQueries, useQuery, type RequestForQueries } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { Loader2 } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import type { PickedRecord } from "../records/lookup-field";
import { AddBox, type AddContext, type Details, type Search } from "@/components/crm/add-records/box";
import { TurnOnSearch } from "@/components/crm/turn-on-search";
import { MarketView } from "@/components/crm/add-records/market";
import { focusScreen, Head, pad, ScreenDialog } from "@/components/crm/add-records/shell";
import { CsvImportDialog, type CsvStart } from "@/components/records/csv-import";
import { useObjectLabels } from "@/components/records/object-labels";
import { resolveFillPrefill } from "@/lib/fill-prefill";

/** Changes as the workspace's latest fill makes progress: a dependency for reloading a record list. */
export function useFillTick(): string | null | undefined {
  return useQuery(api.shell.fillTick);
}

type AddObject = "account" | "contact";
/** What a screen says it is for, to a reader who can't see the box. */
const PURPOSE: Record<AddObject, string> = {
  account: "Add companies by name or website.",
  contact: "Add people by name, email or LinkedIn URL.",
};
/**
 * Add accounts or people. One company or person is added at once and only fills what a record is missing; a list goes
 * through a review, and so does everything a search finds. Searches need an admin or manager.
 */
export function AddRecordsDialog({ open, onOpenChange, object = "account", icpId, onAdded, picker }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  object?: AddObject;
  picker?: { text: string; company?: string; select: (picked: PickedRecord) => void };
  /** Open on this active ICP's search. An unavailable key refuses instead of using defaults. */
  icpId?: string;
  /** A record was written directly: the page can reload. */
  onAdded?: () => void;
}) {
  const names = useObjectLabels();
  // What was typed outlives the dialog, so closing it by accident loses nothing.
  const [text, setText] = useState(picker?.text ?? "");
  // The form under the box is for the text it was filled in for: other text starts an empty one.
  const [form, setForm] = useState<{ text: string; details: Details }>({ text: picker?.text.trim() ?? "", details: picker?.company ? { company: picker.company } : {} });
  const entry = text.trim();
  const clear = () => { setText(""); setForm({ text: "", details: {} }); };
  const [file, setFile] = useState<CsvStart | null>(null);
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
  const close = () => onOpenChange(false);
  return (
    <>
      <ScreenDialog open={open} onOpenChange={onOpenChange} purpose={PURPOSE[object]}>
          {open && (prefill.status === "refused" ? (
            <><Head title={title} /><p role="alert" className={`${pad} text-sm text-destructive`}>{prefill.reason}</p></>
          ) : ctx instanceof Error || ctx === null ? (
            <><Head title={title} /><p role="alert" className={`${pad} text-sm text-destructive`}>Your workspace could not be loaded. Close this dialog and try again.</p></>
          ) : ctx === undefined || prefill.status === "loading" ? (
            <><Head title={title} /><p role="status" className={`${pad} flex items-center gap-2 text-sm text-muted-foreground`}><Loader2 className="size-4 animate-spin" />Loading…</p></>
          ) : (
            <AddScreen key={JSON.stringify([object, prefill.status === "ready" ? prefill.revision : null])} title={title} object={object} ctx={ctx} nouns={nouns}
              initial={prefill.status === "ready" ? { name: ctx.icps.find((i) => i.key === prefill.icp.key)?.name ?? title, spec: prefill.icp.spec, key: prefill.icp.key } : undefined}
              text={text} onText={setText} details={form.text === entry ? form.details : picker?.company ? { company: picker.company } : {}} onDetails={(details) => setForm({ text: entry, details })}
              picker={picker} onAdded={onAdded} onClear={clear} onDone={close}
              onImport={(picked, review) => { setFile({ file: picked, review }); close(); }} />
          ))}
      </ScreenDialog>
      {file && <CsvImportDialog object={object} label={nouns[object]} start={file} onStarted={clear} onClose={() => setFile(null)} />}
    </>
  );
}

/** The box, or the search it opened. Mounted once the workspace has loaded, so a search starts from a saved ICP. */
function AddScreen({ title, object, ctx, nouns, initial, text, onText, details, onDetails, picker, onAdded, onClear, onDone, onImport }: {
  picker?: Parameters<typeof AddRecordsDialog>[0]["picker"];
  title: string; object: AddObject; ctx: AddContext; nouns: { account: string; contact: string }; initial?: Search;
  text: string; onText: (text: string) => void; details: Details; onDetails: (details: Details) => void;
  onAdded?: () => void; onClear: () => void; onDone: () => void; onImport: (file: File, review?: boolean) => void;
}) {
  const [search, setSearch] = useState(initial);
  // A save that ends after the dialog was closed, or after its text was changed, leaves what is there now alone.
  const shown = useRef<string | null>(null);
  useEffect(() => {
    shown.current = text;
    return () => { shown.current = null; };
  }, [text]);
  // Each screen replaces the one that had focus, the loading one included.
  useEffect(focusScreen, [search, ctx.configured]);
  return (
    <>
      <Head title={search?.name ?? title} onBack={search && (() => setSearch(undefined))} />
      <div className="flex min-h-0 flex-1 scroll-pb-28 flex-col overflow-y-auto overscroll-contain">
        {search && !ctx.configured ? <div className={pad}><TurnOnSearch /></div>
          : search ? <MarketView object={object} start={search.spec} icpKey={search.key} onStarted={onDone} />
          : <AddBox picker={!!picker} object={object} ctx={ctx} nouns={nouns} text={text} onText={onText} details={details} onDetails={onDetails} onSearch={setSearch} onImport={onImport} onAdded={onAdded}
              onDone={(picked) => { if (shown.current === text) { onClear(); onDone(); if (picked) picker?.select(picked); } }} />}
      </div>
    </>
  );
}
