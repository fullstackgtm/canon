import type { FunctionArgs } from "convex/server";
import type { ViewerClient, ViewerSession } from "@/lib/viewer-session";
import { EXPORT_ROWS_MAX, listCsv } from "../../lib/list-csv.ts";
import { api } from "../../../convex/_generated/api.js";
import type { Id } from "../../../convex/_generated/dataModel";
import type { RefreshTally } from "../../../convex/apiSources";
import { REFRESH_SELECTION_MAX } from "../../../convex/lib/apiSources/pool.ts";
import { IN_VALUES_MAX, LIST_LIMIT_MAX, type ListRow, type RegisterListRow, type Scalar } from "../../../convex/lib/objects/listSpec.ts";
import { BULK_MAX, runBulk, type BulkOutcome } from "../../../convex/lib/objects/views.ts";
import { moveRecord, type MoveOutcome, type SaveResult } from "./board-move.ts";
import type { ListQuery } from "./use-object-list";

/** Ids per `objects.list` call that reads records by id. */
export const LOOKUP_BATCH = Math.min(IN_VALUES_MAX, LIST_LIMIT_MAX);
type ExportOptions = Omit<Parameters<typeof listCsv>[0], "rows" | "titles">;

export function exportList(
  session: ViewerSession,
  query: ListQuery,
  options: ExportOptions,
  publish: (result: { csv: string; count: number; total: number }) => undefined,
  onError: (cause: unknown) => undefined,
) {
  return session.run(async (client) => {
    const { object, filter, sort, deleted, related } = query;
    const rows: ListRow[] = [];
    let cursor: string | undefined;
    let total = 0;
    do {
      const page = await client.action(api.objects.list, {
        object, filter, ...(related?.length ? { related } : {}), ...(sort ? { sort } : {}), ...(deleted ? { deleted } : {}),
        limit: Math.min(LIST_LIMIT_MAX, EXPORT_ROWS_MAX - rows.length), ...(cursor ? { cursor } : {}),
      });
      rows.push(...page.rows);
      total = page.total;
      cursor = page.nextCursor ?? undefined;
    } while (cursor && rows.length < EXPORT_ROWS_MAX);

    const titles: Record<string, string> = {};
    for (const f of options.fields) {
      if (f.type !== "lookup" || !f.lookupTo || !options.columns.includes(f.apiName)) continue;
      const relation = f.apiName.startsWith("company.") ? "company" : f.apiName.startsWith("deal.") ? "deal" : null;
      const targets = relation ? rows.flatMap((r) => r.related?.[relation] ?? []) : rows;
      const ids = new Set<string>();
      for (const row of targets) {
        const id = row.values[f.fieldId];
        if (typeof id === "string" && id && !(id in titles)) ids.add(id);
      }
      const wanted = [...ids];
      for (let i = 0; i < wanted.length; i += LOOKUP_BATCH) {
        const batch = wanted.slice(i, i + LOOKUP_BATCH);
        const page = await client.action(api.objects.list, { object: f.lookupTo, filter: [{ field: "id", op: "in", value: batch }], limit: batch.length });
        for (const row of page.rows) titles[row.id] = row.title;
      }
    }
    return { csv: listCsv({ ...options, rows, titles }), count: rows.length, total };
  }, publish, onError);
}

type Register = "account" | "contact";
type Selection =
  | ({ register: true } & Omit<FunctionArgs<typeof api.records.bulkRegister>, "ids" | "batchKey" | "expectedVersion">)
  | ({ register: false } & Omit<FunctionArgs<typeof api.objects.bulkScoped>, "streamIds">);

/** A switch interrupts the wait between projection reads or retries of a batch. */
export function waitForList(client: ViewerClient, ms: number) {
  return client.step((signal) => new Promise<void>((resolve) => {
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  }));
}

export function changeSelection(
  session: ViewerSession,
  ids: readonly string[],
  change: Selection,
  publish: (result: BulkOutcome<SaveResult>) => undefined,
  onError: (cause: unknown) => undefined,
) {
  return session.run((client) => {
    const batchKey = crypto.randomUUID();
    const sleep = (ms: number) => waitForList(client, ms);
    return runBulk<string, SaveResult>(ids, BULK_MAX, (batch) => {
      if (change.register) {
        const { object, op, values, expect, undo } = change;
        return client.action(api.records.bulkRegister, { object, op, ids: batch, batchKey, ...(values ? { values } : {}), ...(expect ? { expect } : {}), ...(undo ? { undo } : {}) });
      }
      const { object, op, values } = change;
      return client.action(api.objects.bulkScoped, { object, op, streamIds: batch as Id<"canonEntities">[], ...(values ? { values } : {}) });
    }, { sleep });
  }, publish, onError);
}

export function refreshSelection(
  session: ViewerSession,
  object: Register,
  method: string,
  ids: readonly string[],
  publish: (result: RefreshTally) => undefined,
  onError: (cause: unknown) => undefined,
) {
  return session.run(async (client) => {
    const out: RefreshTally = { records: 0, applied: 0, unchanged: 0, skipped: 0, failed: 0, failedIds: [] };
    for (let i = 0; i < ids.length; i += REFRESH_SELECTION_MAX) {
      const result = await client.action(api.objects.callScoped, { object, method, ids: ids.slice(i, i + REFRESH_SELECTION_MAX) });
      if (result.status !== "done") throw new Error(result.status === "invalid" || result.status === "conflict"
        ? result.errors.map((e) => e.message).join("; ") : `Refresh answered ${result.status}`);
      const part = result.value as RefreshTally;
      out.records += part.records;
      out.applied += part.applied;
      out.unchanged += part.unchanged;
      out.skipped += part.skipped;
      out.failed += part.failed;
      out.error ??= part.error;
      out.skipReason ??= part.skipReason;
      out.failedIds.push(...part.failedIds);
    }
    return out;
  }, publish, onError);
}

/** Used inside session.run for initial reads, conflicts, and catch-up after a save. */
export async function readRegisterRow(client: ViewerClient, object: Register, id: string) {
  const args = { object, filter: [{ field: "id", op: "eq" as const, value: id }], limit: 1 };
  const live = await client.action(api.objects.list, args);
  if (live.rows.length) return { row: live.rows[0] as RegisterListRow, binned: false };
  const deleted = await client.action(api.objects.list, { ...args, deleted: true });
  const row = (deleted.rows[0] as RegisterListRow | undefined) ?? null;
  return { row, binned: row !== null };
}

/** A queued move needs the previous version. A cancelled move stops the queue without reporting a refusal. */
export async function moveBoardCard(
  session: ViewerSession,
  target: { object: string; register: boolean; field: string },
  row: Pick<ListRow, "id" | "version">,
  key: Scalar | null,
  publish: (result: MoveOutcome) => undefined,
): Promise<MoveOutcome | null> {
  let answer: MoveOutcome | null = null;
  const deliver = (result: MoveOutcome): undefined => {
    answer = result;
    publish(result);
  };
  await session.run((client) => moveRecord({
    write: ({ streamId, ...args }) => client.action(api.objects.writeScoped, {
      ...args, ...(streamId !== undefined ? { streamId: streamId as Id<"canonEntities"> } : {}),
    }),
  }, target, row, key, crypto.randomUUID()), deliver, (cause) => {
    deliver({ saves: [], problem: cause instanceof Error ? cause.message : "Something went wrong" });
  });
  return answer;
}
