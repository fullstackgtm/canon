"use client";

import { useObjectLabels } from "@/components/records/object-labels";
import { Suspense, useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useQueries, useQuery } from "convex/react";
import { useOptionalQuery } from "@/lib/use-optional-query";
import type { FunctionReturnType } from "convex/server";
import { Building2, Loader2, RefreshCw } from "lucide-react";
import { api } from "../../../../convex/_generated/api";
import type { Id } from "../../../../convex/_generated/dataModel";
import type { AccountRow, AccountsListResponse, AccountStatus } from "../../../../convex/lib/recordContract";
import { isCustomerRow, showsCustomers } from "../../../../convex/lib/customers";
import { explainFit, explainGates } from "../../../../convex/lib/fitExplain";
import { priorityTier, TIER_PLAY, type PriorityTier, type SignalClass } from "../../../../convex/lib/signalBacktest";
import { ViewFrame, ReadFailure, EmptyState, LoadingRows } from "@/components/dashboard";
import { useDebouncedFilter, useListFilters, useTypedFilter, useVisitFilters } from "@/lib/list-filters";
import { GrowthBadge, HeatBadge } from "@/components/crm/signal-badges";
import { heatChunks, signalDomain } from "../../../../convex/lib/signals/heat";
import { FIT_BANDS, SIZE_BANDS } from "../../../../convex/lib/chartBins";
import { buyerSearchHref, useBuyerSearch } from "@/components/icps/find-buyers";
import { FirstIcp } from "@/components/icps/first-icp";
import { LandedBanner } from "@/components/imports/landed-banner";
import { RankingGaps } from "@/components/icps/ranking-gaps";
import { BuyersAtAccounts } from "@/components/crm/buyers-at-accounts";
import { WHO_CAN_SEARCH } from "@/lib/fill-prefill";
import { AddRecordsDialog, useFillTick, warmAddRecords } from "@/components/crm/add-records-dialog";
import { useListPageBlocks } from "@/components/records/list-page-blocks";
import { AllFieldsLink } from "@/components/records/list-links";
import { ArchiveSelected, ArchivedLink, useCanArchive } from "@/components/records/archive-records";
import { useAssignOwner } from "@/components/records/assign-owner";
import {
  ACCOUNT_STATUSES,
  CustomerMark,
  FitBar,
  StatusSelect,
  formatEmployees,
  newIdempotencyKey,
  titleCase,
} from "@/components/crm/crm-ui";
import { useViewerSession } from "@/components/shell/viewer-session";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";
import { viewerToast } from "@/lib/viewer-toast";
import { actionCacheFor, actionKey, viewerHasUnrestrictedRecords } from "@/lib/action-cache";
import { narrowed } from "../../../../convex/lib/accountSearch";
import { getErrorMessage } from "@/lib/utils";
import { DEFAULT_PV, parsePivot, pivotFilter, serializePivot } from "@/lib/tam-levels";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { MarketTab, warmMarket } from "@/components/tam/market-tab";
import { UniverseChart, type UniverseRing } from "@/components/records/universe-chart";
import { formatUsd } from "@/lib/compact-usd";
import { CallSuggestions } from "@/components/crm/call-suggestions";
import { RecordLink, RecordQuickView, useRecordsSaved } from "@/components/records/record-context";
import { refreshLimit, refreshRows, useKeepSettled } from "@/components/records/live-rows";
import { overlaidParty } from "@/components/records/hot-overlay";
import {
  addRereads, adoptStreams, afterRead, afterReread, flatRow, nextExpiry, settleRereads, stillPending, streamOfRow, takeSaved, withPendingFlat,
  type PendingEdit, type Reread,
} from "@/components/records/pending-edits";
import { useDueReads } from "@/components/records/use-due-reads";
import { editParty } from "@/components/records/party-edit";
import { saveProblem } from "@/components/records/board-move";

/** A column pinned at the table's left edge while the rest scroll; its cell keeps the row's hover tint, opaquely. */
const STICKY = "sticky z-10";
const STICKY_CELL = "bg-background group-hover:bg-[color-mix(in_srgb,var(--muted)_40%,var(--background))]";
/** A row action shown on row hover or keyboard focus, on devices that can hover; always on touch. */
const ROW_ACTION = "[@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100 [@media(hover:hover)]:group-focus-within:opacity-100 focus-visible:opacity-100";
/** The header's half-muted tint, opaque, for its pinned cells. */
const STICKY_HEAD = "bg-[color-mix(in_srgb,var(--muted)_50%,var(--background))]";

// `line`: query lines every company must pass, separated by ";" (a module's link to a territory and the lines above it), named by `of`.
/** Status colours for the fit chart, in legend order. */
const ACCOUNT_RINGS: { status: AccountStatus; ring: UniverseRing }[] = [
  { status: "qualified", ring: { label: "Qualified", color: "var(--stage-won)" } },
  { status: "working", ring: { label: "Working", color: "var(--stage-4)" } },
  { status: "new", ring: { label: "New", color: "var(--stage-1)" } },
  { status: "disqualified", ring: { label: "Disqualified", color: "var(--stage-lost)" } },
];

const DEFAULTS = { segment: "", status: "", customer: "", owner: "", icp: "", q: "", minFit: "", cell: "", sort: "fit", dir: "desc", pv: DEFAULT_PV, line: "", of: "", fill: "", find: "" };
const ICP_QUERIES = { icps: { query: api.icpsInterface.list, args: {} } };
/** Companies "Tick the first" picks: enough for a first round of outreach. */
const FIRST_PICK = 10;
/** The row owner picker uses a nonempty value for its Unassigned option. */
const ANY = "any";
/** The Owner filter's values that name no member. `me` keeps a link to "your accounts" the same for everyone. */
const MINE = "me";
const NO_OWNER = "none";
type SortField = "fit" | "name" | "employees" | "updatedAt";
const SORTS = [
  { value: "fit:desc", label: "Best fit" },
  { value: "employees:desc", label: "Largest" },
  { value: "name:asc", label: "Name A–Z" },
  { value: "updatedAt:desc", label: "Recently updated" },
];

/** The order the list is in. Sorted by fit with nothing at the top that fits, it is in no order at all. */
const sortNote = (sort: (typeof SORTS)[number], rows: ReadonlyArray<{ fit: number }>) =>
  sort.value === "fit:desc" && !rows[0]?.fit ? "none of these are ranked" : `sorted by ${sort.label.toLowerCase()}`;

/** Under the legend: how many accounts the bubbles hold, and which ones they leave out. */
function chartNote(c: FunctionReturnType<typeof api.records.chart>): string {
  const drawn = c.total - c.unscored - c.unsized;
  const parts = [`${drawn.toLocaleString()} of ${c.total.toLocaleString()} matching accounts, grouped by fit and size. Click a bubble to list its accounts.`];
  if (c.unscored) parts.push(`${c.unscored.toLocaleString()} without a fit score left out.`);
  if (c.unsized) parts.push(`${c.unsized.toLocaleString()} without a size left out.`);
  return parts.join(" ");
}

export default function AccountsPage() {
  return (
    <Suspense fallback={<div className="p-4 sm:p-8"><LoadingRows /></div>}>
      <AccountsView />
    </Suspense>
  );
}

function AccountsView() {
  const listBlocks = useListPageBlocks("accounts", "Search name or domain");
  const plural = useObjectLabels()("account")!.pluralLabel;
  const viewer = useViewerSession();
  const { me, mine } = useViewerSnapshot();
  const cacheable = viewerHasUnrestrictedRecords(mine);
  const params = useSearchParams();
  // After a review: only the companies it added, on filters of their own, so remembered ones can't hide them.
  const importJob = params.get("import");
  const kept = useListFilters("accounts", me?._id, DEFAULTS, { urlOnly: ["fill", "find"] });
  const visit = useVisitFilters(importJob, DEFAULTS);
  const [state, setState] = importJob ? visit : kept;
  const q = useTypedFilter(state.q);
  // The chart counts every match, so it waits for the typing to stop and leaves the list the first turn.
  const chartQ = useDebouncedFilter(state.q);
  // Raw presence distinguishes an explicit empty key from ordinary Add records. "new" opens Add with no ICP picked.
  const fillIcp = params.get("fill") ?? undefined;
  const session = useOptionalQuery(api.researchView.forMyOrg);
  // What the workspace last scored with (icpVersions): its saved ICPs' gates, or older weights, so the explanation matches the stored fit.
  const scoredWith = useOptionalQuery(api.icpVersions.list)?.at(-1) ?? null;
  const icpResult = useQueries(ICP_QUERIES).icps as FunctionReturnType<typeof api.icpsInterface.list> | undefined | Error;
  const icps = (icpResult instanceof Error ? null : icpResult)?.icps ?? [];
  const icpName = (id: string) => icps.find((i) => i.key === id)?.name ?? "an ICP";
  const team = useQuery(api.users.list);
  const setup = useOptionalQuery(api.onboarding.getSteps, {})?.filter((step) => !step.done).map((step) => step.id);
  const mailbox = setup?.includes("link_mailbox");
  // Priority needs gates: fit is the gate, so a workspace scored on older weights has no tiers.
  const strong = useOptionalQuery(api.shell.strongSignals);
  const explain = (row: AccountRow) => !scoredWith ? null : scoredWith.gates ? explainGates(row, scoredWith.gates, row.fit, icpName) : explainFit(row, scoredWith.weights, row.fit);
  const tierOf = (row: AccountRow): PriorityTier | null =>
    scoredWith?.gates && strong ? priorityTier(explain(row)?.unranked ? null : (row.fit ?? 0) > 0, heat[signalDomain(row.domain)]?.classes ?? [], strong.classes) : null;

  // In a "view as" preview, `me` is the member previewed: their accounts are the ones the list reads.
  const marksCustomers = showsCustomers(mine.objects.account?.fields);
  const customer = marksCustomers ? state.customer : "";
  const seesOwners = mine.objects.account?.fields.ownerId !== "hidden";
  const self = mine.preview?.asUserId ?? me?._id;
  const owner = !seesOwners ? "" : state.owner === MINE ? self ?? "" : state.owner;

  const [rows, setRows] = useState<AccountRow[] | null>(null);
  // Edits a quick view hands the list, shown before the live rows or a read have them (pending-edits.ts): in flight from
  // the moment the save starts, so closing the quick view at once never shows the old value.
  const [edits, setEdits] = useState<PendingEdit[]>([]);
  // Streams a save started for companies listed with none (a first edit of a market row): followed live from its answer.
  const [adopted, setAdopted] = useState<ReadonlyMap<string, string>>(new Map());
  // A company as it stands: a triage or an edit shows before the projector writes it back, and other people's edits arrive live.
  const streams = useMemo(() => {
    const waiting = new Set(edits.map((e) => e.id));
    const first = (rows ?? []).filter((r) => waiting.has(r.id));
    return [...new Set([...first, ...(rows ?? []).slice(0, 100)].flatMap((r) => streamOfRow(r, adopted) ?? []))].slice(0, 100) as Id<"canonEntities">[];
  }, [rows, edits, adopted]);
  const live = useQuery(api.objects.hotRows, streams.length ? { streamIds: streams } : "skip");
  const overlay = useCallback((list: AccountRow[]) => {
    const byStream = new Map((live ?? []).flatMap((r) => (r ? [[r.streamId as string, r] as const] : [])));
    return list.map((row) => { const stream = streamOfRow(row, adopted); return overlaidParty(row, stream ? byStream.get(stream) : undefined); });
  }, [live, adopted]);
  const liveRows = useMemo(() => (rows ? overlay(rows) : null), [rows, overlay]);
  const shownRows = useMemo(() => liveRows?.map((row) => withPendingFlat(row, edits)) ?? null, [liveRows, edits]);
  const [total, setTotal] = useState(0);
  // Every account the workspace has, as last read with no filter on.
  const [allTotal, setAllTotal] = useState<number | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const canArchive = useCanArchive("account");
  const [cursor, setCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(true);
  const requestId = useRef(0);
  const cancelRequests = useCallback(() => { requestId.current++; }, []);
  // Heat for every row loaded, in chunks the query accepts. Loading more rows adds chunks; earlier ones keep their subscriptions.
  // Keyed on the domains, not the rows: a refresh that changes no domain keeps its subscriptions.
  const heatKey = JSON.stringify(heatChunks((rows ?? []).map((r) => r.domain)));
  const heatRequests = useMemo(
    () => Object.fromEntries((JSON.parse(heatKey) as string[][]).map((domains, i) => [`c${i}`, { query: api.signals.heatByDomain, args: { domains } }])),
    [heatKey],
  );
  const heatResults = useQueries(heatRequests);
  // A chunk answers null for a role that sees only some companies: its heat comes from the action that admits them (CP14).
  const nullChunks = Object.entries(heatResults).filter(([, r]) => r === null).map(([k]) => k).join(",");
  const [scopedHeat, setScopedHeat] = useState<{ key: string; heat: Record<string, { score: number; label: string; count: number; growth: string[]; classes?: SignalClass[] }> }>();
  useEffect(() => {
    if (!nullChunks) return;
    let on = true;
    const chunks = JSON.parse(heatKey) as string[][];
    void viewer.run(
      client => Promise.all(nullChunks.split(",").map(k => client.action(api.signals.heatByDomainScoped, { domains: chunks[Number(k.slice(1))] ?? [] }))),
      pages => { if (on) setScopedHeat({ key: heatKey + nullChunks, heat: Object.assign({}, ...pages) }); },
      cause => { if (on) console.warn("Heat:", cause); },
    );
    return () => { on = false; };
  }, [nullChunks, heatKey, viewer]);
  const freshHeat = useMemo(() => {
    const merged: Record<string, { score: number; label: string; count: number; growth: string[]; classes?: SignalClass[] }> = {};
    let settled = true;
    for (const r of Object.values(heatResults)) {
      if (r === undefined) settled = false;
      else if (r !== null && !(r instanceof Error)) Object.assign(merged, r);
    }
    if (nullChunks) {
      if (scopedHeat?.key === heatKey + nullChunks) Object.assign(merged, scopedHeat.heat);
      else settled = false;
    }
    return { merged, settled };
  }, [heatResults, nullChunks, heatKey, scopedHeat]);
  // Re-keyed chunks are briefly undefined: keep the badges already shown until they resolve.
  const heat = useKeepSettled(freshHeat.merged, freshHeat.settled) ?? freshHeat.merged;
  const pivot = useMemo(() => parsePivot(state.pv), [state.pv]);
  const pathFilterKey = JSON.stringify(pivotFilter(pivot));
  const cell = useMemo(() => {
    const [fit, size] = state.cell.split(":");
    const band = SIZE_BANDS.find((b) => b.key === size);
    return /^\d$/.test(fit ?? "") && band ? { fit: Number(fit), size: band } : null;
  }, [state.cell]);

  const listed = useCallback(
    (search: string) => ({
      filter: {
        ...JSON.parse(pathFilterKey),
        ...(state.segment ? { segmentId: state.segment } : {}),
        ...(state.status ? { status: state.status as AccountStatus } : {}),
        ...(customer ? { customer: customer === "yes" } : {}),
        ...(state.icp ? { icpId: state.icp } : {}),
        ...(owner && owner !== NO_OWNER ? { ownerId: owner } : {}),
        ...(search ? { q: search } : {}),
        // A chart bubble (`cell`, "fitBand:sizeBand"): one fit tenth and one size band, inside the Min fit pick.
        ...(state.minFit || cell ? { minFit: Math.max(state.minFit ? Number(state.minFit) / 100 : 0, cell ? cell.fit / 10 : 0) } : {}),
        ...(cell ? { maxFit: cell.fit === 9 ? 1.01 : (cell.fit + 1) / 10, sizeBand: [cell.size.key] } : {}),
      },
      ...(state.line || owner === NO_OWNER
        ? { lines: [...state.line.split(";").map((l) => l.trim()).filter(Boolean), ...(owner === NO_OWNER ? ["owner:none"] : [])] } : {}),
    }),
    [pathFilterKey, state.segment, state.status, customer, state.icp, owner, state.minFit, cell, state.line],
  );
  const request = useCallback(
    (after?: string, limit = 50) => ({
      ...listed(q),
      sort: { field: (state.sort || "fit") as SortField, dir: (state.dir === "asc" ? "asc" : "desc") as "asc" | "desc" },
      limit,
      ...(importJob ? { importJob: importJob as Id<"backgroundJobs"> } : {}),
      ...(after ? { cursor: after } : {}),
    }),
    [listed, q, state.sort, state.dir, importJob],
  );

  const importStatus = session?.importStatus;
  const fillTick = useFillTick();
  // Counts changes made from this page. Each reloads the list as it is filtered then, not as it was when a slow save began.
  const [added, setAdded] = useState(0);
  const [adding, setAdding] = useState(false);
  // A filter change loads the first page; anything else that adds accounts refreshes the loaded rows in place.
  const loaded = useRef<AccountRow[] | null>(null);
  const cursorRef = useRef(cursor);
  useLayoutEffect(() => {
    loaded.current = rows;
    cursorRef.current = cursor;
  }, [rows, cursor]);
  // The request the loaded rows answer: a refresh merges only into rows of the same filters.
  const loadedFor = useRef<unknown>(null);
  // An edit, rescore or import elsewhere refreshes the chart as it refreshes the rows, and so does a re-read of the
  // same filters whose total moved. A new filter's first total doesn't: the chart already reads that filter.
  const [chartTick, setChartTick] = useState(0);
  const listedTotal = useRef<number | null>(null);
  const countAs = (matches: number) => {
    setTotal(matches);
    if (!importJob && !Object.keys(request().filter).length && !request().lines) setAllTotal(matches);
  };
  /** Read the list; `quiet` (a held edit's re-read) shows no "Updating…". Answers the rows it set, null when it set none. */
  async function load(refresh: boolean, quiet = false, after?: (rows: AccountRow[]) => void): Promise<AccountRow[] | null> {
    if (!viewer.isActive()) return null;
    const id = ++requestId.current;
    const inPlace = refresh && loadedFor.current === request;
    if (!quiet) setPending(true);
    setError("");
    let shown: AccountRow[] | null = null;
    const cache = actionCacheFor(viewer);
    const token = cache.begin();
    await viewer.run(
      client => client.action(api.records.list, request(undefined, inPlace ? refreshLimit(loaded.current?.length ?? 0) : 50)),
      page => {
        if (id !== requestId.current) return;
        const sameRequest = loadedFor.current === request;
        loadedFor.current = request;
        // Not a refresh: the read that follows a save can come before the register has it.
        if (cacheable && !refresh && page.rows.length <= 50) cache.set(pageKey(q), page, token);
        if (sameRequest && listedTotal.current !== null && listedTotal.current !== page.total) setChartTick((n) => n + 1);
        listedTotal.current = page.total;
        const next = inPlace
          ? refreshRows(loaded.current, page.rows, { current: cursorRef.current, fresh: page.nextCursor })
          : { rows: page.rows, cursor: page.nextCursor };
        setRows(next.rows);
        countAs(page.total);
        setCursor(next.cursor);
        setError("");
        setPending(false);
        shown = next.rows;
        after?.(next.rows);
      },
      cause => {
        if (id !== requestId.current) return;
        if (!quiet) setError(getErrorMessage(cause));
        setPending(false);
      },
    );
    return shown;
  }

  const pageKey = (search: string) => actionKey("records.list", { ...request(), ...listed(search) });
  const refreshList = useEffectEvent((inPlace: boolean) => {
    // Coming back to a list, or typing on once every match is here, draws what the session holds while the read below decides.
    const cache = actionCacheFor(viewer);
    const held = (search: string) => cache.get<AccountsListResponse>(pageKey(search));
    const first = !inPlace && cacheable ? held(q) ?? narrowed(q, held) : undefined;
    if (first) {
      setRows(first.rows);
      countAs(first.total);
      // "Load more" waits for the read below, whose cursor it needs.
      setCursor(null);
    }
    void load(inPlace);
  });
  useEffect(() => { refreshList(false); return cancelRequests; }, [request, cancelRequests]);
  // The chart draws every account the filters match, not the loaded page: fit across, heat or size up, folded into
  // bubbles on the server (records.chart). Up is heat once a tenth of them show some; before that, company size.
  const [fitChart, setFitChart] = useState<FunctionReturnType<typeof api.records.chart> | null>(null);
  const [chartError, setChartError] = useState(false);
  useRecordsSaved(() => setChartTick((n) => n + 1));
  const drawHeldChart = useEffectEvent((key: string) => {
    const held = cacheable ? actionCacheFor(viewer).get<FunctionReturnType<typeof api.records.chart>>(key) : undefined;
    if (held) setFitChart(held);
  });
  useEffect(() => {
    if (importJob) return;
    let on = true;
    const { filter: matched, lines } = listed(chartQ);
    // The bubbles show the list without a picked bubble's own cell, so the others stay in view to pick from.
    const filter = { ...matched };
    delete filter.maxFit;
    delete filter.sizeBand;
    // A Market pivot's size bands stay: only the bubble's own cell is taken off.
    const pivotSize = (JSON.parse(pathFilterKey) as { sizeBand?: string[] }).sizeBand;
    if (pivotSize) filter.sizeBand = pivotSize;
    if (state.minFit) filter.minFit = Number(state.minFit) / 100;
    else delete filter.minFit;
    const args = { filter, ...(lines ? { lines } : {}) };
    const cache = actionCacheFor(viewer), key = actionKey("records.chart", args), token = cache.begin();
    drawHeldChart(key);
    void viewer.run(
      client => client.action(api.records.chart, args),
      result => {
        if (cacheable) cache.set(key, result, token);
        if (!on) return;
        setChartError(false);
        setFitChart(result);
      },
      cause => {
        if (!on) return;
        console.warn("Accounts chart:", cause);
        setFitChart(null);
        setChartError(true);
      },
    );
    return () => { on = false; };
  }, [viewer, listed, chartQ, state.minFit, pathFilterKey, chartTick, importJob, cacheable]);
  // A fill or an import moving on redraws the chart; learning where they stand, as the page opens, does not.
  const stands = fillTick === undefined || session === undefined ? undefined : JSON.stringify([fillTick, importStatus]);
  const seenStands = useRef<string | undefined>(undefined);
  const redrawChart = useEffectEvent(() => setChartTick((n) => n + 1));
  useEffect(() => {
    if (stands === undefined || stands === seenStands.current) return;
    if (seenStands.current !== undefined) redrawChart();
    seenStands.current = stands;
  }, [stands]);
  // A quick view's edit arrives when its save starts, in flight, and again when the save answers: shown from the first.
  // A confirmed save reloads the list, as any save does, and reads again until the register has it: the read that
  // follows a save can come first, and a company the filters or search no longer match stays only until then.
  const [rereads, setRereads] = useState<Reread[]>([]);
  useRecordsSaved((saved) => {
    const mine = (saved.edits ?? []).filter((e) => e.object === "account");
    const at = performance.now();
    if (mine.length) setEdits((p) => takeSaved(p, mine, "account", at));
    if (saved.provisional) return;
    setAdopted((a) => adoptStreams(a, mine, "account"));
    setRereads((r) => addRereads(r, mine, at));
    // The reload every save makes; a save it already shows needs no second read.
    void load(true, false, (rows) => {
      setRereads((r) => settleRereads(r, (rid) => { const row = rows.find((x) => x.id === rid); return row && { version: row.ledgerVersion ?? 0 }; }));
    });
  }, { provisionalFor: "account" });
  // An edit retires once its row as read, or its live row, shows it.
  if (liveRows && edits.length) {
    const byId = new Map(liveRows.map((row) => [row.id, row]));
    const left = stillPending(edits, (id) => { const row = byId.get(id); return row && flatRow(row); });
    if (left.length !== edits.length) setEdits(left);
  }
  const overlayRef = useRef(overlay);
  useLayoutEffect(() => { overlayRef.current = overlay; }, [overlay]);
  useDueReads(nextExpiry(edits), "accounts", () => load(true, true),
    (read, now) => {
      const byId = new Map((read ? overlayRef.current(read) : []).map((row) => [row.id, row]));
      setEdits((p) => afterRead(p, (id) => { const row = byId.get(id); return row && flatRow(row); }, now));
    },
    (now) => setEdits((p) => afterRead(p, () => undefined, now)));
  useDueReads(nextExpiry(rereads), "accounts", () => load(true, true),
    (read, now) => setRereads((r) => afterReread(r, read && ((id) => { const row = read.find((x) => x.id === id); return row && { version: row.ledgerVersion ?? 0 }; }), now)),
    (now) => setRereads((r) => afterReread(r, null, now)));

  // Fill progress, the TAM import and a hand-added record; the first value of each is not a change.
  const progress = fillTick === undefined || session === undefined ? undefined : JSON.stringify([fillTick, importStatus, session?.importedAccounts, added]);
  const seenProgress = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (progress === undefined || progress === seenProgress.current) return;
    const first = seenProgress.current === undefined;
    seenProgress.current = progress;
    if (!first) refreshList(true);
  }, [progress]);

  async function loadMore() {
    // The cursor belongs to the loaded rows: while a new search is on its way, it would skip that search's rows.
    if (!cursor || !viewer.isActive() || loadedFor.current !== request) return;
    setLoadingMore(true);
    const id = requestId.current;
    await viewer.run(client => client.action(api.records.list, request(cursor)), page => {
      setLoadingMore(false);
      if (id !== requestId.current) return;
      setRows((current) => [...(current ?? []), ...page.rows]);
      setCursor(page.nextCursor);
    }, cause => {
      setLoadingMore(false);
      if (id === requestId.current) void viewerToast(viewer).error(getErrorMessage(cause));
    });
  }

  // Optimistic triage: update the row immediately, roll back on failure.
  async function triage(row: AccountRow, patch: { status?: AccountStatus; ownerId?: string | null }) {
    if (!viewer.isActive()) return;
    const previous = row;
    setRows((current) =>
      current?.map((r) => (r.id === row.id ? { ...r, ...patch, ownerId: patch.ownerId === null ? undefined : patch.ownerId ?? r.ownerId } : r)) ?? null,
    );
    await viewer.run(async client => {
      const out = await editParty({ write: (args) => client.action(api.objects.writeScoped, args) }, { object: "account", id: row.id, values: patch, idempotencyKey: newIdempotencyKey() });
      if (out.status === "invalid" || out.status === "conflict") throw new Error(saveProblem(out) ?? out.status);
      return out;
    }, out => {
      setRows((current) => current?.map((r) => (r.id === row.id ? { ...r, ledgerVersion: Math.max(r.ledgerVersion ?? 0, out.version) } : r)) ?? null);
      // A first triage of a market row started its stream: the row follows it live from now on.
      if (out.stream) setAdopted((a) => adoptStreams(a, [{ object: "account", id: row.id, values: patch, version: out.version, stream: out.stream }], "account"));
    }, cause => {
      setRows((current) => current?.map((r) => (r.id === row.id ? previous : r)) ?? null);
      void viewerToast(viewer).error(`Could not update ${row.name}: ${getErrorMessage(cause)}`);
    });
  }

  const selectedRows = (shownRows ?? rows ?? []).filter((row) => selected.has(row.id));
  const selectedCount = selectedRows.length;
  const assign = useAssignOwner({ selected: selectedRows, onDone: (left) => { setSelected(new Set(left)); setAdded((n) => n + 1); } });
  const search = useBuyerSearch();
  // New business starts with companies still to win; a customer can still be ticked by hand.
  const toWin = (shownRows ?? rows ?? []).filter((row) => !isCustomerRow(row)).slice(0, Math.min(FIRST_PICK, search.most));
  const selectable = canArchive || assign.canAssign || search.mayRun || search.mayAdd;
  // The table scrolls sideways on a narrow screen: a pinned name column's edge once scrolled, a fade while more is right.
  const scroller = useRef<HTMLDivElement>(null);
  const [scrolled, setScrolled] = useState(false);
  const [moreRight, setMoreRight] = useState(false);
  const measureScroll = useCallback(() => {
    const el = scroller.current;
    if (!el) return;
    setScrolled(el.scrollLeft > 0);
    setMoreRight(el.scrollLeft + el.clientWidth < el.scrollWidth - 1);
  }, []);
  const hasRows = Boolean(rows?.length);
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    measureScroll();
    const ro = new ResizeObserver(measureScroll);
    ro.observe(el);
    return () => ro.disconnect();
  }, [hasRows, measureScroll]);
  // Columns with no value in any loaded row (Revenue, Heat, Growth before research runs) hide behind one quiet control.
  const [showEmpty, setShowEmpty] = useState(false);
  const empty = {
    revenue: Boolean(rows?.length) && rows!.every((r) => r.revenue === undefined),
    heat: Boolean(rows?.length) && rows!.every((r) => { const h = heat[signalDomain(r.domain)]; return !h || h.label === "none"; }),
    growth: Boolean(rows?.length) && rows!.every((r) => !heat[signalDomain(r.domain)]?.growth?.length),
  };
  const emptyCount = Object.values(empty).filter(Boolean).length;
  const shown = (col: keyof typeof empty) => showEmpty || !empty[col];
  const segments = session?.segments ?? [];
  const hasFilters = Boolean(state.q.trim() || state.segment || state.status || customer || owner || state.icp || state.minFit || state.cell || state.line || pathFilterKey !== "{}");
  const importing = importStatus === "pending" || importStatus === "running";
  // Nothing here yet: the way to first companies is saying who they are, or searching for who fits.
  const fresh = !importing && !hasFilters && !importJob;
  const first = icps.find((i) => i.active);
  const ownerName = (id?: string) => team?.find((u) => u._id === id)?.name;

  return (
    <ViewFrame title={plural} actions={[
      { id: "accounts-refresh", label: "Refresh", icon: <RefreshCw className="size-3.5" />, onClick: () => load(true), disabled: pending },
      { id: "accounts-add", label: `Add ${plural.toLowerCase()}`, onClick: () => setAdding(true), onReach: warmAddRecords, primary: true },
    ]} filterReset={{ onClick: () => { setState(DEFAULTS); setSelected(new Set()); }, disabled: !hasFilters && state.pv === DEFAULT_PV && state.sort === DEFAULTS.sort && state.dir === DEFAULTS.dir }} controls={(clearFilters) => (
      listBlocks.toolbar({
        search: { label: "Search accounts", value: state.q, onChange: (q) => setState({ q }) },
        actions: <><AllFieldsLink object="account" /><ArchivedLink object="account" /></>,
        clearFilters,
        filters: [
          { key: "segment", label: "Segment", value: state.segment, onChange: (segment) => setState({ segment }), options: [
            { value: "", label: "All" },
            ...segments.map((segment) => ({ value: segment.id, label: `${segment.name} (${segment.count})` })),
            ...(state.segment && !segments.some((s) => s.id === state.segment) ? [{ value: state.segment, label: state.segment }] : []),
          ] },
          ...(icps.some((i) => i.active) ? [{
            key: "icp", label: "ICP", value: state.icp, onChange: (icp: string) => setState({ icp }),
            options: [{ value: "", label: "All" }, ...icps.filter((i) => i.active || i.key === state.icp).map((i) => ({ value: i.key, label: i.name }))],
          }] : []),
          { key: "status", label: "Status", value: state.status, onChange: (status) => setState({ status }),
            options: [{ value: "", label: "All" }, ...ACCOUNT_STATUSES.map((status) => ({ value: status, label: titleCase(status) }))] },
          ...(marksCustomers ? [{ key: "customer", label: "Customers", value: state.customer, onChange: (value: string) => setState({ customer: value }),
            options: [{ value: "", label: "All" }, { value: "yes", label: "Customers" }, { value: "no", label: "Not customers" }] }] : []),
          ...(seesOwners ? [{ key: "owner", label: "Owner", value: state.owner, onChange: (value: string) => setState({ owner: value }), options: [
            { value: "", label: "All" }, { value: MINE, label: "Me" }, { value: NO_OWNER, label: "Unassigned" },
            ...(team ?? []).filter((u) => u._id === state.owner || (u.isActive && u._id !== self)).map((u) => ({ value: u._id as string, label: u.name })),
          ] }] : []),
          { key: "minFit", label: "Min fit", value: state.minFit, onChange: (minFit) => setState({ minFit }),
            options: [{ value: "", label: "All" }, ...["50", "70", "90"].map((v) => ({ value: v, label: `${v}+` }))] },
          { key: "sort", label: "Sort", value: `${state.sort}:${state.dir}`, options: SORTS, onChange: (value) => {
            const [sort, dir] = value.split(":");
            setState({ sort, dir });
          } },
        ],
        extras: (state.line || cell) && <>{cell && (
          <div role="status" className="flex min-h-8 max-w-full items-center gap-2 border border-border bg-background px-2.5 py-1">
            <span className="text-muted-foreground">Chart:</span>
            <span>fit {FIT_BANDS[cell.fit].label} · {cell.size.label} employees</span>
            <button type="button" className="shrink-0 underline underline-offset-2 hover:text-foreground" onClick={() => setState({ cell: "" })}>Clear</button>
          </div>
        )}{state.line && (
          <div role="status" className="flex min-h-8 max-w-full items-center gap-2 border border-border bg-background px-2.5 py-1">
            <span className="min-w-0 break-words text-muted-foreground">{state.of ? `${state.of}:` : "On the line"}</span>
            <code className="break-all">{state.line}</code>
            <button type="button" className="shrink-0 underline underline-offset-2 hover:text-foreground" onClick={() => setState({ line: "", of: "" })}>Clear</button>
          </div>
        )}</>,
      })
    )}>
      {importJob ? <LandedBanner jobId={importJob} object="account" onFinished={() => setAdded((n) => n + 1)} /> : <CallSuggestions kind="account" className="mb-4" />}
      <AddRecordsDialog open={adding || fillIcp !== undefined} onOpenChange={(open) => {
        setAdding(open);
        if (!open && fillIcp !== undefined) setState({ fill: "" });
      }} icpId={fillIcp === "new" ? undefined : fillIcp} object="account" onAdded={() => setAdded((n) => n + 1)} />

      {importing && (
        <div role="status" className="mb-4 flex items-center gap-2 border border-border bg-card px-4 py-3 text-sm">
          <Loader2 className="h-4 w-4 motion-safe:animate-spin" /> Adding your researched accounts for {session?.domain}… {(session?.importedAccounts ?? 0).toLocaleString()} ready.
        </div>
      )}
      {session?.importStatus === "failed" && (
        <div className="mb-4 border border-destructive/40 bg-destructive/5 px-4 py-3 text-sm text-destructive">
          TAM import failed: {session.importError}
        </div>
      )}
      {session?.icpSource === "heuristic" && (
        <div className="mb-4 border border-border bg-card px-4 py-3 text-xs text-muted-foreground">
          This TAM uses a heuristic starter ICP. {session.icpNote}{" "}
          <Link href="/dashboard/icps" className="underline underline-offset-2 hover:text-foreground">Derive or edit your ICPs</Link>
        </div>
      )}

      {state.find === "buyers" && (
        <section aria-label="Find buyers" className="mb-4 flex flex-wrap items-center gap-x-4 gap-y-2 border border-border bg-card px-4 py-3 text-sm">
          <p className="min-w-0 flex-1 basis-64">{search.mayRun ? "Tick the companies you most want to reach, then find their buyers. Nobody is added until you choose them."
            : search.on ? WHO_CAN_SEARCH : "Search is off here, so Canon can't look for buyers. Add the people you know at these companies by hand or from a file."}</p>
          {search.mayRun && toWin.length > 0 && selectedCount === 0 && <button type="button" className="view-action" onClick={() => setSelected(new Set(toWin.map((r) => r.id)))}>Tick the first {toWin.length}{toWin.length < rows!.length && rows!.some(isCustomerRow) ? " who aren’t customers" : ""}</button>}
          {(search.mayRun ? selectedCount > 0 : !search.on) && <BuyersAtAccounts ids={selectedRows.map((r) => r.id)} className="view-action view-action-primary" />}
          <button type="button" className="text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground" onClick={() => setState({ find: "" })}>Not now</button>
        </section>
      )}

      {/* Counts the whole workspace: after the first rows, and again only when the workspace changes, never for a filter. */}
      {!importing && !importJob && rows && <RankingGaps tick={`${chartTick}:${added}:${allTotal ?? ""}`} onFilled={() => { setChartTick((n) => n + 1); setAdded((n) => n + 1); }} onAdd={() => setAdding(true)} />}

      {!importJob && listBlocks.chart(<UniverseChart
        object="account"
        view="fit"
        title="Fit × size"
        axis={{ label: "Company size", corners: ["Big, poor fit", "Big bets", "Let go", "Quick wins"] }}
        rings={ACCOUNT_RINGS.map((r) => r.ring)}
        points={[]}
        bins={{ bins: fitChart?.bins ?? [], x: FIT_BANDS, y: SIZE_BANDS, yUnit: "employees", noun: "accounts",
          selected: cell ? { x: cell.fit, y: SIZE_BANDS.indexOf(cell.size) } : undefined,
          pick: (x, y) => setState({ cell: cell && cell.fit === x && SIZE_BANDS.indexOf(cell.size) === y ? "" : `${x}:${SIZE_BANDS[y].key}` }) }}
        note={fitChart ? chartNote(fitChart) : chartError ? "The chart could not load. Change a filter or refresh to try again." : "Loading the chart…"}
        extra={{ id: "market", label: "Market", warm: warmMarket, node: (
          <MarketTab pivot={pivot} onPivot={(next) => setState({ pv: serializePivot(next) })} starterSegments={segments} />
        ) }}
      />)}


      {/* Only before the first rows: once the table shows, a refresh reports in its summary bar, so the table never shifts. */}
      {pending && rows === null && <p role="status" className="mb-2 text-xs text-muted-foreground">Loading accounts…</p>}
      {error && <ReadFailure message={error} retry={() => load(true)} retained={rows !== null} />}

      {assign.report}
      {rows === null ? (
        error ? null : <LoadingRows />
      ) : rows.length === 0 ? (
        <>
        {fresh && setup?.includes("connect_crm") && (
          <p className="mb-4 text-sm">
            Use HubSpot or Salesforce now? <Link href="/dashboard/integrations" className="text-primary underline underline-offset-2">Connect it first</Link>. Canon brings in its companies, people and deals, and shows who to call first.
          </p>
        )}
        <FirstIcp ask={!fresh ? false : icpResult === undefined ? undefined : icps.length === 0}>
        <EmptyState
          icon={Building2}
          title={importing ? "Your TAM is importing" : hasFilters ? "No accounts match" : importJob ? "No companies from this import to list" : "No accounts yet"}
          description={importing ? "Accounts will appear here in a few seconds." : state.owner === MINE ? "None of yours match. Clear filters to see everyone's." : hasFilters ? "Clear filters to see more accounts." : importJob ? "They may have been removed since, or belong to someone whose records you can't see." : fresh && search.mayRun && first ? `Canon can find companies and buyers that fit ${first.name}. You choose who to keep. Or add your own by name, website or spreadsheet.` : "Add a company by name or website, or bring in a spreadsheet. Add accounts takes either."}
          action={fresh && search.mayRun && first ? { label: "Find companies and buyers", href: buyerSearchHref(first.key) } : fresh && mailbox ? { label: "Start from your mailbox", href: "/dashboard/integrations/gmail" } : undefined}
        />
        </FirstIcp>
        </>
      ) : (
        <>
          {/* The table's own toolbar: the count, and what to do with a selection. No band of its own. */}
          <div className="mb-2 flex min-h-7 flex-wrap items-center gap-3 text-xs">
            <span className="tabular-nums text-muted-foreground">
              Showing {rows.length.toLocaleString()} of {total.toLocaleString()} · {sortNote(SORTS.find((o) => o.value === `${state.sort}:${state.dir}`) ?? SORTS[0]!, rows)}
              <span role="status">{pending ? " · Updating…" : ""}</span>
            </span>
            {/* More rows load on a press; the control sits by the count as well as under the table. */}
            {cursor && (
              <button type="button" onClick={loadMore} disabled={loadingMore} className="font-medium text-primary underline-offset-2 hover:underline disabled:opacity-50">
                {loadingMore ? "Loading…" : "Load more"}
              </button>
            )}
            {selectedCount > 0 && <span className="font-medium tabular-nums">{selectedCount} selected</span>}
            {selectedCount > 0 && <BuyersAtAccounts ids={selectedRows.map((r) => r.id)} className="inline-flex items-center gap-1 border border-border px-2 py-0.5 font-medium text-foreground hover:bg-muted" />}
            {assign.control}
            <ArchiveSelected
              object="account"
              ids={selectedRows.map((r) => r.id)}
              onDone={() => { setSelected(new Set()); setAdded((n) => n + 1); }}
            />
            {selectedCount > 0 && <button type="button" onClick={() => setSelected(new Set())} className="text-muted-foreground hover:text-foreground">Clear selection</button>}
            {emptyCount > 0 && (
              <button type="button" aria-pressed={showEmpty} onClick={() => setShowEmpty((v) => !v)}
                title={showEmpty ? "Hide the columns with no values yet" : "Show the columns with no values yet"}
                className="ml-auto text-muted-foreground underline-offset-2 hover:text-foreground hover:underline">
                {showEmpty ? `Hide ${emptyCount} empty ${emptyCount === 1 ? "column" : "columns"}` : `${emptyCount} empty ${emptyCount === 1 ? "column" : "columns"}`}
              </button>
            )}
          </div>
          <div className="relative">
          <div ref={scroller} onScroll={measureScroll} className="scrollbar-visible overflow-x-auto border border-border">
            <table className="w-full text-sm">
              <thead className="bg-muted/50 text-left text-xs font-medium text-muted-foreground">
                <tr>
                  {selectable && (
                    <th className={`${STICKY} left-0 w-10 min-w-10 ${STICKY_HEAD} px-3 py-2`}>
                      <input
                        type="checkbox"
                        aria-label="Select all accounts"
                        checked={rows.length > 0 && rows.every((r) => selected.has(r.id))}
                        onChange={(e) => setSelected(e.target.checked ? new Set(rows.map((r) => r.id)) : new Set())}
                      />
                    </th>
                  )}
                  <th className={`${STICKY} ${selectable ? "left-10" : "left-0"} ${STICKY_HEAD} px-3 py-2 ${scrolled ? "shadow-[1px_0_0_var(--border)]" : ""}`}>Account</th>
                  <th className="min-w-32 px-3 py-2">Industry</th>
                  <th className="min-w-20 px-3 py-2">Employees</th>
                  <th className="min-w-24 px-3 py-2">Country</th>
                  {shown("revenue") && <th className="min-w-20 px-3 py-2">Revenue</th>}
                  <th className="min-w-28 px-3 py-2">Fit</th>
                  {scoredWith?.gates && <th className="min-w-28 px-3 py-2" title="Fit is the gate; signals raise priority (Signals and priorities on the ICPs page)">Priority</th>}
                  {shown("heat") && <th className="min-w-14 px-3 py-2">Heat</th>}
                  {shown("growth") && <th className="min-w-16 px-3 py-2" title="Growth signals: hiring, site updated, blogging, social">Growth</th>}
                  <th className="min-w-24 px-3 py-2">Status</th>
                  <th className="min-w-32 px-3 py-2">Owner</th>
                </tr>
              </thead>
              <tbody>
                {(shownRows ?? rows).map((row) => (
                  <tr
                    key={row.id}
                    className="group border-t border-border hover:bg-muted/30"
                  >
                    {selectable && (
                      <td className={`${STICKY} ${STICKY_CELL} left-0 w-10 min-w-10 px-3 py-2`} onClick={(e) => e.stopPropagation()}>
                        <input
                          type="checkbox"
                          aria-label={`Select ${row.name}`}
                          checked={selected.has(row.id)}
                          onChange={() => setSelected((cur) => {
                            const next = new Set(cur);
                            if (!next.delete(row.id)) next.add(row.id);
                            return next;
                          })}
                        />
                      </td>
                    )}
                    {/* One line each with an ellipsis (the full name in the title), pinned while the columns scroll. */}
                    <td className={`${STICKY} ${STICKY_CELL} ${selectable ? "left-10" : "left-0"} min-w-48 max-w-52 px-3 py-2 ${scrolled ? "shadow-[1px_0_0_var(--border)]" : ""}`}>
                      <div className="min-w-0">
                        <RecordLink object="account" id={row.id} recordName={row.name} title={row.name} className="record-name block truncate underline-offset-2 hover:underline group-hover:underline focus-visible:underline">
                          {row.name}
                        </RecordLink>
                        <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">{isCustomerRow(row) && <CustomerMark className="shrink-0" />}<span className="truncate" title={row.domain}>{row.domain}</span></div>
                      </div>
                      {/* The row's preview: over the cell's trailing edge on row hover or focus (28px target), so the domain keeps the width. */}
                      <RecordQuickView object="account" id={row.id} label={row.name} name="Preview account"
                        className={`absolute right-1 top-1/2 size-7 -translate-y-1/2 ${STICKY_CELL} ${ROW_ACTION}`} />
                    </td>
                    <td className="px-3 py-2">{titleCase(row.industry)}</td>
                    <td className="px-3 py-2 tabular-nums">{formatEmployees(row.employees)}</td>
                    <td className="px-3 py-2"><div className="max-w-32 truncate" title={titleCase(row.country) || undefined}>{titleCase(row.country)}</div></td>
                    {shown("revenue") && <td className="px-3 py-2 tabular-nums" title={row.revenueSource === "estimate" ? `Jev estimate${row.revenueConfidence !== undefined ? `, ${Math.round(row.revenueConfidence * 100)}% confidence` : ""}` : row.revenueSource === "crm" ? "From your CRM" : undefined}>
                      {row.revenue === undefined ? <span className="text-muted-foreground">—</span> : formatUsd(row.revenue)}
                      {row.revenueSource === "estimate" && <span className="ml-1 text-xs font-medium text-muted-foreground">est.</span>}
                    </td>}
                    <td className="px-3 py-2"><FitBar fit={row.fit} explanation={explain(row)} /></td>
                    {scoredWith?.gates && <td className="px-3 py-2"><PriorityBadge tier={tierOf(row)} /></td>}
                    {shown("heat") && <td className="px-3 py-2"><HeatBadge heat={heat[signalDomain(row.domain)]} /></td>}
                    {shown("growth") && <td className="px-3 py-2"><GrowthBadge growth={heat[signalDomain(row.domain)]?.growth} /></td>}
                    <td className="px-3 py-2">
                      <StatusSelect value={row.status} onChange={(status) => triage(row, { status })} />
                    </td>
                    <td className="px-3 py-2" onClick={(e) => e.stopPropagation()}>
                      <Select value={row.ownerId ?? ANY} onValueChange={(value) => triage(row, { ownerId: value === ANY ? null : value })}>
                        <SelectTrigger size="sm" aria-label="Owner" className="max-w-40">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value={ANY}>Unassigned</SelectItem>
                          {me && <SelectItem value={me._id}>{`Me (${me.name})`}</SelectItem>}
                          {team?.filter((u) => u._id !== me?._id && u.isActive).map((u) => (
                            <SelectItem key={u._id} value={u._id}>{u.name}</SelectItem>
                          ))}
                          {row.ownerId && row.ownerId !== me?._id && !team?.some((u) => u._id === row.ownerId && u.isActive) && (
                            <SelectItem value={row.ownerId}>{ownerName(row.ownerId) ?? row.ownerId}</SelectItem>
                          )}
                        </SelectContent>
                      </Select>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {/* More columns to the right: an edge fade says the table scrolls. */}
          {moreRight && <div aria-hidden className="pointer-events-none absolute top-px bottom-[11px] right-px w-10 bg-gradient-to-l from-background to-transparent" />}
          </div>
          {cursor && (
            <button
              onClick={loadMore}
              disabled={loadingMore}
              className="mt-4 border border-border px-4 py-2 text-xs font-medium hover:bg-muted"
            >
              {loadingMore ? "Loading…" : "Load more"}
            </button>
          )}
        </>
      )}
    </ViewFrame>
  );
}

const TIER_TONE: Record<PriorityTier, string> = {
  full: "border-emerald-600/40 text-emerald-700 dark:text-emerald-400",
  light: "border-amber-500/50 text-amber-700 dark:text-amber-400",
  nurture: "border-border text-foreground",
  unranked: "border-transparent text-muted-foreground",
  off: "border-transparent text-muted-foreground",
};

function PriorityBadge({ tier }: { tier: PriorityTier | null }) {
  if (!tier) return <span className="text-muted-foreground">—</span>;
  const { label, play } = TIER_PLAY[tier];
  return <span title={play} className={`inline-block whitespace-nowrap border px-1.5 py-0.5 text-xs ${TIER_TONE[tier]}`}>{label}</span>;
}
