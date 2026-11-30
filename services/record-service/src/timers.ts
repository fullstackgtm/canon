// Timer durations read from the environment.

/** Largest delay setTimeout/setInterval honour (2^31 - 1 ms, about 24.8 days); longer ones fire at once. */
export const MAX_TIMER_MS = 2_147_483_647;

/**
 * A positive timer duration from the environment: `raw` (scaled by `unit` ms) or
 * `fallback` when unset. NaN, zero, negative and over-long values throw, so a
 * typo can't turn a daily timer into a tight loop.
 */
export function timerMs(name: string, raw: string | undefined, fallback: number, unit = 1): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const ms = Number(raw) * unit;
  if (!Number.isFinite(ms) || ms <= 0 || ms > MAX_TIMER_MS) throw new Error(`${name} must be a positive number of at most ${Math.floor(MAX_TIMER_MS / unit)}`);
  return Math.ceil(ms);
}
