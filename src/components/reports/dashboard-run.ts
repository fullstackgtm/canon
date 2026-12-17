import { api } from "../../../convex/_generated/api.js";
import type { Id } from "../../../convex/_generated/dataModel";
import { actionCacheFor, actionKey } from "../../lib/action-cache.ts";
import { getErrorMessage } from "../../lib/utils.ts";
import type { ViewerSession } from "../../lib/viewer-session";
import type { RunAnswer, RunResult } from "./use-report";

type ReportId = Id<"reports">;
type Answers = Map<ReportId, RunAnswer>;

type BatchItem = { ok: true; result: RunResult } | { ok: false; error: string };

/** convex/reports.ts RUN_BATCH_MAX: a board over it (an imported archive) runs as several batches. */
const BATCH_MAX = 24;
const UNAVAILABLE = "This report could not run.";
const messageOf = (cause: unknown) => getErrorMessage(cause) || UNAVAILABLE;

/** A backend from before reports.runBatch (deploy skew, an older self-host): run each tile on its own instead. */
const missingBatch = (cause: unknown) => /Could not find (public )?function/i.test(getErrorMessage(cause));

/**
 * A dashboard's tiles as one reports.runBatch call. Whether the viewer may reuse aggregates (lib/action-cache.ts) is
 * given when the board draws (`cached`) and read again when a run delivers (`refresh`), not fixed when the run is
 * made: it can arrive after the reports do, and making it part of the run's key would send the whole batch twice.
 */
export function dashboardRun(
  session: ViewerSession,
  dashboard: { _id: string; updatedAt: number; tiles: { reportId: ReportId }[] },
  reports: { _id: ReportId; updatedAt: number }[] | undefined,
) {
  const visible = new Map(reports?.map((r) => [r._id, r.updatedAt]));
  // Sorted, and without the dashboard's own updatedAt: a rename, reorder or width change is not a reason to run again.
  const ids = [...new Set(dashboard.tiles.map((t) => t.reportId).filter((id) => visible.has(id)))].sort();
  const key = JSON.stringify([dashboard._id, ids.map((id) => [id, visible.get(id)])]);
  const cacheKey = (reportId: ReportId) => actionKey("reports:run", { reportId });

  function cached(cacheable: boolean): Answers {
    const answers: Answers = new Map();
    if (cacheable) {
      const cache = actionCacheFor(session);
      for (const id of ids) {
        const result = cache.get<RunResult>(cacheKey(id));
        if (result) answers.set(id, { result });
      }
    }
    return answers;
  }

  async function refresh(signal: AbortSignal, publish: (answers: Answers) => void, cacheable: () => boolean) {
    if (!ids.length || signal.aborted) return;
    const cache = actionCacheFor(session);
    const token = cache.begin();
    function deliver(answers: Answers) {
      if (signal.aborted) return;
      for (const [id, answer] of answers) {
        if (!answer.result) cache.delete(cacheKey(id));
        else if (cacheable()) cache.set(cacheKey(id), answer.result, token);
      }
      publish(answers);
    }
    await session.run(
      async (client) => (await Promise.all(chunks(ids).map((part) =>
        client.action(api.reports.runBatch, { items: part.map((reportId) => ({ reportId })) }).catch((cause: unknown): Promise<BatchItem[]> => {
          if (!missingBatch(cause)) throw cause;
          return Promise.all(part.map((reportId) => client.action(api.reports.run, { reportId }).then(
            (result): BatchItem => ({ ok: true, result }),
            (error: unknown): BatchItem => ({ ok: false, error: messageOf(error) }),
          )));
        })))).flat(),
      (results: BatchItem[]) => {
        const answers: Answers = new Map();
        results.forEach((item, i) => answers.set(ids[i], item.ok ? { result: item.result } : { error: item.error || UNAVAILABLE }));
        deliver(answers);
      },
      (cause) => { deliver(new Map(ids.map((id) => [id, { error: messageOf(cause) }]))); },
    );
  }

  return { session, key, cached, refresh };
}

function chunks<T>(items: T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += BATCH_MAX) out.push(items.slice(i, i + BATCH_MAX));
  return out;
}
