"use client";

import { useObjectLabels } from "@/components/records/object-labels";
import { Suspense, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { usePaginatedQuery, useQuery } from "convex/react";
import { Archive, ArrowDown, ArrowUp, ArrowUpDown, ChevronDown, Download, ExternalLink, KanbanSquare, List, TrendingUp } from "lucide-react";
import { api } from "../../../../convex/_generated/api";
import { EmptyState, LoadingRows, ViewFrame } from "@/components/dashboard";
import { CsvImport } from "@/components/records/csv-import";
import { useListPageBlocks } from "@/components/records/list-page-blocks";
import { CallSuggestions } from "@/components/crm/call-suggestions";
import { DealGapScan } from "@/components/crm/deal-gaps";
import { DealCreateDialog } from "@/components/records/deal-create";
import { RecordLink, RecordQuickView } from "@/components/records/record-context";
import { UniverseChart, type UniverseRing } from "@/components/records/universe-chart";
import { DEAL_FILTER_DEFAULTS, DEAL_STATUSES, dealStageText, isDefaultDealFilter, matchesDealStatus } from "@/lib/deal-filter";
import { dealMoney, dealTotal, formatWholeDealAmount } from "@/lib/deal-money";
import { useViewerSession } from "@/components/shell/viewer-session";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";
import { viewerToast } from "@/lib/viewer-toast";
import { useListFilters } from "@/lib/list-filters";
import { cn, formatCurrency } from "@/lib/utils";
import { SelectField } from "@/components/ui/select";
import { ReportChart, stackedSeries, type SeriesStyle } from "@/components/reports/report-chart";
import { bucketLabel, type Presented } from "@/components/reports/present";
import { stageOf } from "../../../../convex/lib/pipelines";
import { DateRangeInput } from "@/components/modules/date-range-input";
import { xlsx } from "../../../../modules/kernel/xlsx";
import { SafeExternalLink } from "@/components/ui/safe-external-link";
import { serializeCsvRows } from "@/lib/csv-export";

/** A module badge's tone, as a module page's badges show it. */
const MODULE_BADGE_TONES: Record<string, string> = {
  info: "border-border bg-muted text-foreground", success: "border-primary bg-primary/10 text-primary", danger: "border-destructive bg-destructive/10 text-destructive",
  warn: "border-amber-600 bg-amber-500/10 text-amber-800 dark:text-amber-300", neutral: "border-border bg-card text-muted-foreground",
};

/** Rows the list shows before "Load more". */
const PAGE = 50;
/** Rows each group shows when the list is grouped, and how many more each "Show more" adds (QuotaQueue's deals list). */
const GROUP_PAGE = 5;
/** Columns a header sorts by, and how each compares. */
const SORTS = ["name", "account", "amount", "stage", "closeDate", "owner"] as const;
type SortKey = (typeof SORTS)[number];
const GROUPS = [
  { value: "", label: "No grouping" }, { value: "owner", label: "Group by owner" }, { value: "stage", label: "Group by stage" },
  { value: "type", label: "Group by deal type" }, { value: "pipeline", label: "Group by pipeline" }, { value: "month", label: "Group by close month" },
];
const LIST_DEFAULTS = { ...DEAL_FILTER_DEFAULTS, sort: "closeDate", owner: "", type: "", pipeline: "", stage: "", group: "", from: "", to: "", range: "", split: "", grain: "" };
/**
 * What the chart's bars split by: nothing (`none`), or the listed deals' owner, stage, type or account. With no `split`
 * in the URL, the one the person last picked here, else stage.
 */
const SPLITS = [
  { value: "none", label: "No split" }, { value: "owner", label: "Split by owner" }, { value: "stage", label: "Split by stage" },
  { value: "type", label: "Split by deal type" }, { value: "account", label: "Split by account" },
];
const DEFAULT_SPLIT = "stage";
/** How long each of the chart's bars is: a calendar month (the default), quarter or year. */
const GRAINS = [{ value: "", label: "Month" }, { value: "quarter", label: "Quarter" }, { value: "year", label: "Year" }];
const GRAIN_MONTHS: Record<string, number> = { "": 1, quarter: 3, year: 12 };
/** The first day of the period a close date falls in, at a grain of `months` months (1, 3 or 12). */
function periodStart(day: string, months: number): string {
  const [y, m] = day.split("-").map(Number);
  const first = months === 12 ? 1 : Math.floor((m - 1) / months) * months + 1;
  return `${y}-${String(first).padStart(2, "0")}-01`;
}
/** The first day of the period after the one starting on `start`. */
function nextPeriod(start: string, months: number): string {
  const [y, m] = start.split("-").map(Number);
  const at = y * 12 + (m - 1) + months;
  return `${Math.floor(at / 12)}-${String((at % 12) + 1).padStart(2, "0")}-01`;
}
const periodLabel = (start: string, grain: string) => (grain === "year" ? start.slice(0, 4) : bucketLabel(start, grain === "quarter" ? "quarter" : "month"));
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

/** Deals per page: matches deals.page's cap, so a large workspace loads in a few round trips. */
const DEAL_PAGE = 300;

function useDealRows() {
  const viewer = useViewerSession();
  const { mine: permission } = useViewerSnapshot();
  const { results, status, loadMore } = usePaginatedQuery(api.deals.page, {}, { initialNumItems: DEAL_PAGE });
  useEffect(() => {
    if (viewer.isActive() && status === "CanLoadMore") loadMore(DEAL_PAGE);
  }, [status, loadMore, viewer]);
  const complete = status === "Exhausted";
  const ids = useMemo(() => complete && permission?.objects.account?.read
    ? [...new Set(results.flatMap((d) => d.company.kind === "stored" ? [d.company.companyId] : []))].sort()
    : [], [complete, permission, results]);
  const key = ids.length ? JSON.stringify(ids) : "";
  const [lookup, setLookup] = useState<{ key: string; names: Map<string, string> | null }>();
  useEffect(() => {
    if (!key) return;
    let live = true;
    void viewer.run(async client => {
      const names = new Map<string, string>();
      const requested: string[] = JSON.parse(key);
      for (let i = 0; i < requested.length; i += 150) {
        const value = requested.slice(i, i + 150);
        let cursor: string | undefined;
        do {
          const page = await client.action(api.objects.list, { object: "account", filter: [{ field: "id", op: "in", value }], limit: value.length, cursor });
          if (!live) return null;
          for (const row of page.rows) names.set(row.id, row.title);
          cursor = page.nextCursor ?? undefined;
        } while (cursor);
      }
      return names;
    }, names => {
      if (live) setLookup({ key, names });
    }, () => {
      if (live) setLookup({ key, names: null });
    });
    return () => { live = false; };
  }, [key, viewer]);
  const names = key && lookup?.key === key ? lookup.names : undefined;
  // Rows show from the first page on: until the account lookup lands (or if it fails), a linked deal reads the account
  // name the deal itself carries. The status line says when the list is still partial.
  const shown = status === "LoadingFirstPage" || permission === undefined ? undefined : results;
  return { deals: shown, companyNames: names ?? undefined, namesPending: Boolean(key) && names === undefined, count: results.length, complete };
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
/** A Stage filter on every stage of this name: a chart lane holds all pipelines' stages that share one. */
const STAGE_NAMED = "name:";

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
  const listBlocks = useListPageBlocks("deals", "Search deal or account");
  const plural = useObjectLabels()("deal")!.pluralLabel;
  const viewer = useViewerSession();
  const { me, mine } = useViewerSnapshot();
  const [state, setState] = useListFilters("deals", me?._id, LIST_DEFAULTS, {
    urlOnly: ["split"], previousKey: me?._id ? rangeKey(me._id) : undefined,
  });
  const fiscalStart = useQuery(api.organizations.context)?.organization?.fiscalYearStartMonth ?? 1;
  const [exportOpen, setExportOpen] = useState(false);
  const [shown, setShown] = useState(PAGE);
  // Grouped: the rows each group shows, by grouping, so another grouping starts each group at its first page again.
  const [groupShown, setGroupShown] = useState<{ by: string; n: Record<string, number> }>({ by: "", n: {} });
  const pipelines = useQuery(api.pipelines.list);
  const { deals: loaded, companyNames, namesPending, count, complete } = useDealRows();
  // Badges the workspace's modules put on deals (Override, Held), read as the viewer reads each module's docs.
  const contributed = useQuery(api.modules.contributions, { page: "deals" });
  const badgesOf = (id: string) => (contributed ?? []).flatMap((m) => (m.badges?.[id] ?? []).map((b) => ({ ...b, module: m.title })));
  const desc = useQuery(api.objects.describe, { object: "deal", includeMethods: false });
  const deals = useMemo(() => pipelines !== undefined && desc !== undefined
    ? loaded?.map(({ amount, ...d }) => ({ ...d, money: dealMoney({ amount, currency: d.currency }) }))
    : undefined, [loaded, pipelines, desc]);
  const canSeeClosed = desc?.fields.some((f) => f.apiName === "isClosed");
  const canSeeOutcome = canSeeClosed && desc?.fields.some((f) => f.apiName === "isWon");
  const statuses = DEAL_STATUSES.filter(({ key }) => key === "all" || (key === "open" ? canSeeClosed : canSeeOutcome));
  const status = statuses.find(({ key }) => key === (state.status || DEAL_FILTER_DEFAULTS.status))?.key ?? "all";
  const [creating, setCreating] = useState(false);
  const canCreate = Boolean(desc?.canCreate);
  const canArchive = Boolean(desc?.canDelete);
  const stageField = desc?.fields.find((f) => f.apiName === "stage");
  const stageLabel = (value: string) => (stageField && "options" in stageField ? stageField.options.find((o) => o.value === value)?.label : undefined) ?? value;
  const typeField = desc?.fields.find((f) => f.apiName === "dealType");
  const typeOptions = typeField && "options" in typeField ? typeField.options : [];
  const typeLabel = (value: string) => typeOptions.find((o) => o.value === value)?.label ?? value;
  const companyOf = (d: NonNullable<typeof deals>[number]) => (d.company.kind === "stored" ? companyNames?.get(d.company.companyId) ?? d.accountName : d.accountName) ?? "";
  const stageText = (d: NonNullable<typeof deals>[number]) => dealStageText(d, stageLabel);
  // Each stage's swatch, by the text the chart's split and the Stage column show.
  const stageStyles = useMemo(() => {
    const out = new Map<string, { color: string; order: number }>();
    const labels = [...new Set((pipelines ?? []).flatMap((p) => p.stages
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pipelines, desc, canSeeOutcome, canSeeClosed]);
  // Orbit rings and Going cold lanes, closest first: won, then open stages by win probability, then no stage and lost.
  const dealRings = useMemo(() => {
    const odds = new Map<string, number>();
    for (const p of pipelines ?? []) for (const st of p.stages) odds.set(stageLabel(st.value), Math.max(odds.get(stageLabel(st.value)) ?? 0, st.probability));
    const rank = (label: string) => label === "Closed won" ? -1 : label === "No stage" ? 1e6 : label === "Closed lost" ? 1e6 + 1 : 1000 - (odds.get(label) ?? 0);
    const order = [...stageStyles.entries()].sort(([a], [b]) => rank(a) - rank(b));
    const rings: UniverseRing[] = order.map(([label, st]) => ({ label, color: st.color }));
    const index = new Map(order.map(([label], i) => [label, i]));
    return { rings, ringOf: (label: string) => index.get(label) ?? index.get("No stage") ?? 0 };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- stageLabel follows desc, which stageStyles already tracks.
  }, [stageStyles, pipelines]);
  // The last touch a deal's play recorded, by the deal's stream; deals without a play show as having none.
  const [touches, setTouches] = useState<Map<string, number>>();
  useEffect(() => {
    let on = true;
    void viewer.run(client => client.action(api.dealPlays.list, {}), plays => {
      if (on) setTouches(new Map(plays.flatMap((p) => (p.lastTouch ? [[p.streamId, p.lastTouch.at] as const] : []))));
    }, () => { if (on) setTouches(new Map()); });
    return () => { on = false; };
  }, [viewer]);
  const pipelineOf = (d: NonNullable<typeof deals>[number]) => (pipelines && d.stage ? stageOf(pipelines, d.stage)?.pipeline.name : undefined) ?? "No pipeline";
  const owners = useMemo(() => [...new Map((deals ?? []).map((d) => [d.primaryRepId ?? "", d.primaryRepName])).entries()].sort((a, b) => a[1].localeCompare(b[1])), [deals]);
  // Split by persists per person too: no `split` in the URL reads the one they last picked, else stage.
  const [savedSplit, setSavedSplit] = useState<string | null>(null);
  useEffect(() => {
    if (mine.preview) return;
    try { setSavedSplit(window.localStorage.getItem(splitKey(me._id))); } catch { setSavedSplit(null); }
  }, [me._id, mine.preview]);
  const split = SPLITS.some((x) => x.value === state.split) ? state.split : SPLITS.some((x) => x.value === savedSplit) ? savedSplit! : DEFAULT_SPLIT;
  const pickSplit = (value: string) => {
    if (!viewer.isActive()) return;
    setState({ split: value });
    setSavedSplit(value);
    if (!mine.preview) try { window.localStorage.setItem(splitKey(me._id), value); } catch { /* a full or blocked storage keeps nothing */ }
  };
  // Split by stage, the chart takes the Stage column's swatches in pipeline order.
  const stageStyle = useMemo((): SeriesStyle | undefined => (split === "stage" ? (key) => stageStyles.get(String(key)) : undefined), [split, stageStyles]);
  // The stages a Stage filter offers: the picked pipeline's, else every pipeline's (named by pipeline when there are several).
  const stageChoices = useMemo(() => (pipelines ?? []).filter((p) => !state.pipeline || p.name === state.pipeline)
    .flatMap((p) => p.stages.map((st) => ({ value: st.value, label: (pipelines?.length ?? 0) > 1 && !state.pipeline ? `${p.name} · ${st.label}` : st.label })))
    .concat(state.stage.startsWith(STAGE_NAMED) ? [{ value: state.stage, label: state.stage.slice(STAGE_NAMED.length) }] : []), [pipelines, state.pipeline, state.stage]);
  const sortKey = (state.sort.replace(/^-/, "") as SortKey);
  const descending = state.sort.startsWith("-");

  const rows = useMemo(() => {
    if (!deals) return null;
    const q = (state.q ?? "").trim().toLowerCase();
    const by: Record<SortKey, (d: NonNullable<typeof deals>[number]) => string | number> = {
      name: (d) => d.name.toLowerCase(), account: (d) => companyOf(d).toLowerCase(), amount: (d) => d.money?.cents ?? -Infinity,
      stage: (d) => stageText(d).toLowerCase(), closeDate: (d) => d.closeDate, owner: (d) => d.primaryRepName.toLowerCase(),
    };
    const key = by[SORTS.includes(sortKey) ? sortKey : "closeDate"];
    return deals
      .filter((d) => {
        if (!matchesDealStatus(status, d)) return false;
        if (state.owner && (d.primaryRepId ?? "") !== state.owner) return false;
        if (state.type && d.dealType !== state.type) return false;
        if (state.pipeline && pipelineOf(d) !== state.pipeline) return false;
        if (state.stage && (state.stage.startsWith(STAGE_NAMED) ? !d.stage || stageLabel(d.stage) !== state.stage.slice(STAGE_NAMED.length) : (d.stage ?? "") !== state.stage)) return false;
        // A close-date range (a pay period, "last quarter"): deals closing from `from` through `to`.
        if (state.from && d.closeDate < state.from) return false;
        if (state.to && d.closeDate > state.to) return false;
        return !q || d.name.toLowerCase().includes(q) || companyOf(d).toLowerCase().includes(q);
      })
      .sort((a, b) => {
        const x = key(a), y = key(b);
        const c = x < y ? -1 : x > y ? 1 : a.closeDate.localeCompare(b.closeDate);
        return descending ? -c : c;
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deals, companyNames, pipelines, desc, status, state.q, state.owner, state.type, state.pipeline, state.stage, state.from, state.to, sortKey, descending]);
  // Time on the deal chart: days since the last touch once a quarter of the listed deals have one; before that (a new
  // workspace's plays have touched nothing) days until the close date, which every deal carries from the start.
  const dealTime = useMemo(() => {
    const listed = (rows ?? []).filter((d) => d.streamId);
    const touched = listed.length > 0 && listed.filter((d) => touches?.has(d.streamId!)).length >= listed.length / 4;
    const closeAt = (date: string) => { const t = Date.parse(`${date}T00:00:00`); return Number.isNaN(t) ? undefined : t; };
    return { touched, closeAt };
  }, [rows, touches]);

  // Grouped, the groups come in name order (close months in date order), each keeping the sort inside it.
  const groupOf = useMemo(() => {
    const by: Record<string, (d: NonNullable<typeof deals>[number]) => string> = {
      owner: (d) => d.primaryRepName, stage: (d) => stageText(d) || "No stage", type: (d) => typeLabel(d.dealType),
      pipeline: pipelineOf, month: (d) => d.closeDate.slice(0, 7),
    };
    return by[state.group];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.group, pipelines, desc]);
  const ordered = useMemo(() => {
    if (!rows || !groupOf) return rows;
    const groups = new Map<string, typeof rows>();
    for (const d of rows) { const g = groupOf(d); const list = groups.get(g); if (list) list.push(d); else groups.set(g, [d]); }
    return [...groups].sort(([a], [b]) => a.localeCompare(b)).flatMap(([, ds]) => ds);
  }, [rows, groupOf]);
  const groupDeals = useMemo(() => {
    const out = new Map<string, NonNullable<typeof rows>>();
    if (groupOf) for (const d of rows ?? []) { const g = groupOf(d); const list = out.get(g); if (list) list.push(d); else out.set(g, [d]); }
    return out;
  }, [rows, groupOf]);
  const groupName = (g: string) => !g ? "—" : state.group === "month" ? bucketLabel(`${g}-01`, "month") : g;

  const totalText = dealTotal(rows ?? []);
  const chart = useMemo((): Presented | null => {
    if (!rows?.length) return null;
    let currency: string | undefined;
    const span = GRAIN_MONTHS[state.grain] ?? 1;
    const grainName = state.grain === "year" ? "Close year" : state.grain === "quarter" ? "Close quarter" : "Close month";
    const byPeriod = new Map<string, number>();
    // Split by: each period's bar stacked by the deals' owner, stage, type or account.
    const splitOf: ((d: NonNullable<typeof rows>[number]) => string) | null = split === "owner" ? (d) => d.primaryRepName || "Unassigned"
      : split === "stage" ? (d) => stageText(d) || "No stage" : split === "type" ? (d) => typeLabel(d.dealType) || "No type"
      : split === "account" ? (d) => companyOf(d) || "No account" : null;
    const bySplit = new Map<string, Map<string, number>>();
    for (const d of rows) {
      if (!d.money || !/^\d{4}-\d{2}-\d{2}$/.test(d.closeDate)) continue;
      if (currency && currency !== d.money.currency) return null;
      currency = d.money.currency;
      const period = periodStart(d.closeDate, span);
      byPeriod.set(period, (byPeriod.get(period) ?? 0) + d.money.cents);
      if (splitOf) {
        const parts = bySplit.get(period) ?? new Map<string, number>();
        const part = splitOf(d);
        parts.set(part, (parts.get(part) ?? 0) + d.money.cents);
        bySplit.set(period, parts);
      }
    }
    if (!currency) return null;
    // Every period from the first to the last (36 at most), so a period with nothing shows as nothing.
    const keys = [...byPeriod.keys()].sort();
    const periods: Array<[string, number]> = [];
    for (let at = keys[0]; at && at <= keys[keys.length - 1] && periods.length < 36; at = nextPeriod(at, span)) periods.push([at, byPeriod.get(at) ?? 0]);
    // For longer ranges keep every populated period without generating years of empty bars.
    if (keys.length && periods.at(-1)?.[0] !== keys.at(-1)) {
      periods.length = 0;
      for (const key of keys) periods.push([key, byPeriod.get(key)!]);
    }
    const money = (_: number, v: number | null) => (v === null ? "" : formatCurrency(v, currency));
    const formatCompact = (_: number, v: number) => new Intl.NumberFormat("en-US", { style: "currency", currency, notation: "compact", maximumFractionDigits: 1 }).format(v / 100);
    if (splitOf) {
      const groups = periods.flatMap(([p]) => [...(bySplit.get(p) ?? [])]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([part, v]) => ({ keys: [p, part], labels: [periodLabel(p, state.grain), part], values: [v] })));
      return {
        keyLabels: [grainName, SPLITS.find((x) => x.value === split)!.label.replace("Split by ", "").replace(/^./, (c) => c.toUpperCase())], measureLabels: [`Amount (${currency})`],
        groups, subtotals: periods.map(([p, v]) => ({ keys: [p], labels: [periodLabel(p, state.grain)], values: [v] })),
        total: [periods.reduce((n, [, v]) => n + v, 0)], rows: groups.length, truncated: false, additive: true, whole: false, format: money, formatCompact,
      };
    }
    return {
      keyLabels: [grainName], measureLabels: [`Amount (${currency})`],
      groups: periods.map(([p, v]) => ({ keys: [p], labels: [periodLabel(p, state.grain)], values: [v] })),
      subtotals: [], total: [periods.reduce((n, [, v]) => n + v, 0)], rows: periods.length, truncated: false, additive: true, whole: false, format: money, formatCompact,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, split, state.grain, companyNames]);
  // Split by stage, the stages the chart draws (the smallest fold into Other past six) in pipeline order with their
  // swatches, for the title row's legend; Other goes last in the chart's own gray.
  const stageLegend = useMemo(() => {
    if (split !== "stage" || !chart || chart.keyLabels.length < 2) return null;
    const drawn = stackedSeries(chart);
    return drawn.map((s) => s.other
      ? { label: s.label, color: s.color, order: Number.MAX_SAFE_INTEGER }
      : { label: s.label, color: stageStyles.get(s.label)?.color ?? STAGE_NONE, order: stageStyles.get(s.label)?.order ?? Number.MAX_SAFE_INTEGER - 1 })
      .sort((a, b) => a.order - b.order);
  }, [split, chart, stageStyles]);
  /** The listed deals, as filtered and sorted, as a file: CSV or an Excel workbook. */
  const exportRows = (format: "csv" | "xlsx") => {
    if (!viewer.isActive() || !ordered?.length) return;
    if (!complete || namesPending) { void viewerToast(viewer).error("Still loading deals. Export once the list is complete."); return; }
    try {
      const header = ["Deal", "Account", "Amount", "Currency", "Stage", "Close date", "Owner", "Deal type"];
      const body = ordered.map((d) => [
        d.name, companyOf(d), d.money ? (d.money.cents / 100).toFixed(2) : "", d.money?.currency ?? d.currency ?? "",
        stageText(d), d.closeDate, d.primaryRepName, typeLabel(d.dealType),
      ]);
      const name = `${plural.toLowerCase()}-${new Date().toISOString().slice(0, 10)}`;
      // serializeCsvRows neutralizes a cell that would run as a spreadsheet formula (`=`, `+`, `-`, `@`, tab, CR).
      if (format === "csv") saveFile(serializeCsvRows([header, ...body]), "text/csv", `${name}.csv`);
      else saveFile(xlsx(plural, header, body, ["text", "text", "money", "text", "text", "date", "text", "text"]), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", `${name}.xlsx`);
      void viewerToast(viewer).success(`Exported ${body.length} ${body.length === 1 ? "deal" : plural.toLowerCase()}`);
    } catch {
      void viewerToast(viewer).error("Could not create the complete export. Try again or narrow the filters.");
    }
  };
  // Grouped, each group pages on its own: its first rows, then more on a click on its own "Show more".
  const groupLimit = (g: string) => (groupShown.by === state.group ? groupShown.n[g] : undefined) ?? GROUP_PAGE;
  const visible = groupOf
    ? (() => { const seen = new Map<string, number>(); return (ordered ?? []).filter((d) => { const g = groupOf(d); const n = seen.get(g) ?? 0; seen.set(g, n + 1); return n < groupLimit(g); }); })()
    : (ordered ?? []).slice(0, shown);
  const datesWithYear = visible.some((d) => Number(d.closeDate.slice(0, 4)) !== new Date().getFullYear());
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
  }, [visible.length]);
  const showMore = (g: string) => setGroupShown((was) => ({ by: state.group, n: { ...(was.by === state.group ? was.n : {}), [g]: groupLimit(g) + GROUP_PAGE } }));
  const sortBy = (key: SortKey) => setState({ sort: sortKey === key && !descending ? `-${key}` : key });
  // Every header keeps a fixed slot right of its label: the active sort's arrow in ink, a muted ↕ on hover or focus.
  const SortHeader = ({ k, label, end }: { k: SortKey; label: string; end?: boolean }) => (
    <th className={cn("whitespace-nowrap py-1.5", CELL_X, end && "text-right")} aria-sort={sortKey === k ? (descending ? "descending" : "ascending") : "none"}>
      <button type="button" onClick={() => sortBy(k)}
        className="group/sort -mx-1 inline-flex items-center gap-1 px-1 py-0.5 hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring">
        {label}
        <span aria-hidden className="inline-flex w-3 justify-center">
          {sortKey !== k ? <ArrowUpDown className="h-3 w-3 opacity-0 group-hover/sort:opacity-50 group-focus-visible/sort:opacity-50" />
            : descending ? <ArrowDown className="h-3 w-3 text-foreground" /> : <ArrowUp className="h-3 w-3 text-foreground" />}
        </span>
        {sortKey !== k && <span className="sr-only">, sortable</span>}
      </button>
    </th>
  );

  return (
    <ViewFrame title={plural} actions={[
      ...(canCreate ? [{ id: "deals-new", label: "New deal", onClick: () => setCreating(true), primary: true }] : []),
    ]} secondaryActions={<>
      <span className="relative inline-flex" onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setExportOpen(false); }}>
        <button type="button" className="view-action" aria-haspopup="menu" aria-expanded={exportOpen} disabled={!rows?.length} onClick={() => setExportOpen((o) => !o)}><Download className="h-3.5 w-3.5" />Export<ChevronDown className="h-3 w-3" /></button>
        {exportOpen && !!rows?.length && (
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
          { key: "owner", label: "Owner", ariaLabel: "Filter by owner", value: state.owner, onChange: (owner) => { setState({ owner }); setShown(PAGE); },
            options: [{ value: "", label: "All owners" }, ...owners.map(([id, name]) => ({ value: id, label: id ? name : "Unassigned" }))] },
          { key: "type", label: "Type", ariaLabel: "Filter by deal type", value: state.type, onChange: (type) => { setState({ type }); setShown(PAGE); },
            options: [{ value: "", label: "All types" }, ...typeOptions.map((o) => ({ value: o.value, label: o.label }))] },
          ...((pipelines?.length ?? 0) > 1 ? [{
            key: "pipeline", label: "Pipeline", ariaLabel: "Filter by pipeline", value: state.pipeline,
            onChange: (pipeline: string) => { setState({ pipeline, stage: "" }); setShown(PAGE); },
            options: [{ value: "", label: "All pipelines" }, ...pipelines!.map((p) => ({ value: p.name, label: p.name }))],
          }] : []),
          ...(stageChoices.length > 0 ? [{
            key: "stage", label: "Stage", ariaLabel: "Filter by stage", value: state.stage,
            onChange: (stage: string) => { setState({ stage }); setShown(PAGE); },
            options: [{ value: "", label: "All stages" }, ...stageChoices],
          }] : []),
          { key: "group", label: "Group", ariaLabel: "Group by", value: state.group, onChange: (group) => setState({ group }),
            options: GROUPS.filter((g) => g.value !== "pipeline" || (pipelines?.length ?? 0) > 1) },
          { key: "closeDate", control: <DateRangeInput className="min-w-0 max-w-full" label="Close date" fiscalYearStartMonth={fiscalStart}
            value={state.from || state.to ? { from: state.from || null, to: state.to || null, label: state.range || undefined } : null}
            onChange={(r) => { setState({ from: r?.from ?? "", to: r?.to ?? "", range: r?.label ?? "" }); setShown(PAGE); }} /> },
        ],
      })
    )}>
      <CallSuggestions className="mb-2" />

      {listBlocks.chart(rows?.length ? <UniverseChart
        object="deal"
        view="cold"
        title={dealTime.touched ? "Going cold" : "Closing"}
        note={dealTime.touched ? undefined : "Days until each deal's close date. Once your plays record touches, this shows days since the last one."}
        time={dealTime.touched ? { mode: "since", label: "last touch" } : { mode: "until", label: "closes" }}
        // A bubble lists its deals: its stage (or won/lost) and its close-date range.
        // Going cold buckets by last touch, which the list can't filter on: those bubbles only open a single deal.
        pickLane={dealTime.touched ? undefined : (ring, days) => {
          const label = dealRings.rings[ring]?.label;
          const stages = (pipelines ?? []).flatMap((p) => p.stages).filter((st) => stageLabel(st.value) === label);
          const day = (offset: number) => { const d = new Date(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() + offset); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
          const dates = days ? { from: days.from === undefined ? "" : day(days.from), to: days.to === undefined ? "" : day(days.to - 1), range: "" } : {};
          setState({
            ...(canSeeOutcome && label === "Closed won" ? { status: "won", stage: "" }
              : canSeeOutcome && label === "Closed lost" ? { status: "lost", stage: "" }
              : stages.length ? { status: canSeeOutcome ? "open" : "all", stage: stages.length > 1 ? `${STAGE_NAMED}${label}` : stages[0].value } : {}),
            ...dates,
          });
          setShown(PAGE);
        }}
        rings={dealRings.rings}
        // Deal records open by their ledger stream, as the table's links do; a deal not yet on the ledger has no record page.
        points={rows.flatMap((d) => !d.streamId ? [] : [{
          id: d.streamId, name: d.name, ring: dealRings.ringOf(stageText(d) || "No stage"),
          at: dealTime.touched ? touches?.get(d.streamId) : dealTime.closeAt(d.closeDate),
        }])}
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
                <SelectField aria-label="Split by" value={split} onValueChange={pickSplit} options={SPLITS} />
              </span>
            </div>
            <ReportChart p={chart} kind="column" height={150} tightAxis caption={false} seriesStyle={stageStyle} maxBarWidth={72}
              display={split !== "none" ? { stacked: true, labels: true, ...(stageLegend ? { legend: "none" as const } : {}) } : { labels: true }} />
          </div>
        ) } : undefined}
      /> : null)}
      {rows === null || (rows.length === 0 && !complete) ? (
        <>
          <p role="status" className="py-2 text-sm text-muted-foreground">
            Loading deals…
          </p>
          <LoadingRows />
        </>
      ) : rows.length === 0 ? (
        <EmptyState
          icon={TrendingUp}
          title={deals?.length ? "No deals match" : "No deals yet"}
          description={deals?.length ? "Change the status or clear the search." : "Create a deal here, or import deals from HubSpot or Salesforce."}
          action={deals?.length || !canCreate ? undefined : { label: "New deal", onClick: () => setCreating(true) }}
        />
      ) : (
        <>
          <div className="overflow-x-auto border border-border">
            <table className="w-full text-sm">
              <thead className="bg-muted/50 text-left text-xs font-medium text-muted-foreground">
                <tr>
                  <SortHeader k="name" label="Deal" />
                  <SortHeader k="account" label="Account" />
                  <SortHeader k="amount" label="Amount" end />
                  <SortHeader k="stage" label="Stage" />
                  <SortHeader k="closeDate" label="Close date" />
                  <SortHeader k="owner" label="Owner" />
                </tr>
              </thead>
              <tbody>
                {visible.map((d, i) => [
                  ...(groupOf && (i === 0 || groupOf(visible[i - 1]) !== groupOf(d)) ? [
                    <tr key={`group:${groupOf(d)}`} className="border-t border-border bg-muted/40" data-group={groupOf(d)}>
                      <th colSpan={2} scope="colgroup" className="px-3 py-1.5 text-left text-xs font-medium">
                        {groupName(groupOf(d))} <span className="font-normal text-muted-foreground">· {groupDeals.get(groupOf(d))?.length ?? 0} {groupDeals.get(groupOf(d))?.length === 1 ? "deal" : "deals"}</span>
                      </th>
                      <td className="px-3 py-1.5 text-right text-xs font-medium tabular-nums">{dealTotal(groupDeals.get(groupOf(d)) ?? [])}</td>
                      <td colSpan={3} />
                    </tr>,
                  ] : []),
                  <tr key={d._id} className="group border-t border-border">
                    {/* One line with an ellipsis; the full name is the link's title. On row hover or focus it reads as a link. */}
                    <td className={cn("w-[36%] max-w-0 py-2 record-name", CELL_X)}>
                      <div className="flex min-w-0 items-center gap-1">
                        {d.streamId ? (
                          <>
                            <RecordLink object="deal" id={d.streamId} title={d.name} className="line-clamp-2 min-w-0 underline-offset-2 hover:underline group-hover:underline focus-visible:underline">
                              {d.name}
                            </RecordLink>
                            <RecordQuickView object="deal" id={d.streamId} label={d.name} className={ROW_ICON} />
                          </>
                        ) : <span className="line-clamp-2 min-w-0" title={d.name}>{d.name}</span>}
                        {d.crmUrl && (
                          <SafeExternalLink href={d.crmUrl} aria-label="Open in CRM" className={cn("ml-0.5 shrink-0 text-muted-foreground hover:text-foreground", ROW_ICON)}>
                            <ExternalLink className="h-3 w-3" />
                          </SafeExternalLink>
                        )}
                        {badgesOf(d._id).map((b) => (
                          <span key={`${b.module}:${b.label}`} title={`From ${b.module}`} data-module-badge={b.label}
                            className={cn("ml-1 shrink-0 border px-1.5 py-0.5 text-[11px] font-medium", MODULE_BADGE_TONES[b.tone ?? "neutral"] ?? MODULE_BADGE_TONES.neutral)}>{b.label}</span>
                        ))}
                      </div>
                    </td>
                    {/* Account gives its width to the deal name: one line, the full text in the title. */}
                    <td className={cn("w-[16%] max-w-0 truncate py-2", CELL_X)} title={companyOf(d) || undefined}>
                      {d.company.kind === "stored" ? (
                        <RecordLink className="hover:underline" object="account" id={d.company.companyId}>
                          {companyOf(d) || "—"}
                        </RecordLink>
                      ) : d.accountDomain ? (
                        <Link className="hover:underline" href={`/dashboard/accounts?q=${encodeURIComponent(d.accountDomain)}`}>
                          {d.accountName ?? d.accountDomain}
                        </Link>
                      ) : (
                        d.accountName ?? <span className="text-muted-foreground">—</span>
                      )}
                    </td>
                    <td className={cn("whitespace-nowrap py-2 text-right tabular-nums", CELL_X)}>
                      {d.money ? formatWholeDealAmount(d.money) : <span className="text-muted-foreground">—</span>}
                    </td>
                    <td className={cn("py-2", CELL_X)}>
                      {/* A badge, not a control: a soft fill tinted from the stage's token, no border, its swatch kept. */}
                      {stageText(d) ? (
                        <span className="inline-flex items-center gap-1 whitespace-nowrap px-1 py-px text-xs text-foreground"
                          style={{ background: `color-mix(in srgb, ${stageStyles.get(stageText(d))?.color ?? STAGE_NONE} 16%, var(--background))` }}>
                          <span aria-hidden className="size-2.5 shrink-0" style={{ background: stageStyles.get(stageText(d))?.color ?? STAGE_NONE }} />
                          {stageText(d)}
                        </span>
                      ) : <span className="text-muted-foreground">—</span>}
                    </td>
                    <td className={cn("whitespace-nowrap py-2 tabular-nums", CELL_X)} title={d.closeDate}><CloseDate day={d.closeDate} withYear={datesWithYear} /></td>
                    <td className={cn("whitespace-nowrap py-2", CELL_X)}>{d.primaryRepName}</td>
                  </tr>,
                  ...(() => {
                    // The group's last shown row: its hidden rows, if any, a click away.
                    if (!groupOf || (i + 1 < visible.length && groupOf(visible[i + 1]) === groupOf(d))) return [];
                    const g = groupOf(d), left = (groupDeals.get(g)?.length ?? 0) - groupLimit(g);
                    return left > 0 ? [
                      <tr key={`more:${g}`} className="border-t border-border">
                        <td colSpan={6} className="px-3 py-1.5 text-xs">
                          <button type="button" className="font-medium text-muted-foreground hover:text-foreground hover:underline" onClick={() => showMore(g)}>
                            Show {Math.min(GROUP_PAGE, left)} more of {left} in {groupName(g)}
                          </button>
                        </td>
                      </tr>,
                    ] : [];
                  })(),
                ])}
              </tbody>
            </table>
          </div>
          <div ref={tableEnd} aria-hidden className="h-px" />
          {/*
            Pinned to the bottom so the count, total and action stay in view. The page's scroll area keeps a bottom padding
            of the footer's height, so focus and the scroll's end never leave a row under it; while rows run on beneath
            it, a top border and shadow mark the edge.
          */}
          <div ref={footer} className={cn("sticky bottom-0 flex flex-wrap items-center gap-3 border border-t-0 border-border bg-card px-3 py-2 text-xs", rowsBeneath && "border-t border-t-foreground/25 shadow-[0_-8px_10px_-6px_rgb(0_0_0/0.22)]")}>
            <span role="status" className="flex items-center gap-3">
              <span className="tabular-nums text-muted-foreground">
                {visible.length < rows.length ? `${visible.length} of ${rows.length}` : rows.length} {rows.length === 1 ? "deal" : "deals"} · <span className="font-medium text-foreground">Total {totalText}</span>
                {!complete && <> · Loading more… {count} so far</>}
              </span>
            </span>
            {!groupOf && visible.length < rows.length && (
              <button type="button" className="border border-border px-2 py-1 font-medium hover:bg-muted" onClick={() => setShown((n) => n + PAGE)}>
                Load {Math.min(PAGE, rows.length - visible.length)} more
              </button>
            )}
            <span className="ml-auto"><DealGapScan /></span>
          </div>
        </>
      )}
      {desc && canCreate && (
        <DealCreateDialog
          desc={desc}
          open={creating}
          onClose={() => setCreating(false)}
          onCreated={() => {
            setCreating(false);
            void viewerToast(viewer).success("Created deal");
          }}
        />
      )}

    </ViewFrame>
  );
}
