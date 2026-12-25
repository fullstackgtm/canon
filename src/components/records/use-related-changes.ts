/**
 * A record's related lists (associations.related) with the changes a person made to them laid over, so a link, an
 * unlink, a new primary or a parent shows from the click on, whatever the reads say, until a read shows it
 * (pending-edits.ts, RelatedChange). The actions return when their transaction commits, not when the record service has
 * written the change back, so the read that follows an action can trail it: the change holds, and the lists are read
 * again on the pending rules' backoff. A failed or refused action withdraws its change, and the person sees why.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  addedTo, afterRelatedRead, anyInFlight, changesStillPending, confirmChange, nextExpiry, removedFrom, removedNow, restoredNow, startChange, withChanges, withdrawChange,
  type RelatedChange, type RelatedItem,
} from "./pending-edits.ts";
import { useDueReads, useMounted } from "./use-due-reads.ts";
import type { ViewerClient, ViewerOutcome } from "@/lib/viewer-session";
import { useViewerSession } from "../shell/viewer-session.ts";

/** A change as a page starts it: which list, and what it adds, removes or makes primary (RelatedChange, without its timing). */
export type ChangeOf<I extends RelatedItem> = Omit<RelatedChange<I>, "at" | "due" | "inFlight" | "key">;

export type RelatedLists<V, I extends RelatedItem> = {
  /** The list `name` as read, undefined when the value has none. */
  lists: (value: V) => (name: string) => readonly RelatedItem[] | undefined;
  /** The value with `changes` laid over (withChanges per list). */
  overlay: (value: V, changes: readonly RelatedChange<I>[]) => V;
};

/**
 * `key` names the record whose lists these are: a read sent for another key is dropped, and its changes are not shown.
 * `load` reads the lists. `onError` and `onDone` tell the person (a toast). `run(action, change, done)` starts `change`
 * in flight, runs `action`, confirms or withdraws the change by its answer, then reads the lists again.
 */
export function useRelatedChanges<V, I extends RelatedItem>(key: string, load: (client: ViewerClient) => Promise<V | null>, rules: RelatedLists<V, I>, notify: { onError: (cause: unknown) => void; onDone: (message: string) => void }, refresh = 0) {
  const session = useViewerSession();
  const [read, setRead] = useState<{ key: string; value: V | null } | null>(null);
  const [held, setHeld] = useState<{ key: string; changes: RelatedChange<I>[] }>({ key, changes: [] });
  const changes = useMemo(() => (held.key === key ? held.changes : []), [held, key]);
  const keyRef = useRef(key);
  keyRef.current = key;
  /** Changes for `forKey`, from what is held for it now; an answer for a record the page has left changes nothing. */
  const change = useCallback((forKey: string, next: (changes: RelatedChange<I>[]) => RelatedChange<I>[]) =>
    setHeld((h) => {
      if (h.key !== forKey) return forKey === keyRef.current ? { key: forKey, changes: next([]) } : h;
      const changed = next(h.changes);
      return changed === h.changes ? h : { key: forKey, changes: changed };
    }), []);
  // Actions out, per record: switching record while one is out leaves the next record's controls free.
  const [running, setRunning] = useState<Readonly<Record<string, number>>>({});
  const count = useCallback((forKey: string, by: number) => setRunning((r) => ({ ...r, [forKey]: (r[forKey] ?? 0) + by })), []);
  const mounted = useMounted();
  const rulesRef = useRef(rules);
  rulesRef.current = rules;

  useEffect(() => {
    let live = true;
    void session.run(load, (value) => { if (live) setRead({ key, value }); }, () => { if (live) setRead({ key, value: null }); });
    return () => { live = false; };
  }, [session, load, key, refresh]);

  const value = read?.key === key ? read.value : undefined;
  // A change retires once the lists as read show it: decided on the changes held when it applies, so a change started
  // in the same tick is never dropped.
  useEffect(() => {
    if (value === undefined || value === null || !changes.length) return;
    const lists = rulesRef.current.lists(value);
    change(key, (c) => { const left = changesStillPending(c, lists); return left.length === c.length ? c : left; });
  }, [value, changes, key, change]);
  // A change the reads have not shown is read again when due.
  useDueReads(nextExpiry(changes), key, load,
    (next, now) => {
      setRead({ key, value: next });
      change(key, (c) => afterRelatedRead(c, next === null ? null : rulesRef.current.lists(next), now));
    },
    (now) => change(key, (c) => afterRelatedRead(c, null, now)));

  const shown = useMemo(() => (value === undefined || value === null ? value : rules.overlay(value, changes)), [value, changes, rules]);

  const run = useCallback(async (action: (client: ViewerClient) => Promise<unknown>, started?: ChangeOf<I>, done?: string) => {
    if (!session.isActive()) return;
    const forKey = keyRef.current;
    const k = globalThis.crypto.randomUUID();
    if (started) change(forKey, (c) => startChange(c, { ...started, key: k }, performance.now()));
    count(forKey, 1);
    let reread: Promise<ViewerOutcome> | undefined;
    const complete = () => { if (done && mounted.current) notify.onDone(done); };
    try {
      await session.run(action, () => {
        if (started) change(forKey, (c) => confirmChange(c, k, performance.now()));
        reread = session.run(load, (next) => {
          if (mounted.current && keyRef.current === forKey) setRead({ key: forKey, value: next });
          complete();
        }, (cause) => {
          // The change committed. A failed read leaves it in place for the next scheduled read.
          if (mounted.current) notify.onError(cause);
          complete();
        });
      }, (cause) => {
        if (started) change(forKey, (c) => withdrawChange(c, k));
        if (mounted.current) notify.onError(cause);
      });
      await reread;
    } finally {
      if (session.isActive() && mounted.current) count(forKey, -1);
    }
  }, [session, change, count, load, mounted, notify]);

  return { related: shown, busy: (running[key] ?? 0) > 0 || anyInFlight(changes), changes, run };
}

/**
 * Records an action removed from a list (a merge's losers), held off it until a read no longer lists them: the read that
 * follows the action can still list them until the record service has it. `items` are the list as read, `key` the list
 * on screen, `read` reads it again (and sets `items`). `shown` is the list without them, `removed` how many of the
 * read's items it holds off (what the read's total overcounts). `restore` withdraws a removal (an undo).
 */
export function useHeldRemovals<I extends RelatedItem>(name: string, items: readonly I[] | null, key: string, read: () => Promise<unknown>, opts: { firstPage?: number } = {}) {
  // Everything held belongs to the list on screen (`key`: its filters, sort, bin): another list starts with none.
  const [state, setState] = useState<{ key: string; held: RelatedChange<I>[]; away: ReadonlyMap<string, { item: I; after: string | null }> }>({ key, held: [], away: new Map() });
  const mine = state.key === key ? state : { key, held: [] as RelatedChange<I>[], away: new Map<string, { item: I; after: string | null }>() };
  const held = mine.held;
  const away = mine.away;
  const setHeld = useCallback((next: RelatedChange<I>[] | ((h: RelatedChange<I>[]) => RelatedChange<I>[])) =>
    setState((s) => {
      const base = s.key === key ? s : { key, held: [], away: new Map() };
      return { ...base, held: typeof next === "function" ? next(base.held) : next };
    }), [key]);
  const setAway = useCallback((next: (a: ReadonlyMap<string, { item: I; after: string | null }>) => ReadonlyMap<string, { item: I; after: string | null }>) =>
    setState((s) => {
      const base = s.key === key ? s : { key, held: [], away: new Map() };
      return { ...base, away: next(base.away) };
    }), [key]);
  // A removal retires, for good, once a read of the list no longer has it: adjusted as the read lands, during the render
  // it lands in (React's pattern for state that follows a prop), so a record an undo brings back is never held off again.
  const [readItems, setReadItems] = useState(items);
  if (items !== readItems) {
    setReadItems(items);
    if (items && held.length) {
      const left = changesStillPending(held, () => items);
      if (left.length !== held.length) setHeld(left);
    }
  }
  // What a removal took off the list, and the item each followed, so an undo can put it back where it stood. Only rows
  // within the first page are kept: a reload brings the first page back, and a row past it the read alone can place.
  const firstPage = opts.firstPage ?? Infinity;
  const remove = useCallback((ids: readonly string[]) => {
    const list = items ?? [];
    setAway((a) => {
      const next = new Map(a);
      for (const id of ids) {
        const at = list.findIndex((i) => i.id === id);
        if (at >= 0 && at < firstPage) next.set(id, { item: list[at]!, after: at > 0 ? list[at - 1]!.id : null });
      }
      return next;
    });
    setHeld((h) => removedNow(h, name, ids, performance.now()));
  }, [items, name, firstPage, setAway, setHeld]);
  // An undo: the removal goes, and each record is held on the list until a read lists it again, whatever the last read
  // said: the register may have hidden it since, and a read before the projector restores it would drop it again.
  const restore = useCallback((ids: readonly string[]) => {
    const back = ids.flatMap((id) => (away.get(id) ? [away.get(id)!] : []));
    setHeld((h) => restoredNow(h, name, ids, back, performance.now()));
  }, [away, name, setHeld]);
  // The read sets `items`, which retires what it shows; a removal it still lists is read again on a backoff.
  useDueReads(nextExpiry(held), key, read, (_, now) => setHeld((h) => afterRelatedRead(h, null, now)), (now) => setHeld((h) => afterRelatedRead(h, null, now)));
  const shown = useMemo(() => (items ? withChanges(items, name, held) : null), [items, name, held]);
  return { shown, removed: items ? removedFrom(items, name, held) - addedTo(items, name, held) : 0, remove, restore };
}
