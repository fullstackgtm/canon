/**
 * Where a planned meeting stands: ahead, under way, over with nobody saying how it went, or settled. Home reads it to
 * list meetings and ask about them, and the call list to tell a planned meeting from having spoken.
 * No Convex runtime: the caller passes the record client.
 */
import { hiddenFields, may, type Access } from "./access.ts";
import type { RecordClient } from "./recordClient.ts";
import type { ListRow, ProjectedThrough } from "./objects/listSpec.ts";
import type { FieldValue } from "./objects/registry.ts";

/** How long a meeting with no end time takes. */
export const DEFAULT_MINUTES = 30;
/** A meeting nobody answered about is asked after for this long. */
export const ASK_DAYS = 14;

export type MeetingState = "ahead" | "now" | "ask" | "settled";

export function meetingEnd(startAt: number, endAt: FieldValue | undefined): number {
  return typeof endAt === "number" && endAt > startAt ? endAt : startAt + DEFAULT_MINUTES * 60_000;
}

/**
 * `scheduled` is a plan until someone says otherwise. With no outcome, a meeting saved before it started was planned
 * too; one saved afterwards was logged because it happened.
 */
export function meetingState(row: Pick<ListRow, "createdAt" | "values">, now: number): MeetingState {
  const { startAt, endAt, outcome } = row.values;
  if (typeof startAt !== "number") return "settled";
  if (outcome ? outcome !== "scheduled" : row.createdAt >= startAt) return "settled";
  if (startAt > now) return "ahead";
  return meetingEnd(startAt, endAt) > now ? "now" : "ask";
}

/** Whether a meeting still stands, was called off, or is over with (null). */
export function meetingStands(row: Pick<ListRow, "createdAt" | "values">, now: number): boolean | null {
  const state = meetingState(row, now);
  return state === "ahead" || state === "now" ? true : row.values.outcome === "canceled" || row.values.outcome === "rescheduled" ? false : null;
}

/** The next meeting planned with each of these people, as the caller sees them. `projectedThrough` is null when no meeting was read. */
export async function nextMeetings(client: Pick<RecordClient, "listObjects" | "wordless">, access: Access, orgId: string, contactIds: readonly string[], now: number): Promise<{ next: Map<string, number>; projectedThrough: ProjectedThrough | null }> {
  const next = new Map<string, number>();
  const hidden = hiddenFields(access, "meeting");
  if (!contactIds.length || !may(access, "meeting", "read") || ["contactId", "startAt", "outcome"].some((f) => hidden.includes(f))) return { next, projectedThrough: null };
  const { rows, projectedThrough } = await (client.wordless ?? client).listObjects(orgId, "meeting", {
    fields: ["contactId", "startAt", "outcome"], skipCount: true, sort: { field: "startAt", dir: "asc" }, limit: 100,
    filter: [{ field: "contactId", op: "in", value: [...contactIds] }, { field: "startAt", op: "gt", value: now }],
  });
  for (const row of rows) {
    const { contactId, startAt } = row.values;
    if (typeof contactId === "string" && typeof startAt === "number" && !next.has(contactId) && meetingState(row, now) === "ahead") next.set(contactId, startAt);
  }
  return { next, projectedThrough };
}
