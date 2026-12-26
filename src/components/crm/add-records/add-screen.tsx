"use client";

/** What Add accounts and Add people hold once open, downloaded then (add-records-dialog.tsx). */
import { useEffect, useRef, useState } from "react";
import { TurnOnSearch } from "@/components/crm/turn-on-search";
import { canSearch, onPlan } from "@/lib/fill-prefill";
import type { PickedRecord } from "@/components/records/lookup-field";
import type { AddObject } from "../add-records-dialog";
import { AddBox, type AddContext, type Details, type Search } from "./box";
import { MarketView } from "./market";
import { MetPerson, type Met } from "./met";
import { focusScreen, Head, pad } from "./shell";

/** The box, or the search it opened. Mounted once the workspace has loaded, so a search starts from a saved ICP. */
export function AddScreen({ title, object, ctx, nouns, initial, text, onText, details, onDetails, met, onMet, picker, onAdded, onClear, onDone, onImport }: {
  picker?: { select: (picked: PickedRecord) => void };
  title: string; object: AddObject; ctx: AddContext; nouns: { account: string; contact: string }; initial?: Search;
  text: string; onText: (text: string) => void; details: Details; onDetails: (details: Details) => void;
  /** The person just added or found. No `onMet`: the dialog only picks one. */
  met: Met | null; onMet?: (met: Met | null) => void;
  onAdded?: () => void; onClear: () => void; onDone: () => void; onImport: (file: File, review?: boolean) => void;
}) {
  const [search, setSearch] = useState(initial);
  const searchable = canSearch(ctx);
  // A save that ends after the dialog was closed, or after its text was changed, leaves what is there now alone.
  const shown = useRef<string | null>(null);
  useEffect(() => {
    shown.current = text;
    return () => { shown.current = null; };
  }, [text]);
  // Each screen replaces the one that had focus, the loading one included.
  useEffect(focusScreen, [search, searchable, met?.id]);
  if (met && onMet) return (
    <>
      <Head title={met.name} />
      <div className="flex min-h-0 flex-1 scroll-pb-28 flex-col overflow-y-auto overscroll-contain">
        <MetPerson key={met.id} met={met} noun={nouns.contact} onTyped={(typed) => onMet({ ...met, typed })} onLeave={onDone} onDone={() => { onMet(null); onDone(); }} />
      </div>
    </>
  );
  return (
    <>
      <Head title={search?.name ?? title} onBack={search && (() => setSearch(undefined))} />
      <div className="flex min-h-0 flex-1 scroll-pb-28 flex-col overflow-y-auto overscroll-contain">
        {search && !searchable ? <div className={pad}><TurnOnSearch /></div>
          : search ? <MarketView plan={onPlan(ctx)} object={object} start={search.spec} icpKey={search.key} onStarted={onDone} />
          : <AddBox picker={!!picker} object={object} ctx={ctx} nouns={nouns} text={text} onText={onText} details={details} onDetails={onDetails} onSearch={setSearch} onImport={onImport} onAdded={onAdded}
              onMet={onMet && ((next) => { if (shown.current !== text) return false; onMet(next); return true; })}
              onDone={(picked) => { if (shown.current === text) { onClear(); onDone(); if (picked) picker?.select(picked); } }} />}
      </div>
    </>
  );
}
