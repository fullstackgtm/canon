"use client";

/** A search at picked accounts, company by company: who was found, why each fits, and what to do where nobody was. */
import { useMemo, useState } from "react";
import { useQueries, type RequestForQueries } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { Check } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import type { Selection } from "../../../convex/lib/staging";
import { LoadingRows } from "@/components/dashboard";
import { plural } from "@/lib/plural";
import { FIND_PEOPLE_ID } from "@/components/crm/company-people";
import { recordHref } from "@/components/records/record-target";
import { RecordLink } from "@/components/records/record-context";
import { SafeExternalLink } from "@/components/ui/safe-external-link";
import { cn, getErrorMessage } from "@/lib/utils";
import { Sources, useTicks } from "./review-list";

type Page = NonNullable<FunctionReturnType<typeof api.staging.byCompany>>;
type Found = Page["companies"][number];
/** People listed at a company before "Show all". */
const FIRST = 5;

export function ReviewCompanies({ jobId, selection, searching, unfinished, canChoose, onBusy }: {
  jobId: Id<"backgroundJobs">; selection: Selection;
  /** Results are still coming in, so an empty company isn't empty yet. */
  searching: boolean;
  /** Part of the search never answered, so "nobody found" would be a guess. */
  unfinished: boolean;
  canChoose: boolean; onBusy: (busy: boolean) => void;
}) {
  const [starts, setStarts] = useState([0]);
  const queries = useMemo<RequestForQueries>(() => Object.fromEntries(starts.map((from) => [from, { query: api.staging.byCompany, args: { jobId, selection, from } }])), [jobId, selection, starts]);
  const results = useQueries(queries) as Record<string, Page | null | undefined | Error>;
  const { saving, tick } = useTicks(jobId, selection, onBusy);
  const pages = starts.map((from) => results[from]);
  const error = pages.find((page) => page instanceof Error);
  if (error) return <p role="alert" className="text-sm text-destructive">The list didn&apos;t load: {getErrorMessage(error)}</p>;
  const loaded = pages.filter((page): page is Page => Boolean(page) && !(page instanceof Error));
  if (!loaded.length) return <LoadingRows />;
  const next = loaded.length === starts.length ? loaded[loaded.length - 1].next : null;
  return (
    <div className="grid gap-3">
      {loaded.flatMap((page) => page.companies).map((company) => <Company key={company.id} company={company} searching={searching} unfinished={unfinished} canChoose={canChoose} saving={saving} tick={tick} />)}
      {next !== null && <button type="button" className="view-action w-fit" onClick={() => setStarts([...starts, next])}>Show more companies</button>}
    </div>
  );
}

function Company({ company, searching, unfinished, canChoose, saving, tick }: { company: Found; searching: boolean; unfinished: boolean; canChoose: boolean; saving: boolean; tick: ReturnType<typeof useTicks>["tick"] }) {
  const [all, setAll] = useState(false);
  const fresh = company.people.filter((p) => !p.existing);
  const kept = fresh.filter((p) => p.kept).length;
  const shown = all ? company.people : company.people.slice(0, FIRST);
  const box = "size-4 shrink-0 accent-primary";
  return (
    <section aria-label={company.name} className="border border-border">
      <div className="flex items-center gap-3 bg-muted/50 px-3 py-2 text-sm">
        {/* Past the ones listed, one tick can't speak for everyone. */}
        {canChoose && fresh.length > 0 && !company.more && (
          <input type="checkbox" className={box} disabled={saving} checked={kept === fresh.length} aria-label={`Keep everyone new at ${company.name}`}
            ref={(el) => { if (el) el.indeterminate = kept > 0 && kept < fresh.length; }} onChange={() => void tick(fresh, kept !== fresh.length)} />
        )}
        <h2 className="min-w-0 flex-1 break-words"><RecordLink object="account" id={company.id} recordName={company.name} className="font-medium hover:underline">{company.name}</RecordLink>
          <span className="ml-2 text-xs text-muted-foreground">{company.domain}</span></h2>
        {fresh.length > 0 && <span className="text-xs whitespace-nowrap tabular-nums text-muted-foreground">{kept} of {fresh.length} chosen</span>}
      </div>
      {!fresh.length && (
        <div className="border-t border-border px-3 py-2.5 text-sm">
          {searching ? <p className="text-muted-foreground">Searching…</p> : <>
            <p>{company.people.length ? "Nobody new: everyone found is already in your CRM." : company.found ? "Nobody in the groups you picked." : unfinished ? "The search didn't finish here." : "Nobody found in these roles."}</p>
            <a className="underline underline-offset-2" href={`${recordHref("account", company.id)}#${FIND_PEOPLE_ID}`}>Search its website, or add someone you know there</a>
          </>}
        </div>
      )}
      <ul>
        {shown.map((p) => (
          <li key={p.id} className={cn("flex gap-3 border-t border-border px-3 py-2.5 text-sm", !p.kept && "bg-muted/30 text-muted-foreground")}>
            {canChoose && (p.existing ? <span aria-hidden className="w-4 shrink-0" /> : (
              <label className="-my-2.5 -ml-3 flex cursor-pointer items-start py-3 pl-3 md:items-center">
                <input type="checkbox" className={box} disabled={saving} checked={p.kept} onChange={() => void tick([p], !p.kept)} aria-label={`Keep ${p.fullName ?? "Unnamed"}`} />
              </label>
            ))}
            <div className="grid min-w-0 flex-1 gap-x-3 gap-y-0.5 md:grid-cols-[minmax(0,1fr)_minmax(0,1.3fr)_minmax(0,1.3fr)] md:items-center">
              <span className="min-w-0 font-medium break-words"><SafeExternalLink className="hover:underline" href={p.linkedinUrl} fallback={p.fullName ?? "Unnamed"}>{p.fullName ?? "Unnamed"}</SafeExternalLink></span>
              <span className="min-w-0 break-words">{p.title ?? "No title"}</span>
              <span className="min-w-0 text-xs break-words text-muted-foreground">
                {p.existing ? "Already in your CRM, so not added again" : <>{p.fits && <Check aria-hidden className="mr-1 inline size-3.5 text-primary" />}{p.why}</>}
              </span>
              <Sources of={p.discoverySources} />
            </div>
          </li>
        ))}
      </ul>
      {company.people.length > shown.length && (
        <div className="border-t border-border px-3 py-1.5"><button type="button" className="text-xs font-medium text-primary underline-offset-2 hover:underline" onClick={() => setAll(true)}>Show all {company.people.length} people</button></div>
      )}
      {company.more && (all || company.people.length <= FIRST) && <p className="border-t border-border px-3 py-2 text-xs text-muted-foreground">More than {plural(company.people.length, "person", "people")} here. Open People above to see everyone.</p>}
    </section>
  );
}
