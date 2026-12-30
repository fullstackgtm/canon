"use client";

import { useObjectLabels } from "@/components/records/object-labels";
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useQueries, useQuery } from "convex/react";
import type { FunctionArgs, FunctionReturnType } from "convex/server";
import { Archive, ArrowDown, ArrowUp, ArrowUpDown, ChevronDown, Download, ExternalLink, KanbanSquare, List, ListChecks, Target, TrendingUp } from "lucide-react";
import { api } from "../../../../convex/_generated/api";
import type { Id } from "../../../../convex/_generated/dataModel";
import type { DealOverview, ValuePart } from "../../../../convex/lib/dealOverview";
import { dealSearchFilter, type DealSearch } from "../../../../convex/lib/dealSearch";
import type { ListResponse, ListRow } from "../../../../convex/lib/objects/listSpec";
import { indexObjectDef, type ObjectDef } from "../../../../convex/lib/objects/registry";
import type { ViewGroup } from "../../../../convex/lib/objects/views";
import type { ViewFilter } from "../../../../modules/kernel/reportValidators";
import { DealTwinsNotice } from "@/components/crm/deal-twins";
import { EmptyState, LoadingRows, ReadFailure, ViewFrame } from "@/components/dashboard";
import { CsvImport } from "@/components/records/csv-import-button";
import { ListLinks } from "@/components/records/list-links";
import { useListPageBlocks } from "@/components/records/list-page-blocks";
import { CallSuggestions } from "@/components/crm/call-suggestions";
import { DealGapScan } from "@/components/crm/deal-gaps";
import { overviewKey, useDealOverview } from "@/components/crm/use-deal-overview";
import { useFirstSync } from "@/components/shell/first-sync";
import { DealCreateDialog } from "@/components/records/deal-create";
import type { FieldDescription, ObjectDescription, TeamMember } from "@/components/records/fields";
import { GroupedRows } from "@/components/records/grouped-list";
import { useLookupTitles } from "@/components/records/lookup-field";
import { saveOf } from "@/components/records/board-move";
import { announceRecordsSaved, RecordLink, RecordQuickView, useRecordInspection, useRecordsSaved } from "@/components/records/record-context";
import { UniverseChart, type LaneBin, type UniverseRing } from "@/components/records/universe-chart";
import { listQueryKey, PAGE, useObjectList, type ListQuery, type Save } from "@/components/records/use-object-list";
import {
  DEAL_FILTER_DEFAULTS, DEAL_STATUSES, dealListFilter, dealListSort, dealStageText, isDefaultDealFilter, NO_OWNER, STAGE_NAMED,
  type DealSortKey,
} from "@/lib/deal-filter";
import { dealMoney, formatWholeDealAmount } from "@/lib/deal-money";
import { dealValueChart, type Grain } from "@/lib/deal-value-chart";
import { EXPORT_ROWS_MAX } from "@/lib/list-csv";
import { useViewerSession } from "@/components/shell/viewer-session";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";
import { actionCacheFor, viewerHasUnrestrictedRecords, type HandedRead } from "@/lib/action-cache";
import { viewerToast } from "@/lib/viewer-toast";
import { useDebouncedFilter, useListFilters } from "@/lib/list-filters";
import { cn } from "@/lib/utils";
import { SelectField } from "@/components/ui/select";
import { ReportChart, stackedSeries, type SeriesStyle } from "@/components/reports/report-chart";
import type { Presented } from "@/components/reports/present";
import { DateRangeInput } from "@/components/modules/date-range-input";
import { xlsx } from "../../../../modules/kernel/xlsx";
import { SafeExternalLink } from "@/components/ui/safe-external-link";
import { serializeCsvRows } from "@/lib/csv-export";

/** A module badge's tone, as a module page's badges show it. */
const MODULE_BADGE_TONES: Record<string, string> = {
  info: "border-border bg-muted text-foreground", success: "border-primary bg-primary/10 text-primary", danger: "border-destructive bg-destructive/10 text-destructive",
  warn: "border-amber-600 bg-amber-500/10 text-amber-800 dark:text-amber-300", neutral: "border-border bg-card text-muted-foreground",
};

const GROUPS: { value: string; label: string; group: ViewGroup }[] = [
  { value: "owner", label: "Group by owner", group: { field: "ownerId" } }, { value: "stage", label: "Group by stage", group: { field: "stage" } },
  { value: "type", label: "Group by deal type", group: { field: "dealType" } }, { value: "month", label: "Group by close month", group: { field: "closeDate", bucket: "month" } },
];
const LIST_DEFAULTS = { ...DEAL_FILTER_DEFAULTS, sort: "closeDate", owner: "", type: "", pipeline: "", stage: "", group: "", from: "", to: "", range: "", split: "", grain: "" };
/**
 * What the chart's bars split by: nothing (`none`), or the matching deals' owner, stage or type. With no `split` in the
 * URL, the one the person last picked here, else stage.
 */
const SPLITS = [
  { value: "none", label: "No split", field: "none", title: "" }, { value: "owner", label: "Split by owner", field: "ownerId", title: "Owner" },
  { value: "stage", label: "Split by stage", field: "stage", title: "Stage" }, { value: "type", label: "Split by deal type", field: "dealType", title: "Deal type" },
] as const;
const DEFAULT_SPLIT = "stage";
/** How long each of the chart's bars is: a calendar month (the default), quarter or year. */
const GRAINS = [{ value: "", label: "Month" }, { value: "quarter", label: "Quarter" }, { value: "year", label: "Year" }];
const NO_FIELDS: readonly never[] = [];
type Pipelines = readonly NonNullable<FunctionReturnType<typeof api.pipelines.list>>[number][];
/** The fields a list's order or membership follows, so an edit made elsewhere reads the page again. */
const WATCH = ["name", "amount", "closeDate", "stage", "ownerId", "dealType", "isClosed", "isWon", "companyId"];
/** How often the list and its totals are read again while a CRM's first sync adds to them. */
const FIRST_SYNC_REFRESH_MS = 10_000;
/** Deals per read of an export, and how many one file holds. */
const EXPORT_PAGE = 200;

/** Today, or `offset` days from it, as the reader's calendar has it. */
function localDay(offset = 0): string {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() + offset);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
/** Legacy preference, used until a member saves filters in the combined view. */
const rangeKey = (userId: string) => `canon.deals.closeRange:${userId}`;
/** The chart's Split by a person last picked here, kept in their browser per workspace member. */
const splitKey = (userId: string) => `canon.deals.split:${userId}`;

/** A file the browser saves under its name. */
function saveFile(bytes: Uint8Array | string, type: string, filename: string) {
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type }));
  const a = Object.assign(document.createElement("a"), { href: url, download: filename });
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const text = (v: unknown) => (typeof v === "string" ? v : "");
/** Deals one rowDetails read describes: each list page, or a group's rows. */
const DETAILS_CHUNK = 50;
type DealDetails = NonNullable<FunctionReturnType<typeof api.deals.rowDetails>[number]>;

/** What the rows show that the record service doesn't hold: CRM link, CRM account, and the id module badges use. */
function useDealDetails(rows: readonly ListRow[]): ReadonlyMap<string, DealDetails> {
  const ids = rows.map((r) => r.id).join(",");
  const queries = useMemo(() => {
    const all = ids ? ids.split(",") as Id<"canonEntities">[] : [];
    const out: Record<string, { query: typeof api.deals.rowDetails; args: { streamIds: Id<"canonEntities">[] } }> = {};
    for (let i = 0; i < all.length; i += DETAILS_CHUNK) { const streamIds = all.slice(i, i + DETAILS_CHUNK); out[streamIds.join(",")] = { query: api.deals.rowDetails, args: { streamIds } }; }
    return out;
  }, [ids]);
  const results = useQueries(queries);
  return useMemo(() => {
    const out = new Map<string, DealDetails>();
    for (const [key, { args }] of Object.entries(queries)) {
      const found: FunctionReturnType<typeof api.deals.rowDetails> | Error | undefined = results[key];
      if (Array.isArray(found)) args.streamIds.forEach((id, i) => { const d = found[i]; if (d) out.set(id, d); });
    }
    return out;
  }, [queries, results]);
}

const NO_SEARCH: DealSearch = { q: "", companyIds: [], dealIds: [] };
type SearchAnswer = { search: DealSearch; partial: boolean; list?: HandedRead<ListResponse> | null; overview?: HandedRead<DealOverview> | null };
/** What the page asks for under a filter: the list, null when its rows are grouped, and the overview. */
type DealReads = { filter: ViewFilter[]; list: ((filter: ViewFilter[]) => ListQuery) | null; overview: (filter: ViewFilter[]) => FunctionArgs<typeof api.deals.overview> };

/**
 * The search box's words with the accounts they match (null until they are in), and the first page and overview that
 * came with them for the other filters as they stood when it was asked. A filter changed since reads its own.
 */
function useDealSearch(q: string, reads: DealReads): Omit<SearchAnswer, "search"> & { search: DealSearch | null } {
  const session = useViewerSession();
  const [found, setFound] = useState<SearchAnswer>({ search: NO_SEARCH, partial: false });
  const latest = useRef(reads);
  useEffect(() => { latest.current = reads; });
  useEffect(() => {
    if (!q) return;
    let on = true;
    const { filter, list, overview } = latest.current;
    const { today, grain, split } = overview(filter);
    const sort = list?.(filter).sort;
    const asked = { at: performance.now(), token: actionCacheFor(session).begin() };
    void session.run((client) => client.action(api.deals.search, {
      q, filter, overview: { today, grain, split }, ...(list ? { list: { ...(sort ? { sort } : {}), limit: PAGE } } : {}),
    }), (m) => {
      if (!on) return;
      const search = { q, companyIds: m.companyIds, dealIds: m.dealIds };
      const matched = [...filter, ...dealSearchFilter(search) as ViewFilter[]];
      setFound({
        search, partial: m.partial,
        list: list && m.list && { ...asked, key: listQueryKey(list(matched)), value: m.list },
        overview: m.overview && { ...asked, key: overviewKey({ ...overview(matched), today }), value: m.overview },
      });
    }, () => {
      // Without the accounts, the search still finds deals by name.
      if (on) setFound({ search: { ...NO_SEARCH, q }, partial: true });
    });
    return () => { on = false; };
  }, [q, session]);
  return !q ? { search: NO_SEARCH, partial: false } : found.search.q === q ? found : { search: null, partial: false };
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/**
 * A close date as it reads in the list: "Nov 15" when every date in view is this year; else with the year, "Nov 15,
 * 2026" on a wide screen and "Nov 15 '26" on a narrow one.
 */
function CloseDate({ day, withYear }: { day: string; withYear: boolean }) {
  const [y, m, d] = day.split("-").map(Number);
  if (!y || !m || !d) return <>{day}</>;
  if (!withYear) return <>{MONTHS[m - 1]} {d}</>;
  return <>
    <span className="hidden min-[1280px]:inline">{MONTHS[m - 1]} {d}, {y}</span>
    <span className="min-[1280px]:hidden">{MONTHS[m - 1]} {d} &rsquo;{String(y).slice(2)}</span>
  </>;
}

/**
 * The one key the chart and the Stage column share (the --stage-* tokens in globals.css): open stages take muted,
 * separated hues that step darker along the pipeline, so green stays won's alone and no stage wears a reserved colour.
 * Lost and "No stage" take the pale stones.
 */
const STAGE_OPEN = [1, 2, 3, 4, 5, 6].map((n) => `var(--stage-${n})`);
const STAGE_WON = "var(--stage-won)";
const STAGE_LOST = "var(--stage-lost)";
const STAGE_NONE = "var(--stage-none)";

/** A cell's side padding: tighter below 1280px so a 1024px screen fits the owner's name whole. */
const CELL_X = "px-2 xl:px-3";
/** A row's quick view and CRM link: shown on row hover or keyboard focus, on devices that can hover; always on touch. */
const ROW_ICON = "[@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100 [@media(hover:hover)]:group-focus-within:opacity-100 focus-visible:opacity-100";

export default function DealsPage() {
  return (
    <Suspense fallback={<div className="p-4 sm:p-8"><LoadingRows /></div>}>
      <DealsView />
    </Suspense>
  );
}

function DealsView() {
  const desc = useQuery(api.objects.describe, { object: "deal", includeMethods: false });
  const pipelines = useQuery(api.pipelines.list);
  const plural = useObjectLabels()("deal")!.pluralLabel;
  if (desc === undefined || pipelines === undefined) return <ViewFrame title={plural}><LoadingRows /></ViewFrame>;
  if (!desc?.readable) return <ViewFrame title={plural}><p className="text-sm text-muted-foreground">Your role does not see {plural.toLowerCase()}.</p></ViewFrame>;
  return <Deals desc={desc} pipelines={pipelines ?? NO_FIELDS} plural={plural} />;
}

function Deals({ desc, pipelines, plural }: { desc: ObjectDescription; pipelines: Pipelines; plural: string }) {
  const listBlocks = useListPageBlocks("deals", "Search deal or account");
  const viewer = useViewerSession();
  const inspection = useRecordInspection();
  const { me, mine } = useViewerSnapshot();
  const [state, setState] = useListFilters("deals", me?._id, LIST_DEFAULTS, {
    urlOnly: ["split"], previousKey: me?._id ? rangeKey(me._id) : undefined,
  });
  const fiscalStart = useQuery(api.shell.organizationContext)?.organization?.fiscalYearStartMonth ?? 1;
  const team = useQuery(api.users.list) as TeamMember[] | undefined;
  const [exportOpen, setExportOpen] = useState(false);
  const [exporting, setExporting] = useState(false);
  // Badges the workspace's modules put on deals (Override, Held), read as the viewer reads each module's docs.
  const contributed = useQuery(api.modules.contributions, { page: "deals" });
  const badgesOf = (id: string) => (contributed ?? []).flatMap((m) => (m.badges?.[id] ?? []).map((b) => ({ ...b, module: m.title })));
  const def = useMemo(() => indexObjectDef(desc as unknown as ObjectDef), [desc]);
  // The fields the reader's role sees: a hidden one is neither filtered, sorted, grouped nor charted by.
  const fields = useMemo(() => new Set(desc.fields.map((f) => f.apiName)), [desc]);
  const visible = useCallback((field: string) => fields.has(field), [fields]);
  const canSeeClosed = visible("isClosed");
  const canSeeOutcome = canSeeClosed && visible("isWon");
  const statuses = DEAL_STATUSES.filter(({ key }) => key === "all" || (key === "open" ? canSeeClosed : canSeeOutcome));
  const status = statuses.find(({ key }) => key === (state.status || DEAL_FILTER_DEFAULTS.status))?.key ?? "all";
  const [creating, setCreating] = useState(false);
  const canCreate = Boolean(desc.canCreate);
  const canArchive = Boolean(desc.canDelete);
  const stageField = desc.fields.find((f) => f.apiName === "stage");
  const stageLabel = useCallback((value: string) => (stageField && "options" in stageField ? stageField.options.find((o) => o.value === value)?.label : undefined) ?? value, [stageField]);
  const typeField = desc.fields.find((f) => f.apiName === "dealType");
  const typeOptions = typeField && "options" in typeField ? typeField.options : [];
  const typeLabel = (value: string) => typeOptions.find((o) => o.value === value)?.label ?? value;
  const names = useMemo(() => new Map((team ?? []).map((m) => [m._id, m.name])), [team]);
  const ownerName = useCallback((id: string | null) => (!id ? "Unassigned" : names.get(id) ?? (team ? "Unknown rep" : "")), [names, team]);
  const stageText = (d: { stage?: unknown; isClosed?: unknown; isWon?: unknown }) => dealStageText({
    stage: text(d.stage), ...(typeof d.isClosed === "boolean" ? { isClosed: d.isClosed } : {}), ...(typeof d.isWon === "boolean" ? { isWon: d.isWon } : {}),
  }, stageLabel);
  // Each stage's swatch, by the text the chart's split and the Stage column show.
  const stageStyles = useMemo(() => {
    const out = new Map<string, { color: string; order: number }>();
    const labels = [...new Set(pipelines.flatMap((p) => p.stages
      .filter((st) => !canSeeOutcome || (st.forecastCategory !== "closed_won" && st.forecastCategory !== "closed_lost"))
      .map((st) => stageLabel(st.value))))];
    // One token per stage while they last; a longer pipeline spreads its stages over the six, still in order.
    labels.forEach((label, i) => out.set(label, { color: STAGE_OPEN[labels.length <= STAGE_OPEN.length ? i : Math.floor((i * STAGE_OPEN.length) / labels.length)], order: i }));
    if (canSeeOutcome) {
      out.set("Closed won", { color: STAGE_WON, order: labels.length });
      out.set("Closed lost", { color: STAGE_LOST, order: labels.length + 1 });
    } else if (canSeeClosed) out.set("Closed", { color: STAGE_NONE, order: labels.length });
    out.set("No stage", { color: STAGE_NONE, order: labels.length + 2 });
    return out;
  }, [pipelines, stageLabel, canSeeOutcome, canSeeClosed]);
  // Going cold lanes, closest first: won, then open stages by win probability, then no stage and lost.
  const dealRings = useMemo(() => {
    const odds = new Map<string, number>();
    for (const p of pipelines) for (const st of p.stages) odds.set(stageLabel(st.value), Math.max(odds.get(stageLabel(st.value)) ?? 0, st.probability));
    const rank = (label: string) => label === "Closed won" ? -1 : label === "No stage" ? 1e6 : label === "Closed lost" ? 1e6 + 1 : 1000 - (odds.get(label) ?? 0);
    const order = [...stageStyles.entries()].sort(([a], [b]) => rank(a) - rank(b));
    const rings: UniverseRing[] = order.map(([label, st]) => ({ label, color: st.color }));
    const index = new Map(order.map(([label], i) => [label, i]));
    return { rings, ringOf: (label: string) => index.get(label) ?? index.get("No stage") ?? 0 };
  }, [stageStyles, pipelines, stageLabel]);
  // Split by persists per person too: no `split` in the URL reads the one they last picked, else stage.
  const [savedSplit, setSavedSplit] = useState<string | null>(null);
  useEffect(() => {
    if (mine.preview) return;
    try { setSavedSplit(window.localStorage.getItem(splitKey(me._id))); } catch { setSavedSplit(null); }
  }, [me._id, mine.preview]);
  // A split by a field the role does not see would leave the bars without their value: those bars are not split.
  const splits = SPLITS.filter((x) => x.value === "none" || visible(x.field));
  const split = [state.split, savedSplit, DEFAULT_SPLIT].flatMap((value) => splits.find((x) => x.value === value) ?? [])[0] ?? SPLITS[0];
  const pickSplit = (value: string) => {
    if (!viewer.isActive()) return;
    setState({ split: value });
    setSavedSplit(value);
    if (!mine.preview) try { window.localStorage.setItem(splitKey(me._id), value); } catch { /* a full or blocked storage keeps nothing */ }
  };
  // The stages a Stage filter offers: the picked pipeline's, else every pipeline's (named by pipeline when there are several).
  const stageChoices = useMemo(() => pipelines.filter((p) => !state.pipeline || p.name === state.pipeline)
    .flatMap((p) => p.stages.map((st) => ({ value: st.value, label: pipelines.length > 1 && !state.pipeline ? `${p.name} · ${st.label}` : st.label })))
    .concat(state.stage.startsWith(STAGE_NAMED) ? [{ value: state.stage, label: state.stage.slice(STAGE_NAMED.length) }] : []), [pipelines, state.pipeline, state.stage]);

  // The filters, as the server takes them: the list, its groups, the totals and the charts all read this one.
  const q = useDebouncedFilter(state.q.trim());
  const sort = dealListSort(state.sort, visible);
  const grain = GRAINS.some((g) => g.value === state.grain) && state.grain ? state.grain as Grain : "month";
  const grouping = GROUPS.find((g) => g.value === state.group && visible(g.group.field));
  const filterFor = (search: DealSearch) => dealListFilter({ ...state, status }, search,
    pipelines.flatMap((p) => p.stages.map((st) => ({ value: st.value, label: stageLabel(st.value), pipeline: p.name }))), visible) as ViewFilter[];
  const listOf = grouping ? null : (filter: ViewFilter[]): ListQuery => ({ object: "deal", filter, ...(sort ? { sort } : {}) });
  const overviewOf = (filter: ViewFilter[]) => ({ filter, today: localDay(), grain, split: split.field });
  const { search, partial, list: firstPage, overview: firstOverview } = useDealSearch(q, { filter: filterFor(NO_SEARCH), list: listOf, overview: overviewOf });
  const filterKey = search && JSON.stringify(filterFor(search));
  const filter = useMemo(() => (filterKey ? JSON.parse(filterKey) as ViewFilter[] : null), [filterKey]);
  const { data: overview, shown, error: overviewError, reload: reloadOverview } = useDealOverview(filter && overviewOf(filter), firstOverview);
  // The chart on screen reads by the split and period it was asked for, until the next one arrives.
  const drawnSplit = SPLITS.find((x) => x.field === shown?.split) ?? split, drawnGrain = shown?.grain ?? grain;
  const firstSync = useFirstSync();
  const firstSyncing = Boolean(firstSync);
  const list = useObjectList(filter && listOf ? listOf(filter) : null, { watch: WATCH, first: firstPage, backgroundRefreshMs: firstSyncing ? FIRST_SYNC_REFRESH_MS : undefined });
  // A new filter keeps the rows on screen, dimmed, until its own arrive. Only for a role that sees every record: these
  // rows are no longer followed live, so one a restricted reader just lost would stay in view. Held outside state: the list's rows can be a new
  // array on every render, so storing them in state would render forever.
  const unrestricted = viewerHasUnrestrictedRecords(mine);
  const [held] = useState<{ rows: ListRow[] | null }>(() => ({ rows: null }));
  const listRows = list.rows, listFailed = Boolean(list.error);
  useEffect(() => {
    if (listRows) held.rows = unrestricted ? listRows : null;
    else if (listFailed) held.rows = null;
  }, [held, listRows, listFailed, unrestricted]);
  const rows = listRows ?? (listFailed || !unrestricted ? null : held.rows);
  const updating = state.q.trim() !== q || !search || !shown || JSON.stringify(shown.filter) !== filterKey || (!grouping && list.rows === null);
  const [groupSaves, setGroupSaves] = useState<{ n: number; saves: Save[] }>({ n: 0, saves: [] });
  useRecordsSaved((saves) => setGroupSaves((was) => ({ n: was.n + 1, saves })));
  const reread = useRef({ totals: reloadOverview, all: () => {} });
  useEffect(() => {
    reread.current = { totals: reloadOverview, all: () => { void list.reload(); reloadOverview(); setGroupSaves((was) => ({ n: was.n + 1, saves: [] })); } };
  });
  const wasFirstSyncing = useRef(false);
  useEffect(() => {
    // The deals that came in last, once the sync ends.
    if (!firstSyncing && wasFirstSyncing.current) reread.current.all();
    wasFirstSyncing.current = firstSyncing;
    if (!firstSyncing) return;
    const timer = setInterval(() => { if (document.visibilityState === "visible") reread.current.totals(); }, FIRST_SYNC_REFRESH_MS);
    return () => clearInterval(timer);
  }, [firstSyncing]);

  const money = overview?.money?.map(formatWholeDealAmount).join(" · ") || "—";
  const lanes = useMemo(() => {
    const out = new Map<string, LaneBin>();
    for (const c of overview?.chart.cells ?? []) {
      const ring = dealRings.ringOf(stageText(c) || "No stage"), key = `${ring}:${c.bucket}`;
      const cell = out.get(key);
      if (cell) cell.count += c.count;
      else out.set(key, { ring, bucket: c.bucket, count: c.count });
    }
    return [...out.values()];
    // eslint-disable-next-line react-hooks/exhaustive-deps -- stageText follows stageLabel, which dealRings already tracks.
  }, [overview, dealRings]);
  const touched = overview?.chart.mode === "since";
  const chart = useMemo((): Presented | null => {
    if (!overview?.value) return null;
    const label = (p: ValuePart) => p.rest ? "Other" : p.outcome ? (p.outcome === "won" ? "Closed won" : "Closed lost")
      : drawnSplit.value === "owner" ? ownerName(p.part as string | null) : drawnSplit.value === "type" ? typeLabel(text(p.part)) || "No type" : p.part ? stageLabel(String(p.part)) : "No stage";
    return dealValueChart(overview.value, drawnGrain, drawnSplit.value === "none" ? null : { title: drawnSplit.title, label });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- typeLabel follows desc, as stageLabel does.
  }, [overview, drawnGrain, drawnSplit, ownerName, stageLabel]);
  // Split by stage, the chart takes the Stage column's swatches in pipeline order.
  const stageStyle = useMemo((): SeriesStyle | undefined => (drawnSplit.value === "stage" ? (key) => stageStyles.get(String(key)) : undefined), [drawnSplit, stageStyles]);
  // Split by stage, the stages the chart draws (the smallest fold into Other past six) in pipeline order with their
  // swatches, for the title row's legend; Other goes last in the chart's own gray.
  const stageLegend = useMemo(() => {
    if (drawnSplit.value !== "stage" || !chart || chart.keyLabels.length < 2) return null;
    const drawn = stackedSeries(chart);
    return drawn.map((s) => s.other
      ? { label: s.label, color: s.color, order: Number.MAX_SAFE_INTEGER }
      : { label: s.label, color: stageStyles.get(s.label)?.color ?? STAGE_NONE, order: stageStyles.get(s.label)?.order ?? Number.MAX_SAFE_INTEGER - 1 })
      .sort((a, b) => a.order - b.order);
  }, [drawnSplit, chart, stageStyles]);
  const owners = (overview?.owners ?? []).map((id) => ({ value: id ?? NO_OWNER, label: ownerName(id) })).sort((a, b) => a.label.localeCompare(b.label));

  /** Every deal the filters match, in the list's order, as a file: CSV or an Excel workbook. */
  const exportRows = (format: "csv" | "xlsx") => {
    if (!viewer.isActive() || !filter || exporting) return;
    setExporting(true);
    void viewer.run(async (client) => {
      const found: ListRow[] = [];
      let cursor: string | undefined, total = 0;
      do {
        const page = await client.action(api.objects.list, { object: "deal", filter, ...(sort ? { sort } : {}), limit: Math.min(EXPORT_PAGE, EXPORT_ROWS_MAX - found.length), ...(cursor ? { cursor } : {}) });
        found.push(...page.rows);
        total = page.total;
        cursor = page.nextCursor ?? undefined;
      } while (cursor && found.length < EXPORT_ROWS_MAX);
      const accounts = new Map<string, string>();
      const chunks = <T,>(all: T[], size: number) => Array.from({ length: Math.ceil(all.length / size) }, (_, i) => all.slice(i * size, (i + 1) * size));
      for (const some of chunks(found.filter((r) => !r.values.companyId).map((r) => r.id as Id<"canonEntities">), 400)) {
        await Promise.all(chunks(some, 100).map(async (streamIds) => (await client.query(api.deals.rowDetails, { streamIds })).forEach((d, i) => { if (d?.accountName) accounts.set(streamIds[i], d.accountName); })));
      }
      const companies = new Map<string, string>();
      if (mine.objects.account?.read) for (const value of chunks([...new Set(found.flatMap((r) => text(r.values.companyId) || []))], EXPORT_PAGE)) {
        for (const row of (await client.action(api.objects.list, { object: "account", filter: [{ field: "id", op: "in", value }], limit: value.length })).rows) companies.set(row.id, row.title);
      }
      return { total, body: found.map((r) => {
        const price = dealMoney({ amount: r.values.amount, currency: r.values.currency });
        return [r.title, companies.get(text(r.values.companyId)) ?? accounts.get(r.id) ?? "", price ? (price.cents / 100).toFixed(2) : "", price?.currency ?? text(r.values.currency),
          stageText(r.values), text(r.values.closeDate), visible("ownerId") ? ownerName(text(r.values.ownerId) || null) : "", typeLabel(text(r.values.dealType))];
      }) };
    }, ({ total, body }) => {
      setExporting(false);
      const header = ["Deal", "Account", "Amount", "Currency", "Stage", "Close date", "Owner", "Deal type"];
      const name = `${plural.toLowerCase()}-${new Date().toISOString().slice(0, 10)}`;
      // serializeCsvRows neutralizes a cell that would run as a spreadsheet formula (`=`, `+`, `-`, `@`, tab, CR).
      if (format === "csv") saveFile(serializeCsvRows([header, ...body]), "text/csv", `${name}.csv`);
      else saveFile(xlsx(plural, header, body, ["text", "text", "money", "text", "text", "date", "text", "text"]), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", `${name}.xlsx`);
      if (total > body.length) void viewerToast(viewer).info(`Exported the first ${body.length.toLocaleString()} of ${total.toLocaleString()}. Narrow the filters to export the rest.`);
      else void viewerToast(viewer).success(`Exported ${body.length.toLocaleString()} ${body.length === 1 ? "deal" : plural.toLowerCase()}`);
    }, () => {
      setExporting(false);
      void viewerToast(viewer).error("Could not create the complete export. Try again or narrow the filters.");
    });
  };
  const footer = useRef<HTMLDivElement>(null);
  const tableEnd = useRef<HTMLDivElement>(null);
  const [rowsBeneath, setRowsBeneath] = useState(false);
  useEffect(() => {
    const scroller = footer.current?.closest<HTMLElement>("#main") ?? null;
    const pad = () => { if (scroller && footer.current) scroller.style.scrollPaddingBottom = `${footer.current.offsetHeight}px`; };
    pad();
    window.addEventListener("resize", pad);
    // Rows run on beneath the pinned footer while the table's end is below the footer's top: an observer on a marker
    // at the table's end, with the footer's height taken off the bottom of the scroll area, says when that changes.
    let observer: IntersectionObserver | null = null;
    if (tableEnd.current && typeof IntersectionObserver !== "undefined") {
      observer = new IntersectionObserver(([entry]) => {
        const top = entry.rootBounds?.top ?? 0;
        setRowsBeneath(!entry.isIntersecting && entry.boundingClientRect.top > top);
      }, { root: scroller, rootMargin: `0px 0px -${footer.current?.offsetHeight ?? 0}px 0px` });
      observer.observe(tableEnd.current);
    }
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", pad);
      if (scroller) scroller.style.scrollPaddingBottom = "";
    };
  }, [rows?.length]);
  const sortBy = (key: DealSortKey) => setState({ sort: sort?.field === key && sort.dir === "asc" ? `-${key}` : key });
  // Every header keeps a fixed slot right of its label: the active sort's arrow in ink, a muted ↕ on hover or focus.
  const SortHeader = ({ k, label, end }: { k: DealSortKey; label: string; end?: boolean }) => (
    <th className={cn("whitespace-nowrap py-1.5", CELL_X, end && "text-right")} aria-sort={sort?.field === k ? (sort.dir === "desc" ? "descending" : "ascending") : "none"}>
      <button type="button" onClick={() => sortBy(k)}
        className="group/sort -mx-1 inline-flex items-center gap-1 px-1 py-0.5 hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring">
        {label}
        <span aria-hidden className="inline-flex w-3 justify-center">
          {sort?.field !== k ? <ArrowUpDown className="h-3 w-3 opacity-0 group-hover/sort:opacity-50 group-focus-visible/sort:opacity-50" />
            : sort.dir === "desc" ? <ArrowDown className="h-3 w-3 text-foreground" /> : <ArrowUp className="h-3 w-3 text-foreground" />}
        </span>
        {sort?.field !== k && <span className="sr-only">, sortable</span>}
      </button>
    </th>
  );
  const head = "whitespace-nowrap py-1.5";
  const tableHead = (
    <thead className="bg-muted/50 text-left text-xs font-medium text-muted-foreground">
      <tr>
        <SortHeader k="name" label="Deal" />
        <th className={cn(head, CELL_X)}>Account</th>
        <SortHeader k="amount" label="Amount" end />
        <th className={cn(head, CELL_X)}>Stage</th>
        <SortHeader k="closeDate" label="Close date" />
        <th className={cn(head, CELL_X)}>Owner</th>
      </tr>
    </thead>
  );
  const renderRows = (some: readonly ListRow[]) => <DealRows {...{ rows: some, companyField: desc.fields.filter((f) => f.apiName === "companyId"), badgesOf, stageText, stageStyles, ownerName }} />;

  return (
    <ViewFrame title={plural} actions={[
      ...(canSeeClosed ? [{ id: "deals-quarter", label: "This quarter", icon: <Target className="size-3.5" />, href: "/dashboard/revenue" }, { id: "deals-review", label: "Review open deals", icon: <ListChecks className="size-3.5" />, href: "/dashboard/deals/review" }] : []),
      ...(canCreate ? [{ id: "deals-new", label: "New deal", onClick: () => setCreating(true), primary: true }] : []),
    ]} secondaryActions={<>
      <span className="relative inline-flex" onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setExportOpen(false); }}>
        <button type="button" className="view-action" aria-haspopup="menu" aria-expanded={exportOpen} disabled={!overview?.count || exporting} onClick={() => setExportOpen((o) => !o)}><Download className="h-3.5 w-3.5" />{exporting ? "Exporting…" : "Export"}<ChevronDown className="h-3 w-3" /></button>
        {exportOpen && !!overview?.count && (
          <span role="menu" className="absolute top-full right-0 z-20 mt-1 flex min-w-40 flex-col border border-border bg-popover py-1 text-xs shadow-sm">
            <button type="button" role="menuitem" className="px-3 py-1.5 text-left hover:bg-muted" onClick={() => { setExportOpen(false); exportRows("csv"); }}>CSV (.csv)</button>
            <button type="button" role="menuitem" className="px-3 py-1.5 text-left hover:bg-muted" onClick={() => { setExportOpen(false); exportRows("xlsx"); }}>Excel (.xlsx)</button>
          </span>
        )}
      </span>
      {canCreate && <CsvImport object="deal" label="deals" className="view-action" />}
    </>} filterReset={{ onClick: () => setState({ ...DEAL_FILTER_DEFAULTS, sort: LIST_DEFAULTS.sort, owner: "", type: "", pipeline: "", stage: "", group: "", from: "", to: "", range: "", grain: "" }), disabled: isDefaultDealFilter(state) && state.sort === LIST_DEFAULTS.sort && !state.owner && !state.type && !state.pipeline && !state.stage && !state.group && !state.from && !state.to && !state.grain }} controls={(clearFilters) => (
      listBlocks.toolbar({
        search: { label: "Search deals", value: state.q, onChange: (q) => setState({ q }) },
        actions: <>
          <span role="group" aria-label="View" className="flex h-8 border border-border text-xs">
            <span aria-current="page" className="flex h-full items-center gap-1.5 border-r border-border bg-muted px-2.5 font-medium text-foreground"><List aria-hidden className="h-3.5 w-3.5" />List</span>
            <Link href="/dashboard/records/deal?layout=board" className="flex h-full items-center gap-1.5 px-2.5 text-muted-foreground hover:text-foreground">
              <KanbanSquare aria-hidden className="h-3.5 w-3.5" />Board
            </Link>
          </span>
          <ListLinks object="deal" />
          {canArchive && (
            <Link href="/dashboard/records/deal?bin=1" className="view-action">
              <Archive className="h-3.5 w-3.5" /> Archived
            </Link>
          )}
        </>,
        clearFilters,
        filters: [
          ...(canSeeClosed ? [{ key: "status", label: "Status", ariaLabel: "Deal status", value: status, onChange: (status: string) => setState({ status }),
            options: statuses.map(({ key, label }) => ({ value: key, label })) }] : []),
          { key: "owner", label: "Owner", ariaLabel: "Filter by owner", value: state.owner, onChange: (owner) => setState({ owner }),
            options: [{ value: "", label: "All owners" }, ...owners, ...(state.owner && !owners.some((o) => o.value === state.owner) ? [{ value: state.owner, label: state.owner === NO_OWNER ? "Unassigned" : ownerName(state.owner) }] : [])] },
          { key: "type", label: "Type", ariaLabel: "Filter by deal type", value: state.type, onChange: (type) => setState({ type }),
            options: [{ value: "", label: "All types" }, ...typeOptions.map((o) => ({ value: o.value, label: o.label }))] },
          ...(pipelines.length > 1 ? [{
            key: "pipeline", label: "Pipeline", ariaLabel: "Filter by pipeline", value: state.pipeline,
            onChange: (pipeline: string) => setState({ pipeline, stage: "" }),
            options: [{ value: "", label: "All pipelines" }, ...pipelines.map((p) => ({ value: p.name, label: p.name }))],
          }] : []),
          ...(stageChoices.length > 0 ? [{
            key: "stage", label: "Stage", ariaLabel: "Filter by stage", value: state.stage,
            onChange: (stage: string) => setState({ stage }),
            options: [{ value: "", label: "All stages" }, ...stageChoices],
          }] : []),
          { key: "group", label: "Group", ariaLabel: "Group by", value: grouping?.value ?? "", onChange: (group) => setState({ group }),
            options: [{ value: "", label: "No grouping" }, ...GROUPS.filter((g) => visible(g.group.field)).map(({ value, label }) => ({ value, label }))] },
          { key: "closeDate", control: <DateRangeInput className="min-w-0 max-w-full" label="Close date" fiscalYearStartMonth={fiscalStart}
            value={state.from || state.to ? { from: state.from || null, to: state.to || null, label: state.range || undefined } : null}
            onChange={(r) => setState({ from: r?.from ?? "", to: r?.to ?? "", range: r?.label ?? "" })} /> },
        ],
      })
    )}>
      <DealTwinsNotice className="mb-2" />
      <CallSuggestions className="mb-2" />

      {listBlocks.chart(overview?.count ? <UniverseChart
        object="deal"
        view="cold"
        title={touched ? "Going cold" : "Closing"}
        note={touched ? undefined : "Days until each deal's close date. Once your plays record touches, this shows days since the last one."}
        time={touched ? { mode: "since", label: "last touch" } : { mode: "until", label: "closes" }}
        // A bubble lists its deals: its stage (or won/lost) and its close-date range.
        // Going cold buckets by last touch, which the list can't filter on.
        pickLane={touched ? undefined : (ring, days) => {
          const label = dealRings.rings[ring]?.label;
          const stages = pipelines.flatMap((p) => p.stages).filter((st) => stageLabel(st.value) === label);
          const dates = days ? { from: days.from === undefined ? "" : localDay(days.from), to: days.to === undefined ? "" : localDay(days.to - 1), range: "" } : {};
          setState({
            ...(canSeeOutcome && label === "Closed won" ? { status: "won", stage: "" }
              : canSeeOutcome && label === "Closed lost" ? { status: "lost", stage: "" }
              : stages.length ? { status: canSeeOutcome ? "open" : "all", stage: stages.length > 1 ? `${STAGE_NAMED}${label}` : stages[0].value } : {}),
            ...dates,
          });
        }}
        rings={dealRings.rings}
        lanes={lanes}
        extra={chart && ((chart.subtotals.length || chart.groups.length) > 1 || state.grain !== "") ? { id: "value", label: "Value over time", node: (
          <div aria-label="Deal value over time">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1 pt-1.5 text-xs">
                <span className="whitespace-nowrap font-medium text-foreground">
                  {chart.measureLabels[0].replace(/^Amount/, "Deal value")} by {chart.keyLabels[0].toLowerCase()}
                </span>
                {stageLegend && (
                  <ul aria-label="Stages" className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground">
                    {stageLegend.map((st) => (
                      <li key={st.label} className="flex items-center gap-1.5"><span aria-hidden className="size-3 shrink-0" style={{ background: st.color }} />{st.label}</li>
                    ))}
                  </ul>
                )}
              </div>
              <span className="flex items-center gap-2">
                <SelectField aria-label="Time grain" value={state.grain} onValueChange={(v) => setState({ grain: v })} options={GRAINS} />
                <SelectField aria-label="Split by" value={split.value} onValueChange={pickSplit} options={splits.map(({ value, label }) => ({ value, label }))} />
              </span>
            </div>
            <ReportChart p={chart} kind="column" height={150} tightAxis caption={false} seriesStyle={stageStyle} maxBarWidth={72}
              display={split.value !== "none" ? { stacked: true, labels: true, ...(stageLegend ? { legend: "none" as const } : {}) } : { labels: true }} />
          </div>
        ) } : undefined}
      /> : null)}
      {overviewError && <ReadFailure message={overviewError} retry={reloadOverview} retained={overview !== null} />}
      {!grouping && list.error && <ReadFailure message={list.error} retry={() => void list.reload()} retained={rows !== null} />}
      {(!grouping && rows === null) || !filter ? (
        !grouping && list.error ? null : <>
          <p role="status" className="py-2 text-sm text-muted-foreground">
            Loading deals…
          </p>
          <LoadingRows />
        </>
      ) : !updating && overview?.count === 0 && !rows?.length ? (
        <EmptyState
          icon={TrendingUp}
          title={overview.all ? "No deals match" : "No deals yet"}
          description={overview.all ? "Change the status or clear the search." : firstSync ? `${firstSync.name} is still syncing. Its deals appear here as they come in.` : "Create a deal here, import a spreadsheet, or connect HubSpot or Salesforce."}
          action={overview.all || !canCreate ? undefined : { label: "New deal", onClick: () => setCreating(true) }}
        />
      ) : (
        <>
          {grouping ? (
            <GroupedRows
              object="deal" def={def} group={grouping.group} field={groupField(desc, grouping.group.field, pipelines)} label={GROUP_NAMES[grouping.value]}
              filter={filter} sort={sort} watch={WATCH} team={team} saves={groupSaves} columnCount={6} header={tableHead}
              onStale={() => setGroupSaves((was) => ({ n: was.n + 1, saves: [] }))}
              lookupFields={NO_FIELDS} aiFields={NO_FIELDS} renderRows={renderRows}
            />
          ) : (
            <div aria-busy={updating} className={cn("overflow-x-auto border border-border transition-opacity", updating && "opacity-60")}>
              <table className="w-full text-sm">
                {tableHead}
                <tbody>{renderRows(rows ?? [])}</tbody>
              </table>
            </div>
          )}
          <div ref={tableEnd} aria-hidden className="h-px" />
          {/*
            Pinned to the bottom so the count, total and action stay in view. The page's scroll area keeps a bottom padding
            of the footer's height, so focus and the scroll's end never leave a row under it; while rows run on beneath
            it, a top border and shadow mark the edge. It sits above the first column a phone pins (globals.css), and leaves the page's pencil its corner there.
          */}
          <div ref={footer} className={cn("sticky bottom-0 z-10 flex flex-wrap items-center gap-3 border border-t-0 border-border bg-card px-3 py-2 text-xs max-md:pr-16", rowsBeneath && "border-t border-t-foreground/25 shadow-[0_-8px_10px_-6px_rgb(0_0_0/0.22)]")}>
            <span role="status" className="tabular-nums text-muted-foreground">
              {overview === null ? "Counting…" : <>
                {!grouping && rows && rows.length < overview.count ? `${rows.length.toLocaleString()} of ` : ""}{overview.count.toLocaleString()} {overview.count === 1 ? "deal" : "deals"}{firstSync && " so far"}
                {overview.money && <> · <span className="font-medium text-foreground">Total {money}</span></>}
                {updating && " · Updating…"}
              </>}
              {partial && " · Some matching accounts are left out. Type more of the name."}
            </span>
            {!grouping && list.hasMore && (
              <button type="button" disabled={list.loadingMore} className="border border-border px-2 py-1 font-medium hover:bg-muted disabled:opacity-50" onClick={() => void list.loadMore()}>
                {list.loadingMore ? "Loading…" : "Load more"}
              </button>
            )}
            <span className="ml-auto"><DealGapScan /></span>
          </div>
        </>
      )}
      {canCreate && (
        <DealCreateDialog
          desc={desc}
          open={creating}
          onClose={() => setCreating(false)}
          onCreated={({ result, streamId }) => {
            setCreating(false);
            announceRecordsSaved(viewer, saveOf(result), ["deal"]);
            void viewerToast(viewer).success("Created deal", inspection ? {
              action: { label: "Open", onClick: () => inspection.open({ object: "deal", id: streamId }) },
            } : undefined);
          }}
        />
      )}

    </ViewFrame>
  );
}

const GROUP_NAMES: Record<string, string> = { owner: "Owner", stage: "Stage", type: "Deal type", month: "Close month" };

/** The grouping's field; a stage names its pipeline when there are several, since two can share a stage's name. */
function groupField(desc: ObjectDescription, name: string, pipelines: Pipelines): FieldDescription | undefined {
  const field = desc.fields.find((f) => f.apiName === name);
  if (name !== "stage" || !field || !("options" in field) || pipelines.length < 2) return field;
  const pipelineOf = new Map(pipelines.flatMap((p) => p.stages.map((st) => [st.value, p.name] as const)));
  return { ...field, options: field.options.map((o) => ({ ...o, label: pipelineOf.has(o.value) ? `${pipelineOf.get(o.value)} · ${o.label}` : o.label })) } as FieldDescription;
}

/** The list's rows: a page of them, or one group's. */
function DealRows({ rows, companyField, badgesOf, stageText, stageStyles, ownerName }: {
  rows: readonly ListRow[];
  companyField: readonly FieldDescription[];
  badgesOf: (dealId: string) => { label: string; tone?: string | null; module: string }[];
  stageText: (values: ListRow["values"]) => string;
  stageStyles: ReadonlyMap<string, { color: string }>;
  ownerName: (id: string | null) => string;
}) {
  const details = useDealDetails(rows);
  const companies = useLookupTitles(companyField, rows);
  const thisYear = new Date().getFullYear();
  const withYear = rows.some((r) => Number(text(r.values.closeDate).slice(0, 4)) !== thisYear);
  return rows.map((d) => {
    const more = details.get(d.id);
    const money = dealMoney({ amount: d.values.amount, currency: d.values.currency });
    const companyId = text(d.values.companyId);
    const account = (companyId ? companies[companyId] : undefined) ?? more?.accountName ?? "";
    const stage = stageText(d.values), closeDate = text(d.values.closeDate);
    const color = stageStyles.get(stage)?.color ?? STAGE_NONE;
    // The review asks for a decision on the same deals. A phone shows the name first and the date only after a scroll.
    const late = (className: string) => d.values.isClosed === false && closeDate && closeDate < localDay() ? <span className={cn("text-xs text-destructive", className)}>Date passed</span> : null;
    return (
      <tr key={d.id} className="group border-t border-border">
        {/* One line with an ellipsis; the full name is the link's title. On row hover or focus it reads as a link. */}
        <td className={cn("w-[36%] max-w-0 py-2 record-name", CELL_X)}>
          <div className="flex min-w-0 items-center gap-1">
            <RecordLink object="deal" id={d.id} recordName={d.title} title={d.title} className="line-clamp-2 min-w-0 underline-offset-2 hover:underline group-hover:underline focus-visible:underline">
              {d.title}
            </RecordLink>
            <RecordQuickView object="deal" id={d.id} label={d.title} className={ROW_ICON} />
            {more?.crmUrl && (
              <SafeExternalLink href={more.crmUrl} aria-label="Open in CRM" className={cn("ml-0.5 shrink-0 text-muted-foreground hover:text-foreground", ROW_ICON)}>
                <ExternalLink className="h-3 w-3" />
              </SafeExternalLink>
            )}
            {more && badgesOf(more.dealId).map((b) => (
              <span key={`${b.module}:${b.label}`} title={`From ${b.module}`} data-module-badge={b.label}
                className={cn("ml-1 shrink-0 border px-1.5 py-0.5 text-[11px] font-medium", MODULE_BADGE_TONES[b.tone ?? "neutral"] ?? MODULE_BADGE_TONES.neutral)}>{b.label}</span>
            ))}
          </div>
          {late("sm:hidden")}
        </td>
        {/* Account gives its width to the deal name: one line, the full text in the title. */}
        <td className={cn("w-[16%] max-w-0 truncate py-2", CELL_X)} title={account || undefined}>
          {companyId ? (
            <RecordLink className="hover:underline" object="account" id={companyId} recordName={companies[companyId]}>{account || "—"}</RecordLink>
          ) : more?.accountDomain ? (
            <Link className="hover:underline" href={`/dashboard/accounts?q=${encodeURIComponent(more.accountDomain)}`}>{account || more.accountDomain}</Link>
          ) : account || <span className="text-muted-foreground">—</span>}
        </td>
        <td className={cn("whitespace-nowrap py-2 text-right tabular-nums", CELL_X)}>
          {money ? formatWholeDealAmount(money) : <span className="text-muted-foreground">—</span>}
        </td>
        <td className={cn("py-2", CELL_X)}>
          {/* A badge, not a control: a soft fill tinted from the stage's token, no border, its swatch kept. */}
          {stage ? (
            <span className="inline-flex items-center gap-1 whitespace-nowrap px-1 py-px text-xs text-foreground" style={{ background: `color-mix(in srgb, ${color} 16%, var(--background))` }}>
              <span aria-hidden className="size-2.5 shrink-0" style={{ background: color }} />
              {stage}
            </span>
          ) : <span className="text-muted-foreground">—</span>}
        </td>
        <td className={cn("whitespace-nowrap py-2 tabular-nums", CELL_X)} title={closeDate || undefined}>{closeDate ? <>
          <CloseDate day={closeDate} withYear={withYear} />
          {late("hidden sm:block")}
        </> : <span className="text-muted-foreground">—</span>}</td>
        <td className={cn("whitespace-nowrap py-2", CELL_X)}>{ownerName(text(d.values.ownerId) || null)}</td>
      </tr>
    );
  });
}
