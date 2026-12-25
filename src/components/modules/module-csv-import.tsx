"use client";

import { useViewerSession } from "@/components/shell/viewer-session";
import { useRef, useState } from "react";
import { FileText } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { SelectField } from "@/components/ui/select";
import { DropZone, Steps } from "@/components/records/csv-drop-zone";
import { SheetReading, TabChoice } from "@/components/records/sheet-choices";
import { openSpreadsheet, tableOf, type SheetChoice, type SheetTable, type Spreadsheet } from "@/lib/spreadsheet-file";
import { CsvFormats, type CsvFormatChoice } from "@/components/records/csv-formats";
import { useAmericanDates } from "@/components/records/money";
import { getErrorMessage } from "@/lib/utils";
import { createModuleImport, readModuleCsv, type ModuleImportProgress } from "@/lib/module-operations";
import { readCsvRows, unmatchedRequired, type CsvFile, type CsvMapping } from "@/lib/moduleCsvImport";
import { formatReadings } from "../../../convex/lib/objects/csvImport";
import type { CsvImportShape } from "../../../modules/kernel/csvImport";

const btn = "inline-flex items-center gap-1 border border-border px-2 py-1 text-xs font-medium hover:bg-muted disabled:opacity-50";
const n = (x: number) => x.toLocaleString("en-US");
/** The problems the review step lists before "and N more". */
const PROBLEMS_SHOWN = 50;

export function ModuleCsvImport({ shape, module, onClose, onImported }: {
  shape: CsvImportShape;
  module: string;
  onClose: () => void;
  onImported: (rows: number) => void;
}) {
  const session = useViewerSession();
  const selection = useRef(0);
  const started = useRef(false);
  /** The columns the person matched by hand. A tab's columns stay where they are, whichever row names them. */
  const chosen = useRef(new Map<string, number | null>());
  const [table, setTable] = useState<SheetTable | null>(null);
  const [asking, setAsking] = useState<Spreadsheet | null>(null);
  const [file, setFile] = useState<CsvFile | null>(null);
  const [mapping, setMapping] = useState<CsvMapping>({});
  const [reviewing, setReviewing] = useState(false);
  const [written, setWritten] = useState<CsvFormatChoice[]>([]);
  const american = useAmericanDates();
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<ModuleImportProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const at = progress ? 4 : reviewing ? 3 : file ? 2 : 1;
  const missing = file ? unmatchedRequired(shape, mapping) : [];
  const read = file && reviewing ? readCsvRows(shape, file, mapping, { american, chosen: written }) : null;
  const formats = read ? formatReadings(read.formats) : [];
  const unanswered = formats.some((f) => f.as === null);

  const choose = (picked: File) => {
    const request = ++selection.current;
    setBusy(true); setError(null);
    void session.run((client) => client.step(() => openSpreadsheet(picked)), (sheet) => {
      if (selection.current !== request) return;
      if (sheet.tabs.length === 1) return take(sheet, { tab: 0 });
      setAsking(sheet); setBusy(false);
    }, (e) => {
      if (selection.current === request) { setError(getErrorMessage(e)); setBusy(false); }
    });
  };
  const take = (sheet: Spreadsheet, choice: SheetChoice): undefined => {
    const request = ++selection.current;
    let read: SheetTable;
    try { read = tableOf(sheet, choice); } catch (e) { setError(getErrorMessage(e)); setBusy(false); return; }
    setBusy(true); setError(null);
    void readModuleCsv(session, shape, read.file, (got) => {
      if (selection.current !== request) return;
      setTable(read); setAsking(null); setFile(got.file);
      if (table?.sheet !== sheet) chosen.current.clear();
      setMapping({ ...got.mapping, ...Object.fromEntries([...chosen.current].filter(([, at]) => at === null || at < got.file.header.length)) });
      setWritten([]);
    }, (e) => {
      if (selection.current === request) setError(getErrorMessage(e));
    }).finally(() => { if (selection.current === request) setBusy(false); });
  };
  const start = () => {
    if (!read || !read.rows.length || started.current || !session.isActive()) return;
    started.current = true;
    setProgress({ kind: "progress", done: 0, total: read.rows.length });
    void createModuleImport(session, { module, call: shape.call, batch: shape.batch, rows: read.rows, lines: read.lines }, (event) => {
      setProgress(event);
      if (event.kind !== "progress" && event.imported) onImported(event.imported);
    })();
  };
  const running = progress?.kind === "progress";
  const failure = progress?.kind === "refused" || progress?.kind === "unconfirmed" ? progress : null;

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !running) onClose(); }}>
      <DialogContent className="rounded-none sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{shape.label}</DialogTitle>
          <DialogDescription>Choose an Excel or CSV file, match its columns, and review every row before anything is written.</DialogDescription>
        </DialogHeader>
        <Steps at={at} />
        <div className="grid max-h-[60vh] gap-3 overflow-y-auto text-sm">
          {at === 1 && (asking ? <TabChoice sheet={asking} disabled={busy} onPick={(tab) => take(asking, { tab })} onOther={() => setAsking(null)} /> : <DropZone busy={busy} onFile={choose} />)}
          {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
          {file && at < 4 && (
            <div className="flex items-center gap-2 border border-border px-2 py-1.5 text-xs">
              <FileText className="size-3.5 text-muted-foreground" aria-hidden />
              <span className="min-w-0 flex-1 truncate font-medium">{table?.file.name}</span>
              <span className="shrink-0 text-muted-foreground">{n(file.rows.length)} {file.rows.length === 1 ? "row" : "rows"} · {n(file.header.length)} columns</span>
              <button type="button" className="shrink-0 underline" disabled={busy} onClick={() => { setFile(null); setReviewing(false); }}>Replace</button>
            </div>
          )}

          {file && table && (at === 2 || at === 3) && <SheetReading table={table} disabled={busy} onChange={at === 2 ? (choice) => take(table.sheet, choice) : undefined} />}

          {at === 2 && file && (
            <>
              <table className="w-full text-xs">
                <thead className="text-left font-medium text-muted-foreground">
                  <tr><th className="py-1">Field</th><th className="py-1">Your column</th><th className="py-1">First value</th></tr>
                </thead>
                <tbody>
                  {shape.columns.map((c) => {
                    const i = mapping[c.field];
                    return (
                      <tr key={c.field} className="border-t border-border">
                        <td className="py-1 pr-2">{c.label}{c.required && <span className="ml-1 text-muted-foreground">(required)</span>}</td>
                        <td className="py-1 pr-2">
                          <SelectField aria-label={`Column for ${c.label}`} disabled={busy} value={i === null || i === undefined ? "" : String(i)}
                            onValueChange={(v) => { chosen.current.set(c.field, v === "" ? null : Number(v)); setMapping((cur) => ({ ...cur, [c.field]: v === "" ? null : Number(v) })); }}
                            options={[{ value: "", label: c.required ? "Choose…" : "Don't import" }, ...file.header.map((h, k) => ({ value: String(k), label: h || `Column ${k + 1}` }))]} />
                        </td>
                        <td className="truncate py-1 text-muted-foreground">{i === null || i === undefined ? "" : file.rows[0]?.[i] ?? ""}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              {missing.length > 0 && <p role="alert" className="text-xs text-destructive">Match a column for {missing.map((c) => c.label).join(", ")}.</p>}
            </>
          )}

          {at === 3 && read && (
            <>
              <CsvFormats formats={formats} label={(field) => shape.columns.find((c) => c.field === field)?.label ?? field} onChoose={(choice) => setWritten((cur) => [...cur.filter((c) => c.column !== choice.column), choice])} />
              <p>
                <span className="font-medium">{n(read.rows.length)} {read.rows.length === 1 ? "row" : "rows"} to import</span>
                {read.problems.length > 0 && <span className="text-muted-foreground"> · {n(read.problems.length)} skipped</span>}
              </p>
              {read.problems.length > 0 && (
                <ul className="grid gap-0.5 border border-border p-2 text-xs" aria-label="Rows that will be skipped">
                  {read.problems.slice(0, PROBLEMS_SHOWN).map((p) => <li key={p.line}>Line {p.line}: {p.message}</li>)}
                  {read.problems.length > PROBLEMS_SHOWN && <li className="text-muted-foreground">and {n(read.problems.length - PROBLEMS_SHOWN)} more</li>}
                </ul>
              )}
            </>
          )}

          {at === 4 && progress && (
            <div className="grid gap-2" aria-live="polite">
              <p>{progress.kind === "complete" ? `Imported ${n(progress.total)} ${progress.total === 1 ? "row" : "rows"}.` : failure ? `Imported ${n(progress.done)} of ${n(progress.total)} rows.` : `Importing… ${n(progress.done)} of ${n(progress.total)} rows`}</p>
              <div className="h-1.5 w-full bg-muted"><div className="h-full bg-primary transition-[width]" style={{ width: `${progress.total ? (progress.done / progress.total) * 100 : 100}%` }} /></div>
              {failure && <p role="alert" className="text-xs text-destructive">
                {failure.kind === "refused"
                  ? `Rows from line ${failure.line} weren't imported. ${getErrorMessage(failure.cause)}`
                  : `The batch starting at line ${failure.line} may have been imported. Check your records before importing again. ${getErrorMessage(failure.cause)}`}
              </p>}
            </div>
          )}
        </div>
        <DialogFooter>
          {at === 2 && <button type="button" className={btn} disabled={busy || missing.length > 0} onClick={() => setReviewing(true)}>Review</button>}
          {at === 3 && <button type="button" className={btn} onClick={() => setReviewing(false)}>Back</button>}
          {at === 3 && read && <button type="button" className={btn} disabled={!read.rows.length || unanswered} onClick={() => void start()}>Import {n(read.rows.length)} {read.rows.length === 1 ? "row" : "rows"}</button>}
          {failure?.kind === "refused" && <button type="button" className={btn} onClick={() => {
            if (!session.isActive()) return;
            setProgress({ kind: "progress", done: failure.done, total: failure.total });
            void failure.retry();
          }}>Retry from line {failure.line}</button>}
          {!running && <button type="button" className={btn} onClick={onClose}>{progress ? "Done" : "Cancel"}</button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
