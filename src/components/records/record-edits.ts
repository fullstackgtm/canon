"use client";

/**
 * A person's edits of one record: shown from the moment they commit them, and sent one at a time, in order.
 *
 * Each edit is laid over the record at once (pending-edits.ts, in flight until its save answers). A save that lands is
 * confirmed at the version it answered; one that is refused is taken off, so the record shows what its reads say.
 *
 * Every save still carries the version its edit started from, and the server still refuses a stale one. An edit begun
 * before an earlier one of the same person answered started from a version that earlier save has since moved: `saved`
 * maps the one to the other, so only somebody else's change in between is a conflict. A save is mapped only when the
 * server compared its version. That map is the only thing that moves the version a view shows past its own read
 * (`drawn`): two views of a record can have read it at different times, and an edit made in one says nothing about what
 * the other has seen.
 *
 * One save is out at a time. One with no answer after PENDING_MAX_MS ends as failed and is never sent again, so nothing
 * overtakes a save that could still come back.
 *
 * The edits belong to the viewer's session, not to a page: they are still sent, and still drawn, when the person closes
 * a quick view or opens the full page before the save answers.
 */
import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { useViewerSession } from "../shell/viewer-session.ts";
import type { ViewerClient, ViewerSession } from "@/lib/viewer-session";
import { addPending, nextExpiry, PENDING_MAX_MS, stillPending, withPending, type PendingEdit, type ShownRow } from "./pending-edits.ts";
import { useDueReads } from "./use-due-reads.ts";

/** `confirmed`: the edits whose saves answered, the same array while none of them changes, so an edit in flight re-reads nothing. */
type Line = { edits: PendingEdit[]; confirmed: PendingEdit[]; tail: Promise<unknown>; saved: Map<number, number>; watchers: Set<() => void> };
const lines = new WeakMap<ViewerSession, Map<string, Line>>();
const NONE: PendingEdit[] = [];

/** The record's edits and the queue its saves go through, one per record and viewer session. */
export function lineOf(session: ViewerSession, object: string, id: string): Line {
  const record = JSON.stringify([object, id]);
  let records = lines.get(session);
  if (!records) lines.set(session, records = new Map());
  let line = records.get(record);
  if (!line) records.set(record, line = { edits: NONE, confirmed: NONE, tail: Promise.resolve(), saved: new Map(), watchers: new Set() });
  return line;
}

function change(line: Line, next: (edits: PendingEdit[]) => PendingEdit[]) {
  const edits = next(line.edits);
  if (edits === line.edits) return;
  line.edits = edits;
  const confirmed = edits.filter((e) => !e.inFlight);
  if (confirmed.length !== line.confirmed.length || confirmed.some((e, i) => e !== line.confirmed[i])) line.confirmed = confirmed;
  for (const watch of line.watchers) watch();
}

/** The version this person's own compared saves have moved `version` to. */
function movedTo(line: Line, version: number): number {
  let at = version;
  for (let next = line.saved.get(at); next !== undefined; next = line.saved.get(at)) at = next;
  return at;
}

/**
 * An edit to save. `values` are keyed as the page's rows key them, `shownAt` is the version the page shows, and
 * `startedAt` the version the person began editing from. Absent (a header's picker): the pick stands over a change it
 * did not see. It is still sent at the version shown first, and again without one only when that is stale, so a pick
 * that stepped over somebody's change is known for one.
 */
export type EditToSave = { id: string; key: string; values: Readonly<Record<string, unknown>>; shownAt: number; startedAt?: number };
type Answer = { status: string; version?: number };
export type Failed = { status: "failed"; cause: unknown };

export const landed = (out: Answer): boolean => out.status === "applied" || out.status === "unchanged";

const NO_ANSWER = "no answer within a minute. If it goes through after all, this page will show it.";

/** `edits` without those `row` shows. The same array when it shows none, so an edit added meanwhile is never lost to an older copy. */
export const retired = (edits: PendingEdit[], row: ShownRow): PendingEdit[] => {
  const left = stillPending(edits, () => row);
  return left.length === edits.length ? edits : left;
};

/** `edit` shown now and sent after the record's earlier ones. Answers null when the viewer left before the save did. */
export function saveEdit<A extends Answer>(session: ViewerSession, line: Line, edit: EditToSave, send: (client: ViewerClient, expectedVersion: number | undefined) => Promise<A>): Promise<A | Failed | null> {
  const { id, key, values, shownAt, startedAt } = edit;
  // No bound while it is in flight: the page says it is saving for as long as it is.
  change(line, (all) => addPending(all, { id, key, values, version: shownAt, at: performance.now(), due: Infinity, inFlight: true }));
  const turn = line.tail.then(async () => {
    const from = movedTo(line, startedAt ?? shownAt);
    let compared = true;
    const out = await new Promise<A | Failed | null>((settle) => {
      let over = false;
      const end = (answer: A | Failed | null) => { over = true; clearTimeout(bound); settle(answer); };
      const bound = setTimeout(() => end({ status: "failed", cause: new Error(NO_ANSWER) }), PENDING_MAX_MS);
      void session.run(async (client) => {
        const first = await send(client, from);
        if (over || startedAt !== undefined || first.status !== "conflict") return first;
        compared = false;
        return send(client, undefined);
      }, (answer) => { end(answer); }, (cause) => { end({ status: "failed", cause }); }).then(() => end(null), (cause) => end({ status: "failed", cause }));
    });
    if (!out) return null;
    if ("cause" in out || !landed(out)) {
      change(line, (all) => all.filter((e) => e.key !== key));
      return out;
    }
    const version = out.version ?? 0;
    if (compared && version > from) line.saved.set(from, version);
    change(line, (all) => addPending(all, { id, key, values, version, at: performance.now(), from }));
    return out;
  });
  line.tail = turn.catch(() => undefined);
  return turn;
}

/**
 * `row`, as one view read it, with `edits` laid over: at the version it was read at, moved only by this person's own
 * compared saves. An edit another view made shows its values here and never a version this one has not reached.
 */
export function drawn<R extends ShownRow & { title?: string }>(line: Line, row: R, id: string, edits: readonly PendingEdit[], titleField?: string): R {
  const shown = withPending(row, id, edits, titleField);
  const version = movedTo(line, row.version);
  return shown.version === version ? shown : { ...shown, version };
}

/** The record's edits not yet shown by its reads, how to draw a row with them, and how to save one. `save` answers null when the viewer left. */
export function useRecordEdits(object: string, id: string) {
  const session = useViewerSession();
  const line = lineOf(session, object, id);
  const watch = useCallback((changed: () => void) => {
    line.watchers.add(changed);
    return () => { line.watchers.delete(changed); };
  }, [line]);
  const edits = useSyncExternalStore(watch, () => line.edits, () => NONE);
  const confirmed = useSyncExternalStore(watch, () => line.confirmed, () => NONE);
  const setEdits = useCallback((next: (edits: PendingEdit[]) => PendingEdit[]) => change(line, next), [line]);
  const save = useCallback(<A extends Answer>(edit: Omit<EditToSave, "id">, send: (client: ViewerClient, expectedVersion: number | undefined) => Promise<A>) =>
    saveEdit(session, line, { ...edit, id }, send), [session, line, id]);
  const draw = useCallback(<R extends ShownRow & { title?: string }>(row: R, over: readonly PendingEdit[], titleField?: string) => drawn(line, row, id, over, titleField), [line, id]);
  return { edits, confirmed, setEdits, draw, save };
}

/**
 * `row`, whose own reads are live or reload after a save, with the record's edits laid over. A confirmed edit goes once
 * the row shows it, or PENDING_EDIT_MS after its save: then the row's reads stand.
 */
export function useEditedRow<R extends ShownRow & { title?: string }>(object: string, id: string, row: R | null | undefined, titleField?: string) {
  const { edits, confirmed, setEdits, draw, save } = useRecordEdits(object, id);
  useEffect(() => {
    if (row && edits.length) setEdits((all) => retired(all, row));
  }, [row, edits, setEdits]);
  const drop = (now: number) => setEdits((all) => all.filter((e) => e.due > now));
  useDueReads(nextExpiry(confirmed), JSON.stringify([object, id]), async () => undefined, (_, now) => drop(now), drop);
  const shown = useMemo(() => (row ? draw(row, edits, titleField) : row), [row, edits, titleField, draw]);
  return { shown, save };
}
