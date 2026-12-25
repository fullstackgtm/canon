"use client";

import { useState } from "react";
import { useQuery } from "convex/react";
import { api } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";

/** What an import from another CRM left out, by row and name: rows that did not come in, then those that came in without something. */
export function LeftBehind({ jobId }: { jobId: Id<"backgroundJobs"> }) {
  const [pages, setPages] = useState([0]);
  return (
    <div className="text-xs">
      <ul className="max-h-72 overflow-y-auto border border-border" aria-label="Left out">
        {pages.map((page, i) => <Page key={page} jobId={jobId} page={page} onMore={i === pages.length - 1 ? (next) => setPages((all) => [...all, next]) : undefined} />)}
      </ul>
    </div>
  );
}

function Page({ jobId, page, onMore }: { jobId: Id<"backgroundJobs">; page: number; onMore?: (next: number) => void }) {
  const job = useQuery(api.csvImports.job, { jobId, page });
  if (job === undefined) return <li className="px-2 py-1 text-muted-foreground">Loading…</li>;
  if (!job || job.failuresWithheld) return <li className="px-2 py-1">Your role can&apos;t see the rows of this file.</li>;
  return (
    <>
      {job.failures.map((f, i) => (
        <li key={i} className="border-t border-border px-2 py-1 first:border-t-0">
          <span className="font-mono">Row {f.row}</span> {f.name && <span className="font-medium">{f.name}</span>}{" "}
          <span className={f.kind ? "text-muted-foreground" : "text-destructive"}>{f.kind === "warn" ? "Came in, but: " : "Left out: "}{f.message}</span>
        </li>
      ))}
      {onMore && job.nextPage !== null && <li className="border-t border-border"><button type="button" className="w-full px-2 py-2 text-left underline" onClick={() => onMore(job.nextPage!)}>Show more</button></li>}
    </>
  );
}
