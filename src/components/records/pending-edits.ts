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
 * proves nothing, so only its values, or a newer write, show it. `key` names one save (record-edits.ts): several of a
 * record can be in flight, each is laid over the ones before it, and an answer settles only its own.
 */
export type PendingEdit = Timed & { id: string; values: Readonly<Record<string, unknown>>; version: number; byValue?: true; tag?: string; key?: string };

/**
 * Anything a page holds before its reads show it (an edit, a link change, a merge): added at `at`, read again at `due`,
 * and `inFlight` from the moment its action starts until the action answers. Only the answer, or PENDING_MAX_MS after
 * `at`, retires one in flight.
 */
export type Timed = { at: number; due: number; inFlight?: true };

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
 * below it moved no version, so it is kept `byValue`. An edit in flight leaves every other one as it is, and only
 * its own answer (`key`) takes it off: the value an earlier save confirms never covers one typed after it.
 */
export function addPending(edits: readonly PendingEdit[], edit: Omit<PendingEdit, "due" | "byValue"> & { due?: number; from?: number }): PendingEdit[] {
  const { from, ...given } = edit;
  const byValue = !given.inFlight && from !== undefined && given.version > 0 && given.version <= from;
  const next: PendingEdit = { ...given, due: given.due ?? given.at + (given.inFlight ? PENDING_MAX_MS : PENDING_EDIT_MS), ...(byValue ? { byValue: true as const } : {}) };
  if (next.inFlight) return [...edits, next];
  const others = edits.filter((e) => !(e.id === next.id && e.inFlight && e.key === next.key));
  const newer = others.filter((e) => e.id === next.id && !e.inFlight && e.version > next.version);
  const kept = Object.fromEntries(Object.entries(next.values).filter(([field]) => !newer.some((e) => Object.hasOwn(e.values, field))));
  const rest = others.flatMap((e) => {
    if (e.id !== next.id || e.inFlight || e.version > next.version) return [e];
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
export const nextExpiry = (edits: readonly Timed[]): number | null => (edits.length ? Math.min(...edits.map((e) => e.due)) : null);

/**
 * Edits after the page read the records whose re-read was due at `now` (`read` answers a record as read, undefined when
 * the read failed or did not reach it). A due edit retires when the read shows it (`shows`), or at PENDING_MAX_MS, in
 * flight or not. Any other due edit keeps its value and is read again on a doubling backoff, never past PENDING_MAX_MS:
 * a read that trails the save, or fails, never reverts the row.
 */
export function afterRead(edits: readonly PendingEdit[], read: (id: string) => ShownRow | undefined, now: number): PendingEdit[] {
  return afterReadOf(edits, (e) => { const row = read(e.id); return Boolean(row && shows(row, e)); }, now);
}

/**
 * The rule of `afterRead` for anything timed: `shown` answers whether the read shows an item (false when the read failed
 * or did not reach it). An item in flight is never shown by a read. `floor` is the shortest wait between two reads.
 */
export function afterReadOf<T extends Timed>(items: readonly T[], shown: (item: T) => boolean, now: number, floor = PENDING_EDIT_MS): T[] {
  return items.flatMap((e) => {
    if (e.due > now) return [e];
    if (!e.inFlight && shown(e)) return [];
    const cap = e.at + PENDING_MAX_MS;
    if (now >= cap) return [];
    const wait = Math.min(Math.max(2 * (e.due - e.at), floor), PENDING_BACKOFF_MAX_MS);
    return [{ ...e, due: Math.min(now + wait, cap) }];
  });
}

/**
 * `row` with its still-pending edits laid over, oldest first and those in flight last, at the newest version they
 * saved, so the next edit starts from it. `titleField` names the field that titles the record (a company's name, a person's full name), so
 * the title follows an edit of it. The same row when none applies.
 */
export function withPending<R extends ShownRow & { title?: string }>(row: R, id: string, edits: readonly PendingEdit[], titleField?: string): R {
  const left = edits.filter((e) => e.id === id && !shows(row, e));
  if (!left.length) return row;
  const mine = [...left.filter((e) => !e.inFlight), ...left.filter((e) => e.inFlight)];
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
export type SavedEdit = { object: string; id: string; values: Readonly<Record<string, unknown>>; version: number; inFlight?: true; withdrawn?: true; stream?: string; tag?: string; key?: string };

/** Records an undo brought back (a merge's losers), for a list that held them off when the merge answered. */
export type Restored = { object: string; ids: readonly string[] };
/** What a merge or its undo moved, for the list under a quick view: records it took off (`removed`) or brought back. */
export type Moved = { removed?: Restored; restored?: Restored };

/** The version the in-flight hand-off of `e` started from, when the list still holds it. */
function startedFrom(edits: readonly PendingEdit[], e: SavedEdit): { from?: number } {
  const started = edits.find((p) => p.id === e.id && p.inFlight && p.key === e.key);
  return started ? { from: started.version } : {};
}

/**
 * Edits as a list takes a records-saved event's edits for `object`: each added at `at`, a withdrawn one removed. A save
 * confirmed at the version its hand-off started from moved no version, so it is kept by value (addPending `from`).
 */
export function takeSaved(edits: readonly PendingEdit[], saved: readonly SavedEdit[], object: string, at: number): PendingEdit[] {
  return saved.filter((e) => e.object === object).reduce<PendingEdit[]>((all, e) => (e.withdrawn
    ? all.filter((p) => !(p.id === e.id && p.inFlight && p.key === e.key))
    : addPending(all, { id: e.id, values: e.values, version: e.version, at, ...(e.key !== undefined ? { key: e.key } : {}), ...(e.inFlight ? { inFlight: true as const } : startedFrom(all, e)) })), [...edits]);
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

/**
 * Streams a page learned from saves of `object` for records it listed with none: a row nobody worked gains its stream on
 * its first edit, and the page follows that stream's live row from the save's answer on, as long as it lists the row
 * without one (the register links it once the projector has written the save back).
 */
export function adoptStreams(adopted: ReadonlyMap<string, string>, saved: readonly SavedEdit[], object: string): ReadonlyMap<string, string> {
  const learned = saved.filter((e) => e.object === object && e.stream && !e.inFlight && !e.withdrawn && adopted.get(e.id) !== e.stream);
  if (!learned.length) return adopted;
  const next = new Map(adopted);
  for (const e of learned) next.set(e.id, e.stream!);
  return next;
}

/** The stream a listed row is written on: its own, else one a save adopted for it. */
export const streamOfRow = (row: { id: string; stream?: string | null }, adopted: ReadonlyMap<string, string>): string | undefined =>
  row.stream ?? adopted.get(row.id);

/**
 * A list's promise to read a record again until the register has the save at `version`: a confirmed edit of a field the
 * list filters or searches by, whose value the edit alone cannot place (the row may leave the list, or move). The live
 * row shows the value at once, so it cannot tell when the register passed the save; the list's own read can.
 */
// `counted`: the save changes a count over every record the search matches, listed on the loaded rows or not, so a read
// that does not list the row says nothing about it.
export type Reread = Timed & { id: string; version: number; counted?: true };
/** The first read of a Reread: a projector usually writes a save back well within it. */
export const REREAD_FIRST_MS = 1000;

/**
 * A Reread for each confirmed `edits` save, first due REREAD_FIRST_MS after `at`; a save at version 0 (the register took it)
 * needs none. `counted` says which saves change a count; a later save of the same record keeps it.
 */
export function addRereads<E extends Pick<SavedEdit, "id" | "version">>(rereads: readonly Reread[], edits: readonly E[], at: number, counted?: (edit: E) => boolean): Reread[] {
  const next = edits.filter((e) => e.version > 0).map((e): Reread => ({
    id: e.id, version: e.version, at, due: at + REREAD_FIRST_MS,
    ...(counted?.(e) || rereads.some((r) => r.id === e.id && r.counted) ? { counted: true as const } : {}),
  }));
  return [...rereads.filter((r) => !next.some((n) => n.id === r.id && n.version >= r.version)), ...next];
}

/** Whether a list read shows a save: its row is at the saved version, or is no longer listed (which settles no `counted` save). */
const rereadShown = (r: Reread, row: { version: number } | undefined) => (row ? row.version >= r.version : !r.counted);

/** Rereads a read already shows, due or not. The same array when it shows none. */
export function settleRereads(rereads: Reread[], read: (id: string) => { version: number } | undefined): Reread[] {
  const left = rereads.filter((r) => !rereadShown(r, read(r.id)));
  return left.length === rereads.length ? rereads : left;
}

/**
 * Rereads after the list read its rows at `now`: one retires once the row as the register lists it reaches its version,
 * or the read no longer lists the row (it left the search; a `counted` one then waits out PENDING_MAX_MS). Any other is read again on a backoff from REREAD_FIRST_MS.
 * `read` is null when the read failed: nothing retires.
 */
export function afterReread(rereads: readonly Reread[], read: ((id: string) => { version: number } | undefined) | null, now: number): Reread[] {
  return afterReadOf(rereads, (r) => Boolean(read && rereadShown(r, read(r.id))), now, REREAD_FIRST_MS);
}

/**
 * A change to a record's related lists (a company's people, a person's companies, a parent, child companies, a list a
 * merge removes records from), shown before the reads have it. `list` names the list. `add` is an item it gains, as the
 * page draws it until a read brings the item's own; `remove` an id it loses; `primary` the id that is primary in it
 * afterwards (the others are not); `replace` makes the list hold only `add` (a parent: one or none). `key` names the
 * change; it is in flight until its action answers, and a confirmed one retires once a read shows it, by its values: an
 * edge change moves no version a list carries.
 */
export type RelatedItem = { id: string; primary?: boolean };
export type RelatedChange<I extends RelatedItem = RelatedItem> = Timed & {
  key: string; list: string; add?: I; remove?: string; primary?: string; replace?: true;
  /**
   * For an `add` put back where it stood: the item it followed, null for the first. It goes in only behind that item,
   * when the list as read has it; otherwise the list waits for a read to bring it. Absent: it goes last.
   */
  after?: string | null;
};

/** Changes with `change` started in flight at `at`: shown at once, whatever the reads say, until its action answers. */
export function startChange<I extends RelatedItem>(changes: readonly RelatedChange<I>[], change: Omit<RelatedChange<I>, "at" | "due" | "inFlight">, at: number): RelatedChange<I>[] {
  return [...changes.filter((c) => c.key !== change.key), { ...change, at, due: at + PENDING_MAX_MS, inFlight: true }];
}

/**
 * The change `key` confirmed: its action answered. It stays until a read shows it, first read again PENDING_EDIT_MS
 * after `at`. It supersedes what older confirmed changes of its list said that it contradicts, since the server now
 * holds it over them: a read that shows it would otherwise never show them, and they would lay the old state back
 * over the new one. A `replace` drops them all; a `primary` drops theirs; a `remove` drops an `add` of the same id and
 * a `primary` naming it; an `add` drops a `remove` of the same id. A change left saying nothing goes.
 */
export function confirmChange<I extends RelatedItem>(changes: readonly RelatedChange<I>[], key: string, at: number): RelatedChange<I>[] {
  const now = changes.find((c) => c.key === key && c.inFlight);
  if (!now) return [...changes];
  const { inFlight: _done, ...rest } = now;
  const confirmed: RelatedChange<I> = { ...rest, due: at + PENDING_EDIT_MS };
  return changes.flatMap((c) => {
    if (c === now) return [confirmed];
    if (c.inFlight || c.list !== now.list || c.at > now.at) return [c];
    if (now.replace) return [];
    const kept: RelatedChange<I> = { ...c };
    if (now.primary !== undefined) delete kept.primary;
    if (now.remove !== undefined) {
      if (kept.add?.id === now.remove) delete kept.add;
      if (kept.primary === now.remove) delete kept.primary;
    }
    if (now.add && kept.remove === now.add.id) delete kept.remove;
    return kept.replace || kept.add || kept.remove !== undefined || kept.primary !== undefined ? [kept] : [];
  });
}

/** The change `key` withdrawn: its action failed or was refused, so the lists show what their reads say. */
export const withdrawChange = <I extends RelatedItem>(changes: readonly RelatedChange<I>[], key: string): RelatedChange<I>[] => changes.filter((c) => c.key !== key);

/** Whether `items`, a list as read, shows `change`: never while it is in flight. */
export function changeShows(items: readonly RelatedItem[] | undefined, change: RelatedChange): boolean {
  if (change.inFlight || !items) return false;
  const has = (id: string) => items.some((i) => i.id === id);
  if (change.replace) return items.length === (change.add ? 1 : 0) && (!change.add || has(change.add.id));
  if (change.remove !== undefined && has(change.remove)) return false;
  if (change.add && !has(change.add.id)) return false;
  return change.primary === undefined || items.some((i) => i.id === change.primary && i.primary === true);
}

/** The changes a read of the lists has not shown yet; `lists(name)` is a list as read, undefined when the read has none. */
export function changesStillPending<C extends RelatedChange>(changes: readonly C[], lists: (name: string) => readonly RelatedItem[] | undefined): C[] {
  return changes.filter((c) => !changeShows(lists(c.list), c));
}

/** `afterReadOf` for related changes: `lists` is null when the read failed. */
export const afterRelatedRead = <C extends RelatedChange>(changes: readonly C[], lists: ((name: string) => readonly RelatedItem[] | undefined) | null, now: number): C[] =>
  afterReadOf(changes, (c) => lists !== null && changeShows(lists(c.list), c), now);

/**
 * The list `name` with its pending changes laid over, oldest first. A removed item leaves; an added one joins at the end
 * (a list keeps its newest last) unless it is there; a primary moves to the front, the others losing the mark. A change
 * a read already shows changes nothing, so laying it over never moves what the read placed.
 */
export function withChanges<I extends RelatedItem>(items: readonly I[], name: string, changes: readonly RelatedChange<NoInfer<I>>[]): I[] {
  let out = [...items];
  for (const c of [...changes].filter((x) => x.list === name).sort((a, b) => a.at - b.at)) {
    if (changeShows(out, c)) continue;
    if (c.replace) { out = c.add ? [c.add] : []; continue; }
    if (c.remove !== undefined) out = out.filter((i) => i.id !== c.remove);
    if (c.add && !out.some((i) => i.id === c.add!.id)) {
      const at = c.after === undefined ? out.length : c.after === null ? 0 : out.findIndex((i) => i.id === c.after) + 1;
      if (at > 0 || c.after === null || c.after === undefined) out = [...out.slice(0, at), c.add, ...out.slice(at)];
    }
    if (c.primary !== undefined && out.some((i) => i.id === c.primary)) {
      out = out.map((i) => ({ ...i, primary: i.id === c.primary }));
      out = [...out.filter((i) => i.id === c.primary), ...out.filter((i) => i.id !== c.primary)];
    }
  }
  return out;
}

/** Whether any change is in flight: its action has not answered, so the list's actions wait. */
export const anyInFlight = (items: readonly Timed[]): boolean => items.some((i) => i.inFlight);

/**
 * `ids` removed from the list `name`, confirmed at `at`: what a merge's answer tells a list (its losers leave it), held
 * until a read no longer lists them. The caller asked after the action answered, so nothing here is in flight.
 */
export function removedNow<I extends RelatedItem>(changes: readonly RelatedChange<I>[], name: string, ids: readonly string[], at: number): RelatedChange<I>[] {
  return ids.reduce<RelatedChange<I>[]>((all, id) => {
    const key = `${name}:remove:${id}`;
    return confirmChange(startChange(all, { key, list: name, remove: id }, at), key, at);
  }, [...changes]);
}

/**
 * The records `ids` back on the list `name`, confirmed at `at`: what an undo of a merge tells a list that held its
 * losers off. Their removals go; `items` are put back where they stood (`after` names the item each followed, null for
 * the first) and held until a read lists them again (the register can still hide them). One whose neighbour the list no
 * longer has is not put in: the read brings it.
 */
export function restoredNow<I extends RelatedItem>(changes: readonly RelatedChange<I>[], name: string, ids: readonly string[], items: readonly { item: I; after: string | null }[], at: number): RelatedChange<I>[] {
  const undone = new Set(ids);
  const kept = changes.filter((c) => c.list !== name || c.remove === undefined || !undone.has(c.remove));
  return items.reduce<RelatedChange<I>[]>((all, r) => {
    const key = `${name}:restore:${r.item.id}`;
    return confirmChange(startChange(all, { key, list: name, add: r.item, after: r.after }, at), key, at);
  }, kept);
}

/** How many of `items` (a list as read) the pending changes to `name` remove: what a total read with them overcounts. */
export const removedFrom = <I extends RelatedItem>(items: readonly I[], name: string, changes: readonly RelatedChange<NoInfer<I>>[]): number =>
  items.length - withChanges(items, name, changes.filter((c) => c.list === name && c.remove !== undefined && !c.add)).length;

/** How many items the pending changes to `name` put back that `items` (a list as read) lacks: what its total undercounts. */
export const addedTo = <I extends RelatedItem>(items: readonly I[], name: string, changes: readonly RelatedChange<NoInfer<I>>[]): number =>
  withChanges(items, name, changes.filter((c) => c.list === name && c.add && c.remove === undefined && !c.replace)).length - items.length;

/**
 * Edits without those tagged `tag`, which a page laid over for an action now undone (a merge's values, once the merge is
 * undone): the record's reads stand again. A tag survives a later edit taking some of an edit's fields (addPending). An
 * edit in flight stays whatever it is: only its own answer retires it.
 */
export const releaseTagged = (edits: readonly PendingEdit[], tag: string): PendingEdit[] => edits.filter((e) => e.inFlight || e.tag !== tag);
