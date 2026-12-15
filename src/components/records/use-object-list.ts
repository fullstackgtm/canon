"use client";

import type { ViewFilter } from "../../../modules/kernel/reportValidators";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAction, useQuery } from "convex/react";
import { api } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import type { ListRow, ListSort, ProjectedThrough } from "../../../convex/lib/objects/listSpec";
import { projectedPast } from "../../../convex/lib/objects/views";
import { useRecordsSaved } from "./record-context";
import { overlaid, streamOf } from "./hot-overlay";
import { useHeldRemovals } from "./use-related-changes";
import { getErrorMessage } from "@/lib/utils";

export type ListedObject = "account" | "contact" | "deal" | "lead" | "task" | "note" | "call" | "meeting" | "offering" | "product" | "lineItem";
export type Save = { shard: number; seq: number };

/** Rows the live overlay covers; `objects.hotRows` reads at most 100 ids. */
const OVERLAY_MAX = 100;
const PAGE = 50;
/** How long to wait for the projector to pass a save before showing the list anyway. */
const CATCH_UP_MS = 4000;
const CATCH_UP_POLL_MS = 150;
/** After that, keep checking in the background, more slowly, so a lagging projector still lands the save. */
const LATE_POLL_MS = 1500;
const LATE_POLL_UNTIL_MS = 120_000;
/** Wait after seeing someone else's edit before refetching the page it may have moved. */
const STALE_RELOAD_MS = 800;
/** Refetches per observed edit, backing off from STALE_RELOAD_MS: about two minutes in all. */
const STALE_RETRIES = 10;
/**
 * Records the page has never shown (created elsewhere, or edited into the
 * filters) can only arrive by refetching: refresh the first page this often
 * while the tab is visible. A list paged past its first page is left alone,
 * so a refresh never collapses what the user scrolled to.
 */
const BACKGROUND_REFRESH_MS = 30_000;

export type ListQuery = { related?: ("company" | "deal")[]; object: ListedObject; filter: ViewFilter[]; sort?: ListSort; deleted?: boolean; limit?: number };

/**
 * One list view's rows. Membership, order and the total come from the
 * projection (`objects.list`, an action); the cells of the first rows are
 * overlaid with `objects.hotRows`, so an edit shows at once and other people's
 * edits arrive live. `afterSaves` re-queries until the projection has caught up
 * with the given saves, so a created or deleted record joins or leaves the list.
 */
export function useObjectList(
  query: ListQuery | null,
  opts: {
    /**
     * What decides membership and order: fieldIds, or the system columns
     * `$updatedAt`, `$createdAt` and `$title` (a `$` never starts a fieldId;
     * a lead's job title is the field `title`). When a live row changes one of
     * them, or its lifecycle, through someone else's edit, the page is stale.
     */
    watch?: readonly string[];
    /** Called instead of reloading this list when it goes stale (a board reloads every column). */
    onStale?: () => void;
    /** Saves a new query's first read must pass (a board column's pending moves). */
    pastSaves?: readonly Save[];
  } = {},
) {
  const list = useAction(api.objects.list);
  const [rows, setRows] = useState<ListRow[] | null>(null);
  const [total, setTotal] = useState(0);
  const [cursor, setCursor] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [fetchingMore, setFetchingMore] = useState(false);
  const key = query ? JSON.stringify(query) : null;
  // The first page on screen: when it was asked for and how far the projection had got (board-pending.ts).
  const [read, setRead] = useState<{ key: string; at: number; through: ProjectedThrough } | null>(null);
  // A response for an older query must not overwrite a newer one.
  const generation = useRef(0);
  // A reload started from an older render (a bulk action that outlived a filter change) refreshes the current query.
  const currentKey = useRef(key);
  // Bumped whenever the first page replaces the rows.
  const rowsEpoch = useRef(0);
  currentKey.current = key;

  const fetchFirst = useCallback(async (q: ListQuery) => {
    const { object, filter, sort, deleted, limit, related } = q;
    return list({ object, filter, ...(related?.length ? { related } : {}), ...(sort ? { sort } : {}), ...(deleted ? { deleted } : {}), limit: limit ?? PAGE });
  }, [list]);

  const reload = useCallback(async (saves: readonly Save[] = []) => {
    const k = currentKey.current;
    if (!k) return;
    const q = JSON.parse(k) as ListQuery;
    const mine = ++generation.current;
    const started = Date.now();
    let at = performance.now();
    const fetch = () => { at = performance.now(); return fetchFirst(q); };
    const show = (page: Awaited<ReturnType<typeof fetchFirst>>) => {
      rowsEpoch.current++;
      setRead({ key: k, at, through: page.projectedThrough as ProjectedThrough });
      setRows(page.rows);
      setTotal(page.total);
      setCursor(page.nextCursor);
      setError("");
    };
    const caughtUp = (page: Awaited<ReturnType<typeof fetchFirst>>) => projectedPast(page.projectedThrough as ProjectedThrough, saves);
    try {
      let page = await fetch();
      while (!caughtUp(page) && Date.now() - started < CATCH_UP_MS) {
        await new Promise((resolve) => setTimeout(resolve, CATCH_UP_POLL_MS));
        if (mine !== generation.current) return;
        page = await fetch();
      }
      if (mine !== generation.current) return;
      show(page);
      // Still behind: show what there is, and replace it once the projector passes the saves.
      while (!caughtUp(page) && Date.now() - started < LATE_POLL_UNTIL_MS) {
        await new Promise((resolve) => setTimeout(resolve, LATE_POLL_MS));
        if (mine !== generation.current) return;
        page = await fetch();
        if (mine !== generation.current) return;
        if (caughtUp(page)) show(page);
      }
    } catch (cause) {
      if (mine === generation.current) setError(getErrorMessage(cause));
    }
  }, [fetchFirst]);

  const pastSaves = useRef(opts.pastSaves);
  pastSaves.current = opts.pastSaves;
  useEffect(() => {
    setError("");
    setRows(null);
    setCursor(null);
    void reload(pastSaves.current ?? []);
    // Unmounting, or moving to another query, abandons any reload still polling.
    return () => {
      // A counter, not a DOM node: bumping its latest value is the point.
      // eslint-disable-next-line react-hooks/exhaustive-deps
      generation.current++;
    };
  }, [key, reload]);

  const overlayIds = useMemo(() => [...new Set((rows ?? []).slice(0, OVERLAY_MAX).flatMap((r) => streamOf(r) ?? []))] as Id<"canonEntities">[], [rows]);
  const firstSize = query?.object === "deal" ? (query.limit ?? PAGE) : OVERLAY_MAX;
  const live = useQuery(api.objects.hotRows, overlayIds.length ? { streamIds: overlayIds.slice(0, firstSize) } : "skip");
  const more = useQuery(api.objects.hotRows, overlayIds.length > firstSize ? { streamIds: overlayIds.slice(firstSize) } : "skip");
  const checkingMore = overlayIds.length > firstSize && !more;
  const loadingMore = fetchingMore || checkingMore;
  const loadMore = useCallback(async () => {
    if (!key || !cursor || loadingMore) return;
    const q = JSON.parse(key) as ListQuery;
    const mine = generation.current;
    // A page continues the rows its cursor came from; if a refresh replaced them meanwhile, appending would skip records.
    const epoch = rowsEpoch.current;
    setFetchingMore(true);
    try {
      const page = await list({ object: q.object, filter: q.filter, ...(q.related?.length ? { related: q.related } : {}), ...(q.sort ? { sort: q.sort } : {}), ...(q.deleted ? { deleted: true } : {}), limit: PAGE, cursor });
      if (mine !== generation.current || epoch !== rowsEpoch.current) return;
      setRows((current) => [...(current ?? []), ...page.rows]);
      setCursor(page.nextCursor);
    } catch (cause) {
      if (mine === generation.current) setError(getErrorMessage(cause));
    } finally {
      setFetchingMore(false);
    }
  }, [key, cursor, loadingMore, list]);

  const hotOf = useMemo(() => {
    const byStream = new Map(overlayIds.map((id, index) => [String(id), index < firstSize ? live?.[index] : more?.[index - firstSize]] as const));
    return (row: ListRow) => byStream.get(streamOf(row) ?? "");
  }, [live, more, firstSize, overlayIds]);

  const checkedCount = checkingMore ? firstSize : rows?.length ?? 0;
  const overlaidRows = useMemo(() => {
    if (!rows || (!live && rows[0]?.object === "deal")) return null;
    // Deleted or restored since the page loaded: it leaves this list until the next reload.
    return rows.slice(0, checkedCount).flatMap((row) => overlaid(row, hotOf(row), Boolean(query?.deleted)) ?? []);
  }, [rows, checkedCount, hotOf, live, query?.deleted]);
  // Records a merge removed (its losers), held off the list until a read no longer lists them.
  const { shown, removed, remove: hide, restore } = useHeldRemovals("rows", overlaidRows, key ?? "", () => reload(), { firstPage: query?.limit ?? PAGE });
  // A save anywhere reloads the list; an undo that brought records back (a merge undone in a quick view) shows them at once.
  useRecordsSaved((saves) => {
    if (saves.restored && saves.restored.object === query?.object) restore(saves.restored.ids);
    // A merge made in a quick view over this list: its losers leave at once, as this list's own merge does.
    if (saves.removed && saves.removed.object === query?.object) hide(saves.removed.ids);
    void reload(saves);
  });
  const noLongerListed = overlaidRows ? checkedCount - overlaidRows.length : 0;
  const shownTotal = Math.max(0, total - noLongerListed - removed);

  const firstPageOnly = rows !== null && rows.length <= (query?.limit ?? PAGE);
  useEffect(() => {
    if (!key || !firstPageOnly) return;
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void reload();
    }, BACKGROUND_REFRESH_MS);
    return () => clearInterval(timer);
  }, [key, firstPageOnly, reload]);

  // Rows whose live version changed something the query filters or sorts on: membership may have moved.
  const watchKey = (opts.watch ?? []).join("|");
  const stale = useMemo(() => {
    if (!rows || !live) return "";
    const watch = watchKey ? watchKey.split("|") : [];
    const valueOf = (row: ListRow, w: string) => (w === "$updatedAt" ? row.updatedAt : w === "$createdAt" ? row.createdAt : w === "$title" ? row.title : row.values[w] ?? null);
    const changed = rows.flatMap((row) => {
      const hot = hotOf(row);
      if (hot === null && overlaid(row, hot) === null) return [`${row.id}@missing`];
      if (!hot || hot.version <= row.version) return [];
      const now = overlaid(row, hot, row.status === "deleted");
      // Deleted or restored elsewhere: the total and the page's fill change, whatever the sort.
      if (!now || now.status !== row.status) return [`${row.id}@${hot.version}`];
      return watch.some((w) => JSON.stringify(valueOf(row, w)) !== JSON.stringify(valueOf(now, w))) ? [`${row.id}@${hot.version}`] : [];
    });
    return changed.join(",");
  }, [rows, live, hotOf, watchKey]);
  const onStale = useRef(opts.onStale);
  onStale.current = opts.onStale;
  // Refetch until the page reflects the edit: a reload before the projector applies it returns the same stale rows.
  const [attempt, setAttempt] = useState({ stale: "", n: 0 });
  const tries = attempt.stale === stale ? attempt.n : 0;
  useEffect(() => {
    if (!stale || tries >= STALE_RETRIES) return;
    const timer = setTimeout(() => {
      if (onStale.current) onStale.current();
      else void reload();
      setAttempt({ stale, n: tries + 1 });
    }, Math.min(STALE_RELOAD_MS * 2 ** tries, 15_000));
    return () => clearTimeout(timer);
  }, [stale, tries, reload]);

  const shownRead = useMemo(() => (read && read.key === key ? { at: read.at, through: read.through } : null), [read, key]);
  return { rows: shown, total: shownTotal, hasMore: cursor !== null, loadMore, loadingMore, reload, error, read: shownRead, hide };
}
