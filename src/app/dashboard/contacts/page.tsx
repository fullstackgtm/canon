"use client";

import { JobChanges } from "@/components/crm/employment-check";
import { CapabilityGate } from "@/components/integration-gate";

import { useObjectLabels } from "@/components/records/object-labels";
import { CallSuggestions } from "@/components/crm/call-suggestions";
import { Suspense, useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { Users } from "lucide-react";
import { api } from "../../../../convex/_generated/api";
import type { Id } from "../../../../convex/_generated/dataModel";
import type { ContactRow } from "../../../../convex/lib/recordContract";
import { EmptyState, LoadingRows, ViewFrame, ReadFailure, SelectionBar } from "@/components/dashboard";
import { useSearchParams } from "next/navigation";
import { useDebouncedFilter, useListFilters, useVisitFilters } from "@/lib/list-filters";
import { useViewerSession } from "@/components/shell/viewer-session";
import { EmailOnFile } from "@/components/crm/find-contact-info";
import { useLookForMany } from "@/components/crm/reach-person";
import { useLookupLimitToast } from "@/components/crm/lookup-limit";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";
import { viewerToast } from "@/lib/viewer-toast";
import { actionCacheFor, actionKey, viewerHasUnrestrictedRecords } from "@/lib/action-cache";
import { getErrorMessage } from "@/lib/utils";
import { emailLookupLabel, lookedUp, type RevealOutcome } from "@/lib/bulkReveal";
import { AiCell, useContactAiFields, useContactAnswers } from "@/components/research/ai-cell";
import { ContactResearchMenu } from "@/components/research/research-menu";
import { AiFieldDialog } from "@/components/research/ai-field-dialog";
import { storedContactColumn, contactTableRows, contactQuickTestIds, type ContactTableControls } from "@/lib/contact-table";
import { BulkRevealDialog } from "./bulk-reveal-dialog";
import { AllFieldsLink } from "@/components/records/list-links";
import { ArchiveSelected, ArchivedLink } from "@/components/records/archive-records";
import { PhoneLink } from "@/components/records/fields";
import { openAddPerson } from "@/lib/open-add-person";
import { useFillTick, warmAddRecords } from "@/components/crm/add-records-dialog";
import { useListPageBlocks } from "@/components/records/list-page-blocks";
import { RecordLink, RecordQuickView, useRecordsSaved } from "@/components/records/record-context";
import { LandedBanner } from "@/components/imports/landed-banner";
import { UniverseChart } from "@/components/records/universe-chart";
import { countsByRank } from "../../../../convex/lib/committee";

/**
 * Orbit rings, centre outward: how senior a title reads (lib/committee.ts). Titles arrive with the first import, so a
 * fresh workspace already shows who in its book can sign and who can only use.
 */
const SENIORITY_RINGS = [
  { rank: 5, ring: { label: "C-level & founders", color: "var(--stage-6)" } },
  { rank: 4, ring: { label: "VPs", color: "var(--stage-5)" } },
  { rank: 3, ring: { label: "Directors & heads", color: "var(--stage-4)" } },
  { rank: 2, ring: { label: "Managers", color: "var(--stage-3)" } },
  { rank: 1, ring: { label: "Others", color: "var(--stage-1)" } },
];
import { refreshLimit, refreshRows } from "@/components/records/live-rows";
import { overlaidParty } from "@/components/records/hot-overlay";
import {
  addPending, addRereads, adoptStreams, afterRead, afterReread, flatRow, needsReread, nextExpiry, settleRereads, stillPending, streamOfRow, takeSaved, withPendingFlat,
  type PendingEdit, type Reread,
} from "@/components/records/pending-edits";
import { useDueReads } from "@/components/records/use-due-reads";
import { SafeExternalLink } from "@/components/ui/safe-external-link";

const DEFAULT_FILTERS = { q: "", sort: "", descending: "", field: "", query: "", missing: "" };
const FILTER_OPTIONS = { storageOnly: ["sort", "descending", "field", "query", "missing"] } as const;

export default function ContactsPage() {
  return (
    <Suspense fallback={<div className="p-4 sm:p-8"><LoadingRows /></div>}>
      <ContactsView />
    </Suspense>
  );
}

function ContactsView() {
  const listBlocks = useListPageBlocks("contacts", "Search name, title or email");
  const plural = useObjectLabels()("contact")!.pluralLabel;
  const viewer = useViewerSession();
  const sayLimit = useLookupLimitToast();
  const { me, mine } = useViewerSnapshot();
  const cacheable = viewerHasUnrestrictedRecords(mine);
  // After a review: only the people it added, on filters of their own, so remembered ones can't hide them.
  const importJob = useSearchParams().get("import");
  const kept = useListFilters("contacts", me?._id, DEFAULT_FILTERS, FILTER_OPTIONS);
  const visit = useVisitFilters(importJob, DEFAULT_FILTERS);
  const [state, setState] = importJob ? visit : kept;
  const q = useDebouncedFilter(state.q);
  const [finding, setFinding] = useState<Record<string, boolean>>({});
  const allowance = useQuery(api.usage.emailAllowance);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [bulkOpen, setBulkOpen] = useState(false);
  const [fieldOpen, setFieldOpen] = useState(false);
  const controls: ContactTableControls = { ...state, descending: state.descending === "true", missing: state.missing === "true" };

  const field = storedContactColumn(controls.field);
  const sort = storedContactColumn(controls.sort);
  const descending = !!sort && controls.descending;
  const missing = !!field && controls.missing;
  const needle = field && !missing ? controls.query.trim() : "";
  const settledNeedle = useDebouncedFilter(needle);
  const contains = field && !missing ? settledNeedle : "";
  const changing = q !== state.q || contains !== needle;
  const request = {
    q: q || undefined,
    column: field && (missing || contains) ? { field, contains, missing } : undefined,
    sort: sort ? { field: sort, descending } : undefined,
    ...(importJob ? { importJob: importJob as Id<"backgroundJobs"> } : {}),
  };
  const searchKey = JSON.stringify(request);
  const pageKey = actionKey("records.listContacts", request);

  // One lookup, shared by the row button and the bulk run: shows its answer on the row at once and returns what happened.
  async function lookUp(c: { id: string; accountId: string; ledgerVersion?: number }, name?: string): Promise<RevealOutcome | null> {
    if (!viewer.isActive()) return null;
    if (name !== undefined) setFinding((f) => ({ ...f, [c.id]: true }));
    let result: RevealOutcome | null = null;
    let failure: unknown;
    const outcome = await viewer.run(
      client => client.action(api.records.findEmail, { accountId: c.accountId, contactId: c.id }),
      r => {
        result = r;
        if (r.status !== "limit_reached") {
          const values = { ...(r.email ? { email: r.email } : {}), ...("emailStatus" in r && r.emailStatus ? { emailStatus: r.emailStatus } : {}) };
          if (Object.keys(values).length) setPending((p) => addPending(p, { id: c.id, values, version: r.version ?? 0, at: performance.now(), from: c.ledgerVersion ?? 0 }));
        }
        if (name === undefined) return;
        setFinding((f) => ({ ...f, [c.id]: false }));
        if (r.status === "not_found") void viewerToast(viewer).error(`No work email found for ${name}.`);
        if (r.status === "limit_reached") sayLimit(r);
      },
      cause => {
        failure = cause;
        if (name === undefined) return;
        setFinding((f) => ({ ...f, [c.id]: false }));
        void viewerToast(viewer).error(getErrorMessage(cause));
      },
    );
    if (name === undefined && outcome === "failed") throw failure;
    return result;
  }

  const session = useQuery(api.researchView.forMyOrg);
  const [rows, setRows] = useState<ContactRow[] | null>(null);
  // A worked person as they stand: an edit or a lookup shows before the projector writes it back, and other people's edits arrive live.
  // Edits and lookups shown before the live rows or a re-read have them (pending-edits.ts).
  const [pending, setPending] = useState<PendingEdit[]>([]);
  // Streams a save started for people listed with none (a first edit of a person nobody worked): followed live from its answer.
  const [adopted, setAdopted] = useState<ReadonlyMap<string, string>>(new Map());
  // Rows with a pending edit subscribe first, so one past the first 100 still gets its live row.
  const streams = useMemo(() => {
    const waiting = new Set(pending.map((e) => e.id));
    const first = (rows ?? []).filter((r) => waiting.has(r.id));
    return [...new Set([...first, ...(rows ?? []).slice(0, 100)].flatMap((r) => streamOfRow(r, adopted) ?? []))].slice(0, 100) as Id<"canonEntities">[];
  }, [rows, pending, adopted]);
  const live = useQuery(api.objects.hotRows, streams.length ? { streamIds: streams } : "skip");
  const overlay = useCallback((list: ContactRow[]) => {
    const byStream = new Map((live ?? []).flatMap((r) => (r ? [[r.streamId as string, r] as const] : [])));
    return list.map((row) => { const stream = streamOfRow(row, adopted); return overlaidParty(row, stream ? byStream.get(stream) : undefined); });
  }, [live, adopted]);
  const liveRows = useMemo(() => (rows ? overlay(rows) : null), [rows, overlay]);
  const shownRows = useMemo(() => liveRows?.map((row) => withPendingFlat(row, pending)) ?? null, [liveRows, pending]);
  const [names, setNames] = useState<Record<string, string>>({});
  const [total, setTotal] = useState(0);
  // Everyone the search matches by seniority, counted by the record service with the list; null while unknown or hidden.
  const [levels, setLevels] = useState<Record<string, number> | null>(null);
  const [read, setRead] = useState<{ kind: "loading" } | { kind: "ready" } | { kind: "failed"; message: string }>({ kind: "loading" });
  const [loadingMore, setLoadingMore] = useState(false);
  const [cursor, setCursor] = useState<string | null>(null);
  const requestId = useRef(0);
  const cancelRequests = useCallback(() => { requestId.current++; }, []);
  const fillTick = useFillTick();
  const [added, setAdded] = useState(0);
  const aiFields = useContactAiFields();
  const answers = useContactAnswers(rows?.map((row) => row.id), aiFields);
  const visibleRows = contactTableRows(shownRows ?? [], names, aiFields, answers, {
    ...controls, sort: sort ? "" : controls.sort, field: field ? "" : controls.field,
  });
  const selectedRows = visibleRows.filter((row) => selected.has(row.id));
  const noAddress = visibleRows.filter((row) => !row.email), noEmail = noAddress.filter((row) => !lookedUp(row));
  const selectionKey = JSON.stringify([searchKey, controls.field, controls.query, controls.missing]);
  const [selectedFor, setSelectedFor] = useState(selectionKey);
  if (selectedFor !== selectionKey) {
    setSelectedFor(selectionKey);
    setSelected(new Set());
  }

  const columns = [
    { key: "fullName", label: "Name" }, { key: "title", label: "Title" },
    { key: "account", label: "Account (loaded only)" }, { key: "email", label: "Email" },
    ...aiFields.map((field) => ({ key: `ai:${field.slug}`, label: `${field.label} (loaded only)` })),
  ];
  const toggle = (id: string) => setSelected((cur) => {
    const next = new Set(cur);
    if (!next.delete(id)) next.add(id);
    return next;
  });

  // A search loads the first page; anything else that adds contacts refreshes the loaded rows in place.
  const loaded = useRef<ContactRow[] | null>(null);
  const cursorRef = useRef(cursor);
  useLayoutEffect(() => {
    loaded.current = rows;
    cursorRef.current = cursor;
  }, [rows, cursor]);
  // The search the loaded rows answer: a refresh merges only into rows of the same search.
  const loadedFor = useRef<string | null>(null);
  /** Read the list; `quiet` (a pending edit's re-read) shows no loading line. Answers the rows it set, null when it set none. */
  async function load(refresh: boolean, quiet = false, after?: (rows: ContactRow[]) => void): Promise<ContactRow[] | null> {
    if (!viewer.isActive()) return null;
    const id = ++requestId.current;
    const inPlace = refresh && loadedFor.current === searchKey;
    if (!quiet) setRead({ kind: "loading" });
    let shown: ContactRow[] | null = null;
    const cache = actionCacheFor(viewer);
    const token = cache.begin();
    await viewer.run(
      client => client.action(api.records.listContacts, { ...request, levels: true, limit: inPlace ? refreshLimit(loaded.current?.length ?? 0) : 50 }),
      page => {
        if (id !== requestId.current) return;
        loadedFor.current = searchKey;
        // Not a refresh: the read that follows a save can come before the register has it.
        if (cacheable && !refresh && page.rows.length <= 50) cache.set(pageKey, page, token);
        const next = inPlace
          ? refreshRows(loaded.current, page.rows, { current: cursorRef.current, fresh: page.nextCursor })
          : { rows: page.rows, cursor: page.nextCursor };
        setRows(next.rows);
        setNames((current) => (inPlace ? { ...current, ...page.accountNames } : page.accountNames));
        setTotal(page.total);
        setLevels(page.levels ?? null);
        setCursor(next.cursor);
        setRead({ kind: "ready" });
        shown = next.rows;
        after?.(next.rows);
      },
      cause => {
        if (id === requestId.current && !quiet) setRead({ kind: "failed", message: getErrorMessage(cause) });
      },
    );
    return shown;
  }

  // What a look saves goes through the ledger, so the list is read again as each person's ends.
  const ways = useLookForMany(() => void load(true, true));
  const refreshList = useEffectEvent((inPlace: boolean) => {
    if (!inPlace) {
      loadedFor.current = null;
      // Coming back to a list draws what the session holds while the read below decides.
      const held = cacheable ? actionCacheFor(viewer).get<FunctionReturnType<typeof api.records.listContacts>>(pageKey) : undefined;
      setRows(held?.rows ?? null);
      // "Load more" waits for the read below, whose cursor it needs.
      setCursor(null);
      if (held) {
        setNames(held.accountNames);
        setTotal(held.total);
        setLevels(held.levels ?? null);
      }
    }
    void load(inPlace);
  });
  useEffect(() => { refreshList(false); return cancelRequests; }, [searchKey, cancelRequests]);
  // A person's edit in a quick view arrives when its save starts, in flight, and again when the save answers: shown at
  // once. A confirmed edit the list can show from its values needs no re-read before the projector has it; one that
  // changes what the server lists or counts (a company, an owner, a searched field, a title) is read again quietly, the edit holding meanwhile.
  // Such a read can come before the record service has the save, so the row stays where the search no longer finds it:
  // the list reads again until the register has the saved version or drops the row (pending-edits.ts Reread).
  const [rereads, setRereads] = useState<Reread[]>([]);
  useRecordsSaved((saved) => {
    const mine = (saved.edits ?? []).filter((e) => e.object === "contact");
    if (saved.provisional) {
      if (mine.length) { const at = performance.now(); setPending((p) => takeSaved(p, mine, "contact", at)); }
      return;
    }
    if (!mine.length) { void load(true); return; }
    const at = performance.now();
    setPending((p) => takeSaved(p, mine, "contact", at));
    setAdopted((a) => adoptStreams(a, mine, "contact"));
    // The seniority counts cover people past the loaded rows, so a title is read again until the register has it.
    const retitled = (e: (typeof mine)[number]) => "title" in e.values;
    if (mine.some(retitled) || needsReread(mine, { searching: Boolean(q || request.column || request.sort) })) {
      setRereads((r) => addRereads(r, mine, at, retitled));
      // A save this read already shows needs no second one.
      void load(true, true, (rows) => {
        setRereads((r) => settleRereads(r, (rid) => { const row = rows.find((x) => x.id === rid); return row && { version: row.ledgerVersion ?? 0 }; }));
      });
    }
  }, { provisionalFor: "contact" });
  // A lookup retires once its row as read shows it.
  if (liveRows && pending.length) {
    const byId = new Map(liveRows.map((row) => [row.id, row]));
    const left = stillPending(pending, (id) => { const row = byId.get(id); return row && flatRow(row); });
    if (left.length !== pending.length) setPending(left);
  }
  // An edit the reads have not shown is read again when due; a read that trails it or fails keeps it and backs off
  // (use-due-reads.ts: one timer that follows only the next due time).
  const overlayRef = useRef(overlay);
  useLayoutEffect(() => { overlayRef.current = overlay; }, [overlay]);
  useDueReads(nextExpiry(pending), "contacts", () => load(true, true),
    (read, now) => {
      const byId = new Map((read ? overlayRef.current(read) : []).map((row) => [row.id, row]));
      setPending((p) => afterRead(p, (id) => { const row = byId.get(id); return row && flatRow(row); }, now));
    },
    (now) => setPending((p) => afterRead(p, () => undefined, now)));
  // A searched list reads again until the register has each save: the row as read, not as the live row shows it.
  useDueReads(nextExpiry(rereads), searchKey, () => load(true, true),
    (read, now) => setRereads((r) => afterReread(r, read && ((id) => { const row = read.find((x) => x.id === id); return row && { version: row.ledgerVersion ?? 0 }; }), now)),
    (now) => setRereads((r) => afterReread(r, null, now)));

  // Population progress: its count, and its note (which also changes when the
  // job finishes, e.g. after company names were resolved). The first value of
  // each signal is not a change.
  const progress = session === undefined || fillTick === undefined
    ? undefined
    : JSON.stringify([fillTick, session?.contactsSampled, session?.contactsNote, added]);
  const seenProgress = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (progress === undefined || progress === seenProgress.current) return;
    const first = seenProgress.current === undefined;
    seenProgress.current = progress;
    if (!first) refreshList(true);
  }, [progress]);

  async function loadMore() {
    if (!viewer.isActive() || !cursor || loadingMore || loadedFor.current !== searchKey) return;
    const id = requestId.current;
    setLoadingMore(true);
    await viewer.run(client => client.action(api.records.listContacts, { ...request, limit: 50, cursor }), page => {
      setLoadingMore(false);
      if (id !== requestId.current) return;
      setRows((current) => [...new Map([...(current ?? []), ...page.rows].map((row) => [row.id, row])).values()]);
      setTotal(page.total);
      setNames((current) => ({ ...current, ...page.accountNames }));
      setCursor(page.nextCursor);
    }, cause => {
      setLoadingMore(false);
      if (id === requestId.current) setRead({ kind: "failed", message: getErrorMessage(cause) });
    });
  }

  const byRank = levels && countsByRank(levels);

  return (
    <ViewFrame title={plural} actions={[
      { id: "people-refresh", label: "Refresh", onClick: () => void load(true), disabled: read.kind === "loading" },
      { id: "people-ai-field", label: "Add AI column / tag", onClick: () => setFieldOpen(true) },
      { id: "people-add", label: `Add ${plural.toLowerCase()}`, onClick: () => openAddPerson(viewer), onReach: warmAddRecords, primary: true },
    ]} filterReset={{ onClick: () => setState(DEFAULT_FILTERS), disabled: !state.q && !controls.field && !controls.sort }} controls={(clearFilters) => (
      listBlocks.toolbar({
        search: { label: "Search contacts", value: state.q, onChange: (q) => setState({ q }) },
        actions: <><AllFieldsLink object="contact" /><ArchivedLink object="contact" /></>,
        clearFilters,
        filters: [
          { key: "sort", label: "Sort", ariaLabel: "Sort contacts", value: controls.sort, onChange: (sort) => setState({ sort }),
            options: [{ value: "", label: importJob ? "Best fit" : "Default order" }, ...columns.map((column) => ({ value: column.key, label: column.label }))] },
          { key: "field", label: "Column", ariaLabel: "Filter contacts by", value: controls.field, onChange: (field) => setState({ field, query: "", missing: "" }),
            options: [{ value: "", label: "No column filter" }, ...columns.map((column) => ({ value: column.key, label: column.label }))] },
        ],
        extras: <>
          {listBlocks.showsFilter("sort") && <button type="button" disabled={!controls.sort} onClick={() => setState({ descending: controls.descending ? "" : "true" })} className="view-action bg-background">{controls.descending ? "Descending" : "Ascending"}</button>}
          {listBlocks.showsFilter("field") && controls.field && <>
            <input aria-label="Column contains" placeholder="Contains…" maxLength={500} value={controls.query} disabled={controls.missing} onChange={(e) => setState({ query: e.target.value })} className="max-w-full border border-border bg-background px-2.5 disabled:opacity-50" />
            <label className="flex items-center gap-1"><input type="checkbox" checked={controls.missing} onChange={(e) => setState({ missing: e.target.checked ? "true" : "" })} />No value</label>
          </>}
        </>,
      })
    )}>
      {importJob ? <LandedBanner jobId={importJob} object="contact" people={visibleRows} ways={noAddress.length > 1 && ways.button(noAddress, "view-action")} emails={{ missing: noEmail.length, find: () => { setSelected(new Set(noEmail.map((row) => row.id))); setBulkOpen(true); } }} onFinished={() => setAdded((n) => n + 1)} /> : <><JobChanges /><CallSuggestions kind="contact" className="mb-4" /></>}
      {ways.panel}
      {fieldOpen && <AiFieldDialog open={fieldOpen} onOpenChange={setFieldOpen} defaultEntityType="contact" />}
      {read.kind === "loading" && <p role="status" className="mb-2 text-xs text-muted-foreground">{rows ? "Updating people…" : "Loading people…"}</p>}
      {read.kind === "failed" && <ReadFailure message={read.message} retry={() => void load(true)} retained={rows !== null} />}
      {((controls.field && !field) || (controls.sort && !sort)) && (
        <p className="mb-2 text-xs text-muted-foreground">Account and AI columns filter and sort loaded contacts only. Load more to include more people.</p>
      )}
      {!importJob && listBlocks.chart(!changing && rows?.length && byRank ? <UniverseChart
        object="contact"
        view="orbit"
        title="People by seniority"
        rings={SENIORITY_RINGS.map((r) => r.ring)}
        counts={SENIORITY_RINGS.map((r) => byRank[r.rank] ?? 0)}
        noun={plural.toLowerCase()}
      /> : null)}
      {changing || rows === null || (aiFields.length > 0 && answers === undefined) ? (
        read.kind === "failed" ? null : <LoadingRows />
      ) : rows.length === 0 ? (
        <EmptyState icon={Users} title={state.q || request.column ? "No people match" : importJob ? "No one from this import to list" : "No people yet"} description={importJob && !state.q && !request.column ? "They may have been removed since, or belong to someone whose records you can't see." : state.q || request.column ? "Change your search or clear the filters to see everyone." : "Add someone by name, email or LinkedIn URL."} />
      ) : (
        <>
          <SelectionBar count={selectedRows.length} summary={`${visibleRows.length} shown · ${rows.length} loaded of ${total} people in search`} onClear={() => setSelected(new Set())}>
            {selectedRows.length > 0 && (
              <CapabilityGate capability="email.find"><button onClick={() => setBulkOpen(true)} className="border border-border px-2 py-0.5 text-foreground hover:bg-muted">
                Find emails ({selectedRows.length})
              </button></CapabilityGate>
            )}
            {ways.button(selectedRows, "border border-border px-2 py-0.5 text-foreground hover:bg-muted disabled:opacity-50")}
            {visibleRows.length > 0 && <ContactResearchMenu selectedIds={contactQuickTestIds(visibleRows)} quickTest />}
            <ContactResearchMenu selectedIds={selectedRows.map((row) => row.id)} />
            <ArchiveSelected object="contact" ids={selectedRows.map((row) => row.id)} onDone={() => { setSelected(new Set()); void load(false); }} />
          </SelectionBar>
          <div className="overflow-x-auto border border-border">
            <table className="w-full text-sm">
              <thead className="bg-muted/50 text-left text-xs font-medium text-muted-foreground">
                <tr>
                  <th className="w-8 px-3 py-2">
                    <input
                      type="checkbox"
                      aria-label="Select all visible contacts"
                      checked={visibleRows.length > 0 && selectedRows.length === visibleRows.length}
                      onChange={(event) => setSelected(event.target.checked ? new Set(visibleRows.map((row) => row.id)) : new Set())}
                    />
                  </th>
                  <th className="px-3 py-2">Name</th>
                  <th className="px-3 py-2">Title</th>
                  <th className="px-3 py-2">Account</th>
                  <th className="px-3 py-2">Email</th>
                  <th className="px-3 py-2">Phone</th>
                  <th className="px-3 py-2">LinkedIn</th>
                  {aiFields.map((f) => <th key={f.slug} className="whitespace-nowrap px-3 py-2" title={f.question}>{f.label}</th>)}
                </tr>
              </thead>
              <tbody>
                {visibleRows.length === 0 && <tr><td colSpan={7 + aiFields.length} className="px-3 py-6 text-muted-foreground">{cursor ? "No loaded contacts match. Clear the column filter or load more contacts." : "No contacts match. Clear the column filter."}</td></tr>}
                {visibleRows.map((c) => (
                  <tr key={c.id} className="border-t border-border">
                    <td className="px-3 py-2">
                      <input type="checkbox" aria-label={`Select ${c.fullName}`} checked={selected.has(c.id)} onChange={() => toggle(c.id)} />
                    </td>
                    <td className="px-3 py-2 record-name">
                      <div className="flex min-w-0 items-center gap-1">
                        <RecordLink object="contact" id={c.id} recordName={c.fullName} className="min-w-0 hover:underline">{c.fullName}</RecordLink>
                        <RecordQuickView object="contact" id={c.id} label={c.fullName} />
                      </div>
                    </td>
                    <td className="px-3 py-2">{c.title ?? "—"}</td>
                    <td className="px-3 py-2">
                      {c.accountId ? (
                        <RecordLink className="hover:underline" object="account" id={c.accountId} recordName={names[c.accountId]}>
                          {names[c.accountId] ?? c.accountId}
                        </RecordLink>
                      ) : (
                        "—"
                      )}
                    </td>
                    <td className="px-3 py-2">
                      {c.email ? (
                        <EmailOnFile email={c.email} status={c.emailStatus} />
                      ) : lookedUp(c) ? (
                        <span className="text-muted-foreground">{emailLookupLabel(c.emailStatus)}</span>
                      ) : (
                        <CapabilityGate capability="email.find"><button
                          onClick={() => lookUp(c, c.fullName)}
                          disabled={finding[c.id]}
                          className="border border-border px-2 py-0.5 text-xs font-medium hover:bg-muted disabled:opacity-50"
                        >
                          {finding[c.id] ? "Finding…" : "Find email"}
                        </button></CapabilityGate>
                      )}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2">{c.phone ? <PhoneLink number={c.phone} /> : "—"}</td>
                    <td className="px-3 py-2"><SafeExternalLink className="underline" href={c.linkedinUrl} fallback="—">profile</SafeExternalLink></td>
                    {aiFields.map((f) => <td key={f.slug} className="px-3 py-2"><AiCell field={f} answer={answers?.[c.id]?.[f.slug]} /></td>)}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {cursor && (
            <button disabled={loadingMore} onClick={loadMore} className="mt-4 border border-border px-4 py-2 text-xs font-medium hover:bg-muted">
              {loadingMore ? "Loading…" : "Load more"}
            </button>
          )}
        </>
      )}
      {bulkOpen && (
        <BulkRevealDialog
          targets={selectedRows}
          allowance={allowance}
          onClose={() => { setBulkOpen(false); setSelected(new Set()); }}
          find={lookUp}
        />
      )}
    </ViewFrame>
  );
}
