"use client";

import { useViewerSession } from "@/components/shell/viewer-session";

import type { FunctionArgs, FunctionReturnType } from "convex/server";
import { api } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import { dispatchSaveEvent } from "@/components/records/record-context";
import type { Save } from "@/components/records/use-object-list";
import { TASKS_CHANGED, type TaskSave } from "@/components/tasks/due-count";
import { getErrorMessage } from "@/lib/utils";
import { viewerToast } from "@/lib/viewer-toast";

/** `objects.writeScoped`, the one path every task edit takes, so history and receipts record it. */
export function useTaskWrite() {
  const session = useViewerSession();
  return (
    args: FunctionArgs<typeof api.objects.writeScoped>,
    publish: (result: FunctionReturnType<typeof api.objects.writeScoped>) => undefined,
    onError: (cause: unknown) => undefined,
  ) => session.run((client) => client.action(api.objects.writeScoped, args), publish, onError);
}

type Task = { id: string; version: number; status?: string | null };

/**
 * Save a task from a list, or add one (`task` null), and tell the rest of the page. One ticked off can be opened again
 * from the notice. `reload` reads the list again: past the save it is given, or, with none, since the task changed elsewhere.
 */
export function useTaskSave(reload: (saves?: Save[]) => unknown) {
  const session = useViewerSession();
  const write = useTaskWrite();
  return async function save(task: Task | null, values: Record<string, string | null>, onSaved?: () => void): Promise<void> {
    await write({
      object: "task", values, ...(task ? { streamId: task.id as Id<"canonEntities">, expectedVersion: task.version } : {}),
    }, (r) => {
      if (r.status === "invalid") {
        void viewerToast(session).error(r.errors.map((e) => e.message).join("; "));
        return;
      }
      if (r.status !== "applied" && r.status !== "proposed") {
        void viewerToast(session).error("That task changed elsewhere. Reloaded.");
        void reload();
        return;
      }
      const saved: Save = { shard: r.shard, seq: r.seq };
      void reload([saved]);
      dispatchSaveEvent(session, new CustomEvent(TASKS_CHANGED, { detail: { ...saved, planned: Boolean(values.dueDate) } satisfies TaskSave }));
      if (r.status === "proposed") void viewerToast(session).success("Task change proposed for review");
      else if (task && values.status === "completed") void viewerToast(session).success("Task completed", {
        action: { label: "Undo", onClick: () => void save({ id: task.id, version: r.version }, { status: task.status ?? "not_started" }) },
      });
      onSaved?.();
    }, (cause) => { void viewerToast(session).error(getErrorMessage(cause)); });
  };
}
