"use client";

import Link from "next/link";
import { Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { useQuery } from "convex/react";
import { FileText } from "lucide-react";
import { api } from "../../../../convex/_generated/api";
import type { Id } from "../../../../convex/_generated/dataModel";
import { EmptyState, LoadingRows, ViewFrame } from "@/components/dashboard";
import { ImportFileParts, type ImportFile } from "@/components/records/import-undo";

const day = (ms: number) => new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

function File({ file }: { file: ImportFile }) {
  return (
    <section className="space-y-2" aria-label={file.fileName ?? "Imported file"}>
      <h2 className="flex min-w-0 flex-wrap items-baseline gap-x-2 text-sm font-semibold">
        <span className="min-w-0 break-words">{file.fileName ?? "Imported file"}</span>
        <span className="text-xs font-normal text-muted-foreground">{file.by ? `${file.by}, ` : ""}{day(file.startedAt)}</span>
      </h2>
      <ImportFileParts file={file} />
    </section>
  );
}

function PastImports() {
  const asked = useSearchParams().get("file") as Id<"backgroundJobs"> | null;
  const list = useQuery(api.importUndo.list, {});
  // A link to an import older than the list still opens it.
  const linked = useQuery(api.importUndo.forJob, asked ? { jobId: asked } : "skip");
  if (list === undefined || (asked && linked === undefined)) return <LoadingRows />;
  if (list === null) return <EmptyState icon={FileText} title="Your role can't import files" description="Ask an admin to import or undo a file." />;
  const files = list.files.filter((f) => f.key !== linked?.key);
  if (!linked && !files.length && !list.older.length) return <EmptyState icon={FileText} title="No imports yet" description="Files you import show here, with what each one created and changed." />;
  return (
    <div className="space-y-6">
      {linked && <File file={linked} />}
      {files.map((file) => <File key={file.key} file={file} />)}
      {list.truncated && <p className="text-xs text-muted-foreground">Older imports are not listed.</p>}
      {list.older.length > 0 && (
        <section className="space-y-2">
          <h2 className="text-sm font-semibold">Earlier imports</h2>
          <p className="text-xs text-muted-foreground">{list.why}</p>
          <ul className="divide-y divide-border border border-border text-xs">
            {list.older.map((job) => (
              <li key={job.jobId} className="flex flex-wrap justify-between gap-2 px-3 py-2"><Link className="underline" href={job.href}>{job.title}</Link><span className="text-muted-foreground">{day(job.startedAt)}</span></li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

/** Every file imported here, what it did, and the way back. */
export default function PastImportsPage() {
  return <ViewFrame title="Past imports" description="What each file created and changed. Undo a whole file or one part of it."><Suspense fallback={<LoadingRows />}><PastImports /></Suspense></ViewFrame>;
}
