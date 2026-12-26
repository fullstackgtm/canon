"use client";

import { useViewerSession } from "@/components/shell/viewer-session";
import type { ViewerSession } from "@/lib/viewer-session";
import { invalidateActionCache } from "@/lib/action-cache";

import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import Link from "next/link";
import type { ComponentProps } from "react";
import { Eye } from "lucide-react";
import { cn } from "@/lib/utils";
import { rememberOpened } from "./opened-record";
import { recordPart } from "./record-part";
import { recordHref, type RecordTarget } from "./record-target";
import type { Save } from "./use-object-list";
import { savedEventReaches, type Moved, type Restored, type SavedEdit } from "./pending-edits";

export const RECORDS_SAVED = "canon:records-saved";
export const RecordInspectionContext = createContext<{ target: RecordTarget | null; open: (target: RecordTarget) => void } | null>(null);
export const RecordDraftContext = createContext<Map<string, unknown> | null>(null);

export function useRecordInspection() { return useContext(RecordInspectionContext); }

/** `recordName`: the record's name as this link shows it, which heads its page until the page has read the record. A click that opens another tab leaves it unused. */
export function RecordLink({ object, id, recordName, ...props }: { object: string; id: string; recordName?: string } & Omit<ComponentProps<typeof Link>, "href" | "onNavigate">) {
  const session = useViewerSession();
  return <Link {...props} href={recordHref(object, id)} {...(recordName ? { onNavigate: () => rememberOpened(session, object, id, recordName) } : {})} />;
}

/** `name`: the button's tooltip and accessible name, for a list that says what it previews ("Preview account"). */
export function RecordQuickView({ object, id, label, name: named, className }: RecordTarget & { label: string; name?: string; className?: string }) {
  const session = useViewerSession();
  const inspection = useRecordInspection();
  if (!inspection) return null;
  const name = named ?? `Quick view ${label}`;
  return (
    <button type="button" aria-label={name} title={name} aria-haspopup="dialog" onPointerEnter={recordPart.warm} onFocus={recordPart.warm}
      onClick={(event) => { event.stopPropagation(); rememberOpened(session, object, id, label); inspection.open({ object, id }); }}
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

// Keep the session private while preserving the existing event payloads for their listeners.
const savedBy = new WeakMap<Event, ViewerSession>();

export function dispatchSaveEvent(session: ViewerSession, event: CustomEvent) {
  if (!session.isActive()) return;
  // Records changed: no list or report may draw a cached answer from before the save.
  invalidateActionCache(session);
  savedBy.set(event, session);
  window.dispatchEvent(event);
}

export function isCurrentSave(session: ViewerSession, event: Event) {
  return session.isActive() && savedBy.get(event) === session;
}

/** Tell every open list and block that records were saved; `objects` names what changed, `edits` what a person set, when the caller knows. */
export function announceRecordsSaved(session: ViewerSession, saves: readonly Save[], objects?: readonly string[], edits?: readonly SavedEdit[], provisional = false, moved: Moved = {}) {
  const { restored, removed } = moved;
  dispatchSaveEvent(session, new CustomEvent(RECORDS_SAVED, { detail: Object.assign([...saves], objects ? { objects } : {}, edits?.length ? { edits } : {}, provisional ? { provisional } : {},
    restored?.ids.length ? { restored } : {}, removed?.ids.length ? { removed } : {}) }));
}

const DEAL_STAGE_SAVED = "canon:deal-stage-saved";
/** The deal fields whose edit is announced: they can close or reopen a deal, or its CRM has them too. */
export const STAGE_FIELDS: readonly string[] = ["stage", "forecastCategory", "isClosed", "isWon", "amount", "closeDate"];
export type DealStageSave = { streamId: string; version: number };

/** Say that a person's edit may have moved a deal's stage, so a deal it closed is asked about once (deal-closed.tsx), and that its CRM doesn't get it is said once (../crm/deal-in-crm.tsx). `version`: the save's, or 0 after an edit of several deals, which asks nothing. */
export function announceDealStage(session: ViewerSession, streamId: string, version: number | undefined) {
  if (version !== undefined) dispatchSaveEvent(session, new CustomEvent<DealStageSave>(DEAL_STAGE_SAVED, { detail: { streamId, version } }));
}

export function useDealStageSaved(onSaved: (save: DealStageSave) => void) {
  const session = useViewerSession();
  const latest = useRef(onSaved);
  useLayoutEffect(() => { latest.current = onSaved; }, [onSaved]);
  useEffect(() => {
    const listener = (event: Event) => { if (event instanceof CustomEvent && isCurrentSave(session, event)) latest.current(event.detail as DealStageSave); };
    window.addEventListener(DEAL_STAGE_SAVED, listener);
    return () => window.removeEventListener(DEAL_STAGE_SAVED, listener);
  }, [session]);
}

/**
 * Run `onSaved` after records are saved anywhere on the page. With `object`, a save that names only other objects is
 * skipped; one that names none (an older caller) still counts, so nothing misses a change it shows.
 */
export function useRecordsSaved(onSaved: (saves: SavedDetail) => void, { object, provisionalFor }: { object?: string; provisionalFor?: string } = {}) {
  const session = useViewerSession();
  const latest = useRef(onSaved);
  useLayoutEffect(() => { latest.current = onSaved; }, [onSaved]);
  useEffect(() => {
    const listener = (event: Event) => {
      if (!(event instanceof CustomEvent) || !isCurrentSave(session, event)) return;
      const detail = event.detail as SavedDetail;
      if (!savedEventReaches(detail ?? {}, { ...(object ? { object } : {}), ...(provisionalFor ? { provisionalFor } : {}) })) return;
      latest.current(detail);
    };
    window.addEventListener(RECORDS_SAVED, listener);
    return () => window.removeEventListener(RECORDS_SAVED, listener);
  }, [session, object, provisionalFor]);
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
