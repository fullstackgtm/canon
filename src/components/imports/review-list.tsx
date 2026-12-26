"use client";

/** Every company or person a review lists, a page at a time, each with its tick and the facts that match the search. */
import { useMemo, useState } from "react";
import { useMutation, useQueries, type RequestForQueries } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { Check, Loader2 } from "lucide-react";
import { TITLE_EVIDENCE } from "../../../convex/lib/tam/investigation";
import { api } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import type { Choice, Selection, StagedKind } from "../../../convex/lib/staging";
import type { Fit, StagedFit, StagedFacts } from "../../../convex/lib/stagedFit";
import { titleCase } from "@/components/crm/icp-fields";
import { LoadingRows } from "@/components/dashboard";
import { SafeExternalLink } from "@/components/ui/safe-external-link";
import { toast } from "@/lib/toast";
import { cn, getErrorMessage } from "@/lib/utils";

/** Save ticks as they are made, showing them at once in every list of the review. */
export function useTicks(jobId: Id<"backgroundJobs">, selection: Selection, onBusy: (busy: boolean) => void) {
  const [saving, setSaving] = useState(false);
  const choose = useMutation(api.staging.choose);
  async function tick(changed: ReadonlyArray<{ id: Id<"stagedRecords">; kept: boolean }>, keep: boolean) {
    const ids = changed.filter((row) => row.kept !== keep).map((row) => row.id);
    if (!ids.length) return;
    setSaving(true);
    onBusy(true);
    try {
      for (let i = 0; i < ids.length; i += CHOOSE) {
        const some = new Set(ids.slice(i, i + CHOOSE));
        const shown = <T extends { id: Id<"stagedRecords">; kept: boolean }>(rows: T[]) => rows.map((row) => (some.has(row.id) ? { ...row, kept: keep } : row));
        await choose.withOptimisticUpdate((store) => {
          for (const { args, value } of store.getAllQueries(api.staging.rows)) {
            if (value && args.jobId === jobId) store.setQuery(api.staging.rows, args, { ...value, rows: shown(value.rows) });
          }
          for (const { args, value } of store.getAllQueries(api.staging.byCompany)) {
            if (value && args.jobId === jobId) store.setQuery(api.staging.byCompany, args, { ...value, companies: value.companies.map((c) => ({ ...c, people: shown(c.people) })) });
          }
        })({ jobId, ids: [...some], keep, selection });
      }
    } catch (cause) {
      toast.error(getErrorMessage(cause));
    } finally {
      setSaving(false);
      onBusy(false);
    }
  }
  return { saving, tick };
}

type Page = FunctionReturnType<typeof api.staging.rows>;
const PAGE = 50;
const CHOOSE = 100;
/** A row's columns on a wide screen. */
const COLUMNS: Record<StagedKind, string> = {
  contact: "md:grid-cols-[minmax(0,1.3fr)_minmax(0,1.6fr)_minmax(0,1.3fr)_minmax(0,1.2fr)_6rem_minmax(0,1fr)]",
  account: "md:grid-cols-[minmax(0,2fr)_minmax(0,1.4fr)_6rem_minmax(0,1fr)]",
};

/** Page through the list. A page can come back short of what was asked for while more follows, so it reads on until it has enough. */
function useRows(jobId: Id<"backgroundJobs">, kind: StagedKind, selection: Selection, show: Choice | undefined) {
  const [wanted, setWanted] = useState(PAGE);
  const [cursors, setCursors] = useState<Array<Id<"stagedRecords"> | null>>([null]);
  const queries = useMemo<RequestForQueries>(() => Object.fromEntries(cursors.map((cursor) => [
    cursor ?? "first", { query: api.staging.rows, args: { jobId, kind, selection, limit: PAGE, ...(show ? { show } : {}), ...(cursor ? { cursor } : {}) } },
  ])), [cursors, jobId, kind, selection, show]);
  const results = useQueries(queries) as Record<string, Page | undefined | Error>;
  const pages = cursors.map((cursor) => results[cursor ?? "first"]);
  const error = pages.find((page) => page instanceof Error) ?? null;
  const loaded = pages.filter((page): page is Page => page !== undefined && !(page instanceof Error));
  const rows = [...new Map(loaded.flatMap((page) => page.rows).map((row) => [row.id, row])).values()];
  // Pages follow each other: when a tick changes where one ends, the next starts from there.
  const moved = pages.findIndex((page, i) => page !== undefined && !(page instanceof Error) && i + 1 < cursors.length && page.next !== cursors[i + 1]);
  const last = pages[pages.length - 1];
  const next = last && !(last instanceof Error) ? last.next : null;
  if (moved >= 0) {
    const at = (pages[moved] as Page).next;
    setCursors([...cursors.slice(0, moved + 1), ...(at ? [at] : [])]);
  } else if (next && rows.length < wanted) setCursors([...cursors, next]);
  return { rows, error, loading: !error && (last === undefined || (next !== null && rows.length < wanted)), more: next !== null, showMore: () => setWanted(rows.length + PAGE) };
}

function Fact({ value, fit, className }: { value: string; fit: Fit; className?: string }) {
  return (
    <span className={cn("min-w-0 break-words", fit === "unknown" && "text-muted-foreground", className)}>
      {fit === "match" && <Check aria-hidden className="mr-1 inline size-3.5 text-primary" />}
      {value}
      {fit === "match" && <span className="sr-only"> (matches)</span>}
      {fit === "miss" && <span className="ml-1 text-xs whitespace-nowrap text-muted-foreground">not a match</span>}
    </span>
  );
}

const SOURCE_KINDS: Record<string, string> = { found: "Found on", industry: "Industry from", country: "Country from", employees: "Employees from", role: "Named on", email: "Email from" };
const hostOf = (url: string) => { try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return "the page"; } };

/** The pages a search on the web read this on, each with the words that say it. */
export function Sources({ of }: { of: ReadonlyArray<{ kind: string; url: string; quote: string }> }) {
  if (!of.length) return null;
  return (
    <div className="mt-2 grid max-w-2xl gap-2 text-xs text-muted-foreground md:col-span-full">
      {of.map((source, i) => (
        <blockquote key={i} className="min-w-0 border-l-2 border-primary/30 pl-2 break-words">
          {source.kind === "people_phrase" ? TITLE_EVIDENCE : <>{SOURCE_KINDS[source.kind] ?? "Source:"} <SafeExternalLink href={source.url} className="underline">{hostOf(source.url)}</SafeExternalLink></>}<p className="mt-0.5">{source.quote}</p>
        </blockquote>
      ))}
    </div>
  );
}

export function ReviewList({ jobId, kind, selection, show, fitOf, canChoose, onBusy, empty }: {
  jobId: Id<"backgroundJobs">; kind: StagedKind; selection: Selection; show: Choice | undefined;
  fitOf: (facts: StagedFacts) => StagedFit;
  canChoose: boolean;
  /** A tick is being saved: the totals are not final until it is. */
  onBusy: (busy: boolean) => void;
  empty: string;
}) {
  const { rows, error, loading, more, showMore } = useRows(jobId, kind, selection, show);
  const { saving, tick } = useTicks(jobId, selection, onBusy);
  const kept = rows.filter((row) => row.kept).length;

  if (error) return <p role="alert" className="text-sm text-destructive">The list didn&apos;t load: {getErrorMessage(error)}</p>;
  if (loading && !rows.length) return <LoadingRows />;
  if (!rows.length) return <p className="border border-border px-3 py-4 text-sm text-muted-foreground">{empty}</p>;
  const heads = kind === "contact" ? ["Name", "Title", "Company", "Industry", "Employees", "Country"] : ["Company", "Industry", "Employees", "Country"];
  const box = "size-4 shrink-0 accent-primary";
  return (
    <div className="border border-border">
      <div className="flex items-center gap-3 bg-muted/50 px-3 py-2 text-xs font-medium text-muted-foreground">
        {canChoose && (
          <label className="flex items-center gap-3">
            <input type="checkbox" className={box} disabled={saving} checked={kept === rows.length}
              ref={(el) => { if (el) el.indeterminate = kept > 0 && kept < rows.length; }}
              onChange={() => void tick(rows, kept !== rows.length)} aria-label={`Keep the ${rows.length} listed`} />
            <span className="md:hidden">Keep the {rows.length} listed</span>
          </label>
        )}
        <div className={cn("hidden min-w-0 flex-1 gap-3 md:grid", COLUMNS[kind])}>{heads.map((head) => <span key={head}>{head}</span>)}</div>
      </div>
      <ul>
        {rows.map((row) => {
          const fit = fitOf(row);
          const name = kind === "contact" ? row.fullName ?? "Unnamed" : row.company ?? row.domain ?? "Unnamed";
          const known = row.existing && <span className="ml-2 border border-border px-1 text-xs font-normal whitespace-nowrap text-muted-foreground">in your CRM</span>;
          return (
            <li key={row.id} className={cn("flex gap-3 border-t border-border px-3 py-2.5 text-sm", !row.kept && "bg-muted/30 text-muted-foreground")}>
              {canChoose && (
                <label className="-my-2.5 -ml-3 flex cursor-pointer items-start py-3 pl-3 md:items-center">
                  <input type="checkbox" className={box} disabled={saving} checked={row.kept} onChange={() => void tick([row], !row.kept)} aria-label={`Keep ${name}`} />
                </label>
              )}
              <div className={cn("grid min-w-0 flex-1 gap-x-3 gap-y-0.5 md:items-center", COLUMNS[kind])}>
                {kind === "contact" ? (
                  <>
                    <span className="min-w-0 font-medium break-words"><SafeExternalLink className="hover:underline" href={row.linkedinUrl} fallback={name}>{name}</SafeExternalLink>{known}</span>
                    <Fact value={row.title ?? "No title"} fit={fit.title} />
                    <span className="min-w-0 break-words">{row.company}{row.domain && row.domain !== row.company && <span className="block text-xs text-muted-foreground">{row.domain}</span>}</span>
                  </>
                ) : (
                  <div className="min-w-0 break-words">
                    <span className="font-medium">{name}</span>{known}
                    {row.domain && row.domain !== name && <span className="block text-xs text-muted-foreground">{row.domain}</span>}
                  </div>
                )}
                {/* On a phone the company's facts share a line; on a wide screen each has its column. */}
                <span className="flex min-w-0 flex-wrap gap-x-3 text-xs md:contents md:text-sm">
                  <Fact value={row.industry ? titleCase(row.industry) : "Industry unknown"} fit={row.industry ? fit.industry : "unknown"} className="md:text-sm" />
                  <Fact value={row.employees === null ? "Size unknown" : row.employees.toLocaleString("en-US")} fit={row.employees === null ? "unknown" : fit.employees} className="tabular-nums md:text-sm" />
                  <Fact value={row.country ? titleCase(row.country) : "Country unknown"} fit={row.country ? fit.country : "unknown"} className="md:text-sm" />
                </span>
                <Sources of={row.discoverySources} />
              </div>
            </li>
          );
        })}
      </ul>
      {(more || loading) && (
        <div className="border-t border-border p-2 text-center">
          <button type="button" disabled={loading} onClick={showMore} className="view-action">{loading && <Loader2 className="size-3.5 animate-spin" />}{loading ? "Loading more…" : `Show ${PAGE} more`}</button>
        </div>
      )}
    </div>
  );
}
