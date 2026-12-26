"use client";

import { useViewerSession } from "@/components/shell/viewer-session";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";
import { isCurrentSave } from "@/components/records/record-context";
import { taskListFor } from "./task-list";

import { useEffect } from "react";
import { useOptionalQuery } from "@/lib/use-optional-query";
import { api } from "../../../convex/_generated/api";
import { useObjectList, type Save } from "@/components/records/use-object-list";
import { useLocalDay } from "@/components/tasks/use-local-day";

export const TASKS_CHANGED = "canon:tasks-changed";
/** `planned`: the save gave a task a day. */
export type TaskSave = Save & { planned: boolean };

/** Read a list again when a task is saved elsewhere on the page. */
export function useTasksChanged(load: (saves: Save[]) => unknown): void {
  const session = useViewerSession();
  useEffect(() => {
    const onChange = (e: Event) => { if (isCurrentSave(session, e)) void load([(e as CustomEvent<Save>).detail]); };
    window.addEventListener(TASKS_CHANGED, onChange);
    return () => window.removeEventListener(TASKS_CHANGED, onChange);
  }, [session, load]);
}

/** How many of the current viewer's open tasks are overdue or due today; null until known. */
export function useDueTaskCount(): number | null {
  const session = useViewerSession();
  const viewer = useViewerSnapshot();
  const desc = useOptionalQuery(api.objects.describe, { object: "task", includeMethods: false });
  const today = useLocalDay();
  const request = taskListFor(viewer, desc, { dueBy: today });
  const ready = request.state === "ready";
  const { total, rows, reload } = useObjectList(request.query, { watch: ["status", "dueDate", "ownerId"], backgroundRefreshMs: 5 * 60_000 });
  useEffect(() => {
    if (!ready) return;
    const onChange = (e: Event) => {
      if (isCurrentSave(session, e)) void reload([(e as CustomEvent<Save>).detail]);
    };
    window.addEventListener(TASKS_CHANGED, onChange);
    return () => window.removeEventListener(TASKS_CHANGED, onChange);
  }, [session, ready, reload]);
  return ready && rows !== null ? total : null;
}
