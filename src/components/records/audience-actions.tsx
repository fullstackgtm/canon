"use client";

import { useViewerSession } from "@/components/shell/viewer-session";
import type { ViewerClient } from "@/lib/viewer-session";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Download, Send } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import type { ViewFilter } from "../../../modules/kernel/reportValidators";
import { relatedPeopleField } from "../../../convex/lib/objects/peopleFilters";
import { viewerToast } from "@/lib/viewer-toast";
import { cn, getErrorMessage } from "@/lib/utils";

const btn = "inline-flex items-center gap-1 border border-border px-2 py-1 text-xs font-medium hover:bg-muted disabled:opacity-50";

/** Hands a CSV to the browser as a file. */
export function downloadCsv(filename: string, csv: string) {
  const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  try { link.click(); } finally { URL.revokeObjectURL(url); }
}

import type { RelatedCondition } from "../../../convex/lib/objects/validators";

type EditingAudience = { canEdit?: boolean; related?: RelatedCondition[]; _id: Id<"audiences">; name: string };

/** The contacts list's outbound buttons: export what the filters match, save it as an audience, or save it back to the audience being edited. */
export function ContactAudienceActions({ filter, viewId, audience, onDoneEditing }: { filter: ViewFilter[]; viewId?: Id<"savedViews">; audience: EditingAudience | null; onDoneEditing: () => void }) {
  const editing = audience?.canEdit === false ? null : audience;
  const canSave = !filter.some((f) => relatedPeopleField(f.field));
  const session = useViewerSession();
  const router = useRouter();
  const [name, setName] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  function run<T>(work: (client: ViewerClient) => Promise<T>, publish: (value: T) => undefined) {
    if (!session.isActive()) return;
    setBusy(true);
    function fail(cause: unknown): undefined {
      setBusy(false);
      void viewerToast(session).error(getErrorMessage(cause));
    }
    void session.run(work, (value) => {
      setBusy(false);
      try { publish(value); } catch (cause) { fail(cause); }
    }, fail);
  }

  return (
    <>
      <button
        type="button"
        disabled={busy}
        className={btn}
        onClick={() => run(
          (client) => client.action(api.audienceActions.exportViewCsv, { filter, ...(audience?.related ? { related: audience.related } : {}) }),
          ({ csv, count }) => {
            downloadCsv("contacts.csv", csv);
            void viewerToast(session).success(`Exported ${count} contacts`);
          },
        )}
      >
        <Download className="h-3 w-3" /> Export CSV
      </button>
      {audience?.related?.map((c, i) => <span key={i} className="border border-border px-2 py-1 text-xs">{c.path === "company" ? "Company matches" : `Company deals: ${c.has}`} · {c.filter.length} filters</span>)}
      {editing && (
        <>
          <button
            type="button"
            disabled={busy}
            className={cn(btn, "bg-primary text-primary-foreground hover:bg-primary/85")}
            onClick={() => run((client) => client.mutation(api.audiences.update, { audienceId: editing._id, filter }), () => {
              void viewerToast(session).success(`Updated ${editing.name}`);
              router.push(`/dashboard/audiences?audience=${editing._id}`);
            })}
          >
            <Send className="h-3 w-3" /> Update {editing.name}
          </button>
          <button type="button" onClick={onDoneEditing} className="text-xs text-muted-foreground hover:text-foreground">Stop editing</button>
        </>
      )}
      {editing || !canSave ? null : name === null ? (
        <button type="button" className={btn} onClick={() => setName("")}><Send className="h-3 w-3" /> Save as audience</button>
      ) : (
        <form
          className="flex items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            run((client) => client.mutation(api.audiences.create, {
              name, filter, ...(audience?.related ? { related: audience.related } : {}), ...(viewId ? { viewId } : {}),
            }), () => {
              setName(null);
              void viewerToast(session).success("Audience saved. Export or push it from Audiences.");
            });
          }}
        >
          <input autoFocus aria-label="Audience name" placeholder="Audience name" value={name} onChange={(e) => setName(e.target.value)} className="border border-border bg-background px-2 py-1 text-xs" />
          <button type="submit" disabled={busy || !name.trim()} className={btn}>Save</button>
          <button type="button" onClick={() => setName(null)} className="text-xs text-muted-foreground hover:text-foreground">Cancel</button>
          <Link href="/dashboard/audiences" className="text-xs text-muted-foreground hover:text-foreground">Audiences</Link>
        </form>
      )}
    </>
  );
}
