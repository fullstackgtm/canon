/**
 * Calling an API source for many records (convex/apiSources.ts refreshRows): a few at a time, and politely. When the API
 * answers that it is busy (429), every worker waits as long as it asks, then the record is tried again, a few times at
 * most. Free of database and Node-only imports.
 */

/** Records a list's selection refreshes in one call (objects.callScoped with ids, apiSources.runApiMethodOnMany), so it ends inside an action's time limit. */
export const REFRESH_SELECTION_MAX = 100;
/** Records called at once. */
export const POOL_PARALLEL = 4;
/** Tries per record when the API keeps saying it is busy. */
export const POOL_ATTEMPTS = 3;
/** The longest a refresh waits at once, whatever the API asks: a page of records must finish in one action. */
export const MAX_WAIT_MS = 60_000;
/** The most a pool waits in all, so a page of records ends well inside an action's time limit; after it, no more tries. */
export const MAX_TOTAL_WAIT_MS = 4 * 60_000;
const DEFAULT_WAIT_MS = 10_000;
const MIN_WAIT_MS = 1_000;

/** How long a 429's Retry-After asks to wait (seconds or an HTTP date), within 1 s and MAX_WAIT_MS; 10 s when it says nothing usable. */
export function retryAfterMs(header: string | null | undefined, now: number): number {
  const raw = header?.trim();
  let ms = DEFAULT_WAIT_MS;
  if (raw && /^\d+(\.\d+)?$/.test(raw)) ms = Number(raw) * 1000;
  else if (raw && !Number.isNaN(Date.parse(raw))) ms = Date.parse(raw) - now;
  return Math.min(MAX_WAIT_MS, Math.max(MIN_WAIT_MS, ms));
}

/** One try at one item: its result, and how long to wait first when the API was busy and the item should be tried again. */
export type Attempt<R> = { value: R; retryAfterMs?: number };

export type PoolClock = { now: () => number; sleep: (ms: number) => Promise<void> };
const realClock: PoolClock = { now: () => Date.now(), sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) };

/**
 * Run `work` on every item, `parallel` at a time; results in the items' order. A busy answer pauses all workers until
 * the time it asks for, then the same item is tried again, up to POOL_ATTEMPTS tries and MAX_TOTAL_WAIT_MS of waiting
 * in all; its last answer is its result.
 */
export async function runPool<T, R>(items: readonly T[], work: (item: T) => Promise<Attempt<R>>, parallel = POOL_PARALLEL, clock: PoolClock = realClock): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  let pausedUntil = 0;
  let waited = 0;
  const worker = async () => {
    for (let i = next++; i < items.length; i = next++) {
      for (let attempt = 1; ; attempt++) {
        for (let wait = pausedUntil - clock.now(); wait > 0; wait = pausedUntil - clock.now()) await clock.sleep(wait);
        const out = await work(items[i]);
        // A busy answer pauses every worker, even when this record has had its last try: the next record waits too.
        if (out.retryAfterMs !== undefined && waited < MAX_TOTAL_WAIT_MS) {
          const until = clock.now() + Math.min(MAX_WAIT_MS, Math.max(0, out.retryAfterMs));
          if (until > pausedUntil) {
            waited += until - Math.max(pausedUntil, clock.now());
            pausedUntil = until;
          }
        }
        if (out.retryAfterMs === undefined || attempt >= POOL_ATTEMPTS || waited >= MAX_TOTAL_WAIT_MS) {
          results[i] = out.value;
          break;
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(parallel, items.length)) }, worker));
  return results;
}
