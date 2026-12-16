"use client";

import { useViewerSession } from "@/components/shell/viewer-session";
import { waitForList } from "./list-operations";

import type { ViewFilter } from "../../../modules/kernel/reportValidators";
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../../convex/_generated/api";
import type { ProjectedThrough } from "../../../convex/lib/objects/listSpec";
import type { AggregateRequest } from "../../../convex/lib/objects/reportSpec";
import { projectedPast, type GroupsResponse, type ViewGroup } from "../../../convex/lib/objects/views";
import { getErrorMessage } from "@/lib/utils";
import type { ListedObject, Save } from "./use-object-list";

const CATCH_UP_MS = 4000;
const CATCH_UP_POLL_MS = 150;
/** As use-object-list refreshes its first page. */
const BACKGROUND_REFRESH_MS = 30_000;

/** The groups of a grouped list (`objects.groups`), read again after each batch of saves until the projection passes them. A null query reads nothing. */
export function useGroups(query: { object: ListedObject; filter: ViewFilter[]; group: ViewGroup; groupOrder?: AggregateRequest["groupOrder"] } | null, saves: { n: number; saves: Save[] }) {
  const session = useViewerSession();
  // Tagged with the query it answers, so a new grouping shows loading rather than the last one's groups.
  const [state, setState] = useState<{ key: string; res: GroupsResponse | null; error: string; at: number }>({ key: "", res: null, error: "", at: 0 });
  const [tick, setTick] = useState(0);
  const key = JSON.stringify(query);
  const generation = useRef(0);
  useEffect(() => {
    const mine = ++generation.current;
    const q = JSON.parse(key) as typeof query;
    if (!q) return;
    void session.run(async (client) => {
      const started = Date.now();
      let at = performance.now();
      let page = await client.action(api.objects.groups, q);
      while (!projectedPast(page.projectedThrough as ProjectedThrough, saves.saves) && Date.now() - started < CATCH_UP_MS) {
        await waitForList(client, CATCH_UP_POLL_MS);
        if (mine !== generation.current) return;
        at = performance.now();
        page = await client.action(api.objects.groups, q);
      }
      return { key, res: page, error: "", at };
    }, (result) => {
      if (result && mine === generation.current) setState(result);
    }, (cause) => {
      if (mine === generation.current) setState((cur) => ({ ...cur, key, error: getErrorMessage(cause) }));
    });
    // Unmounting, or a newer read, abandons this one's catch-up polling. A counter, not a DOM node: bumping its latest value is the point.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    return () => { generation.current++; };
  }, [key, saves, tick, session]);
  // Records created or moved elsewhere can land in a group with no rows on screen: read the counts again now and then.
  useEffect(() => {
    if (key === "null") return;
    const timer = setInterval(() => { if (session.isActive() && document.visibilityState === "visible") setTick((n) => n + 1); }, BACKGROUND_REFRESH_MS);
    return () => clearInterval(timer);
  }, [key, session]);
  const current = state.key === key;
  const res = current ? state.res : null;
  // When the groups on screen were asked for and how far the projection had got (board-pending.ts).
  const read = useMemo(() => (res ? { at: state.at, through: res.projectedThrough as ProjectedThrough } : null), [res, state.at]);
  return { res, read, error: current ? state.error : "", reload: () => setTick((n) => n + 1) };
}

