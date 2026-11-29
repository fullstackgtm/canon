"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useMutation, usePaginatedQuery, useQuery } from "convex/react";
import { Users } from "lucide-react";
import { api } from "../../../../../convex/_generated/api";
import type { Id } from "../../../../../convex/_generated/dataModel";
import { EmptyState, LoadingRows, ViewFrame } from "@/components/dashboard";
import { SelectField } from "@/components/ui/select";
import { getErrorMessage } from "@/lib/utils";
import { LinkedInTabs } from "../linkedin-tabs";

const PAGE_SIZE = 6;
const INTEGRATION = "/dashboard/integrations/linkedin";

export default function LinkedInNetworkPage() {
  const summary = useQuery(api.linkedinNetworkColleagues.summary);
  const ensureIndexed = useMutation(api.linkedinNetworkColleagues.ensureIndexed);
  const [memberId, setMemberId] = useState<Id<"users">>();
  const [failure, setFailure] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const selected = summary?.mappedMembers.find((member) => member.userId === memberId)?.userId;

  const needsIndex = !!summary?.mappedMembers.length && !summary.generation && !summary.indexing;
  const indexing = !!summary?.indexing;
  useEffect(() => {
    if (!needsIndex && !indexing) return;
    let cancelled = false;
    const kick = () => void ensureIndexed({}).catch((error: unknown) => {
      if (!cancelled) setFailure(getErrorMessage(error));
    });
    kick();
    // While a build runs, nudge it periodically; the server restarts a build whose steps have stalled.
    const timer = indexing ? setInterval(kick, 60_000) : undefined;
    return () => { cancelled = true; if (timer) clearInterval(timer); };
  }, [ensureIndexed, needsIndex, indexing, attempt]);

  return (
    <ViewFrame title="LinkedIn" actions={[{ id: "linkedin-integrations", label: "LinkedIn integration", href: INTEGRATION }]}>
      <LinkedInTabs current="network" />
      <section aria-labelledby="linkedin-network-heading">
        <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold" id="linkedin-network-heading">Network</h2>
            {summary && <p className="mt-1 text-sm text-muted-foreground">
              {summary.mappedMembers.length} of {summary.totalMembers} members mapped
            </p>}
          </div>
          {!!summary?.mappedMembers.length && (
            <SelectField aria-label="Filter by member" value={selected ?? ""} onValueChange={(id) => setMemberId(id ? id as Id<"users"> : undefined)}
              options={[{ value: "", label: "All mapped members" }, ...summary.mappedMembers.map((member) => ({ value: member.userId, label: member.name }))]} />
          )}
        </div>
        {!summary ? <LoadingRows /> : summary.mappedMembers.length === 0 ? (
          <EmptyState icon={Users} title="No networks mapped yet" description="Map your network to find connections you worked with."
            action={{ label: "Go to LinkedIn integration", href: INTEGRATION }} />
        ) : summary.generation ? (
          <>
            {summary.indexing && <p className="mb-3 text-sm text-muted-foreground" role="status">Updating colleague rankings…</p>}
            <Colleagues key={summary.generation} generation={summary.generation} memberId={selected} />
          </>
        ) : failure && !summary.indexing ? (
          <div className="border border-border p-4" role="alert">
            <p className="mb-3 text-sm">{failure}</p>
            <button type="button" className="view-action" onClick={() => { setFailure(undefined); setAttempt(attempt + 1); }}>Retry</button>
          </div>
        ) : (
          <p className="text-sm text-muted-foreground" role="status">Finding colleagues in mapped networks…</p>
        )}
      </section>
    </ViewFrame>
  );
}

function Colleagues({ generation, memberId }: { generation: number; memberId?: Id<"users"> }) {
  const rows = usePaginatedQuery(api.linkedinNetworkColleagues.list, { generation, ...(memberId ? { memberId } : {}) }, { initialNumItems: PAGE_SIZE });

  // Rows for departed members or removed connections are filtered on read and can empty a page; keep loading.
  const emptyPage = !rows.results.length && rows.status === "CanLoadMore";
  useEffect(() => { if (emptyPage) rows.loadMore(PAGE_SIZE); }, [emptyPage, rows]);

  if (rows.status === "LoadingFirstPage") return <LoadingRows />;
  if (!rows.results.length && rows.status === "Exhausted") return (
    <EmptyState icon={Users} title="No shared jobs found" description="A colleague appears when a member’s connection shares at least three months at the same LinkedIn company." />
  );
  return (
    <>
      <div className="overflow-x-auto border border-border">
        <table className="w-full text-left text-sm" aria-label="LinkedIn colleagues">
          <thead className="bg-muted/40 text-xs text-muted-foreground">
            <tr>
              <th className="px-3 py-2 font-medium" scope="col">Person</th>
              <th className="px-3 py-2 font-medium" scope="col">Connected through</th>
              <th className="px-3 py-2 font-medium" scope="col">Shared company</th>
              <th className="px-3 py-2 text-right font-medium" scope="col">Overlap</th>
              <th className="px-3 py-2 text-right font-medium" scope="col" aria-sort="descending">Score</th>
            </tr>
          </thead>
          <tbody>
            {rows.results.map((row) => (
              <tr key={row.id} className="border-t border-border">
                <td className="px-3 py-2 font-medium">
                  <Link href={`https://www.linkedin.com/in/${encodeURIComponent(row.publicIdentifier)}`} target="_blank" rel="noreferrer" className="hover:underline">{row.name}</Link>
                </td>
                <td className="px-3 py-2">{row.memberName}</td>
                <td className="px-3 py-2">{row.company}</td>
                <td className="whitespace-nowrap px-3 py-2 text-right tabular-nums">{row.months} mo</td>
                <td className="px-3 py-2 text-right tabular-nums">{row.score.toPrecision(3)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {rows.status !== "Exhausted" && (
        <button type="button" className="view-action mt-3" disabled={rows.status === "LoadingMore"} onClick={() => rows.loadMore(PAGE_SIZE)}>
          {rows.status === "LoadingMore" ? "Loading…" : "Load more"}
        </button>
      )}
    </>
  );
}
