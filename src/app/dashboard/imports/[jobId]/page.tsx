"use client";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import { useParams, usePathname, useRouter, useSearchParams } from "next/navigation";
import { useAction, useMutation, useQuery } from "convex/react";
import { Inbox, Loader2 } from "lucide-react";
import { api } from "../../../../../convex/_generated/api";
import type { FunctionReturnType } from "convex/server";
import type { Doc, Id } from "../../../../../convex/_generated/dataModel";
import { LEVELS } from "../../../../../convex/lib/addRecords";
import { NONE, facetOf, hasKeywords, needsCount, selects, totalsOf, type FacetDim, type Keywords, type Selection, type StagedKind, type Terms } from "../../../../../convex/lib/staging";
import { fitChecker } from "../../../../../convex/lib/stagedFit";
import { REGIONS, SIZE_BANDS } from "../../../../../modules/kernel/dimensions";
import { EmptyState, LoadingRows, ViewFrame } from "@/components/dashboard";
import { TagInput } from "@/components/crm/icp-fields";
import { JobPhaseBars } from "@/components/job-phase-bars";
import { toast } from "@/lib/toast";
import { cn, getErrorMessage } from "@/lib/utils";
import { buyersPhrase, countryNames, oneOf, sizesPhrase } from "@/components/crm/add-records/phrases";
import { plural } from "@/lib/plural";
import { BuyersAtAccounts } from "@/components/crm/buyers-at-accounts";
import { ReviewCompanies } from "@/components/imports/review-companies";
import { ReviewList } from "@/components/imports/review-list";
import { emptySpec } from "../../../../../convex/lib/icps";
import { industryLabel } from "../../../../../modules/kernel/industries";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { useViewerSession } from "@/components/shell/viewer-session";
import { useCurrentVisit } from "@/lib/use-current-visit";
import { viewerToast } from "@/lib/viewer-toast";

const FACETS: Array<{ dim: FacetDim; label: string; of: "people" | "companies" }> = [
  { dim: "seniority", label: "Seniority", of: "people" },
  { dim: "department", label: "Department", of: "people" },
  { dim: "region", label: "Region", of: "companies" },
  { dim: "industry", label: "Industry", of: "companies" },
  { dim: "sizeBand", label: "Company size", of: "companies" },
];

function keyLabel(dim: FacetDim, key: string): string {
  if (key === NONE) return dim === "seniority" || dim === "department" ? "Other titles" : "Unknown";
  if (dim === "seniority") return LEVELS.find((l) => l.value === key)?.label ?? key;
  if (dim === "region") return REGIONS.find((r) => r.key === key)?.label ?? key;
  if (dim === "sizeBand") return `${SIZE_BANDS.find((b) => b.key === key)?.label ?? key} employees`;
  return key;
}

const day = (at: number) => new Date(at).toLocaleDateString(undefined, { month: "long", day: "numeric" });
const fmt = (n: number) => n.toLocaleString("en-US");
const button = "border border-border px-3 py-1.5 text-xs font-medium hover:bg-muted disabled:opacity-50";
const primary = "flex items-center gap-2 bg-primary px-4 py-2 text-xs font-medium text-primary-foreground hover:bg-primary/85 disabled:opacity-50";

const recordsOf = (accounts: number, contacts: number) =>
  [accounts || !contacts ? plural(accounts, "company", "companies") : "", contacts ? plural(contacts, "person", "people") : ""].filter(Boolean).join(" and ");

type Run = NonNullable<FunctionReturnType<typeof api.staging.run>>;

/** What the search asked for, in a line. */
function askedLine({ market, persona }: NonNullable<Run["asked"]>): string {
  return [
    market.industries.length ? oneOf(market.industries.map(industryLabel), "") : "Any industry",
    market.employeeBands.length ? `${sizesPhrase(market.employeeBands)} employees` : "",
    market.countries.length ? oneOf(countryNames(market.countries), "") : "",
    buyersPhrase(persona),
  ].filter(Boolean).join(" · ");
}

/** The accounts a person picked and who they looked for there, to look for someone else at all of them. */
function OtherRoles({ run, label = "Look for other roles" }: { run: Run; label?: string }) {
  if (!run.companies || !run.asked) return null;
  return <BuyersAtAccounts ids={run.companies.map((c) => c.id)} label={label} spec={{ ...emptySpec(), persona: run.asked.persona }} />;
}

/** Where to search again: the ICP's own search when the results came from one. */
function SearchAgain({ fill, icp, label }: { fill: { status: string; retryAt?: number; origin?: Doc<"backgroundJobs">["fillOrigin"] }; icp?: Run["icp"]; label?: string }) {
  if ((!label && fill.status !== "failed") || fill.retryAt || !fill.origin) return null;
  const [href, text] = icp ? [`/dashboard/accounts?fill=${encodeURIComponent(icp.key)}`, `Change the search for ${icp.name}`] : {
    icp: ["/dashboard/icps", "Open ICPs to search again"],
    accounts: ["/dashboard/accounts?fill=new", "Search again"],
    people: ["/dashboard/contacts", "Add people again"],
  }[fill.origin];
  return <Link className="block w-fit underline underline-offset-2" href={href}>{label ?? text}</Link>;
}

/** Review what a search found: see every company and person, then add the ones you keep. */
export default function ImportPage() {
  const { jobId } = useParams<{ jobId: string }>();
  const run = useQuery(api.staging.run, { jobId: jobId as Id<"backgroundJobs"> });
  if (run === undefined) return <ViewFrame title="Review"><LoadingRows /></ViewFrame>;
  if (run === null) return <DirectImport jobId={jobId as Id<"backgroundJobs">} />;
  return <Review key={jobId} jobId={jobId as Id<"backgroundJobs">} run={run} />;
}

/** An import that adds straight to the CRM has nothing to review. */
function DirectImport({ jobId }: { jobId: Id<"backgroundJobs"> }) {
  const direct = useQuery(api.addRecords.directFill, { jobId });
  if (direct === undefined) return <ViewFrame title="Review"><LoadingRows /></ViewFrame>;
  if (direct === null) return <ViewFrame title="Review"><EmptyState icon={Inbox} title="Nothing to review here" description="These results were deleted or belong to another workspace." action={{ label: "Open accounts", href: "/dashboard/accounts" }} /></ViewFrame>;
  return (
    <ViewFrame title={direct.title}>
      <div className="space-y-3 border border-border bg-card p-4 text-sm">
        <p>{direct.detail ?? (direct.status === "completed" ? "Import complete." : direct.status === "failed" ? "Import failed." : "Import in progress.")}</p>
        {direct.retryAt && <p>Will try again at {new Date(direct.retryAt).toLocaleString()}.</p>}
        <JobPhaseBars phases={direct.phases} />
        <SearchAgain fill={direct} />
        <Link className="underline" href="/dashboard/contacts">Open contacts</Link>
      </div>
    </ViewFrame>
  );
}

function Review({ jobId, run }: { jobId: Id<"backgroundJobs">; run: Run }) {
  const [selection, setSelection] = useState<Selection>(() => (run.selection as Selection | null) ?? (run.newOnly ? { existing: "new" } : {}));
  const [busy, setBusy] = useState(false);
  const [ticking, setTicking] = useState(false);
  const [view, setView] = useState<StagedKind | "byCompany" | null>(null);
  const [show, setShow] = useState(false);
  const approve = useMutation(api.staging.approve);
  const saveSelection = useMutation(api.staging.saveSelection);
  const session = useViewerSession();
  const current = useCurrentVisit(session, usePathname(), useSearchParams().toString());
  const [confirmDialog, ask] = useConfirm();
  const router = useRouter();
  /** Not added yet, or only the ticked were, and the rest can still be. */
  const choosing = run.state === "ready" || run.open;
  const canChoose = run.canApprove && choosing;
  const picking = selection.only === "picked";

  // Ticks save as they are made. The groups and keywords save here, once the search is done and they can be.
  const written = useRef(JSON.stringify(selection));
  const [unsaved, setUnsaved] = useState(false);
  useEffect(() => {
    const next = JSON.stringify(selection);
    if (!canChoose || next === written.current) return;
    // What a tick means depends on this choice, so it saves before the first one can.
    const modeChanged = (JSON.parse(written.current) as Selection).only !== selection.only;
    const timer = setTimeout(() => {
      written.current = next;
      saveSelection({ jobId, selection }).then(() => setUnsaved(false), () => setUnsaved(true));
    }, modeChanged ? 0 : 400);
    return () => clearTimeout(timer);
  }, [canChoose, jobId, saveSelection, selection]);

  // Keywords and "only companies with a person you keep" aren't in the run's cells: count them over the records, and use those cells instead.
  const countSelection = useAction(api.staging.countSelection);
  const runCells = run.cells;
  // A count belongs to what it counted and to the run as it was: more results or another tick count again.
  const runSize = useMemo(() => runCells.reduce((n, c) => n + c.count, 0), [runCells]);
  const counts = useMemo<Selection | null>(() => !needsCount(selection) ? null : selection.accountsWithContacts ? selection : { keywords: selection.keywords }, [selection]);
  const countKey = counts ? JSON.stringify([counts, runSize, run.choices]) : "";
  type Counted = Awaited<ReturnType<typeof countSelection>>;
  const [counted, setCounted] = useState<({ key: string } & Counted) | { key: string; error: string } | null>(null);
  useEffect(() => {
    if (!countKey) return;
    let live = true;
    countSelection({ jobId, selection: (JSON.parse(countKey) as [Selection])[0] })
      .then((result) => live && setCounted({ key: countKey, ...result }))
      .catch((cause) => live && setCounted({ key: countKey, error: getErrorMessage(cause) }));
    return () => { live = false; };
  }, [countSelection, jobId, countKey]);
  const now = countKey && counted?.key === countKey ? counted : null;
  const countError = now && "error" in now ? now.error : null;
  const counting = Boolean(countKey) && !now;
  const cells = useMemo(() => (countKey ? now && "cells" in now ? now.cells : [] : runCells), [countKey, now, runCells]);

  const all = useMemo(() => totalsOf(runCells.map((c) => ({ ...c, out: 0 }))), [runCells]);
  const kept = useMemo(() => totalsOf(cells, selection), [cells, selection]);
  const ticked = useMemo(() => cells.reduce((n, c) => {
    if (picking) n[c.kind] += c.in ?? 0;
    else if (selects(c.kind, c.dims, selection)) n[c.kind] += c.out ?? 0;
    return n;
  }, { account: 0, contact: 0 }), [cells, picking, selection]);
  const fitOf = useMemo(() => fitChecker(run.asked), [run.asked]);

  // Whoever adds the records goes to them once they are in, unless they have moved on.
  const [adding, setAdding] = useState(false);
  const landing = run.approval ? `/dashboard/${run.approval.planned.contacts ? "contacts" : "accounts"}?import=${jobId}` : null;
  /** The latest add ended before everyone was in, so adding again finishes it. */
  const stopped = run.approval?.status === "failed";
  useEffect(() => {
    if (adding && run.state === "approved" && !stopped && landing) router.replace(landing);
  }, [adding, landing, router, run.state, stopped]);

  const listing = view ?? (run.companies ? "byCompany" : all.accounts && !all.contacts ? "account" : "contact");
  const kind = listing === "byCompany" ? "contact" : listing;
  /** What adding this choice adds, or what the search found. Picked accounts are already in the CRM, so only people count. */
  const say = (n: { accounts: number; contacts: number }) => (run.companies ? plural(n.contacts, "person", "people") : recordsOf(n.accounts, n.contacts));
  const toggle = (dim: FacetDim, key: string) => setSelection((s) => {
    const cur = new Set(s[dim] ?? []);
    if (!cur.delete(key)) cur.add(key);
    return { ...s, [dim]: cur.size ? [...cur] : undefined };
  });
  const narrowed = FACETS.some((f) => selection[f.dim]?.length) || (!run.companies && Boolean(selection.existing)) || hasKeywords(selection.keywords) || Boolean(selection.accountsWithContacts);
  const [narrowing] = useState(narrowed);
  const setTerms = (field: keyof Keywords, side: keyof Terms, values: string[]) => setSelection((s) => ({
    ...s, keywords: { ...s.keywords, [field]: { ...s.keywords?.[field], [side]: values } },
  }));

  async function onApprove() {
    setBusy(true);
    try {
      await approve({ jobId, selection, choices: run.choices, ...(counts ? { counted: { accounts: kept.accounts, contacts: kept.contacts } } : {}) });
      setAdding(true);
    } catch (cause) {
      toast.error(getErrorMessage(cause));
    } finally {
      setBusy(false);
    }
  }
  async function onDiscard() {
    if (!(await ask({ title: "Discard these results?", description: "Nothing here is added. Records already in your CRM stay.", confirmLabel: "Discard", destructive: true }))) return;
    if (!current()) return;
    setBusy(true);
    await session.run(
      (client) => client.mutation(api.staging.discard, { jobId }),
      () => {
        if (current()) router.push("/dashboard/accounts");
        else setBusy(false);
      },
      (cause) => {
        setBusy(false);
        void viewerToast(session).error(getErrorMessage(cause));
      },
    );
  }

  const empty = run.state === "ready" && !all.accounts && !all.contacts;
  /** A search at picked accounts with no one to choose: only the companies and what to do at each are left to show. */
  const nobody = Boolean(run.companies) && !all.contacts;
  const reviewable = !empty && (choosing || run.state === "collecting");
  const card = "mb-4 space-y-2 border border-border bg-card px-4 py-3 text-sm";
  const listed = show && picking ? { only: "picked" as const } : selection;
  return (
    <ViewFrame title={run.title} description={reviewable && run.asked ? `Searched for: ${run.companies ? buyersPhrase(run.asked.persona) : askedLine(run.asked)}` : undefined}>
      {confirmDialog}
      {run.state === "collecting" && (
        <div className={card} role="status">
          <p className="flex items-center gap-2"><Loader2 className="size-4 shrink-0 animate-spin" />{all.accounts || all.contacts ? "Still searching. Look through what is here; you can choose and add once it finishes." : "Searching. Results show here as they arrive."}</p>
          <p className="text-muted-foreground">You can leave this page. The search keeps going and stays in the jobs tray.</p>
          {run.fill && <JobPhaseBars phases={run.fill.phases} />}
        </div>
      )}
      {run.state === "ready" && run.companies && (
        <div role="status" className={cn(card, "flex flex-wrap items-center justify-between gap-3 space-y-0")}>
          <p>{run.unfinished ? `This search didn't finish, so people may be missing. ${run.unfinished} Nothing was charged.` : all.contacts ? "Not who you want? Look for other roles at the same companies." : "Nobody was found in these roles. Try others, or open a company to search its website."}{run.web && !run.unfinished && run.fill?.detail && <span className="mt-1 block text-muted-foreground">{run.fill.detail}</span>}</p>
          {run.canApprove && <OtherRoles run={run} label={run.unfinished ? "Search again" : undefined} />}
        </div>
      )}
      {run.state === "ready" && !run.companies && (empty || run.fill?.detail) && (
        <div role="status" className={card}>
          <p>{run.fill?.status === "failed" && <strong>The search failed. </strong>}{empty && !run.web && run.fill?.status !== "failed" ? "No companies or people matched this search. Try a wider one: more industries, sizes, places or job titles." : run.fill?.detail}</p>
          {!!run.passedOver && <p>{plural(run.passedOver, "person", "people")} left out because you passed on them before.</p>}
          {run.fill?.retryAt && <p>Canon tries again at {new Date(run.fill.retryAt).toLocaleString()}. You don&apos;t need to do anything.</p>}
          {run.fill && <SearchAgain fill={run.fill} icp={run.icp} label={empty ? "Change the search" : undefined} />}
          {empty && run.canDiscard && <button className={button} disabled={busy} onClick={() => void onDiscard()}>Discard</button>}
        </div>
      )}
      {run.approval && (
        <div className={card} role="status">
          <p className="flex items-center gap-2">
            {run.state === "approving" && <Loader2 className="size-4 shrink-0 animate-spin" />}
            {run.state === "approving" ? `Adding ${say(run.approval.planned)}…` : run.approval.detail ?? "Added."}
          </p>
          {run.state === "approving" && <p className="text-muted-foreground">{adding ? "You go to them as soon as they are in." : "They open here once they are in."}</p>}
          {stopped && <p>Try again below. What was already added is not added twice, and stays in your CRM even if you leave it out now.</p>}
          {run.state === "approved" && !stopped && landing && <Link className="view-action view-action-primary w-fit" href={landing}>See what was added</Link>}
          {run.open && <p className="text-muted-foreground">Everyone else this search found stays here until {day(run.expiresAt)}. {canChoose && !stopped ? "Tick more to add them too." : ""}</p>}
        </div>
      )}
      {(run.state === "discarding" || run.state === "discarded") && (
        <div className={cn(card, "text-muted-foreground")}>
          <p>{run.fill?.status === "failed" ? run.fill.detail : run.emptySummary ?? "These results were discarded. Records already in your CRM stay."}</p>
          {run.companies ? run.canApprove && <OtherRoles run={run} /> : run.fill && <SearchAgain fill={run.fill} icp={run.icp} label="Search again" />}
        </div>
      )}
      {reviewable && (all.accounts > 0 || all.contacts > 0) && (
        <>
          {/* What will be added stays in sight while the list scrolls. */}
          <div data-stays-in-sight className="sticky top-0 z-10 mb-4 flex flex-wrap items-center justify-between gap-3 border border-border bg-card px-4 py-3">
            <div className="min-w-0 text-sm" role="status">
              <div className="font-medium">
                {counting || ticking ? <span className="flex items-center gap-2"><Loader2 className="size-3 animate-spin" />Counting what you keep…</span>
                  : nobody ? `${run.state === "collecting" ? "Nobody yet" : "Nobody found"} at ${plural(run.companies?.length ?? 0, "company", "companies")}` : <>{say(kept)} chosen<span className="font-normal text-muted-foreground"> of {say(all)} found{run.companies && ` at ${plural(run.companies.length, "company", "companies")}`}{run.companies && all.existingContacts > 0 && `, ${fmt(all.existingContacts)} already in your CRM`}</span></>}
              </div>
              {countError && <div className="text-xs text-destructive">Couldn&apos;t count what you chose: {countError}</div>}
              {run.knowsExisting && kept.existingAccounts + kept.existingContacts > 0 && !counting && (
                <div className="text-xs text-muted-foreground">{recordsOf(kept.existingAccounts, kept.existingContacts)} of these {kept.existingAccounts + kept.existingContacts === 1 ? "is" : "are"} already in your CRM and only gain{kept.existingAccounts + kept.existingContacts === 1 ? "s" : ""} fields they&apos;re missing.</div>
              )}
              {unsaved && <div role="alert" className="text-xs text-destructive">Your groups and keywords didn&apos;t save. They will be gone if you reload this page.</div>}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {run.canDiscard && !run.open && <button className={button} disabled={busy} onClick={() => void onDiscard()}>Discard</button>}
              {run.canApprove && !nobody && (
                <button className={primary} disabled={busy || counting || ticking || Boolean(countError) || !choosing || (!kept.accounts && !kept.contacts)} onClick={() => void onApprove()}>
                  {busy && <Loader2 className="size-3 animate-spin" />}{kept.accounts || kept.contacts ? `Add ${say(kept)}` : "Choose who to add"}
                </button>
              )}
            </div>
          </div>
          {!run.canDiscard && <p className="mb-4 text-xs text-muted-foreground">You need permission to import, outside a member preview, to add or discard these.</p>}
          {run.canDiscard && !run.canApprove && <p className="mb-4 text-xs text-muted-foreground">These can match companies and people you can&apos;t see. Ask someone who sees every record to choose and add them.</p>}
          {run.truncated && <p className="mb-4 text-xs text-muted-foreground">There are more combinations here than the groups can show, so the numbers are partial.</p>}

          {!nobody && <><fieldset className="mb-4 grid gap-2 text-sm" disabled={!canChoose}>
            <legend className="sr-only">Which to add</legend>
            {([[undefined, "Add everything listed, except what I leave out"], ["picked", "Add only the ones I tick"]] as const).map(([only, text]) => (
              <label key={text} className="flex w-fit cursor-pointer items-center gap-2">
                <input type="radio" name="only" className="accent-primary" checked={selection.only === only} onChange={() => { setShow(false); setSelection((s) => ({ ...s, only })); }} />{text}
              </label>
            ))}
            <p className="text-xs text-muted-foreground">
              {run.companies ? "People already in your CRM are listed but never added again." : "Leaving out a company leaves out its people too, and keeping it again brings back those the groups below let through. Keeping a person keeps their company."}
              {picking ? ` Who you don't tick stays here until ${day(run.expiresAt)}, so you can come back and add more.${run.web || run.icp ? " Later searches can still bring them." : ""}`
                : run.web ? " Once you add your choice, the next search on a ChatGPT plan skips the companies and people you left out for 90 days." : run.icp && ` Once you add your choice, daily imports for ${run.icp.name} skip everyone you left out for 90 days.`}
            </p>
          </fieldset>

          <details className="mb-4 border border-border bg-card" open={narrowing}>
            <summary className="cursor-pointer px-3 py-2 text-sm font-medium">Narrow by group or keyword</summary>
            <div className="grid gap-4 border-t border-border p-3">
              <div className="flex flex-wrap items-center gap-2 text-sm">
                {/* What the CRM already has is matched against every record, so only a viewer who sees them all is told (CP14). */}
                {run.knowsExisting && !run.companies && <>
                  <span className="text-xs font-medium text-muted-foreground">Already in your CRM</span>
                  {([[undefined, "Include"], ["new", "New only"], ["existing", "Only those"]] as const).map(([value, label]) => (
                    <button key={label} aria-pressed={selection.existing === value} onClick={() => setSelection((s) => ({ ...s, existing: value }))}
                      className={cn(button, selection.existing === value && "bg-muted text-foreground")}>{label}</button>
                  ))}
                </>}
                {!picking && !run.companies && (
                  <label className="flex cursor-pointer items-center gap-2 md:ml-4">
                    <input type="checkbox" className="accent-primary" checked={Boolean(selection.accountsWithContacts)}
                      onChange={(e) => setSelection((s) => ({ ...s, accountsWithContacts: e.target.checked || undefined }))} />
                    Only companies with a person you keep
                  </label>
                )}
                {narrowed && <button className={cn(button, "ml-auto")} onClick={() => setSelection((s) => ({ ...(s.only && { only: s.only }), ...(run.companies && { existing: "new" as const }) }))}>Clear groups and keywords</button>}
              </div>
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                {([["title", "Title", "people"], ["company", "Company name or domain", "companies and their people"]] as const).map(([field, name, of]) => (
                  <div key={field} className="grid content-start gap-2">
                    <h3 className="flex justify-between text-xs font-medium text-muted-foreground"><span>{name}</span><span>{of}</span></h3>
                    <label className="grid gap-1 text-xs text-muted-foreground">Has any of
                      <TagInput label={`${name} has any of`} value={selection.keywords?.[field]?.include ?? []} onChange={(v) => setTerms(field, "include", v)} placeholder={field === "title" ? "VP, vice president… then Enter" : "bank, .io… then Enter"} />
                    </label>
                    <label className="grid gap-1 text-xs text-muted-foreground">Has none of
                      <TagInput label={`${name} has none of`} value={selection.keywords?.[field]?.exclude ?? []} onChange={(v) => setTerms(field, "exclude", v)} placeholder={field === "title" ? "assistant, intern… then Enter" : "staffing… then Enter"} />
                    </label>
                  </div>
                ))}
              </div>
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
                {FACETS.map((f) => (
                  <Facet key={f.dim} title={f.label} of={f.of} rows={facetOf(cells, f.dim, selection)} picked={selection[f.dim] ?? []}
                    empty={(f.of === "companies" ? all.accounts : all.contacts) ? `No ${f.of} in these groups.` : "Nothing yet."}
                    label={(key) => keyLabel(f.dim, key)} onToggle={(key) => toggle(f.dim, key)} />
                ))}
              </div>
            </div>
          </details></>}

          <div className="mb-2 flex flex-wrap items-center gap-2">
            {run.companies && <button aria-pressed={listing === "byCompany"} onClick={() => setView("byCompany")} className={cn(button, listing === "byCompany" && "bg-muted text-foreground")}>By company <span className="tabular-nums">{fmt(run.companies.length)}</span></button>}
            {([["contact", "People", all.contacts], ["account", "Companies", all.accounts]] as const).filter(([k]) => !run.companies || k === "contact").map(([k, label, n]) => (
              <button key={k} aria-pressed={listing === k} onClick={() => setView(k)} className={cn(button, listing === k && "bg-muted text-foreground")}>{label} <span className="tabular-nums">{fmt(n)}</span></button>
            ))}
            {listing !== "byCompany" && <label className="ml-auto flex cursor-pointer items-center gap-2 text-sm">
              <input type="checkbox" className="accent-primary" checked={show} onChange={(e) => setShow(e.target.checked)} />
              {picking ? "Show only the ones I ticked" : "Show only the ones I left out"}{!counting && ` (${fmt(ticked[kind])})`}
            </label>}
          </div>
          {listing === "byCompany" ? <ReviewCompanies jobId={jobId} selection={selection} searching={run.state === "collecting"} unfinished={Boolean(run.unfinished)} canChoose={canChoose} onBusy={setTicking} /> : <ReviewList key={JSON.stringify([kind, listed, show])} jobId={jobId} kind={kind} selection={listed} show={show ? (picking ? "in" : "out") : undefined}
            fitOf={fitOf} canChoose={canChoose} onBusy={setTicking}
            empty={show ? (picking ? "You haven't ticked any yet." : "You haven't left any out.") : narrowed ? "None match these groups and keywords. Clear some to see more." : `The search found no ${kind === "contact" ? "people" : "companies"}.`} />}
        </>
      )}
    </ViewFrame>
  );
}

function Facet({ title, of, rows, picked, empty, label, onToggle }: {
  title: string;
  empty: string;
  of: string;
  rows: Array<{ key: string; count: number }>;
  picked: string[];
  label: (key: string) => string;
  onToggle: (key: string) => void;
}) {
  const max = Math.max(1, ...rows.map((r) => r.count));
  return (
    <section className="border border-border bg-card p-3">
      <h2 className="mb-2 flex justify-between text-xs font-medium text-muted-foreground">
        <span>{title}</span><span>{of}</span>
      </h2>
      {rows.length === 0 && <p className="text-xs text-muted-foreground">{empty}</p>}
      <ul className="grid max-h-64 gap-1 overflow-y-auto">
        {rows.map((r) => {
          const on = picked.includes(r.key);
          return (
            <li key={r.key}>
              <label className="relative flex cursor-pointer items-center gap-2 px-1 py-0.5 text-sm">
                <span aria-hidden className="absolute inset-y-0 left-0 bg-primary/10" style={{ width: `${(r.count / max) * 100}%` }} />
                <input type="checkbox" className="relative" checked={on} onChange={() => onToggle(r.key)} aria-label={`${title}: ${label(r.key)}`} />
                <span className={`relative flex-1 truncate ${picked.length && !on ? "text-muted-foreground" : ""}`}>{label(r.key)}</span>
                <span className="relative text-xs tabular-nums">{fmt(r.count)}</span>
              </label>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
