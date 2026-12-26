/**
 * Run `work` with an abort signal that fires after `ms`, and reject then. The
 * signal cancels in-flight model requests and stops further rounds, so
 * abandoned research doesn't keep spending. The account counts as an error
 * and a later run retries it. `stopped` ends it early the same way.
 */
export function withDeadline<T>(ms: number, work: (signal: AbortSignal) => Promise<T>, stopped?: AbortSignal): Promise<T> {
  const controller = new AbortController();
  let end: (error: unknown) => void;
  const deadline = new Promise<never>((_, reject) => {
    end = (error) => {
      controller.abort();
      reject(error);
    };
  });
  const timer = setTimeout(() => end(new Error(`Timed out after ${ms / 1000}s`)), ms);
  const stop = () => end(stopped!.reason);
  stopped?.addEventListener("abort", stop, { once: true });
  return Promise.race([work(controller.signal), deadline]).finally(() => {
    clearTimeout(timer);
    stopped?.removeEventListener("abort", stop);
  });
}
