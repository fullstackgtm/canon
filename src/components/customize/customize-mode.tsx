"use client";

import type { WorkflowProposal } from "../../../convex/lib/workflowAgent";
import type { SuggestionCache } from "./suggested-prompt";
import { IntegrationGate } from "@/components/integration-gate";
import type { ScopeRecord } from "./scope-tier";
import type { PageVersion, PageVersions } from "./page-versions";
import type { WorkspacePage } from "../../../recipes/kernel";
import { lazyPart, PartFailed, useEscape } from "@/lib/lazy-part";

/**
 * Customize mode (prototype): the pencil in the lower-right dock. Hover it for what this page can change; click it and the
 * page dims, the cursor becomes a selector, and whatever you point at lights up. Start typing (or click) and a comment
 * pins to that spot; Enter queues it, and the live page redraws as each queued change lands. The editor's own chrome is
 * dark and rounded so it never reads as part of the page being edited.
 *
 * A page that knows how to change itself registers an adapter (the deal page does, from its recipe). On any other page
 * a comment is kept as a request.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type Dispatch, type ReactNode, type SetStateAction } from "react";
import { useQuery } from "convex/react";
import { api } from "../../../convex/_generated/api";
import { usePathname, useSearchParams } from "next/navigation";
import { Pencil, X } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { trayLauncherClassName } from "@/components/floating-tray-dock";
import { cn } from "@/lib/utils";

export type CustomizeTarget = { sectionId: string; title: string; purpose?: string; when?: string; reads: string[]; does: string[]; writes: string[] };
export type CustomizeJob = { id: string; request: string; where: string; status: "queued" | "working" | "done" | "failed"; summary?: string; by?: string; ms?: number; route?: string; diff?: string; kind?: "layout" | "behavior" };
export type CustomizeAdapter = {
  /** The page's object or slug in recipes; null for a page a module draws. */
  object: string | null;
  /** Changing the page needs no model, so the pencil shows without ChatGPT too. */
  direct?: boolean;
  /** What to do, in the tray's heading. */
  hint?: string;
  /** What the tray lists besides the changes asked for: a page's hidden parts. */
  parts?: ReactNode;
  scope?: PageVersion;
  conflict?: boolean;
  /** This page's versions: the person's own and the workspace's, switched without losing either (page-versions.tsx). */
  versions?: PageVersions;
  label: string;
  detail?: string;
  sectionEditor?: (el: HTMLElement, close: () => void) => ReactNode;
  describe: (el: HTMLElement) => CustomizeTarget | null;
  /** Queue an instruction about `el`; it applies to the page as soon as it is worked out, without asking. */
  /** `pointed` says in words what was under the pointer: the exact element and the area around it. */
  submit: (text: string, el: HTMLElement | null, pointed: string, images?: string[]) => void;
  jobs: CustomizeJob[];
  undo: () => void;
  reset: () => void;
  kept: number;
  /** Instructions still queued or running; saving waits for them. */
  pending: boolean;
  save: (acceptFailingEvals?: boolean, targetScope?: PageVersion) => void;
  saved: { state: "saving" | "saved" | "blocked" | "failed"; message?: string } | null;
};

type Ctx = {
  suggestionCache: SuggestionCache | null; workflow: (WorkflowProposal & { model: string; ms: number }) | null; setWorkflow: (value: (WorkflowProposal & { model: string; ms: number }) | null, pages?: readonly WorkspacePage[]) => void;
  /** The custom pages the open workflow proposal would add or change, which the sidebar lists while it is open. */
  workflowPages: readonly WorkspacePage[];
  customizing: boolean; setCustomizing: (on: boolean) => void;
  /**
   * The person has reached for the pencil this session (hovered it, customized, or a workflow proposal is open). Until
   * then pages draw the layered layout their queries already return and skip loading the editable recipe.md.
   */
  engaged: boolean; engage: () => void;
  adapter: CustomizeAdapter | null; setAdapter: (a: CustomizeAdapter | null) => void;
  /** The record the page shows, which the composer's "This record" tier acts on; a record page's Actions & rules registers it. */
  record: ScopeRecord | null; setRecord: Dispatch<SetStateAction<ScopeRecord | null>>;
};
// The selector over the page, the tray's contents and the recipe editor load the first time someone reaches for the pencil.
const editorPart = lazyPart(() => import("./editor-parts"));
/** The recipe parser and editor once the pencil has loaded them, or null. A page at rest draws without them. */
export const useRecipeEditor = () => editorPart.usePart(false).part;

const CustomizeContext = createContext<Ctx | null>(null);
export const useCustomizeMode = () => useContext(CustomizeContext);
/** Whether a page should load its editable recipe.md: see `engaged`. */
export const useCustomizeEngaged = () => useContext(CustomizeContext)?.engaged ?? false;

/** A record page names its record to the pencil while it is mounted; the last one mounted wins, and leaving clears only its own. */
export function useScopeRecord(record: ScopeRecord | null) {
  const set = useCustomizeMode()?.setRecord;
  const { object, id, title, label } = record ?? {};
  useEffect(() => {
    if (!set || !object || !id) return;
    set({ object, id, title, label });
    return () => set((current) => (current?.object === object && current.id === id ? null : current));
  }, [set, object, id, title, label]);
}

/** A page registers how it changes itself while it is mounted. */
export function useCustomizeAdapter(adapter: CustomizeAdapter | null, deps: readonly unknown[]) {
  const ctx = useCustomizeMode();
  const set = ctx?.setAdapter;
  useEffect(() => {
    if (!adapter) return;
    set?.(adapter);
    return () => set?.(null);
    // The adapter is rebuilt every render; it is registered again only when what it shows changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [set, ...deps]);
}

export function CustomizeProvider({ children }: { children: ReactNode }) {
  const me = useQuery(api.users.me);
  const userId = me?._id;
  const orgId = me?.orgId;
  const suggestionCache = useMemo<SuggestionCache | null>(() => userId && orgId ? new Map() : null, [userId, orgId]);
  const [customizing, setCustomizingState] = useState(false);
  const [workflow, setWorkflowState] = useState<(WorkflowProposal & { model: string; ms: number }) | null>(null);
  const [workflowPages, setWorkflowPages] = useState<readonly WorkspacePage[]>([]);
  // Sticky for the session: a page keeps its drafts' recipe.md loaded after customize mode closes.
  const [engaged, setEngaged] = useState(false);
  const engage = useCallback(() => setEngaged(true), []);
  const setCustomizing = useCallback((on: boolean) => {
    if (on) setEngaged(true);
    setCustomizingState(on);
  }, []);
  const setWorkflow = useCallback((value: (WorkflowProposal & { model: string; ms: number }) | null, pages: readonly WorkspacePage[] = []) => {
    if (value) setEngaged(true);
    setWorkflowState(value);
    setWorkflowPages(pages);
  }, []);
  const [adapter, setAdapter] = useState<CustomizeAdapter | null>(null);
  const [record, setRecord] = useState<ScopeRecord | null>(null);
  const pathname = usePathname();
  const searchParams = useSearchParams();
  useEffect(() => {
    if (searchParams.get("customize") !== "1") return;
    const frame = requestAnimationFrame(() => {
      const url = new URL(window.location.href);
      url.searchParams.delete("customize");
      window.history.replaceState(null, "", url);
      setCustomizing(true);
    });
    return () => cancelAnimationFrame(frame);
  }, [pathname, searchParams, setCustomizing]);
  const { part: panel } = editorPart.usePart(customizing);
  // Once loaded, the overlay answers Escape itself.
  useEscape(customizing && !panel, () => setCustomizing(false));
  return (
    <CustomizeContext.Provider value={{ suggestionCache, workflow, setWorkflow, workflowPages, customizing, setCustomizing, engaged: engaged || customizing || workflow !== null, engage, adapter, setAdapter, record, setRecord }}>
      {children}
      {customizing && panel && <panel.CustomizeOverlay />}
    </CustomizeContext.Provider>
  );
}

// The editor's chrome: ink, rounded, violet. Nothing on the page itself looks like this.
export const CHROME = "rounded-xl border border-white/10 bg-stone-950 text-stone-100 shadow-2xl";

/**
 * The pencil, left of the activity tray, and its one tray: what this page can change, the changes asked for as they
 * are worked on, and saving them. Hover shows it; while customizing it stays open.
 */
function CustomizeTrayEnabled() {
  const ctx = useCustomizeMode();
  const [hovered, setHovered] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancel = () => { if (timer.current) clearTimeout(timer.current); timer.current = null; };
  const later = () => { cancel(); timer.current = setTimeout(() => setHovered(false), 150); };
  const { part: panel, failed } = editorPart.usePart(Boolean(ctx?.customizing));
  if (!ctx) return null;
  const { customizing, setCustomizing, adapter } = ctx;
  return (
    // A hover waits for the editor's file and opens whole; a click opens at once and says it is loading.
    <Popover open={customizing || (hovered && (panel !== null || failed))} onOpenChange={(open) => { if (!customizing) setHovered(open); }}>
      <PopoverTrigger asChild>
        <button type="button" aria-label={customizing ? "Stop customizing" : "Customize this page"} aria-pressed={customizing}
          onMouseEnter={() => { editorPart.warm(); cancel(); setHovered(true); ctx.engage(); }} onFocus={() => { editorPart.warm(); ctx.engage(); }} onMouseLeave={later}
          onClick={(e) => { e.preventDefault(); setCustomizing(!customizing); setHovered(false); }}
          className={cn(trayLauncherClassName, customizing && "border-violet-500 bg-stone-950 text-violet-300 ring-4 ring-violet-500/30")}>
          {customizing ? <X className="size-5" aria-hidden /> : <Pencil className="size-5" aria-hidden />}
          {!customizing && (adapter?.kept ?? 0) > 0 && <span className="absolute -right-1 -top-1 flex size-5 items-center justify-center rounded-full bg-violet-600 text-[10px] font-semibold text-white ring-2 ring-background">{adapter!.kept}</span>}
        </button>
      </PopoverTrigger>
      <PopoverContent data-customize-chrome side="top" align="end" sideOffset={12} onMouseEnter={cancel} onMouseLeave={later}
        // "none", not a prevented autofocus: that focuses the field in use again, which selects what is typed in it.
        initialFocus="none"
        className={cn(CHROME, "w-[360px] max-w-[calc(100vw-24px)] max-h-[85vh] overflow-y-auto p-0")}>
        <div className="flex items-start gap-2 border-b border-white/10 px-4 py-3">
          <Pencil className="mt-0.5 size-3.5 shrink-0 text-violet-400" />
          <div className="min-w-0 flex-1">
            <p className="text-sm font-semibold">{customizing ? "Customizing" : "Customize this page"}{adapter && <span className="font-normal text-stone-400"> · {adapter.label}{adapter.detail ? `, ${adapter.detail}` : ""}</span>}</p>
            {!panel && !failed && <p role="status" className="mt-0.5 text-xs text-stone-400">Loading the editor…</p>}
            {panel && <p className="mt-0.5 text-xs text-stone-400">
              {!adapter ? "Describe your workflow to create personal pages."
                : adapter.hint ? adapter.hint
                : adapter.sectionEditor ? "Click the toolbar or chart to edit it."
                : customizing ? "Point at an outlined part and start typing. Each change lands on the page as it's done."
                : "Click the pencil, point at an outlined part of the page, and type how it should work. The page redraws so you can judge it."}
            </p>}
          </div>
          {customizing && <button type="button" onClick={() => setCustomizing(false)} className="shrink-0 rounded-md px-1.5 py-0.5 text-[11px] text-stone-400 ring-1 ring-white/15 hover:text-white">Esc · Done</button>}
        </div>
        {panel ? <panel.CustomizeTrayBody /> : failed && <PartFailed name="Customize" />}
      </PopoverContent>
    </Popover>
  );
}

export function CustomizeTray() {
  if (useCustomizeMode()?.adapter?.direct) return <CustomizeTrayEnabled />;
  return <IntegrationGate feature="chatgpt"><CustomizeTrayEnabled /></IntegrationGate>;
}
