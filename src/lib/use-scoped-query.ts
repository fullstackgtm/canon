"use client";

import { useQuery } from "convex/react";
import { useLostRead } from "@/components/records/use-visible-refresh";
import { useViewerSession } from "@/components/shell/viewer-session";
import { getFunctionName, type FunctionArgs, type FunctionReference, type FunctionReturnType } from "convex/server";
import type { ViewerClient } from "@/lib/viewer-session";
import { useEffect, useEffectEvent, useState } from "react";

/**
 * A read a narrowed role cannot be judged by in a query (CP14): the live query
 * while it answers, else its action twin. The query answers null when some
 * company or person it would show is one only the record service can judge for
 * the caller; the twin admits those through the caller's scoped client
 * (convex/permissions.ts sightJudge, lib/scopedRecordClient.ts admitThenRead).
 * `refresh` reads the twin again (after a write, or when a run moves). Undefined
 * while loading.
 */
export function useScopedQuery<Q extends FunctionReference<"query">, A extends FunctionReference<"action">>(
  query: Q,
  action: A,
  args: FunctionArgs<Q> | "skip",
  refresh: unknown = 0,
): FunctionReturnType<Q> | FunctionReturnType<A> | undefined {
  const live = useQuery(query, args);
  const session = useViewerSession();
  const { round, failed } = useLostRead();
  const key = args === "skip" ? null : JSON.stringify([getFunctionName(action), args]);
  const load = useEffectEvent((client: ViewerClient, request: FunctionArgs<A>) => client.action(action, request));
  const [scoped, setScoped] = useState<{ key: string; refresh: unknown; value: FunctionReturnType<A> }>();
  useEffect(() => {
    if (live !== null || key === null) return;
    let on = true;
    void session.run(
      (client) => load(client, JSON.parse(key)[1] as FunctionArgs<A>),
      (value) => { if (on) setScoped({ key, refresh, value }); },
      (error) => {
        if (!on) return;
        console.warn("Scoped read:", error);
        failed(error);
      },
    );
    return () => { on = false; };
  }, [live, key, refresh, session, round, failed]);
  if (live !== null) return live;
  return scoped?.key === key ? scoped.value : undefined;
}
