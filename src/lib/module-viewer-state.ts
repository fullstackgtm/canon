import type { FunctionArgs, FunctionReturnType } from "convex/server";
import { api } from "../../convex/_generated/api.js";
import type { Doc, TextScope } from "../../modules/kernel/text.ts";
import { ModuleCallCache } from "./module-call-cache.ts";
import type { ViewerSession } from "./viewer-session.ts";

export type ModuleJobWait = {
  id: number; module: string; job: string; prefix: string[]; follow: Array<{ job: string; prefix: string[] }>;
  toast: string; scope: TextScope; row?: Doc; result?: unknown; at: number; action: string; busy: string | null;
};
type Readiness = FunctionReturnType<typeof api.modules.readiness>["modules"];
const readinessTtl = 60_000;
const empty: readonly ModuleJobWait[] = Object.freeze([]);
const stores = new WeakMap<ViewerSession, ReturnType<typeof createModuleState>>();

export function moduleViewerState(session: ViewerSession) {
  let state = stores.get(session);
  if (!state) {
    state = createModuleState(session);
    stores.set(session, state);
  }
  return state;
}

function createModuleState(session: ViewerSession) {
  const calls = new ModuleCallCache<unknown>();
  const restoredPages = new Set<string>();
  const listeners = new Set<() => void>();
  let waits = empty;
  let readiness: { key: string; at: number; modules: Readiness } | undefined;
  let latest: symbol;
  function notify() {
    for (const listen of listeners) {
      if (!session.isActive()) return;
      listen();
    }
  }

  return {
    restoredPages,
    cachedCall: (key: string) => session.isActive() ? calls.get(key) : undefined,
    invalidateCalls: () => { if (session.isActive()) calls.invalidate(); },
    loadCall(
      key: string, args: FunctionArgs<typeof api.modules.call>, fresh: boolean,
      publish: (value: unknown) => undefined, onError: (cause: unknown) => undefined,
    ) {
      return session.run(
        (client) => calls.load(key, async () => (await client.action(api.modules.call, args)).value, fresh),
        publish, onError,
      );
    },
    loadReadiness(key: string, publish: (value: Readiness) => undefined, onError: (cause: unknown) => undefined) {
      const request = Symbol();
      latest = request;
      return session.run(async (client) => {
        if (readiness?.key === key && Date.now() - readiness.at < readinessTtl) return readiness;
        const { modules } = await client.action(api.modules.readiness, {});
        return { key, at: Date.now(), modules };
      }, (value) => {
        if (latest !== request) return;
        readiness = value;
        publish(value.modules);
      }, (cause) => { if (latest === request) onError(cause); });
    },
    waits: {
      get: () => session.isActive() ? waits : empty,
      subscribe(listener: () => void) {
        if (session.isActive()) listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
      add(wait: ModuleJobWait) {
        if (!session.isActive()) return;
        waits = [...waits, wait];
        notify();
      },
      finish(wait: ModuleJobWait, publish: () => undefined) {
        if (!session.isActive() || !waits.includes(wait)) return;
        waits = waits.filter((w) => w !== wait);
        try { publish(); } finally { notify(); }
      },
    },
  };
}
