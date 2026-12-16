"use client";

import { useViewerSession } from "@/components/shell/viewer-session";
import { importCustomCsv } from "./csv-operations";

import { useRef, useState } from "react";
import { useQuery } from "convex/react";
import { Upload } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import { fromStored } from "../../../convex/lib/objects/validators";
import type { FieldDef } from "../../../convex/lib/objects/registry";
import { viewerToast } from "@/lib/viewer-toast";
import { getErrorMessage } from "@/lib/utils";
import type { ObjectDescription } from "./fields";

const btn = "inline-flex items-center gap-1 border border-border px-2 py-1 text-xs font-medium hover:bg-muted disabled:opacity-50";

/**
 * Import records of a custom object from a CSV: columns match fields by name, owners and lookups resolve to the members and
 * records they name, every row is checked as a form save is, and the rows that fail are listed by row number. Rows go in
 * calls of 25, one after another.
 */
export function CustomCsvImport({ desc, className = btn }: { desc: ObjectDescription; className?: string }) {
  const session = useViewerSession();
  const team = useQuery(api.users.list);
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string[]>([]);

  function run(file: File) {
    if (!session.isActive()) return;
    setBusy(true);
    setFailed([]);
    const members = team?.map((u) => ({ id: u._id, name: u.name, email: u.email, active: u.isActive !== false }));
    return importCustomCsv(session, { file, fields: fromStored<readonly FieldDef[]>(desc.fields), object: desc.apiName, label: desc.label, members },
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
      <input ref={input} type="file" accept=".csv,text/csv" aria-label="CSV file" className="sr-only" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) void run(f); }} />
      <button type="button" disabled={busy} className={className} onClick={() => input.current?.click()}><Upload className="h-3 w-3" /> Import CSV</button>
      {failed.length > 0 && (
        <div role="alert" className="basis-full border border-border bg-card p-2 text-xs text-destructive">
          {failed.slice(0, 10).map((p) => <div key={p}>{p}</div>)}
          {failed.length > 10 && <div>and {failed.length - 10} more</div>}
        </div>
      )}
    </>
  );
}
