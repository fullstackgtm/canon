import type { ViewerSession } from "@/lib/viewer-session";
import { PENDING_MAX_MS, type SavedEdit } from "./pending-edits.ts";

/** A merge's survivor can open after the save. Only that viewer can pick up the confirmed edits. */
type Entry = { edit: SavedEdit; at: number };
const remembered = new WeakMap<ViewerSession, Entry[]>();

function current(session: ViewerSession, now: number) {
  return (remembered.get(session) ?? []).filter(({ at }) => now - at < PENDING_MAX_MS);
}

export function rememberSaved(session: ViewerSession, edits: readonly SavedEdit[]) {
  if (!session.isActive()) return;
  const at = performance.now();
  const entries = current(session, at);
  for (const edit of edits) if (!edit.inFlight && !edit.withdrawn) entries.push({ edit, at });
  remembered.set(session, entries);
}

/** Take a record's edits once, oldest first. */
export function recentSaved(session: ViewerSession, object: string, id: string): SavedEdit[] {
  if (!session.isActive()) return [];
  const mine: SavedEdit[] = [];
  const rest: Entry[] = [];
  for (const entry of current(session, performance.now())) {
    if (entry.edit.object === object && entry.edit.id === id) mine.push(entry.edit);
    else rest.push(entry);
  }
  remembered.set(session, rest);
  return mine;
}
