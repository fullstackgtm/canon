"use client";

import { useEffect, useRef, useState } from "react";
import type { FunctionArgs } from "convex/server";
import { api } from "../../../convex/_generated/api";
import type { DealOverview } from "../../../convex/lib/dealOverview";
import { projectedPast } from "../../../convex/lib/objects/views";
import { waitForList } from "@/components/records/list-operations";
import { useRecordsSaved } from "@/components/records/record-context";
import type { Save } from "@/components/records/use-object-list";
import { useViewerSession } from "@/components/shell/viewer-session";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";
import { actionCacheFor, actionKey, takeHanded, viewerHasUnrestrictedRecords, type HandedRead } from "@/lib/action-cache";
import { getErrorMessage } from "@/lib/utils";

/** As use-object-list: how long a read waits for the projector to pass a save, and how often the page reads again. */
const CATCH_UP_MS = 4000;
const CATCH_UP_POLL_MS = 150;
const REFRESH_MS = 30_000;

type Args = FunctionArgs<typeof api.deals.overview>;

/** How an overview's answer is known, here and by whoever hands one over. */
export const overviewKey = (args: Args) => actionKey("deals:overview", args);

/**
 * The overview of `args`, or while it is read, the last one shown; `shown` says which arguments it answers. Null args
 * read nothing. `handed`: an answer that came with another read, taken in place of the first read of its arguments.
 */
export function useDealOverview(args: Args | null, handed?: HandedRead<DealOverview> | null): { data: DealOverview | null; shown: Args | null; error: string; reload: () => void } {
  const session = useViewerSession();
  const { mine: viewer } = useViewerSnapshot();
  const cacheable = viewerHasUnrestrictedRecords(viewer);
  const key = args ? overviewKey(args) : "";
  const [state, setState] = useState<{ key: string; shown: Args | null; data: DealOverview | null; error: string }>({ key: "", shown: null, data: null, error: "" });
  const [ask, setAsk] = useState<{ n: number; saves: readonly Save[] }>({ n: 0, saves: [] });
  const latest = useRef({ args, handed });
  useEffect(() => { latest.current = { args, handed }; });
  // An overview seen moments ago draws at once, and is read again below.
  if (args && state.key !== key) {
    const hit = cacheable ? actionCacheFor(session).get<DealOverview>(key) : undefined;
    if (hit) setState({ key, shown: args, data: hit, error: "" });
  }
  useEffect(() => {
    const wanted = latest.current.args;
    if (!key || !wanted) return;
    let on = true;
    const cache = actionCacheFor(session);
    const token = cache.begin();
    const given = takeHanded(latest.current.handed, key, cache);
    void session.run(async (client) => {
      const started = Date.now();
      let data = given ? given.value : await client.action(api.deals.overview, wanted);
      while (on && !projectedPast(data.projectedThrough, ask.saves) && Date.now() - started < CATCH_UP_MS) {
        await waitForList(client, CATCH_UP_POLL_MS);
        data = await client.action(api.deals.overview, wanted);
      }
      return data;
    }, (data) => {
      if (!on) return;
      if (cacheable) cache.set(key, data, token);
      setState({ key, shown: wanted, data, error: "" });
    }, (cause) => {
      if (on) setState((was) => ({ key, shown: wanted, data: was.key === key ? was.data : null, error: getErrorMessage(cause) }));
    });
    return () => { on = false; };
  }, [key, ask, session, cacheable]);
  useRecordsSaved((saves) => setAsk((was) => ({ n: was.n + 1, saves })));
  // Deals other people change reach the counts by reading them again now and then.
  useEffect(() => {
    if (!key) return;
    const timer = setInterval(() => { if (session.isActive() && document.visibilityState === "visible") setAsk((was) => ({ n: was.n + 1, saves: [] })); }, REFRESH_MS);
    return () => clearInterval(timer);
  }, [key, session]);
  return { data: state.data, shown: state.shown, error: state.key === key ? state.error : "", reload: () => setAsk((was) => ({ n: was.n + 1, saves: [] })) };
}
