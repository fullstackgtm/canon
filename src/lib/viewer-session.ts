import type { ConvexReactClient } from "convex/react";
import type { FunctionReference, FunctionReturnType, OptionalRestArgs } from "convex/server";

export type ViewerTransport = Pick<ConvexReactClient, "query" | "action" | "mutation">;
export type ViewerOutcome = "published" | "failed" | "cancelled";

export interface ViewerClient extends Pick<ViewerTransport, "query" | "action"> {
  mutation<F extends FunctionReference<"mutation">>(ref: F, ...args: OptionalRestArgs<F>): Promise<FunctionReturnType<F>>;
  /** Start each external await here, including file reads and uploads. */
  step<T>(start: (signal: AbortSignal) => Promise<T>): Promise<T>;
}

export interface ViewerSession {
  isActive(): boolean;
  /** Await all requests in work and reserve its finally for cleanup. Delivery is synchronous and a throwing callback rejects run. */
  run<T>(
    work: (client: ViewerClient) => Promise<T>,
    publish: (value: T) => undefined,
    onError: (cause: unknown) => undefined,
  ): Promise<ViewerOutcome>;
}

/** Revocation stops further dispatch and delivery. It cannot recall a request already handed to Convex. */
export function createViewerSession(transport: ViewerTransport, lifetime?: AbortSignal) {
  const cancelled = Symbol("viewer cancelled");
  const operations = new Set<() => void>();
  let active = true;
  const isActive = () => active && !lifetime?.aborted;

  function revoke() {
    if (!active) return;
    active = false;
    lifetime?.removeEventListener("abort", revoke);
    for (const cancel of operations) cancel();
    operations.clear();
  }
  if (lifetime?.aborted) revoke();
  else lifetime?.addEventListener("abort", revoke, { once: true });

  const session: ViewerSession = {
    isActive,
    async run(work, publish, onError) {
      if (!isActive()) return "cancelled";
      const controller = new AbortController();
      const pending = new Set<(cause: unknown) => void>();
      function cancel() {
        for (const reject of pending) reject(cancelled);
        pending.clear();
        controller.abort(cancelled);
      }
      operations.add(cancel);
      const open = () => isActive() && operations.has(cancel);

      function step<T>(start: (signal: AbortSignal) => Promise<T>): Promise<T> {
        if (!open()) return Promise.reject(cancelled);
        let interrupt!: (cause: unknown) => void;
        const result = new Promise<T>((resolve, reject) => {
          interrupt = reject;
          pending.add(reject);
          start(controller.signal).then(resolve, reject);
        });
        return result.finally(() => {
          pending.delete(interrupt);
          if (!open()) throw cancelled;
        });
      }

      const client: ViewerClient = {
        query: (ref, ...args) => step(() => transport.query(ref, ...args)),
        action: (ref, ...args) => step(() => transport.action(ref, ...args)),
        mutation: (ref, ...args) => step(() => transport.mutation(ref, ...args)),
        step,
      };
      const result = await step(() => work(client)).then(
        value => ({ ok: true, value } as const),
        cause => ({ ok: false, cause } as const),
      );
      operations.delete(cancel);
      if (pending.size) cancel();
      if (!isActive()) return "cancelled";
      if (!result.ok) {
        onError(result.cause);
        return "failed";
      }
      publish(result.value);
      return "published";
    },
  };
  return { session, revoke };
}
