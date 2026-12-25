"use client";

import { useViewerSession } from "@/components/shell/viewer-session";

import { useRef, useState } from "react";
import { useQuery } from "convex/react";
import { Upload } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import { fromStored } from "../../../convex/lib/objects/validators";
import type { CustomCsvPlan } from "../../../convex/lib/objects/customCsv";
import type { FieldDef } from "../../../convex/lib/objects/registry";
import { useAmericanDates } from "./money";
import type { CsvFormatChoice } from "./csv-formats";
import { viewerToast } from "@/lib/viewer-toast";
import { SHEET_ACCEPT } from "@/lib/sheet-accept";
import type { SheetChoice, SheetTable, Spreadsheet } from "@/lib/spreadsheet-file";
import { getErrorMessage } from "@/lib/utils";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import type { ObjectDescription } from "./fields";

const btn = "inline-flex items-center gap-1 border border-border px-2 py-1 text-xs font-medium hover:bg-muted disabled:opacity-50";

/**
 * Import records of a custom object from a spreadsheet: columns match fields by name, owners and lookups resolve to the members and
 * records they name. The dialog says how the file was read and which columns come in, and asks about amounts and dates that read two ways, before anything is written, every row is checked as a form save is, and the rows that fail are listed by row number. Rows go in
 * calls of 25, one after another.
 */
export function CustomCsvImport({ desc, className = btn }: { desc: ObjectDescription; className?: string }) {
  const session = useViewerSession();
  const team = useQuery(api.users.list);
  const american = useAmericanDates();
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string[]>([]);
  const [parts, setParts] = useState<typeof import("./custom-csv-parts") | null>(null);
  const [table, setTable] = useState<SheetTable | null>(null);
  const [asking, setAsking] = useState<Spreadsheet | null>(null);
  const [plan, setPlan] = useState<CustomCsvPlan | null>(null);
  const [formats, setFormats] = useState<CsvFormatChoice[]>([]);
  const asks = plan && parts ? parts.formatReadings(plan.formats) : [];
  const fields = () => fromStored<readonly FieldDef[]>(desc.fields);
  const close = () => { setAsking(null); setTable(null); setPlan(null); };
  const refused = (cause: unknown): undefined => {
    setBusy(false);
    close();
    setFailed([getErrorMessage(cause)]);
  };

  function choose(file: File) {
    if (!session.isActive()) return;
    setBusy(true);
    setFailed([]);
    void session.run(async (client) => {
      // What reads a file downloads with the first one.
      const read = await client.step(() => import("./custom-csv-parts").catch(() => { throw new Error("The import didn't load. Reload the page and try again."); }));
      return { read, sheet: await client.step(() => read.openSpreadsheet(file)) };
    }, ({ read, sheet }) => {
      setBusy(false);
      setParts(read);
      if (sheet.tabs.length === 1) return take(read, sheet, { tab: 0 });
      setAsking(sheet);
    }, refused);
  }

  function take(from: NonNullable<typeof parts>, sheet: Spreadsheet, choice: SheetChoice): undefined {
    let next: SheetTable;
    try { next = from.tableOf(sheet, choice); } catch (cause) { return refused(cause); }
    setAsking(null);
    setTable(next);
    setPlan(null);
    match(from, next.file, []);
  }

  function match(from: NonNullable<typeof parts>, file: File, formats: CsvFormatChoice[]) {
    setBusy(true);
    setFormats(formats);
    void session.run((client) => from.readCustomCsv(client, { file, fields: fields(), american, formats }), (matched) => { setBusy(false); setPlan(matched); }, refused);
  }

  function run({ file }: SheetTable) {
    if (!parts || busy || !session.isActive()) return;
    close();
    setBusy(true);
    const members = team?.map((u) => ({ id: u._id, name: u.name, email: u.email, active: u.isActive !== false }));
    void parts.importCustomCsv(session, { file, fields: fields(), object: desc.apiName, label: desc.label, members, american, formats },
      ({ created, total, problems, ignored }) => {
        setBusy(false);
        setFailed(problems);
        const extra = ignored.length ? ` Ignored columns: ${ignored.join(", ")}.` : "";
        void viewerToast(session)[problems.length ? "info" : "success"](`Imported ${created} of ${total} ${desc.pluralLabel.toLowerCase()}.${extra}`);
      }, (cause) => {
        setBusy(false);
        void viewerToast(session).error(getErrorMessage(cause));
      });
  }

  return (
    <>
      <input ref={input} type="file" disabled={busy} accept={SHEET_ACCEPT} aria-label="Spreadsheet file" className="sr-only" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) choose(f); }} />
      <button type="button" disabled={busy} className={className} onClick={() => input.current?.click()}><Upload className="h-3 w-3" /> Import file</button>
      {parts && (asking || table) && (
        <Dialog open onOpenChange={(open) => { if (!open) close(); }}>
          <DialogContent>
            <DialogHeader><DialogTitle>Import {desc.pluralLabel.toLowerCase()}</DialogTitle><DialogDescription>Columns match fields by name.</DialogDescription></DialogHeader>
            {asking && <parts.TabChoice sheet={asking} onPick={(tab) => take(parts, asking, { tab })} />}
            {table && (
              <>
                <p className="break-words text-sm font-medium">{table.file.name}</p>
                <parts.SheetReading table={table} disabled={busy} onChange={(choice) => take(parts, table.sheet, choice)} />
                {plan && (
                  <div role="status" className="grid gap-1 text-xs">
                    {plan.mapped.length > 0 ? <p className="break-words">Comes in: {plan.mapped.map((m) => m.header).join(", ")}</p> : <p className="break-words text-destructive">No column matches a {desc.label.toLowerCase()} field. Name the columns as the fields are named, or choose the row they are on.</p>}
                    {plan.ignored.length > 0 && <p className="break-words">Left out, as no field has the name: {plan.ignored.join(", ")}</p>}
                  </div>
                )}
                <parts.CsvFormats formats={asks} disabled={busy} label={(field) => fields().find((f) => f.apiName === field)?.label ?? field}
                  onChoose={(choice) => match(parts, table.file, [...formats.filter((f) => f.column !== choice.column), choice])} />
                <DialogFooter>
                  <button type="button" className={btn} onClick={close}>Cancel</button>
                  <button type="button" className={btn} disabled={busy || !plan?.mapped.length || asks.some((f) => f.as === null)} onClick={() => run(table)}>Import {table.rows.toLocaleString("en-US")} {table.rows === 1 ? "row" : "rows"}</button>
                </DialogFooter>
              </>
            )}
          </DialogContent>
        </Dialog>
      )}
      {failed.length > 0 && (
        <div role="alert" className="basis-full border border-border bg-card p-2 text-xs text-destructive">
          {failed.slice(0, 10).map((p) => <div key={p}>{p}</div>)}
          {failed.length > 10 && <div>and {failed.length - 10} more</div>}
        </div>
      )}
    </>
  );
}
