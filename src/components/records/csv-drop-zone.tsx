"use client";

/** What every file import starts with: the box a file is dropped on, and the steps above it. */
import { useRef, useState } from "react";
import { Check, Upload } from "lucide-react";
import { PEOPLE_ACCEPT, SHEET_ACCEPT } from "@/lib/sheet-accept";
import { cn } from "@/lib/utils";

/** The dialog's steps, in order; the step it shows is derived from what it holds (no file, mapping, review, started). */
const STEPS = ["Upload", "Match columns", "Review", "Import"] as const;

/** Where the dialog is: done steps checked, the current one filled, the rest outlined. */
export function Steps({ at, labels = STEPS }: { at: number; labels?: readonly string[] }) {
  return (
    <ol className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs" aria-label="Import steps">
      {labels.map((label, i) => {
        const k = i + 1;
        return (
          <li key={label} aria-current={k === at ? "step" : undefined} className={cn("flex items-center gap-1.5", k === at ? "font-medium text-foreground" : k < at ? "text-foreground/70" : "text-muted-foreground")}>
            <span className={cn("inline-flex size-5 items-center justify-center rounded-full border text-[11px]", k === at ? "border-primary bg-primary text-primary-foreground" : k < at ? "border-primary text-primary" : "border-border")}>
              {k < at ? <Check className="size-3" aria-hidden /> : k}
            </span>
            {label}
          </li>
        );
      })}
    </ol>
  );
}

/** The file step: drop a spreadsheet on it or click (or press Enter) to browse. openSpreadsheet refuses one Canon can't read. */
export function DropZone({ busy, onFile, people = false }: { busy: boolean; onFile: (file: File) => void; /** Contacts from a phone, Google or Outlook are read here too. */ people?: boolean }) {
  const [over, setOver] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const kinds = people ? "an Excel, CSV or contacts file" : "an Excel or CSV file";
  const take = (picked: File | null | undefined) => {
    if (picked) onFile(picked);
  };
  const browse = () => { if (!busy) input.current?.click(); };
  return (
    <div
      role="button"
      tabIndex={0}
      aria-disabled={busy}
      aria-label={`Drop ${kinds} here, or press Enter to choose one`}
      onClick={browse}
      onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); browse(); } }}
      onDragOver={(e) => { e.preventDefault(); if (!busy) setOver(true); }}
      onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(false); }}
      onDrop={(e) => { e.preventDefault(); setOver(false); if (!busy) take(e.dataTransfer.files?.[0]); }}
      className={cn(
        "flex cursor-pointer flex-col items-center justify-center gap-2 border-2 border-dashed px-6 py-10 text-center text-sm outline-none transition-colors focus-visible:border-primary",
        over ? "border-primary bg-primary/5" : "border-border hover:border-foreground/30",
        busy && "cursor-wait opacity-70",
      )}
    >
      <Upload className="size-5 text-muted-foreground" aria-hidden />
      <span className="font-medium">{busy ? "Reading your file…" : over ? "Drop to upload" : `Drop ${kinds} here, or click to browse`}</span>
      <span className="text-xs text-muted-foreground">You&apos;ll match columns and review every row before anything is written.</span>
      <span className="text-xs text-muted-foreground">From Google Sheets: choose File, Download, Microsoft Excel (.xlsx).</span>
      <input ref={input} type="file" accept={people ? PEOPLE_ACCEPT : SHEET_ACCEPT} aria-label="Spreadsheet file" className="sr-only" tabIndex={-1} disabled={busy}
        onChange={(e) => { take(e.target.files?.[0]); e.target.value = ""; }} />
    </div>
  );
}
