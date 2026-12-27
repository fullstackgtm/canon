"use client";

import { IntegrationGate } from "@/components/integration-gate";
import { useCallback, useEffect, useRef, useState } from "react";
import { Check, CornerDownLeft, Loader2, RotateCcw, Save, Undo2, X } from "lucide-react";
import { DEFAULT_IMAGE_REQUEST } from "../../../recipes/imageReferences";
import { cn } from "@/lib/utils";
import { CHROME, useCustomizeMode, type CustomizeAdapter, type CustomizeJob } from "./customize-mode";
import { PageVersionsShelf } from "./page-versions";
import { SuggestedPrompt, usePromptSuggestions } from "./suggested-prompt";
import { useReferenceImages } from "./use-reference-images";
import { WorkflowTray } from "./workflow-tray";

const CURSOR = `url("data:image/svg+xml;utf8,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="28" height="28" viewBox="0 0 28 28"><circle cx="6" cy="6" r="4.5" fill="#7c3aed" stroke="white" stroke-width="1.5"/><path d="M12 16l9-9 3 3-9 9h-3z" fill="#1c1917" stroke="white" stroke-width="1.2"/></svg>')}") 6 6, crosshair`;

/** Whether two boxes sit in the same place at the same size. */
const sameBox = (a: DOMRect, b: DOMRect) => a.left === b.left && a.top === b.top && a.width === b.width && a.height === b.height;

/** The pencil's tray under its heading: the page's versions, the workflow request, the changes asked for and saving them. */
export function CustomizeTrayBody() {
  const { adapter, customizing } = useCustomizeMode()!;
  const jobs = adapter?.jobs ?? [];
  return (
    <>
      {adapter && <PageVersionsShelf versions={adapter.versions} conflict={adapter.conflict} />}
      {customizing && adapter?.parts}
      {customizing && (adapter?.object === null ? <IntegrationGate feature="chatgpt"><WorkflowTray /></IntegrationGate> : <WorkflowTray />)}
      {jobs.length > 0 && <div className="max-h-[50vh] overflow-y-auto px-2 py-2 text-xs"><JobList jobs={jobs} /></div>}
      {adapter && (adapter.kept > 0 || adapter.saved) && <div className="border-t border-white/10 px-3 py-2 text-xs"><SaveBar adapter={adapter} /></div>}
    </>
  );
}

const visible = (el: HTMLElement) => el.getBoundingClientRect().height > 0;

/**
 * The recipe section a point names, or null. Only what the page's recipe draws can change, so only its sections light
 * up; everything Canon draws itself stays dim. In the gaps between sections, the nearest one.
 */
function areaAt(x: number, y: number): HTMLElement | null {
  for (const el of document.elementsFromPoint(x, y)) {
    if (!(el instanceof HTMLElement) || el.closest("[data-customize-chrome], [data-slot=floating-tray-dock]")) continue;
    const section = el.closest<HTMLElement>("[data-shape-section]");
    if (section) return visible(section) ? section : null;
    const page = el.closest<HTMLElement>("[data-shape-page]");
    if (!page) return null;
    const inside = [...page.querySelectorAll<HTMLElement>("[data-shape-section]")].filter(visible);
    if (!inside.length) return null;
    const dist = (s: HTMLElement) => { const r = s.getBoundingClientRect(); return y < r.top ? r.top - y : y > r.bottom ? y - r.bottom : 0; };
    return inside.reduce((a, b) => (dist(b) < dist(a) ? b : a));
  }
  return null;
}

/** The element right under the pointer, past the editor's own chrome. */
function leafAt(x: number, y: number): HTMLElement | null {
  return (document.elementsFromPoint(x, y).find((el) => el instanceof HTMLElement && !el.closest("[data-customize-chrome], [data-slot=floating-tray-dock]") && el.closest("main, #main")) as HTMLElement | undefined) ?? null;
}

const textOf = (el: Element | null | undefined, max = 80) => (el?.getAttribute("aria-label") ?? el?.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, max);

/**
 * What was pointed at, in words, for the model: the element itself and what it is (the section's title, a button, one
 * of the section's parts, or something its component draws), then the area it sits in.
 */
function pointedAt(leaf: HTMLElement | null, area: HTMLElement): string {
  const titleEl = area.querySelector("h1, h2, h3, summary");
  const heading = titleEl?.textContent?.trim();
  const part = leaf?.closest<HTMLElement>("[data-part]");
  const thing = leaf?.closest("button, a, [role=status], span, td, th, label, h1, h2, h3, summary, p") ?? leaf;
  const what = !thing || thing === area ? null
    : part && area.contains(part) ? `the section's "${part.dataset.part}" part, reading "${textOf(part, 60)}"`
    : titleEl && (thing === titleEl || titleEl.contains(thing)) ? `the section's title, reading "${textOf(titleEl, 60)}"`
    : thing.tagName === "BUTTON" || thing.tagName === "A" ? `a button reading "${textOf(thing, 60)}"`
    : `a control or text the section's component draws, reading "${textOf(thing, 60)}"`;
  return [what, heading ? `in the area headed "${heading}"` : `in an area reading "${textOf(area, 80)}"`].filter(Boolean).join(" ");
}

export function CustomizeOverlay() {
  const ctx = useCustomizeMode()!;
  const { adapter, setCustomizing } = ctx;
  const [hover, setHover] = useState<HTMLElement | null>(null);
  const [pinned, setPinned] = useState<HTMLElement | null>(null);
  const leaf = useRef<HTMLElement | null>(null);
  const [pointed, setPointed] = useState("");
  const [text, setText] = useState("");
  const [rect, setRect] = useState<DOMRect | null>(null);
  const attachments = useReferenceImages();
  const { clear: clearAttachments } = attachments;
  const focusComment = useCallback((input: HTMLTextAreaElement | null) => {
    if (!input) return;
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  }, []);
  const target = pinned ?? hover;
  const selecting = adapter !== null;

  // Keep the spotlight on its element, and the outlines on every editable section, as the page scrolls or redraws.
  const [editable, setEditable] = useState<DOMRect[]>([]);
  useEffect(() => {
    if (!selecting) return;
    let raf = 0;
    const tick = () => {
      // Only a box that moved or resized sets state: a new DOMRect every frame re-rendered the overlay 60-120 times a second.
      const box = target?.isConnected ? target.getBoundingClientRect() : null;
      setRect((was) => (box && was && sameBox(was, box)) || (!box && !was) ? was : box);
      const next = [...document.querySelectorAll<HTMLElement>("[data-shape-section]")].filter(visible).map((el) => el.getBoundingClientRect());
      setEditable((was) => (was.length === next.length && was.every((r, i) => sameBox(r, next[i])) ? was : next));
      raf = requestAnimationFrame(tick);
    };
    tick();
    return () => cancelAnimationFrame(raf);
  }, [selecting, target]);

  const close = useCallback(() => { setPinned(null); setText(""); clearAttachments(); }, [clearAttachments]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { if (pinned) close(); else setCustomizing(false); return; }
      // Typing over an area opens its comment with what was typed.
      if (e.target instanceof HTMLElement && e.target.closest("input,textarea,select,[contenteditable=true]")) return;
      if (selecting && !adapter?.sectionEditor && !pinned && hover && e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        setPinned(hover);
        setPointed(pointedAt(leaf.current, hover));
        setText(e.key);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selecting, pinned, hover, close, setCustomizing, adapter?.sectionEditor]);

  const hasComment = Boolean(text.trim() || attachments.images.length);
  const canSubmit = hasComment && !attachments.pending && !ctx.workflow?.targets.length;
  function submit() {
    if (!canSubmit || !pinned) return;
    const images = attachments.images.map((image) => image.url);
    adapter?.submit(text.trim() || DEFAULT_IMAGE_REQUEST, pinned, pointed, images.length ? images : undefined);
    close();
  }

  const info = pinned ? adapter?.describe(pinned) ?? null : null;
  const editor = pinned ? adapter?.sectionEditor?.(pinned, close) : null;
  const suggestions = usePromptSuggestions(ctx.suggestionCache, adapter?.object && info && !editor ? { target: adapter.object, sectionId: info.sectionId } : null);
  const hoverInfo = !pinned && hover ? adapter?.describe(hover) ?? null : null;
  const bubbleHeight = editor ? 420 : attachments.images.length || attachments.pending || attachments.error ? 340 : 275;
  const bubbleTop = rect ? (rect.bottom + bubbleHeight < window.innerHeight ? rect.bottom + 10 : Math.max(12, rect.top - bubbleHeight)) : 0;
  // Kept 12px inside the window on both sides, also on a phone narrower than the bubble.
  const bubbleLeft = rect ? Math.max(12, Math.min(rect.left, window.innerWidth - 432)) : 0;

  return (
    <>
      {selecting && (
        // The page under the selector: dimmed, inert, and the pointed-at area cut out bright.
        <div data-customize-chrome className="fixed inset-0 z-[45]" style={{ cursor: pinned ? "default" : hover ? CURSOR : "not-allowed" }}
          onMouseMove={(e) => { if (!pinned) { setHover(areaAt(e.clientX, e.clientY)); leaf.current = leafAt(e.clientX, e.clientY); } }}
          onMouseDown={(e) => { e.preventDefault(); if (pinned) { if (!hasComment && !attachments.pending) close(); return; } const a = areaAt(e.clientX, e.clientY); if (a) { setPinned(a); setPointed(pointedAt(leafAt(e.clientX, e.clientY), a)); } }}
          onWheel={(e) => { window.scrollBy(0, e.deltaY); document.querySelector("main")?.scrollBy(0, e.deltaY); }}>
          {rect ? (
            <div className="pointer-events-none fixed rounded-md outline outline-2 outline-violet-500"
              style={{ top: rect.top - 4, left: rect.left - 4, width: rect.width + 8, height: rect.height + 8, boxShadow: "0 0 0 200vmax rgba(28,25,23,0.45)" }} />
          ) : <div className="pointer-events-none fixed inset-0 bg-stone-950/45" />}
          {editable.map((r, i) => (
            // What can change: each recipe section, faintly outlined over the dimmed page.
            <div key={i} className="pointer-events-none fixed rounded-md border border-dashed border-violet-300/70" style={{ top: r.top - 4, left: r.left - 4, width: r.width + 8, height: r.height + 8 }} />
          ))}
        </div>
      )}

      {selecting && hoverInfo && rect && (
        <div data-customize-chrome className="pointer-events-none fixed z-[46] rounded-full bg-violet-600 px-2.5 py-0.5 text-[11px] font-medium text-white shadow" style={{ top: Math.max(4, rect.top - 26), left: rect.left }}>
          {hoverInfo.title} <span className="text-violet-200">· {adapter?.sectionEditor ? "click to edit" : "type to change it"}</span>
        </div>
      )}

      {pinned && info && rect && (
        <div data-customize-chrome className={cn(CHROME, "fixed z-[60] w-[420px] max-w-[calc(100vw-24px)] p-3", editor && "max-h-[calc(100vh-24px)] overflow-y-auto")} style={{ top: bubbleTop, left: bubbleLeft }}>
          <div className="mb-1 flex items-center gap-2 text-xs font-semibold"><span className="size-2 rounded-full bg-violet-500" />{info.title}{info.when && <span className="font-normal text-stone-400">· {info.when}</span>}</div>
          {info.purpose && <p className="mb-2 line-clamp-2 text-[11px] text-stone-400">{info.purpose}</p>}
          {(info.reads.length > 0 || info.does.length > 0 || info.writes.length > 0) && (
            <div className="mb-2 space-y-1 text-[11px]">
              {info.reads.length > 0 && <Row label="Reads" items={info.reads} tone="text-sky-300 border-sky-400/30" />}
              {info.does.length > 0 && <Row label="Does" items={info.does} tone="text-stone-200 border-white/20" />}
              {info.writes.length > 0 && <Row label="Writes" items={info.writes} tone="text-emerald-300 border-emerald-400/30" />}
            </div>
          )}
          {editor ? (
            <div key={`${info.sectionId}:${adapter?.scope ?? "personal"}`}>{editor}</div>
          ) : <>
            <SuggestedPrompt ref={focusComment} rows={2} value={text} onValueChange={setText} onSubmit={submit}
              attachments={attachments} {...suggestions} aria-label="What should this section do?" />
            <div className="mt-1.5 flex items-center justify-between text-[11px] text-stone-500">
              <span><CornerDownLeft className="inline size-3" /> to do it · keep pointing and typing to queue more</span>
              <button type="button" onClick={submit} disabled={!canSubmit} className="rounded-md bg-violet-600 px-2.5 py-1 font-medium text-white disabled:opacity-40">Do it</button>
            </div>
          </>}
        </div>
      )}

    </>
  );
}

/** Unsaved edits, Undo and Save; what the last save did. */
function SaveBar({ adapter }: { adapter: CustomizeAdapter }) {
  const s = adapter.saved;
  if (!adapter.kept && !s) return null;
  const chooseScope = Boolean(adapter.versions?.canEditWorkspace && !adapter.versions.hasPersonal && !adapter.versions.roleLabel);
  const saving = s?.state === "saving";
  const disabled = saving || adapter.pending;
  const title = adapter.pending ? "Wait for the changes still being worked on" : undefined;
  return (
    <div className="text-stone-400">
      {adapter.kept > 0 && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 whitespace-nowrap">
          <span>{adapter.kept} unsaved</span>
          <button type="button" onClick={adapter.undo} className="inline-flex items-center gap-1 hover:text-white"><Undo2 className="size-3" /> Undo</button>
          <button type="button" disabled={saving} onClick={adapter.reset} className="inline-flex items-center gap-1 enabled:hover:text-white disabled:opacity-50"><RotateCcw className="size-3" /> Reset</button>
          <div className="ml-auto flex items-center gap-1.5">
            <button type="button" disabled={disabled} title={title} onClick={() => chooseScope ? adapter.save(false, "personal") : adapter.save()} className="inline-flex items-center gap-1 rounded-md bg-violet-600 px-2.5 py-1 font-medium text-white disabled:opacity-50">
              {saving ? <Loader2 className="size-3 animate-spin" /> : <Save className="size-3" />} Save {!chooseScope && adapter.scope === "workspace" ? "for everyone" : "just for me"}
            </button>
            {chooseScope && <button type="button" disabled={disabled} title={title} onClick={() => adapter.save(false, "workspace")} className="rounded-md border border-white/15 px-2 py-1 text-stone-200 enabled:hover:bg-white/10 disabled:opacity-50">
              For everyone
            </button>}
          </div>
        </div>
      )}
      {s?.message && (
        <p className={cn("mt-1", s.state === "saved" ? "text-emerald-300" : s.state === "failed" || s.state === "blocked" ? "text-amber-200" : "")}>
          {s.message}{s.state === "blocked" && <> <button type="button" disabled={adapter.pending} onClick={() => adapter.save(true)} className="underline disabled:opacity-50">Save anyway</button></>}
        </p>
      )}
    </div>
  );
}

function JobList({ jobs }: { jobs: CustomizeJob[] }) {
  return (
    <ul className="space-y-1">
      {jobs.map((j) => (
        <li key={j.id} className="flex items-start gap-2 rounded-lg px-1 py-0.5" title={j.route}>
          <span className="mt-0.5 shrink-0">
            {j.status === "working" ? <Loader2 className="size-3 animate-spin text-violet-400" /> : j.status === "queued" ? <span className="block size-3 rounded-full border border-stone-500" /> : j.status === "done" ? <Check className="size-3 text-emerald-400" /> : <X className="size-3 text-red-400" />}
          </span>
          <span className="min-w-0 flex-1">
            <span className="text-stone-500">{j.where}: </span><span className="text-stone-100">{j.request}</span>
            {j.status === "working" && <span className="block text-stone-500">working…</span>}
            {j.summary && <span className={cn("block", j.status === "failed" ? "text-red-300" : "text-stone-400")}>{j.kind === "behavior" && <span className="mr-1 rounded bg-sky-500/20 px-1 text-sky-200">how it works</span>}{j.summary}{j.by ? ` · ${j.by}` : ""}{j.ms ? ` · ${(j.ms / 1000).toFixed(1)}s` : ""}</span>}
            {j.diff && j.status === "done" && (
              <details className="mt-0.5">
                <summary className="cursor-pointer text-stone-500 hover:text-stone-300">Show the change</summary>
                <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap rounded bg-black/40 p-1.5 font-mono text-[10px] leading-4">{j.diff.split("\n").map((l, i) => <span key={i} className={cn("block", l.startsWith("+") ? "text-emerald-300" : l.startsWith("-") ? "text-red-300" : "text-stone-500")}>{l}</span>)}</pre>
              </details>
            )}
          </span>
        </li>
      ))}
    </ul>
  );
}

function Row({ label, items, tone }: { label: string; items: string[]; tone: string }) {
  return (
    <div className="flex flex-wrap items-center gap-1">
      <span className="w-11 text-stone-500">{label}</span>
      {items.map((i) => <span key={i} className={cn("rounded border px-1.5 py-px", tone)}>{i}</span>)}
    </div>
  );
}
