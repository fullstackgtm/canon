"use client";

import Link from "next/link";
import { useQuery } from "convex/react";
import { SelectField } from "@/components/ui/select";
import type { FunctionReturnType } from "convex/server";
import { api } from "../../../convex/_generated/api";
import { customColumnsHref } from "./list-links";

type Preview = FunctionReturnType<typeof api.csvImports.preview>;
type Proposal = Preview["columns"][number];
type FieldType = NonNullable<Proposal["type"]>;

/** A column kept as a new field: on which record, under what name, as what. */
export type KeptColumn = { object: string; label: string; type: FieldType };
/** The columns kept so far, by columnKey: one file's choices, whichever of its imports they are for. */
export type KeptColumns = Readonly<Record<string, KeptColumn>>;

const TYPES: ReadonlyArray<{ value: FieldType; label: string; noun: string }> = [
  { value: "text", label: "Text", noun: "text" }, { value: "number", label: "Number", noun: "a number" }, { value: "currency", label: "Money", noun: "an amount" },
  { value: "date", label: "Date", noun: "a date" }, { value: "checkbox", label: "Yes or no", noun: "yes or no" }, { value: "picklist", label: "List of choices", noun: "a choice" },
];

export const fieldTypeName = (type: FieldType) => TYPES.find((t) => t.value === type)!.label.toLowerCase();

/** A column by its header, and which of that header it is: a corrected copy of the file may have moved it. */
export const columnKey = (header: readonly string[], i: number) => `${header[i]}\u0000${header.slice(0, i).filter((h) => h === header[i]).length}`;

/** The columns this import makes fields from: kept for its object, and not matched to a field Canon has. */
export const newColumns = (kept: KeptColumns, header: readonly string[], mapping: readonly (string | null)[], object: string) =>
  header.flatMap((_, column) => {
    const k = kept[columnKey(header, column)];
    return k?.object === object && mapping[column] === null ? [{ column, label: k.label, type: k.type }] : [];
  });

/** What Canon proposes for a column: on the record it describes, or on this import's own when that one is not still to come. */
export const proposed = (p: Proposal, object: string, homes: readonly string[]): KeptColumn | null => {
  if (!p.type) return null;
  const on = homes.includes(p.object) ? p.object : object;
  return { object: on, label: p.labels[on as keyof typeof p.labels] ?? "", type: p.type };
};

/** Columns Canon has no field for, and the way to keep them all at once; or, for a member who can't add fields, who can. */
export function UnknownColumns({ names, mayCreate, admins, disabled, onKeep }: { names: string[]; mayCreate: boolean; admins: readonly string[]; disabled: boolean; onKeep: () => void }) {
  if (!names.length) return null;
  const one = names.length === 1;
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border border-border bg-muted/50 px-3 py-2 text-xs">
      <p className="min-w-0 flex-1 basis-60 break-words">
        Canon has no field for {names.join(", ")}.{" "}
        {mayCreate ? `Keep ${one ? "it as a new field" : "them as new fields"}, or choose below.`
          : `Only an admin can add ${one ? "one" : "them"}${admins.length ? `: ask ${admins.join(" or ")}` : ""}. The other columns still import.`}
      </p>
      {mayCreate && <button type="button" disabled={disabled} onClick={onKeep} className="inline-flex items-center justify-center border border-border bg-background px-2 py-1 text-xs font-medium hover:bg-muted disabled:opacity-50 max-sm:min-h-11">{one ? "Keep it" : `Keep all ${names.length}`}</button>}
    </div>
  );
}

/** The name and type of a column kept as a new field, and the values that do not fit the type. */
export function NewFieldEditor({ header, kept, proposal, where, onChange }: {
  header: string; kept: KeptColumn; proposal: Proposal;
  /** The record it goes on, when a later import of the file brings that in. */
  where: string | null;
  onChange: (next: KeptColumn) => void;
}) {
  const misfits = proposal.misfits[kept.type];
  const noun = TYPES.find((t) => t.value === kept.type)!.noun;
  const more = misfits && misfits.rows >= 100;
  return (
    <div className="space-y-1 pb-2">
      <div className="flex flex-wrap items-center gap-2">
        <input aria-label={`Name of the new field for ${header}`} value={kept.label} maxLength={80} onChange={(e) => onChange({ ...kept, label: e.target.value })}
          className="h-8 min-w-0 flex-1 basis-40 border border-border bg-background px-2 text-sm" />
        <SelectField aria-label={`Type of the new field for ${header}`} value={kept.type} onValueChange={(type) => onChange({ ...kept, type: type as FieldType })}
          options={TYPES.filter((t) => t.value !== "picklist" || !proposal.tooManyChoices || kept.type === "picklist").map(({ value, label }) => ({ value, label }))} />
      </div>
      {!kept.label.trim() && <p role="alert" className="text-destructive">Name the field.</p>}
      {where && <p className="text-muted-foreground">Comes in with {where}, next in this file.</p>}
      {misfits && (
        <p role="status" className="border-l-2 border-warning px-2 text-foreground">
          {more ? "At least " : ""}{misfits.rows} {misfits.rows === 1 ? "row isn't" : "rows aren't"} {noun}, such as {misfits.examples.join(", ")}. You can leave {misfits.rows === 1 ? "it" : "them"} blank in the review, or keep the column as text.
        </p>
      )}
    </div>
  );
}

/** The fields an import made, by the record they are on. */
export type MadeFields = ReadonlyArray<{ object: string; columns: ReadonlyArray<{ apiName: string; label: string }> }>;

/** Where the kept columns are now: a list of the records with them in it, to filter and sort by. */
export function MadeFieldLinks({ made, plural, onOpen }: { made: MadeFields; plural: (object: string) => string; onOpen: () => void }) {
  return made.map((m) => <MadeOn key={m.object} {...m} plural={plural} onOpen={onOpen} />);
}

/** The kept columns that have a field: one that only failed rows filled was not made. */
export function useMadeColumns(m: MadeFields[number] | undefined): MadeFields[number]["columns"] {
  const fields = useQuery(api.objects.describe, m ? { object: m.object, includeMethods: false } : "skip")?.fields;
  return m && fields ? m.columns.filter((c) => fields.some((f) => f.apiName === c.apiName)) : [];
}

function MadeOn({ object, columns: kept, plural, onOpen }: MadeFields[number] & { plural: (object: string) => string; onOpen: () => void }) {
  const columns = useMadeColumns({ object, columns: kept });
  return columns.length > 0 && (
    <p>
      Kept on {plural(object)}: {columns.map((c) => c.label).join(", ")}.{" "}
      <Link href={customColumnsHref(object, columns.map((c) => c.apiName))} onClick={onOpen} className="underline">Filter {plural(object)} by {columns.length === 1 ? "it" : "them"}</Link>
    </p>
  );
}
