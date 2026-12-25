"use client";

import { useRef, useState } from "react";
import { useQuery } from "convex/react";
import { Loader2, Upload } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { lazyPart, PartFailed, useMovedOn } from "@/lib/lazy-part";

const dialogPart = lazyPart(() => import("./csv-import"));
const btn = "inline-flex items-center justify-center gap-1 border border-border px-2 py-1 text-xs font-medium hover:bg-muted disabled:opacity-50";

/**
 * Import from a spreadsheet (src/lib/spreadsheet-file.ts makes any file a CSV): map the columns, see what each row will
 * do, then run it in the background. `object` is a company, person, deal, `activity` (a file of notes, tasks, calls and
 * meetings; `kind` is the type of a row with no Type cell), or any other object such as a lead or product. The dialog
 * (csv-import.tsx) downloads on reaching the button.
 */
export function CsvImport({ object, label, kind, className = btn }: { object: string; label: string; kind?: string; className?: string }) {
  const permissions = useQuery(api.csvImports.permissions, { object });
  const [open, setOpen] = useState(false);
  const { part: dialog, failed } = dialogPart.usePart(open);
  const loading = open && !dialog && !failed;
  const button = useRef<HTMLButtonElement>(null);
  useMovedOn(loading, button, () => setOpen(false));
  if (!permissions && !open) return null;
  return (
    <>
      {/* The dialog opens whole. A second press, or going elsewhere, before it has loaded cancels. */}
      <button ref={button} type="button" className={className} aria-busy={loading} onPointerEnter={dialogPart.warm} onFocus={dialogPart.warm} onClick={() => setOpen(!loading)}>
        {loading ? <Loader2 className="h-3 w-3 animate-spin" /> : <Upload className="h-3 w-3" />} Import file
      </button>
      {open && dialog && <dialog.CsvImportDialog object={object} label={label} kind={kind} onClose={() => setOpen(false)} />}
      {open && failed && (
        <Dialog open onOpenChange={setOpen}>
          <DialogContent aria-describedby={undefined}><DialogTitle>Import {label}</DialogTitle><PartFailed name="The import" /></DialogContent>
        </Dialog>
      )}
    </>
  );
}
