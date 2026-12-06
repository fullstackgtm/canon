/**
 * A company's or person's edit, shown on the next paint, before the record's live row (objects.hotRows) or a re-read of
 * its register row brings it. Everything a page decides about one is here, pure of React, so a test drives the page's
 * own rules.
 *
 * An edit is in flight from the moment its save starts until the save answers: it is laid over the row whatever the
 * reads say, and only the save's answer (which confirms it at the version it saved, or withdraws it) or PENDING_MAX_MS
 * retires it. A confirmed edit retires once a row reaches its version (the stored value then stands, a normalized one
 * included) or shows its values, or once a newer write passes it. A page with no live row for the record reads it again
 * PENDING_EDIT_MS after the save, and on a growing backoff while the read still trails the save, keeping the saved value
 * meanwhile; after PENDING_MAX_MS the page shows what its reads say.
 */
import { RETIRE_AFTER_MS } from "./board-pending.ts";

/**
 * One edit. `values` are the fields it set, keyed as the page's rows key them. `version` is the stream version the save
 * answered, 0 when the record still has no stream (a lookup's miss the register alone keeps), or for an edit `inFlight`
 * the version it started from. `at` is when it was added (`performance.now()`), `due` when the page next reads the
 * record again if nothing has shown it. `byValue` marks a confirmed edit whose save moved no version (the register
 * alone took it on a worked record, or a lookup answered a value the record already held): a row at that version
 * proves nothing, so only its values, or a newer write, show it.
 */
export type PendingEdit = { id: string; values: Readonly<Record<string, unknown>>; version: number; at: number; due: number; inFlight?: true; byValue?: true };

/** When a page first reads a record again that its live row has not shown: the board's bound, past a read's catch-up polling. */
export const PENDING_EDIT_MS = RETIRE_AFTER_MS;
/** The most a re-read backs off to while the record service trails the save. */
export const PENDING_BACKOFF_MAX_MS = 20_000;
/** The hard bound, for an edit in flight too: past it a page shows what its reads say, saved value or not. */
export const PENDING_MAX_MS = 60_000;

/** A row as these rules read it: its stream version and its values, keyed as the edits key them. */
export type ShownRow = { version: number; values: Readonly<Record<string, unknown>> };

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/**
 * Edits with a new one added. Per field the edit with the highest version wins, the later one on a tie, so two saves that
 * answer out of order never let the older hide the newer, and a save's answer replaces the edit it started in flight.
 * An edit left with no field is dropped. A confirmed edit is first due PENDING_EDIT_MS after it is added; one in flight
 * waits for its answer. `from` is the version the row showed when the save started: a confirmed edit that answers at or
 * below it moved no version, so it is kept `byValue`.
 */
export function addPending(edits: readonly PendingEdit[], edit: Omit<PendingEdit, "due" | "byValue"> & { due?: number; from?: number }): PendingEdit[] {
  const { from, ...given } = edit;
  const byValue = !given.inFlight && from !== undefined && given.version > 0 && given.version <= from;
  const next: PendingEdit = { ...given, due: given.due ?? given.at + (given.inFlight ? PENDING_MAX_MS : PENDING_EDIT_MS), ...(byValue ? { byValue: true as const } : {}) };
  const newer = edits.filter((e) => e.id === next.id && e.version > next.version);
  const kept = Object.fromEntries(Object.entries(next.values).filter(([field]) => !newer.some((e) => Object.hasOwn(e.values, field))));
  const rest = edits.flatMap((e) => {
    if (e.id !== next.id || e.version > next.version) return [e];
    const values = Object.fromEntries(Object.entries(e.values).filter(([field]) => !Object.hasOwn(kept, field)));
    return Object.keys(values).length ? [{ ...e, values }] : [];
  });
  return Object.keys(kept).length ? [...rest, { ...next, values: kept }] : rest;
}

/**
 * Whether a row shows `edit`, so it can retire: never while it is in flight. A confirmed edit is shown by a newer
 * write, by a row at its version (its stored value, a normalized one included), or by every field it set. An edit at
 * version 0 (the register alone took it) or `byValue` (its save moved no version) is shown only by its values.
 */
export function shows(row: ShownRow, edit: PendingEdit): boolean {
  if (edit.inFlight) return false;
  if (row.version > edit.version || (edit.version > 0 && !edit.byValue && row.version >= edit.version)) return true;
  return Object.entries(edit.values).every(([field, value]) => same(row.values[field], value));
}

/** The edits a row has not shown yet (`shown` reads a record as the page shows it before its edits, undefined when it is not loaded). */
export function stillPending(edits: readonly PendingEdit[], shown: (id: string) => ShownRow | undefined): PendingEdit[] {
  return edits.filter((e) => {
    const row = shown(e.id);
    return !row || !shows(row, e);
  });
}

/** When the page next reads a record again, or an edit in flight reaches its bound; null when none is pending. */
export const nextExpiry = (edits: readonly PendingEdit[]): number | null => (edits.length ? Math.min(...edits.map((e) => e.due)) : null);

/**
 * Edits after the page read the records whose re-read was due at `now` (`read` answers a record as read, undefined when
 * the read failed or did not reach it). A due edit retires when the read shows it (`shows`), or at PENDING_MAX_MS, in
 * flight or not. Any other due edit keeps its value and is read again on a doubling backoff, never past PENDING_MAX_MS:
 * a read that trails the save, or fails, never reverts the row.
 */
export function afterRead(edits: readonly PendingEdit[], read: (id: string) => ShownRow | undefined, now: number): PendingEdit[] {
  return edits.flatMap((e) => {
    if (e.due > now) return [e];
    const row = read(e.id);
    if (row && shows(row, e)) return [];
    const cap = e.at + PENDING_MAX_MS;
    if (now >= cap) return [];
    const wait = Math.min(Math.max(2 * (e.due - e.at), PENDING_EDIT_MS), PENDING_BACKOFF_MAX_MS);
    return [{ ...e, due: Math.min(now + wait, cap) }];
  });
}

/**
 * `row` with its still-pending edits laid over, oldest first, at the newest version they saved, so the next edit
 * starts from it. `titleField` names the field that titles the record (a company's name, a person's full name), so
 * the title follows an edit of it. The same row when none applies.
 */
export function withPending<R extends ShownRow & { title?: string }>(row: R, id: string, edits: readonly PendingEdit[], titleField?: string): R {
  const mine = edits.filter((e) => e.id === id && !shows(row, e));
  if (!mine.length) return row;
  const values = Object.assign({}, row.values, ...mine.map((e) => e.values)) as R["values"];
  const titled = titleField !== undefined && mine.some((e) => Object.hasOwn(e.values, titleField));
  return { ...row, version: Math.max(row.version, ...mine.map((e) => e.version)), values, ...(titled ? { title: String(values[titleField!] ?? "") } : {}) };
}

/** A records.list row (its fields flat on it, its stream version in `ledgerVersion`) as these rules read a row. */
export const flatRow = (row: { ledgerVersion?: number }): ShownRow => ({ version: row.ledgerVersion ?? 0, values: row as Readonly<Record<string, unknown>> });

/** `withPending` for a records.list row: the same row when no edit applies. */
export function withPendingFlat<R extends { id: string; ledgerVersion?: number }>(row: R, edits: readonly PendingEdit[]): R {
  const shown = withPending(flatRow(row), row.id, edits);
  return shown.values === row ? row : { ...(shown.values as R), ledgerVersion: shown.version };
}

/**
 * An edit as a records-saved event carries it to the lists on the page (record-context.tsx announceRecordsSaved). A
 * page hands it over `inFlight` when the save starts, at the version it started from, then confirms it with the version
 * the save answered, or hands it back `withdrawn` when the save failed.
 */
export type SavedEdit = { object: string; id: string; values: Readonly<Record<string, unknown>>; version: number; inFlight?: true; withdrawn?: true };

/** The version the in-flight hand-off of `e`'s fields started from, when the list still holds one. */
function startedFrom(edits: readonly PendingEdit[], e: SavedEdit): { from?: number } {
  const started = edits.filter((p) => p.id === e.id && p.inFlight && Object.keys(e.values).some((field) => Object.hasOwn(p.values, field)));
  return started.length ? { from: Math.max(...started.map((p) => p.version)) } : {};
}

/**
 * Edits as a list takes a records-saved event's edits for `object`: each added at `at`, a withdrawn one removed. A save
 * confirmed at the version its hand-off started from moved no version, so it is kept by value (addPending `from`).
 */
export function takeSaved(edits: readonly PendingEdit[], saved: readonly SavedEdit[], object: string, at: number): PendingEdit[] {
  return saved.filter((e) => e.object === object).reduce<PendingEdit[]>((all, e) => (e.withdrawn
    ? all.flatMap((p) => {
      if (p.id !== e.id || !p.inFlight || p.version !== e.version) return [p];
      const values = Object.fromEntries(Object.entries(p.values).filter(([field, value]) => !(Object.hasOwn(e.values, field) && same(e.values[field], value))));
      return Object.keys(values).length ? [{ ...p, values }] : [];
    })
    : addPending(all, { id: e.id, values: e.values, version: e.version, at, ...(e.inFlight ? { inFlight: true as const } : startedFrom(all, e)) })), [...edits]);
}

/**
 * A records-saved event as a listener filters it. A hand-off in flight or withdrawn (`provisional`) reaches only a
 * listener that takes provisional edits of an object it names (`provisionalFor`): it saved nothing yet, so a list that
 * reloads on every save must not read before the write. Every other event reaches a listener of `object`, or of any
 * object, as before.
 */
export type SavedSignal = { objects?: readonly string[]; edits?: readonly SavedEdit[]; provisional?: boolean };

export function savedEventReaches(detail: SavedSignal, listener: { object?: string; provisionalFor?: string }): boolean {
  if (detail.provisional) return listener.provisionalFor !== undefined && (detail.edits ?? []).some((e) => e.object === listener.provisionalFor);
  return !(listener.object && detail.objects?.length && !detail.objects.includes(listener.object));
}

/**
 * Whether a list must read its rows again once a person's edit of them is confirmed, because the edit's values alone
 * cannot show what the server now lists: a company link (its name comes from the read), an owner (who may no longer
 * see the row), or, while the list is narrowed by a search, a field the search matches (the row may leave the list).
 */
export function needsReread(edits: readonly Pick<SavedEdit, "values">[], opts: { searching: boolean; searched?: readonly string[] }): boolean {
  const searched = opts.searched ?? ["fullName", "title", "email", "additionalEmails"];
  return edits.some((e) => Object.keys(e.values).some((field) => field === "accountId" || field === "ownerId" || (opts.searching && searched.includes(field))));
}
