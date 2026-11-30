"use client";

import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import Link from "next/link";
import type { ComponentProps } from "react";
import { Eye } from "lucide-react";
import { cn } from "@/lib/utils";
import { recordHref, type RecordTarget } from "./record-target";
import type { Save } from "./use-object-list";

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

/** Saves, as RECORDS_SAVED carries them: an array of saves, and when known which objects they changed. */
type SavedDetail = Save[] & { objects?: readonly string[] };

/** Tell every open list and block that records were saved; `objects` names what changed, when the caller knows. */
export function announceRecordsSaved(saves: readonly Save[], objects?: readonly string[]) {
  window.dispatchEvent(new CustomEvent(RECORDS_SAVED, { detail: Object.assign([...saves], objects ? { objects } : {}) }));
}

/**
 * Run `onSaved` after records are saved anywhere on the page. With `object`, a save that names only other objects is
 * skipped; one that names none (an older caller) still counts, so nothing misses a change it shows.
 */
export function useRecordsSaved(onSaved: (saves: Save[]) => void, { object }: { object?: string } = {}) {
  const latest = useRef(onSaved);
  useLayoutEffect(() => { latest.current = onSaved; }, [onSaved]);
  useEffect(() => {
    const listener = (event: Event) => {
      if (!(event instanceof CustomEvent)) return;
      const detail = event.detail as SavedDetail;
      if (object && detail?.objects?.length && !detail.objects.includes(object)) return;
      latest.current(detail);
    };
    window.addEventListener(RECORDS_SAVED, listener);
    return () => window.removeEventListener(RECORDS_SAVED, listener);
  }, [object]);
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
