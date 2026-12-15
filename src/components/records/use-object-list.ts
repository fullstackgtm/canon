"use client";

import type { ViewFilter } from "../../../modules/kernel/reportValidators";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAction, useQueries, useQuery } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { api } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import type { ListRow, ListSort, ProjectedThrough } from "../../../convex/lib/objects/listSpec";
import { projectedPast } from "../../../convex/lib/objects/views";
import { useRecordsSaved } from "./record-context";
import { overlaid, streamOf, type HotRow } from "./hot-overlay";
import { useHeldRemovals } from "./use-related-changes";
import { getErrorMessage } from "@/lib/utils";

export type ListedObject = "account" | "contact" | "deal" | "lead" | "task" | "note" | "call" | "meeting" | "offering" | "product" | "lineItem";
export type Save = { shard: number; seq: number };

/** Non-deal lists use one live read. `objects.hotRows` accepts at most 100 IDs. */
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

type Listing = {
  key: string | null;
  pages: ListRow[][] | null;
  total: number;
  cursor: string | null;
  read: { at: number; through: ProjectedThrough } | null;
  error: string;
  fetchingMore: boolean;
};

const emptyList = (key: string | null): Listing => ({ key, pages: null, total: 0, cursor: null, read: null, error: "", fetchingMore: false });

type ListPage = FunctionReturnType<typeof api.objects.list>;

/** Each keyset read has its own snapshot. A deal moving above an earlier
 * cursor can disappear from a mixed read, even when the last page is full.
 * Confirm such a read once before retiring any of the current live checks. */
async function refreshDealPages(first: ListPage, depth: number, fetch: (cursor?: string) => Promise<ListPage>, current: () => boolean) {
  const collect = async (head: ListPage) => {
    const pages = [head.rows];
    const through = JSON.stringify(head.projectedThrough);
    let cursor = head.nextCursor, mixed = false;
    while (cursor && pages.length < depth) {
      const page = await fetch(cursor);
      if (!current()) return;
      if (JSON.stringify(page.projectedThrough) !== through) mixed = true;
      pages.push(page.rows);
      cursor = page.nextCursor;
    }
    const ids = pages.flatMap(rows => rows.map(row => row.id));
    const complete = new Set(ids).size === ids.length && (cursor ? ids.length < head.total : ids.length === head.total);
    return { head, pages, cursor, ids, mixed, complete };
  };
  const candidate = await collect(first);
  if (!candidate || !current()) return;
  if (candidate.complete && !candidate.mixed) return candidate;

  const fresh = await fetch();
  if (!current()) return;
  const confirmed = await collect(fresh);
  if (!confirmed || !current()) return;
  // Unrelated writes can advance the projector too. Two reads that agree on
  // membership, order and total are enough even in a busy workspace.
  const agrees = first.total === fresh.total && candidate.ids.length === confirmed.ids.length &&
    candidate.ids.every((id, i) => id === confirmed.ids[i]);
  if (!confirmed.complete || (confirmed.mixed && !agrees)) throw new Error("Deals changed during refresh. Refresh again to update the list.");
  return confirmed;
}

function newDeals(rows: ListRow[], seen: Set<string>) {
  return rows.filter(row => {
    if (seen.has(row.id)) return false;
    seen.add(row.id);
    return true;
  });
}

function useLiveDeals(pages: ListRow[][] | null, scope: string | null) {
  const queries = useMemo(() => {
    const requests: Record<string, { query: typeof api.objects.hotRows; args: { streamIds: Id<"canonEntities">[] } }> = {};
    if (!scope || !pages) return requests;
    for (const page of pages) {
      for (let start = 0; start < page.length; start += PAGE) {
        const streamIds = page.slice(start, start + PAGE).map(row => row.id as Id<"canonEntities">);
        requests[JSON.stringify([scope, streamIds])] = { query: api.objects.hotRows, args: { streamIds } };
      }
    }
    return requests;
  }, [pages, scope]);
  // A sort refresh can change every page boundary. Keep the prior subscriptions
  // live until the replacements answer. A query or viewer change clears pages.
  const [previous, setPrevious] = useState(queries);
  const watching = useMemo(() => pages && queries !== previous ? { ...previous, ...queries } : queries, [pages, previous, queries]);
  const results = useQueries(watching);
  const checks = useMemo(() => {
    const byId = new Map<string, HotRow | null>();
    const prior = new Map<string, HotRow | null>();
    const waiting: string[] = [];
    let error = "";
    for (const [key, { args }] of Object.entries(watching)) {
      const batch: FunctionReturnType<typeof api.objects.hotRows> | Error | undefined = results[key];
      const current = key in queries;
      if (batch === undefined) {
        if (current) waiting.push(...args.streamIds);
        continue;
      }
      if (!Array.isArray(batch) || batch.length !== args.streamIds.length) {
        if (current) error = "Could not verify access to some deals. Refresh the list to try again.";
        continue;
      }
      const target = current ? byId : prior;
      args.streamIds.forEach((id, i) => {
        const row = batch[i];
        target.set(id, row?.complete && row.object === "deal" && row.streamId === id ? row : null);
      });
    }
    // Only a pending check can use another live answer for the same ID. A
    // denial, invalid result or error on the replacement always wins.
    for (const id of waiting) if (prior.has(id)) byId.set(id, prior.get(id) ?? null);
    return { byId, pending: waiting.length > 0, error };
  }, [queries, watching, results]);
  if (!checks.pending && previous !== queries) setPrevious(queries);
  return checks;
}

/**
 * One list view's rows. Membership, order and the total come from the
 * projection (`objects.list`). Each deal needs a current, caller-visible
 * `objects.hotRows` result. Other lists overlay the first 100 rows.
 * `reload(saves)` waits for the projection to catch up with the saves.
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
  const isDealList = query?.object === "deal";
  const viewer = useQuery(api.permissions.mine, isDealList ? {} : "skip");
  const scope = isDealList && viewer?.objects.deal?.read ? viewer.scope : null;
  const key = query && (!isDealList || scope) ? JSON.stringify([scope, query]) : null;
  const [listing, setListing] = useState(() => emptyList(key));
  const current = listing.key === key ? listing : emptyList(key);
  if (current !== listing) setListing(current);
  const { pages, cursor, total, read, error, fetchingMore } = current;
  const rows = useMemo(() => pages?.flat() ?? null, [pages]);
  const generation = useRef(0);
  const appending = useRef<symbol | null>(null);
  const latest = useRef({ key, query, pages });
  latest.current = { key, query, pages };

  const fetchPage = useCallback(async (q: ListQuery, cursor?: string) => {
    const { object, filter, sort, deleted, limit, related } = q;
    return list({ object, filter, ...(related?.length ? { related } : {}), ...(sort ? { sort } : {}), ...(deleted ? { deleted } : {}), ...(cursor ? { cursor, limit: PAGE } : { limit: limit ?? PAGE }) });
  }, [list]);

  const reload = useCallback(async (saves: readonly Save[] = []) => {
    const { key: k, query: q } = latest.current;
    if (!k || !q) return;
    const mine = ++generation.current;
    const refresh = Symbol();
    const beginRefresh = () => {
      appending.current = q.object === "deal" ? refresh : null;
      setListing(s => {
        const fetchingMore = q.object === "deal" && s.pages !== null;
        return s.fetchingMore === fetchingMore ? s : { ...s, fetchingMore };
      });
    };
    beginRefresh();
    const started = Date.now();
    let at = performance.now();
    const fetch = (cursor?: string) => {
      if (!cursor) at = performance.now();
      return fetchPage(q, cursor);
    };
    const show = async (first: ListPage) => {
      const depth = q.object === "deal" ? latest.current.pages?.length ?? 1 : 1;
      const next = depth > 1 ? await refreshDealPages(first, depth, fetch, () => mine === generation.current)
        : { head: first, pages: [first.rows], cursor: first.nextCursor };
      if (!next || mine !== generation.current) return;
      const { head, pages, cursor } = next;
      appending.current = null;
      setListing(s => s.key !== k ? s : {
        key: k, pages, total: head.total, cursor,
        read: { at, through: head.projectedThrough }, error: "", fetchingMore: false,
      });
      return head;
    };
    const caughtUp = (page: ListPage) => projectedPast(page.projectedThrough, saves);
    try {
      let page = await fetch();
      while (!caughtUp(page) && Date.now() - started < CATCH_UP_MS) {
        await new Promise((resolve) => setTimeout(resolve, CATCH_UP_POLL_MS));
        if (mine !== generation.current) return;
        page = await fetch();
      }
      if (mine !== generation.current) return;
      const shown = await show(page);
      if (!shown || mine !== generation.current) return;
      page = shown;
      // Still behind: show what there is, and replace it once the projector passes the saves.
      while (!caughtUp(page) && Date.now() - started < LATE_POLL_UNTIL_MS) {
        await new Promise((resolve) => setTimeout(resolve, LATE_POLL_MS));
        if (mine !== generation.current) return;
        page = await fetch();
        if (mine !== generation.current) return;
        if (caughtUp(page)) {
          beginRefresh();
          await show(page);
        }
      }
    } catch (cause) {
      if (mine !== generation.current) return;
      if (appending.current === refresh) appending.current = null;
      const fetchingMore = appending.current !== null;
      setListing(s => s.key === k ? { ...s, error: getErrorMessage(cause), fetchingMore } : s);
    }
  }, [fetchPage]);

  const pastSaves = useRef(opts.pastSaves);
  pastSaves.current = opts.pastSaves;
  useEffect(() => {
    void reload(pastSaves.current ?? []);
    // Unmounting, or moving to another query, abandons any reload still polling.
    return () => {
      // A counter, not a DOM node: bumping its latest value is the point.
      // eslint-disable-next-line react-hooks/exhaustive-deps
      generation.current++;
    };
  }, [key, reload]);

  const checks = useLiveDeals(isDealList ? pages : null, scope);
  const loadingMore = fetchingMore || checks.pending;
  const loadMore = useCallback(async () => {
    const { query: q } = latest.current;
    if (!q || !cursor || !pages || latest.current.pages !== pages || loadingMore || checks.error || appending.current) return;
    const request = Symbol();
    appending.current = request;
    setListing(s => ({ ...s, fetchingMore: true }));
    try {
      const page = await fetchPage(q, cursor);
      if (appending.current !== request) return;
      const seen = q.object === "deal" ? new Set(pages.flatMap(p => p.map(row => row.id))) : null;
      const added = seen ? newDeals(page.rows, seen) : page.rows;
      setListing(s => s.pages === pages ? { ...s, pages: [...pages, added], cursor: page.nextCursor, error: "", fetchingMore: false } : s);
    } catch (cause) {
      if (appending.current === request) setListing(s => s.pages === pages ? { ...s, error: getErrorMessage(cause), fetchingMore: false } : s);
    } finally {
      if (appending.current === request) appending.current = null;
    }
  }, [pages, cursor, loadingMore, checks.error, fetchPage]);

  const overlayIds = useMemo(() => isDealList ? [] : [...new Set((rows ?? []).slice(0, OVERLAY_MAX).flatMap(r => streamOf(r) ?? []))] as Id<"canonEntities">[], [isDealList, rows]);
  const live = useQuery(api.objects.hotRows, overlayIds.length ? { streamIds: overlayIds } : "skip");
  const overlay = useMemo(() => new Map(overlayIds.map((id, index) => [String(id), live?.[index]] as const)), [live, overlayIds]);
  const listed = useMemo(() => {
    if (isDealList || !rows) return rows;
    return rows.flatMap(row => overlaid(row, overlay.get(streamOf(row) ?? ""), query?.deleted) ?? []);
  }, [isDealList, rows, overlay, query?.deleted]);
  const restoreWindow = isDealList ? 0 : query?.limit ?? PAGE;
  const { shown, removed, remove: hide, restore } = useHeldRemovals("rows", listed, key ?? "", () => reload(), { firstPage: restoreWindow });
  // A save anywhere reloads the list; an undo that brought records back (a merge undone in a quick view) shows them at once.
  useRecordsSaved((saves) => {
    if (saves.restored && saves.restored.object === query?.object) restore(saves.restored.ids);
    // A merge made in a quick view over this list: its losers leave at once, as this list's own merge does.
    if (saves.removed && saves.removed.object === query?.object) hide(saves.removed.ids);
    void reload(saves);
  });
  const visible = useMemo(() => {
    if (!isDealList || !shown) return { rows: shown, missing: (rows?.length ?? 0) - (listed?.length ?? 0) };
    if (shown.length && !checks.byId.size) return { rows: null, missing: 0 };
    let missing = 0;
    const verified = shown.flatMap(row => {
      const hot = checks.byId.get(row.id);
      if (hot === undefined) return [];
      const result = hot && hot.lifecycle.status === row.status ? overlaid(row, hot, query?.deleted) : null;
      if (!result) missing++;
      return result ?? [];
    });
    return { rows: verified, missing };
  }, [isDealList, shown, rows, listed, checks.byId, query?.deleted]);
  const shownTotal = Math.max(0, total - visible.missing - removed);

  const firstPageOnly = pages?.length === 1;
  const pagingDeals = isDealList && fetchingMore;
  useEffect(() => {
    if (!key || !firstPageOnly || pagingDeals) return;
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void reload();
    }, BACKGROUND_REFRESH_MS);
    return () => clearInterval(timer);
  }, [key, firstPageOnly, pagingDeals, reload]);

  // Rows whose live version changed something the query filters or sorts on: membership may have moved.
  const watchKey = (opts.watch ?? []).join("|");
  const byStream = isDealList ? checks.byId : overlay;
  const stale = useMemo(() => {
    if (!rows || (!isDealList && !live)) return "";
    const watch = watchKey ? watchKey.split("|") : [];
    const valueOf = (row: ListRow, w: string) => (w === "$updatedAt" ? row.updatedAt : w === "$createdAt" ? row.createdAt : w === "$title" ? row.title : row.values[w] ?? null);
    const changed = rows.flatMap((row) => {
      const hot = byStream.get(streamOf(row) ?? "");
      if (hot === null && overlaid(row, hot) === null) return isDealList && !firstPageOnly ? [] : [`${row.id}@missing`];
      if (!hot || hot.version <= row.version) return [];
      const now = overlaid(row, hot, row.status === "deleted");
      // Deleted or restored elsewhere: the total and the page's fill change, whatever the sort.
      if (!now || now.status !== row.status) return [`${row.id}@${hot.version}`];
      return watch.some((w) => JSON.stringify(valueOf(row, w)) !== JSON.stringify(valueOf(now, w))) ? [`${row.id}@${hot.version}`] : [];
    });
    return changed.join(",");
  }, [rows, isDealList, live, byStream, watchKey, firstPageOnly]);
  const onStale = useRef(opts.onStale);
  onStale.current = opts.onStale;
  // Refetch until the page reflects the edit: a reload before the projector applies it returns the same stale rows.
  const [attempt, setAttempt] = useState({ stale: "", n: 0 });
  const tries = attempt.stale === stale ? attempt.n : 0;
  useEffect(() => {
    if (!stale || pagingDeals || tries >= STALE_RETRIES) return;
    const timer = setTimeout(() => {
      if (onStale.current) onStale.current();
      else void reload();
      setAttempt({ stale, n: tries + 1 });
    }, Math.min(STALE_RELOAD_MS * 2 ** tries, 15_000));
    return () => clearTimeout(timer);
  }, [stale, tries, pagingDeals, reload]);

  return { rows: visible.rows, total: shownTotal, hasMore: cursor !== null && !checks.error, loadMore, loadingMore, reload, error: checks.error || error, read, hide };
}
