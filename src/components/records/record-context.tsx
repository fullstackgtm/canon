"use client";

import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import Link from "next/link";
import type { ComponentProps } from "react";
import { Eye } from "lucide-react";
import { cn } from "@/lib/utils";
import { recordHref, type RecordTarget } from "./record-target";
import type { Save } from "./use-object-list";
import { PENDING_MAX_MS, savedEventReaches, type Moved, type Restored, type SavedEdit } from "./pending-edits";

export const RECORDS_SAVED = "canon:records-saved";
export const RecordInspectionContext = createContext<{ target: RecordTarget | null; open: (target: RecordTarget) => void } | null>(null);
export const RecordDraftContext = createContext<Map<string, unknown> | null>(null);

export function useRecordInspection() { return useContext(RecordInspectionContext); }

export function RecordLink({ object, id, ...props }: { object: string; id: string } & Omit<ComponentProps<typeof Link>, "href">) {
  return <Link {...props} href={recordHref(object, id)} />;
}

/** `name`: the button's tooltip and accessible name, for a list that says what it previews ("Preview account"). */
export function RecordQuickView({ object, id, label, name: named, className }: RecordTarget & { label: string; name?: string; className?: string }) {
  const inspection = useRecordInspection();
  if (!inspection) return null;
  const name = named ?? `Quick view ${label}`;
  return (
    <button type="button" aria-label={name} title={name} aria-haspopup="dialog"
      onClick={(event) => { event.stopPropagation(); inspection.open({ object, id }); }}
      className={cn("inline-flex size-6 shrink-0 items-center justify-center text-muted-foreground hover:bg-muted hover:text-foreground outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50", className)}>
      <Eye className="size-3.5" aria-hidden="true" />
    </button>
  );
}

/**
 * Saves, as RECORDS_SAVED carries them: an array of saves, when known which objects they changed, and the edits a
 * person saved (pending-edits.ts SavedEdit), so a list shows them before its reads do. `provisional`: a hand-off of an
 * edit whose save has not answered yet, or was withdrawn, which reaches only listeners that take it.
 */
export type SavedDetail = Save[] & { objects?: readonly string[]; edits?: readonly SavedEdit[]; provisional?: boolean; restored?: Restored; removed?: Restored };

/** Tell every open list and block that records were saved; `objects` names what changed, `edits` what a person set, when the caller knows. */
export function announceRecordsSaved(saves: readonly Save[], objects?: readonly string[], edits?: readonly SavedEdit[], provisional = false, moved: Moved = {}) {
  const { restored, removed } = moved;
  window.dispatchEvent(new CustomEvent(RECORDS_SAVED, { detail: Object.assign([...saves], objects ? { objects } : {}, edits?.length ? { edits } : {}, provisional ? { provisional } : {},
    restored?.ids.length ? { restored } : {}, removed?.ids.length ? { removed } : {}) }));
}

/** Confirmed saves kept for a record page that opens after them, each for PENDING_MAX_MS (rememberSaved). */
const remembered: Array<{ edit: SavedEdit; at: number }> = [];
const forget = (now: number) => { while (remembered.length && now - remembered[0]!.at >= PENDING_MAX_MS) remembered.shift(); };

/**
 * Keep confirmed saves for a page that is not open yet and opens next: a merge's survivor, opened from the record it
 * merged. Its page shows them until its reads have them, as if they were made there. Nothing is sent to open lists.
 */
export function rememberSaved(edits: readonly SavedEdit[]) {
  const at = performance.now();
  forget(at);
  for (const edit of edits) if (!edit.inFlight && !edit.withdrawn) remembered.push({ edit, at });
}

/** The saves remembered for one record, newest last, taken: the page that opens takes them once. */
export function recentSaved(object: string, id: string): SavedEdit[] {
  forget(performance.now());
  const mine = remembered.filter((r) => r.edit.object === object && r.edit.id === id);
  for (const r of mine) remembered.splice(remembered.indexOf(r), 1);
  return mine.map((r) => r.edit);
}

/**
 * Run `onSaved` after records are saved anywhere on the page. With `object`, a save that names only other objects is
 * skipped; one that names none (an older caller) still counts, so nothing misses a change it shows.
 */
export function useRecordsSaved(onSaved: (saves: SavedDetail) => void, { object, provisionalFor }: { object?: string; provisionalFor?: string } = {}) {
  const latest = useRef(onSaved);
  useLayoutEffect(() => { latest.current = onSaved; }, [onSaved]);
  useEffect(() => {
    const listener = (event: Event) => {
      if (!(event instanceof CustomEvent)) return;
      const detail = event.detail as SavedDetail;
      if (!savedEventReaches(detail ?? {}, { ...(object ? { object } : {}), ...(provisionalFor ? { provisionalFor } : {}) })) return;
      latest.current(detail);
    };
    window.addEventListener(RECORDS_SAVED, listener);
    return () => window.removeEventListener(RECORDS_SAVED, listener);
  }, [object, provisionalFor]);
}

export function useRecordDraft<T>(key: string, initial: T): [T, Dispatch<SetStateAction<T>>] {
  const drafts = useContext(RecordDraftContext);
  const [value, setValue] = useState<T>(() => drafts?.has(key) ? drafts.get(key) as T : initial);
  const current = useRef(value);
  const set = useCallback<Dispatch<SetStateAction<T>>>((next) => {
    const resolved = typeof next === "function" ? (next as (previous: T) => T)(current.current) : next;
    current.current = resolved;
    drafts?.set(key, resolved);
    setValue(resolved);
  }, [drafts, key]);
  return [value, set];
}
