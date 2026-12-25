/**
 * The last answers of read-only Convex actions (`objects.list`, `reports.run`),
 * so a page the viewer returns to draws them at once while it reads again
 * (stale-while-revalidate). Actions have no subscription to keep them warm, as
 * `useQuery` results do.
 *
 * Each cache belongs to one viewer session (`viewer-session.ts`). A session
 * lives for exactly one viewer identity: user, org, role, capabilities, View As
 * subject and grants (`viewer-identity.ts` viewerKey). Any change revokes it and
 * starts a new session, and so a new, empty cache. Entries never cross users,
 * orgs or previews. A revoked session's cache is emptied and returns nothing.
 *
 * Writes invalidate: every mutation a session runs, and every records-saved
 * event, empties its cache. A read that started before the write cannot store
 * its answer afterwards (`begin` tokens).
 */

/** Entries a session keeps; the least recently used goes first. */
export const ACTION_CACHE_MAX = 64;
/** How old an answer may be and still be drawn while the fresh read runs. */
export const ACTION_CACHE_FRESH_MS = 20_000;

type Entry = { value: unknown; at: number };

export class ActionCache {
  private readonly entries = new Map<string, Entry>();
  private epoch = 0;
  private readonly max: number;
  private readonly freshMs: number;
  private readonly now: () => number;

  constructor({ max = ACTION_CACHE_MAX, freshMs = ACTION_CACHE_FRESH_MS, now = Date.now }: { max?: number; freshMs?: number; now?: () => number } = {}) {
    this.max = max;
    this.freshMs = freshMs;
    this.now = now;
  }

  get size() {
    return this.entries.size;
  }

  /** A fresh answer for `key`, marked most recently used; an older one is dropped. */
  get<T>(key: string): T | undefined {
    const hit = this.entries.get(key);
    if (!hit) return undefined;
    this.entries.delete(key);
    if (this.now() - hit.at > this.freshMs) return undefined;
    this.entries.set(key, hit);
    return hit.value as T;
  }

  /** Call before a read starts; pass the token to `set`, which ignores it after any invalidation since. */
  begin(): number {
    return this.epoch;
  }

  set(key: string, value: unknown, token: number): void {
    if (token !== this.epoch) return;
    this.entries.delete(key);
    this.entries.set(key, { value, at: this.now() });
    while (this.entries.size > this.max) this.entries.delete(this.entries.keys().next().value!);
  }

  /** Remove a single stale or failed entry without bumping the invalidation epoch for sibling reads. */
  delete(key: string): void {
    this.entries.delete(key);
  }

  /** Forget every answer, or those whose key `match` accepts, and refuse answers of reads already running. */
  invalidate(match?: (key: string) => boolean): void {
    this.epoch++;
    if (!match) this.entries.clear();
    else for (const key of [...this.entries.keys()]) if (match(key)) this.entries.delete(key);
  }
}

/** An answer that came along with another read (deals.search), for the read of `key` it saves. */
export type HandedRead<T> = { key: string; value: T; /** performance.now() and the cache's `begin` when it was asked for. */ at: number; token: number };
const taken = new WeakSet<object>();

/**
 * `handed` in place of a read of `key`: once only, so a later refresh reads again, and never after a write since it
 * was asked for, or once it is too old to draw.
 */
export function takeHanded<T>(handed: HandedRead<T> | null | undefined, key: string, cache: ActionCache): HandedRead<T> | undefined {
  if (!handed || handed.key !== key || handed.token !== cache.begin() || performance.now() - handed.at > ACTION_CACHE_FRESH_MS || taken.has(handed)) return undefined;
  taken.add(handed);
  return handed;
}

/** What owns a cache: a viewer session, active until its viewer changes. */
export type CacheOwner = { isActive(): boolean };

const caches = new WeakMap<CacheOwner, ActionCache>();
/** Answers nothing and keeps nothing: what a revoked session reads. */
const closed = new ActionCache({ max: 0, freshMs: -1 });

/** The cache of `owner`'s reads. */
export function actionCacheFor(owner: CacheOwner): ActionCache {
  if (!owner.isActive()) {
    closeActionCache(owner);
    return closed;
  }
  let cache = caches.get(owner);
  if (!cache) caches.set(owner, (cache = new ActionCache()));
  return cache;
}

/** On session revocation: eagerly empty and detach `owner`'s cache. */
export function closeActionCache(owner: CacheOwner): void {
  caches.get(owner)?.invalidate();
  caches.delete(owner);
}

/** After a write: forget what `owner` read, so no page draws a value from before it. */
export function invalidateActionCache(owner: CacheOwner): void {
  caches.get(owner)?.invalidate();
}

/** One action's answer for one set of arguments. The owner already scopes the viewer. */
export const actionKey = (name: string, args: unknown) => `${name}:${JSON.stringify(args)}`;

/**
 * Fail-closed gate for caching CP14-scoped list and report results without live per-record verification:
 * only true when the server's `permissions.mine` confirms the viewer has no narrowing rules on any object
 * (standard or custom), so another user reassigning a record cannot revoke access while this session stays active,
 * and the session is not a "view as" preview.
 */
export function viewerHasUnrestrictedRecords(viewer: { unrestricted?: boolean; preview?: unknown } | null | undefined): boolean {
  // A "view as" preview never reuses aggregates, even of a member who reads everything.
  return viewer?.unrestricted === true && !viewer.preview;
}
