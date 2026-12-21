import type { useClerk } from "@clerk/nextjs";
import type { ConvexReactClient } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { api } from "../../../convex/_generated/api.js";
import { classifyViewer } from "../../lib/viewer-identity.ts";

export type ViewerAuth = { mode: "local" | "convex" | "dev" } | {
  mode: "clerk";
  userId: string;
  sessionId: string;
  organizationId: string;
  clerk: Pick<ReturnType<typeof useClerk>, "addListener">;
};

export type DashboardViewer = {
  kind: "ready";
  me: NonNullable<FunctionReturnType<typeof api.users.me>>;
  mine: NonNullable<FunctionReturnType<typeof api.permissions.mine>>;
  viewerKey: string;
  callerKey: string;
  generation: number;
  signal: AbortSignal;
};

const loading = { kind: "loading" } as const;
const unavailable = { kind: "unavailable" } as const;
/** Signed in to a Clerk workspace Canon doesn't have yet: its webhook creates the workspace and the member moments after sign-up. */
const joining = { kind: "joining" } as const;
type Snapshot = DashboardViewer | typeof loading | typeof joining | typeof unavailable;

/** Convex publishes a whole transition before promise continuations run. Observe it here,
 * including any intermediate identities that React batches out of the rendered tree. */
export function viewerObserver(
  client: Pick<ConvexReactClient, "watchQuery">,
  auth: ViewerAuth,
  observeAuth: (invalidate: () => void) => () => void,
) {
  let snapshot: Snapshot = loading;
  let generation = 0;
  let lifetime: AbortController | undefined;
  let invalidated = false;
  let wasReady = false;

  function subscribe(notify: () => void) {
    if (invalidated) return () => {};
    let closed = false;
    const off: Array<() => void> = [];
    function unsubscribe() {
      closed = true;
      for (const detach of off) detach();
      const expired = lifetime;
      lifetime = undefined;
      snapshot = invalidated ? unavailable : loading;
      ++generation;
      expired?.abort();
    }

    // SDK auth loss is terminal for this client, even if its cached queries still match.
    // Registration can report a prior loss synchronously, before we subscribe to any data.
    if (auth.mode !== "dev") {
      off.push(observeAuth(() => {
        if (closed || invalidated) return;
        invalidated = true;
        transition(unavailable);
      }));
      if (invalidated) return unsubscribe;
    }

    const meQuery = client.watchQuery(api.users.me, {});
    const mineQuery = client.watchQuery(api.permissions.mine, {});
    const orgQuery = auth.mode === "clerk" ? client.watchQuery(api.organizations.current, {}) : null;
    let signedIn = true;

    function read() {
      if (!signedIn) return unavailable;
      try {
        const me = meQuery.localQueryResult();
        const mine = mineQuery.localQueryResult();
        const current = orgQuery?.localQueryResult();
        if (me === undefined || mine === undefined || (orgQuery && current === undefined)) return loading;
        // Someone who had access and lost it is refused; only a first arrival waits.
        if (!me && auth.mode === "clerk" && !wasReady) return joining;
        if (!me || typeof mine?.scope !== "string" || !mine.scope.trim() || mine.orgId !== me.orgId) return unavailable;
        const identity = classifyViewer({
          me, mine, auth: auth.mode === "clerk" ? { ...auth, current } : auth,
        });
        if (!identity) return unavailable;
        return { kind: "ready", me, mine, ...identity } as const;
      } catch {
        return unavailable;
      }
    }

    function refresh() {
      if (!closed && !invalidated) transition(read());
    }

    function transition(next: ReturnType<typeof read>) {
      const previous = snapshot;
      if (next.kind === "ready" && previous.kind === "ready" && previous.viewerKey === next.viewerKey) {
        if (previous.me === next.me && previous.mine === next.mine) return;
        snapshot = { ...previous, ...next };
      } else {
        if (next === previous) return;
        const expired = lifetime;
        if (next.kind === "ready") {
          wasReady = true;
          lifetime = new AbortController();
          snapshot = { ...next, generation: ++generation, signal: lifetime.signal };
        } else {
          lifetime = undefined;
          snapshot = next;
          ++generation;
        }
        expired?.abort();
      }
      notify();
    }

    off.push(meQuery.onUpdate(refresh), mineQuery.onUpdate(refresh));
    if (orgQuery) off.push(orgQuery.onUpdate(refresh));
    if (auth.mode === "clerk") {
      off.push(auth.clerk.addListener(({ session, user, organization }) => {
        signedIn = session?.id === auth.sessionId && user?.id === auth.userId && organization?.id === auth.organizationId;
        refresh();
      }));
    }
    refresh();
    return unsubscribe;
  }

  return { subscribe, getSnapshot: () => snapshot, getServerSnapshot: () => loading };
}
