"use client";

import { useState } from "react";
import { STANDARD_OBJECTS } from "../../../convex/lib/objects/registry";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";
import { cn } from "@/lib/utils";
import { localInput, WhoFields, type useWhoAbout } from "./meeting-plan";

type Draft = { notes: string; outcome: string; when: string; contactId: string | null; dealId: string | null };
const empty = (): Draft => ({ notes: "", outcome: "", when: localInput(Date.now()), contactId: null, dealId: null });

/** A call half written up, kept in this tab until it is saved or discarded: a phone can drop the page while its person is on the call. */
function readDraft(key: string): Draft | null {
  try {
    const held: unknown = JSON.parse(window.sessionStorage.getItem(key) ?? "null");
    return held && typeof held === "object" ? { ...empty(), ...held } : null;
  } catch {
    return null;
  }
}
function keepDraft(key: string, draft: Draft | null) {
  try {
    if (draft) window.sessionStorage.setItem(key, JSON.stringify(draft));
    else window.sessionStorage.removeItem(key);
  } catch { /* Kept for this visit. */ }
}

const keyOf = ({ me, mine }: ReturnType<typeof useViewerSnapshot>, draftKey: string) => `canon:call:${me._id}:${mine.scope}:${draftKey}`;

/** Whether a call written up under a key that starts with one of these is waiting: a list that shows only its first rows opens for it. */
export function useKeptCall(...starts: string[]): boolean {
  const viewer = useViewerSnapshot();
  const [kept] = useState(() => {
    try {
      return Object.keys(window.sessionStorage).some((k) => starts.some((s) => k.startsWith(keyOf(viewer, s))));
    } catch {
      return false;
    }
  });
  return kept;
}

/** A call written up, by LogActivity or after the dialer's: how it went and what was said. `kept`: a draft was waiting when the page opened. */
export function useCallLog(draftKey: string, outcome = "") {
  const viewer = useViewerSnapshot();
  const { mine } = viewer;
  const key = keyOf(viewer, draftKey);
  const [kept] = useState(() => readDraft(key));
  const [draft, setDraft] = useState<Draft>(() => kept ?? { ...empty(), outcome });
  // A field the viewer's role can't set is left out of what is saved.
  const may = (field: string) => mine.objects.call?.fields[field] === undefined;
  const wrote = (d: Draft) => Boolean(d.notes.trim() || d.outcome);
  return {
    draft, may, kept: kept !== null, typed: wrote(draft),
    set(next: Partial<Draft>) {
      const now = { ...draft, ...next };
      setDraft(now);
      keepDraft(key, wrote(now) ? now : null);
    },
    reset() { setDraft(empty()); keepDraft(key, null); },
    /** `who`: whoever it was with, or their company, for the name lists show it by. */
    values: (who?: string): Record<string, string | number | null> => ({
      ...(may("subject") && who ? { subject: `Call with ${who}` } : {}),
      ...(may("outcome") ? { outcome: draft.outcome || null } : {}), ...(may("callAt") ? { callAt: new Date(draft.when).getTime() } : {}),
      ...(may("notes") && draft.notes.trim() ? { notes: draft.notes.trim() } : {}),
    }),
  };
}

const OUTCOMES = STANDARD_OBJECTS.call.fields.flatMap((f) => (f.apiName === "outcome" && "options" in f ? f.options : []));

/** How it went and what was said. */
export function CallWords({ call: { draft, set, may }, fieldClass, focus }: { call: ReturnType<typeof useCallLog>; fieldClass: string; focus: boolean }) {
  return <>
      {may("outcome") && <fieldset className="flex min-w-0 flex-wrap gap-1">
        <legend className="mb-1 text-xs text-muted-foreground">How did it go?</legend>
        {OUTCOMES.map((o) => (
          <label key={o.value} className="relative cursor-pointer border border-border px-2 py-1.5 text-xs hover:bg-muted has-[:checked]:border-foreground has-[:checked]:bg-muted has-[:checked]:font-medium has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring">
            <input type="radio" required name="outcome" value={o.value} checked={draft.outcome === o.value} onChange={() => set({ outcome: o.value })} className="absolute inset-0 cursor-pointer opacity-0" />
            {o.label}
          </label>
        ))}
      </fieldset>}
      {may("notes") && <textarea aria-label="What was said" placeholder="What did they say?" rows={4} autoFocus={focus} value={draft.notes} onChange={(e) => set({ notes: e.target.value })} className={cn(fieldClass, "py-1")} />}
  </>;
}

export function CallFields({ call, who, fieldClass, focus }: { call: ReturnType<typeof useCallLog>; who: ReturnType<typeof useWhoAbout>; fieldClass: string; focus: boolean }) {
  const { draft, set, may } = call;
  return (
    <div className="grid gap-2 text-sm">
      <CallWords call={call} fieldClass={fieldClass} focus={focus} />
      <div className="flex flex-wrap items-start gap-2">
        <WhoFields who={who} set={set} />
        {may("callAt") && <label className="grid min-w-0 gap-1 text-xs text-muted-foreground">When
          <input type="datetime-local" aria-label="Call time" required value={draft.when} onChange={(e) => set({ when: e.target.value })} className={cn(fieldClass, "w-auto text-foreground")} />
        </label>}
      </div>
    </div>
  );
}
