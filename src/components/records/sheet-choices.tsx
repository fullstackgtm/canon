"use client";

import { SelectField } from "@/components/ui/select";
import { listed, type SheetChoice, type SheetTable, type Spreadsheet } from "@/lib/spreadsheet-file";

/** Which tab of a workbook to bring in, asked when more than one has rows. */
export function TabChoice({ sheet, disabled, onPick, onOther }: { sheet: Spreadsheet; disabled?: boolean; onPick: (tab: number) => void; /** Choose another file instead. */ onOther?: () => void }) {
  return (
    <div className="grid gap-2 text-sm">
      <p className="break-words">{sheet.file.name} has {sheet.tabs.length} tabs with rows. Which one do you want to bring in? You can come back for the others.</p>
      <ul className="max-h-72 divide-y divide-border overflow-y-auto border border-border">
        {sheet.tabs.map((t) => ({ name: t.name, rows: listed(t.rows.some((r) => !r.hidden) ? t.rows.filter((r) => !r.hidden) : t.rows) })).map((t, i) => (
          <li key={i}>
            <button type="button" disabled={disabled} onClick={() => onPick(i)} className="flex min-h-11 w-full items-center justify-between gap-3 px-3 py-2 text-left hover:bg-muted disabled:opacity-50">
              <span className="min-w-0 break-words font-medium">{t.name}</span>
              <span className="shrink-0 text-xs text-muted-foreground">{t.rows.toLocaleString("en-US")} {t.rows === 1 ? "row" : "rows"}</span>
            </button>
          </li>
        ))}
      </ul>
      {onOther && <button type="button" disabled={disabled} className="justify-self-start text-xs underline" onClick={onOther}>Choose another file</button>}
    </div>
  );
}

/** How the file was read, with what the person can change: the row its column names are on, and whether hidden rows come in. */
export function SheetReading({ table, disabled, onChange }: { table: SheetTable; disabled?: boolean; onChange?: (choice: SheetChoice) => void }) {
  if (!onChange) return table.notes.length ? <Notes notes={table.notes} /> : null;
  const { tab, hidden } = table.choice;
  return (
    <div className="grid gap-2 text-xs">
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <span>Column names are on</span>
        <SelectField aria-label="Row with the column names" className="max-w-full sm:max-w-96" disabled={disabled} value={String(table.headerRow)}
          onValueChange={(v) => onChange({ tab, hidden, headerRow: Number(v) })}
          options={table.heads.some((h) => h.row === table.headerRow) ? table.heads.map((h) => ({ value: String(h.row), label: `Row ${h.row}: ${h.text}` })) : [{ value: String(table.headerRow), label: `Row ${table.headerRow}` }, ...table.heads.map((h) => ({ value: String(h.row), label: `Row ${h.row}: ${h.text}` }))]} />
      </div>
      {table.notes.length > 0 && <Notes notes={table.notes} />}
      {(table.hiddenRows > 0) && (
        <label className="flex items-center gap-2">
          <input type="checkbox" disabled={disabled} checked={hidden === true} onChange={(e) => onChange({ tab, headerRow: table.headerRow, hidden: e.target.checked })} />
          Bring in the hidden rows too
        </label>
      )}
    </div>
  );
}

function Notes({ notes }: { notes: readonly string[] }) {
  return <ul role="status" className="grid gap-1 border-l-2 border-border pl-2 text-xs">{notes.map((note) => <li key={note} className="break-words">{note}</li>)}</ul>;
}
