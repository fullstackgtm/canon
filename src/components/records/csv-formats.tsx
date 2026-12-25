"use client";

import type { FormatReading } from "../../../convex/lib/objects/csvImport.ts";
import { SelectField } from "@/components/ui/select";

export type CsvFormatChoice = { column: number; as: NonNullable<FormatReading["as"]> };

/** How Canon read a file's amounts and dates where it isn't the American way or could be either, one cell of each column as the example. A column nothing settles is asked about. */
export function CsvFormats({ formats, label, disabled, onChoose }: {
  formats: readonly FormatReading[];
  label: (field: string) => string;
  disabled?: boolean;
  onChoose: (choice: CsvFormatChoice) => void;
}) {
  if (!formats.length) return null;
  const asks = formats.some((f) => f.as === null);
  return (
    <div className="space-y-2 border border-border p-3 text-xs" role="group" aria-label="How this file is written">
      <p className="font-medium">{asks ? "How is this file written?" : "How Canon read this file"}</p>
      {asks && <p className="text-muted-foreground">These could be read two ways. Choose one, and the whole column is read that way.</p>}
      {formats.map((f) => (
        <div key={f.column} className="flex flex-wrap items-center gap-2">
          <span className="min-w-28 flex-1 break-words"><span className="font-medium">{label(f.field)}</span> <span className="font-mono">{f.cell}</span></span>
          {f.choices.length === 1 ? <span>is {f.choices[0].reads}</span> : (
            <SelectField aria-label={`What ${f.cell} is in ${label(f.field)}`} disabled={disabled} value={f.as ?? ""} onValueChange={(as) => onChoose({ column: f.column, as: as as CsvFormatChoice["as"] })}
              options={[...(f.as === null ? [{ value: "", label: "Choose…" }] : []), ...f.choices.map((c) => ({ value: c.as, label: `is ${c.reads}` }))]} />
          )}
        </div>
      ))}
    </div>
  );
}
