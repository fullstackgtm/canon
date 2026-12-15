import type { classifyViewer } from "@/lib/viewer-identity";
import type { ListQuery } from "../records/use-object-list";

/** One snapshot from the shell that admitted this viewer. */
type Source = Parameters<typeof classifyViewer>[0];
type TaskViewer = {
  me: Pick<NonNullable<Source["me"]>, "_id" | "orgId">;
  mine: Pick<NonNullable<Source["mine"]>, "orgId" | "scope" | "preview" | "objects">;
};

type TaskDescription = {
  readable: boolean;
  fields: readonly { apiName: string; hidden?: boolean }[];
};

type TaskList =
  | { state: "loading" | "unavailable"; query: null }
  | { state: "ready"; query: ListQuery; ownerId: string; preview: boolean };

/** My work and its badge must agree on the owner and on which fields can be used in a query. */
export function taskListFor(
  viewer: TaskViewer | null | undefined,
  desc: TaskDescription | null | undefined,
  view: "open" | "done" | { dueBy: string },
): TaskList {
  if (viewer === undefined || desc === undefined) return { state: "loading", query: null };
  const unavailable = { state: "unavailable", query: null } as const;
  if (!viewer || !desc?.readable) return unavailable;
  const { me, mine } = viewer;
  const permission = mine.objects.task;
  if (!me.orgId || mine.orgId !== me.orgId || !mine.scope || !me._id || !permission?.read) return unavailable;
  const ownerId = mine.preview === null ? me._id : mine.preview?.asUserId;
  if (!ownerId) return unavailable;
  const sort = view === "done" ? { field: "updatedAt", dir: "desc" as const } : { field: "dueDate", dir: "asc" as const };
  for (const field of ["ownerId", "status", sort.field]) {
    if (permission.fields[field] === "hidden" || !desc.fields.some((f) => f.apiName === field && !f.hidden)) return unavailable;
  }
  const filter: ListQuery["filter"] = [
    { field: "ownerId", op: "eq", value: ownerId },
    { field: "status", op: view === "done" ? "eq" : "neq", value: "completed" },
  ];
  const badge = typeof view === "object";
  if (badge) filter.push({ field: "dueDate", op: "lte", value: view.dueBy });
  const query: ListQuery = { object: "task", filter, ...(badge ? { limit: 1 } : { sort, limit: 200 }) };
  return { state: "ready", query, ownerId, preview: mine.preview !== null };
}
