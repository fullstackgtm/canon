"use client";

import { useViewerSession } from "@/components/shell/viewer-session";
import { importCustomCsv, readCustomCsv } from "./csv-operations";

import { useRef, useState } from "react";
import { useQuery } from "convex/react";
import { Upload } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import { fromStored } from "../../../convex/lib/objects/validators";
import type { CustomCsvPlan } from "../../../convex/lib/objects/customCsv";
import type { FieldDef } from "../../../convex/lib/objects/registry";
import { viewerToast } from "@/lib/viewer-toast";
import { openSpreadsheet, SHEET_ACCEPT, tableOf, type SheetChoice, type SheetTable, type Spreadsheet } from "@/lib/spreadsheet-file";
import { getErrorMessage } from "@/lib/utils";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { SheetReading, TabChoice } from "./sheet-choices";
import type { ObjectDescription } from "./fields";

const btn = "inline-flex items-center gap-1 border border-border px-2 py-1 text-xs font-medium hover:bg-muted disabled:opacity-50";

/**
 * Import records of a custom object from a spreadsheet: columns match fields by name, owners and lookups resolve to the members and
 * records they name. The dialog says how the file was read and which columns come in before anything is written, every row is checked as a form save is, and the rows that fail are listed by row number. Rows go in
 * calls of 25, one after another.
 */
export function CustomCsvImport({ desc, className = btn }: { desc: ObjectDescription; className?: string }) {
  const session = useViewerSession();
  const team = useQuery(api.users.list);
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string[]>([]);
  const [table, setTable] = useState<SheetTable | null>(null);
  const [asking, setAsking] = useState<Spreadsheet | null>(null);
  const [plan, setPlan] = useState<CustomCsvPlan | null>(null);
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
    void session.run((client) => client.step(() => openSpreadsheet(file)), (sheet) => {
      setBusy(false);
      if (sheet.tabs.length === 1) return take(sheet, { tab: 0 });
      setAsking(sheet);
    }, refused);
  }

  function take(sheet: Spreadsheet, choice: SheetChoice): undefined {
    let next: SheetTable;
    try { next = tableOf(sheet, choice); } catch (cause) { return refused(cause); }
    setAsking(null);
    setTable(next);
    setPlan(null);
    setBusy(true);
    void session.run((client) => readCustomCsv(client, { file: next.file, fields: fields() }), (read) => { setBusy(false); setPlan(read); }, refused);
  }

  function run({ file }: SheetTable) {
    if (busy || !session.isActive()) return;
    close();
    setBusy(true);
    const members = team?.map((u) => ({ id: u._id, name: u.name, email: u.email, active: u.isActive !== false }));
    void importCustomCsv(session, { file, fields: fields(), object: desc.apiName, label: desc.label, members },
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
      <input ref={input} type="file" accept={SHEET_ACCEPT} aria-label="Spreadsheet file" className="sr-only" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) choose(f); }} />
      <button type="button" disabled={busy} className={className} onClick={() => input.current?.click()}><Upload className="h-3 w-3" /> Import file</button>
      {(asking || table) && (
        <Dialog open onOpenChange={(open) => { if (!open) close(); }}>
          <DialogContent>
            <DialogHeader><DialogTitle>Import {desc.pluralLabel.toLowerCase()}</DialogTitle><DialogDescription>Columns match fields by name.</DialogDescription></DialogHeader>
            {asking && <TabChoice sheet={asking} onPick={(tab) => take(asking, { tab })} />}
            {table && (
              <>
                <p className="break-words text-sm font-medium">{table.file.name}</p>
                <SheetReading table={table} disabled={busy} onChange={(choice) => take(table.sheet, choice)} />
                {plan && (
                  <div role="status" className="grid gap-1 text-xs">
                    {plan.mapped.length > 0 ? <p className="break-words">Comes in: {plan.mapped.map((m) => m.header).join(", ")}</p> : <p className="break-words text-destructive">No column matches a {desc.label.toLowerCase()} field. Name the columns as the fields are named, or choose the row they are on.</p>}
                    {plan.ignored.length > 0 && <p className="break-words">Left out, as no field has the name: {plan.ignored.join(", ")}</p>}
                  </div>
                )}
                <DialogFooter>
                  <button type="button" className={btn} onClick={close}>Cancel</button>
                  <button type="button" className={btn} disabled={busy || !plan?.mapped.length} onClick={() => run(table)}>Import {table.rows.toLocaleString("en-US")} {table.rows === 1 ? "row" : "rows"}</button>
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
