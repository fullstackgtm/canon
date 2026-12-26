"use client";

import type { ViewFilter } from "../../../modules/kernel/reportValidators";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useQueries, useQuery } from "convex/react";
import { useViewerSession } from "@/components/shell/viewer-session";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";
import type { ViewerClient } from "@/lib/viewer-session";
import type { FunctionReturnType } from "convex/server";
import { api } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import type { ListRow, ListSort, ProjectedThrough } from "../../../convex/lib/objects/listSpec";
import { projectedPast } from "../../../convex/lib/objects/views";
import { useRecordsSaved } from "./record-context";
import { waitForList } from "./list-operations";
import { overlaid, streamOf, type HotRow } from "./hot-overlay";
import { useHeldRemovals } from "./use-related-changes";
import { useVisibleRefresh } from "./use-visible-refresh";
import { getErrorMessage } from "@/lib/utils";
import { actionCacheFor, actionKey, takeHanded, viewerHasUnrestrictedRecords, type ActionCache, type HandedRead } from "@/lib/action-cache";

export type ListedObject = "account" | "contact" | "deal" | "lead" | "task" | "note" | "call" | "meeting" | "offering" | "product" | "lineItem";
export type Save = { shard: number; seq: number };

/** Non-deal lists use one live read. `objects.hotRows` accepts at most 100 IDs. */
const OVERLAY_MAX = 100;
export const PAGE = 50;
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

/** A list's last first page, as the session's action cache keeps it. */
type CachedHead = Pick<Listing, "total" | "cursor" | "read"> & { rows: ListRow[] };
const headKey = (key: string) => actionKey("objects:list", key);

/** A list the viewer saw moments ago starts from that first page, not a spinner, while `reload` reads it again. */
function seededList(cache: ActionCache, key: string | null, cacheable: boolean, isDealList: boolean, pastSaves?: readonly Save[]): Listing {
  if (!cacheable || !key) return emptyList(key);
  const hit = cache.get<CachedHead>(headKey(key));
  if (!hit) return emptyList(key);
  if (pastSaves?.length && (!hit.read || !projectedPast(hit.read.through, pastSaves))) return emptyList(key);
  // Non-deal lists suppress the cached cursor until reload() finishes so loadMore cannot race with initial revalidation.
  return { key, pages: [hit.rows], total: hit.total, cursor: isDealList ? hit.cursor : null, read: hit.read, error: "", fetchingMore: false };
}

type ListPage = FunctionReturnType<typeof api.objects.list>;
/** How a handed-over first page (`opts.first`) names the query it answers. */
export const listQueryKey = (query: ListQuery) => JSON.stringify(query);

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
    /** A first page that came with another read, taken in place of the first read of its query (`listQueryKey`). */
    first?: HandedRead<ListPage> | null;
    /**
     * Poll the first page every 30 s while the tab is visible (default true).
     * Off for always-mounted widgets such as the sidebar's due-task badge:
     * they reload when the tab becomes visible again instead, plus on saves
     * and live-row staleness like every list.
     */
    backgroundRefreshMs?: number;
  } = {},
) {
  const session = useViewerSession();
  const { mine: viewer } = useViewerSnapshot();
  const isDealList = query?.object === "deal";
  // Deals verify every row live via useLiveDeals; non-deal lists (including related columns and lineItems)
  // cache only when the viewer has unrestricted visibility across all objects, so reassignment cannot revoke access.
  const cacheable = Boolean(query && (isDealList || viewerHasUnrestrictedRecords(viewer)));
  const scope = isDealList && viewer?.objects.deal?.read ? viewer.scope : null;
  const key = query && (!isDealList || scope) ? JSON.stringify([scope, query]) : null;
  const cache = actionCacheFor(session);
  const [listing, setListing] = useState(() => seededList(cache, key, cacheable, isDealList, opts.pastSaves));
  const current = listing.key === key ? listing : seededList(cache, key, cacheable, isDealList, opts.pastSaves);
  if (current !== listing) setListing(current);
  const { pages, cursor, total, read, error, fetchingMore } = current;
  const rows = useMemo(() => pages?.flat() ?? null, [pages]);
  const generation = useRef(0);
  const appending = useRef<symbol | null>(null);
  const latest = useRef({ key, query, pages, cacheable });
  const pastSaves = useRef(opts.pastSaves);
  const first = useRef(opts.first);
  const onStale = useRef(opts.onStale);
  useLayoutEffect(() => {
    latest.current = { key, query, pages, cacheable };
    pastSaves.current = opts.pastSaves;
    first.current = opts.first;
    onStale.current = opts.onStale;
    return () => { latest.current = { key: null, query: null, pages: null, cacheable: false }; };
  });

  const fetchPage = useCallback(async (client: ViewerClient, q: ListQuery, cursor?: string) => {
    const { object, filter, sort, deleted, limit, related } = q;
    return client.action(api.objects.list, { object, filter, ...(related?.length ? { related } : {}), ...(sort ? { sort } : {}), ...(deleted ? { deleted } : {}), ...(cursor ? { cursor, limit: PAGE } : { limit: limit ?? PAGE }) });
  }, []);

  const reload = useCallback(async (saves: readonly Save[] = [], handed?: HandedRead<ListPage>) => {
    const { key: k, query: q } = latest.current;
    if (!k || !q || !session.isActive()) return;
    const mine = ++generation.current;
    const cache = actionCacheFor(session);
    const token = cache.begin();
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
    const valid = () => session.isActive() && mine === generation.current && latest.current.key === k;
    let given = handed;
    const fetch = (client: ViewerClient, cursor?: string) => {
      if (!cursor && given) {
        const { value } = given;
        at = given.at;
        given = undefined;
        return Promise.resolve(value);
      }
      if (!cursor) at = performance.now();
      return fetchPage(client, q, cursor);
    };
    const caughtUp = (page: ListPage) => projectedPast(page.projectedThrough, saves);
    const fail = (cause: unknown): undefined => {
      cache.delete(headKey(k));
      if (!valid()) return;
      if (appending.current === refresh) appending.current = null;
      const fetchingMore = appending.current !== null;
      setListing(s => s.key === k ? { ...s, error: getErrorMessage(cause), fetchingMore } : s);
    };
    const readHead = async (late: boolean): Promise<ListPage | null> => {
      let first: ListPage | null = null;
      await session.run(async client => {
        const limit = late ? LATE_POLL_UNTIL_MS : CATCH_UP_MS;
        const delay = late ? LATE_POLL_MS : CATCH_UP_POLL_MS;
        let page: ListPage | undefined;
        do {
          if (late || page) await waitForList(client, delay);
          if (!valid()) return null;
          page = await fetch(client);
        } while (!caughtUp(page) && Date.now() - started < limit);
        return late && !caughtUp(page) ? null : page;
      }, page => {
        if (!page || !valid()) return;
        if (late) beginRefresh();
        first = page;
      }, fail);
      return first;
    };
    let late = false;
    while (valid()) {
      const first = await readHead(late);
      if (!first || !valid()) return;
      const depth = q.object === "deal" ? latest.current.pages?.length ?? 1 : 1;
      let behind = false;
      await session.run(async client => depth > 1
        ? refreshDealPages(first, depth, cursor => fetch(client, cursor), valid)
        : { head: first, pages: [first.rows], cursor: first.nextCursor }, next => {
        if (!next || !valid()) return;
        const { head, pages, cursor } = next;
        appending.current = null;
        const read = { at, through: head.projectedThrough };
        setListing(s => s.key !== k ? s : { key: k, pages, total: head.total, cursor, read, error: "", fetchingMore: false });
        behind = !caughtUp(head);
        // Only a first page that has passed the saves; a save since `token` refuses it.
        if (!behind && pages.length === 1 && latest.current.cacheable) cache.set(headKey(k), { rows: head.rows, total: head.total, cursor, read } satisfies CachedHead, token);
      }, fail);
      // Still behind: show what there is, and replace it once the projector passes the saves.
      if (!behind || Date.now() - started >= LATE_POLL_UNTIL_MS) return;
      late = true;
    }
  }, [session, fetchPage]);

  useEffect(() => {
    const q = latest.current.query;
    void reload(pastSaves.current ?? [], q ? takeHanded(first.current, listQueryKey(q), actionCacheFor(session)) : undefined);
    // Unmounting, or moving to another query, abandons any reload still polling.
    return () => {
      // A counter, not a DOM node: bumping its latest value is the point.
      // eslint-disable-next-line react-hooks/exhaustive-deps
      generation.current++;
    };
  }, [key, reload, session]);

  const checks = useLiveDeals(isDealList ? pages : null, scope);
  const loadingMore = fetchingMore || checks.pending;
  const loadMore = useCallback(async () => {
    const { query: q } = latest.current;
    if (!session.isActive() || !q || !cursor || !pages || latest.current.pages !== pages || loadingMore || checks.error || appending.current) return;
    const request = Symbol();
    appending.current = request;
    setListing(s => ({ ...s, fetchingMore: true }));
    await session.run(client => fetchPage(client, q, cursor), page => {
      if (appending.current !== request) return;
      appending.current = null;
      const seen = q.object === "deal" ? new Set(pages.flatMap(p => p.map(row => row.id))) : null;
      const added = seen ? newDeals(page.rows, seen) : page.rows;
      setListing(s => s.pages === pages ? { ...s, pages: [...pages, added], cursor: page.nextCursor, error: "", fetchingMore: false } : s);
    }, cause => {
      if (appending.current !== request) return;
      appending.current = null;
      setListing(s => s.pages === pages ? { ...s, error: getErrorMessage(cause), fetchingMore: false } : s);
    });
  }, [pages, cursor, loadingMore, checks.error, fetchPage, session]);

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
  // Records the page has never shown (created elsewhere, or edited into the filters) can only arrive by refetching.
  // A list paged past its first page is left alone, so a refresh never collapses what the user scrolled to.
  useVisibleRefresh(firstPageOnly && !pagingDeals ? key : null, reload, opts.backgroundRefreshMs);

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
      // A newer meeting without its words: only another read can say them, or that they are no longer the viewer's to read.
      if ("withheld" in hot) return [`${row.id}@${hot.version}`];
      const now = overlaid(row, hot, row.status === "deleted");
      // Deleted or restored elsewhere: the total and the page's fill change, whatever the sort.
      if (!now || now.status !== row.status) return [`${row.id}@${hot.version}`];
      return watch.some((w) => JSON.stringify(valueOf(row, w)) !== JSON.stringify(valueOf(now, w))) ? [`${row.id}@${hot.version}`] : [];
    });
    return changed.join(",");
  }, [rows, isDealList, live, byStream, watchKey, firstPageOnly]);
  // Refetch until the page reflects the edit: a reload before the projector applies it returns the same stale rows.
  const [attempt, setAttempt] = useState({ stale: "", n: 0 });
  const tries = attempt.stale === stale ? attempt.n : 0;
  useEffect(() => {
    if (!stale || pagingDeals || tries >= STALE_RETRIES) return;
    const timer = setTimeout(() => {
      if (!session.isActive()) return;
      if (onStale.current) onStale.current();
      else void reload();
      setAttempt({ stale, n: tries + 1 });
    }, Math.min(STALE_RELOAD_MS * 2 ** tries, 15_000));
    return () => clearTimeout(timer);
  }, [stale, tries, pagingDeals, reload, session]);

  return { rows: visible.rows, total: shownTotal, hasMore: cursor !== null && !checks.error, loadMore, loadingMore, reload, error: checks.error || error, read, hide };
}
