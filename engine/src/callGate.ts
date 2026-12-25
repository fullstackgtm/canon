import type { LlmCallOptions } from "./llm.ts";

/** Whether a model call failed because the plan or key behind it is at its limit. */
export const isUsageLimit = (cause: unknown) => /\bAPI error 429\b|usage limit/i.test(cause instanceof Error ? cause.message : String(cause));
/** The same, or a limit on how fast calls may come, which a streamed answer reports in its own words. */
const refusedForNow = (cause: unknown) => isUsageLimit(cause) || /rate.?limit/i.test(cause instanceof Error ? cause.message : String(cause));

/** Runs one call when there is room. `followUp`: it finishes work already begun, so it goes ahead of calls not yet started. */
export type CallGate = <T>(call: () => Promise<T>, followUp?: boolean) => Promise<T>;

/** How long the plan rests after it refuses a call. */
const PAUSE_MS = 5_000;

/**
 * Lets independent model calls on one person's plan run side by side, at most `limit` at once and started in the order
 * they were asked for. When the plan refuses one for its rate, it rests for `pauseMs`, the refused call is tried
 * again, and the rest go one at a time. It is tried again for as long as the plan answers other calls in between. A
 * second refusal with no answer since the rest means the plan is used up: from then on a refusal goes straight to the
 * caller. Once `signal` aborts, a call still waiting never starts.
 *
 * A Claude plan runs one call at a time: its runner refuses a second one (services/record-service/src/claudeCode.ts).
 */
export function callGate(llm: Pick<LlmCallOptions, "provider">, limit: number, { signal, pauseMs = PAUSE_MS }: { signal?: AbortSignal; pauseMs?: number } = {}): CallGate {
  let lanes = llm.provider === "claude-code" ? 1 : limit;
  let active = 0;
  let restUntil = 0;
  let usedUp = false;
  /** Whether the plan has answered a call since it last refused one. */
  let answered = false;
  const waiting: Array<() => void> = [];
  const admit = () => {
    while (active < lanes && waiting.length) {
      active++;
      waiting.shift()!();
    }
  };
  const attempt = async <T>(call: () => Promise<T>, refusal: { error: unknown } | undefined): Promise<T> => {
    try {
      signal?.throwIfAborted();
      if (restUntil > Date.now()) await rest(restUntil - Date.now(), signal);
      if (refusal && usedUp) throw refusal.error;
      const result = await call();
      answered = true;
      usedUp = false;
      return result;
    } catch (error) {
      // Before the next call is let in, so it waits too. A plan that is used up is not worth waiting for.
      if (refusedForNow(error)) {
        lanes = 1;
        if (refusal && !answered) usedUp = true;
        restUntil = usedUp ? 0 : Date.now() + pauseMs;
        answered = false;
      }
      throw error;
    } finally {
      active--;
      admit();
    }
  };
  const run = <T>(call: () => Promise<T>, first: boolean, refusal?: { error: unknown }): Promise<T> => new Promise((resolve, reject) => {
    const start = () => void attempt(call, refusal).then(resolve, reject);
    if (first) waiting.unshift(start);
    else waiting.push(start);
    admit();
  });
  return async (call, followUp = false) => {
    let refusal: { error: unknown } | undefined;
    for (;;) {
      try {
        return await run(call, followUp || refusal !== undefined, refusal);
      } catch (error) {
        if (usedUp || !refusedForNow(error)) throw error;
        refusal = { error };
      }
    }
  };
}

function rest(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    const stop = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", stop);
      resolve();
    }, ms);
    signal?.addEventListener("abort", stop, { once: true });
  });
}
