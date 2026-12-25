"use client";

import { useEffect, useRef, type ReactNode } from "react";
import { useSearchParams } from "next/navigation";
import { useQuery } from "convex/react";
import { api } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import type { ActivityObject } from "../../../convex/lib/activities";
import { CrmEntryStatus } from "@/components/crm/crm-entry-status";
import { markWords, TEXT_FIELDS } from "../../../convex/lib/objects/textSearch";

/** The entry the page was opened for (record-target.ts foundHref): an activity's id, or `field:<apiName>` for the record's own text. */
export function useFoundEntry() {
  const params = useSearchParams();
  return { entry: params?.get("entry") ?? null, words: params?.get("words") ?? "" };
}

/** `text` with the words of `q` marked. */
export function Marked({ text, q }: { text: string; q: string }) {
  return <>{markWords(text, q).map((part, i) => (part.hit ? <mark key={i} className="bg-amber-200 text-foreground dark:bg-amber-800">{part.text}</mark> : part.text))}</>;
}

/** Sections above the entry load after it, so it is brought back into view until they settle or the reader moves. */
const SETTLE_MS = 6_000;

/** Opens the folds around its content and scrolls to it, to the first marked word when it has one. */
export function InView({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    for (let fold = el.closest("details"); fold; fold = fold.parentElement?.closest("details") ?? null) fold.open = true;
    const show = () => (el.querySelector("mark") ?? el).scrollIntoView({ block: "center" });
    const moved = new ResizeObserver(show);
    // The page's own height, and the entry's, whose full text arrives after its line.
    moved.observe(document.body);
    moved.observe(el);
    for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) moved.observe(p);
    const stop = () => { moved.disconnect(); clearTimeout(timer); for (const e of READER) window.removeEventListener(e, stop, true); };
    const timer = setTimeout(stop, SETTLE_MS);
    for (const e of READER) window.addEventListener(e, stop, { capture: true, passive: true });
    return stop;
  }, []);
  return <div ref={ref} className="scroll-my-16 border-l-2 border-amber-500 pl-3">{children}</div>;
}
const READER = ["wheel", "touchstart", "pointerdown", "keydown"] as const;

/** A timeline line, and under it, when the page was opened for it, everything written in it with the words marked. */
export function FoundActivity({ id, kind, children }: { id: string; kind: ActivityObject; children: ReactNode }) {
  const { entry, words } = useFoundEntry();
  const line = <>{children}<CrmEntryStatus id={id} /></>;
  return entry === id ? <InView key={`${entry} ${words}`}>{line}<FoundText id={id} kind={kind} words={words} /></InView> : line;
}

function FoundText({ id, kind, words }: { id: string; kind: ActivityObject; words: string }) {
  const record = useQuery(api.objects.get, { streamId: id as Id<"canonEntities"> });
  // The line's own title is a call's subject, a meeting's title or a task's subject, already shown.
  const text = record?.values[TEXT_FIELDS[kind][0]];
  return typeof text === "string" && text ? <blockquote className="mt-1 whitespace-pre-wrap break-words text-sm"><Marked text={text} q={words} /></blockquote> : null;
}

/** The record's own text the page was opened for. It stands above the page, whose layout may leave its field out at this stage. */
export function FoundField({ fields, values }: { fields: ReadonlyArray<{ apiName: string; fieldId: string; label: string }>; values: Readonly<Record<string, unknown>> }) {
  const { entry, words } = useFoundEntry();
  const field = fields.find((f) => entry === `field:${f.apiName}`);
  const text = field && values[field.fieldId];
  return typeof text === "string" && text ? (
    <section className="record-panel record-panel-pad mb-6">
      <h2 className="record-block-heading record-section-title mb-2">{field!.label}</h2>
      <InView key={`${entry} ${words}`}><p className="whitespace-pre-wrap break-words record-value"><Marked text={text} q={words} /></p></InView>
    </section>
  ) : null;
}
