"use client";

/**
 * A record page's side of customize mode (prototype; the pencil and the overlay are components/customize/customize-mode.tsx).
 *
 * The page draws from a draft recipe.md held here, which starts as the recipe in force. Each comment is a job in a
 * queue: `pageCustomize.edit` turns it into layout ops (Jev when it's sure, Luna on the person's ChatGPT plan otherwise),
 * and they are applied to the draft with the recipe editor's own `apply`, so the page redraws as each one lands.
 * No confirmation: a job that worked is kept, and Undo steps back. The draft lasts for this session only.
 */
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQuery } from "convex/react";
import { useViewerSession } from "@/components/shell/viewer-session";
import { api } from "../../../../convex/_generated/api";
import type { DealStage } from "../../../../convex/lib/plays/model";
import type { PageSection, PageSpec } from "../../../../recipes";
import type { RecordProps } from "../../../../recipes/blocks";
import type { LayoutTree } from "../../../../recipes/layout";
import { sectionKey } from "../../../../recipes/layoutTree";
import type { SectionRef } from "../../../../recipes/md/edit";
import { pageOf } from "../../../../recipes/page";
import { useCustomizeAdapter, useCustomizeEngaged, useCustomizeMode, useRecipeEditor, type CustomizeAdapter, type CustomizeJob, type CustomizeTarget } from "@/components/customize/customize-mode";
import type { PageVersion } from "@/components/customize/page-versions";
import { cn, getErrorMessage } from "@/lib/utils";
import { lensFor, readLens } from "./lens";

const STAGE_NAMES: Record<DealStage, string> = { in: "Get in", case: "Build the case", close: "Close" };
type Shape = { indexOf: (s: PageSection) => number; changed: (s: PageSection) => boolean; fresh: (s: PageSection) => boolean; stage: DealStage | null };
export const LayoutTreeContext = createContext<LayoutTree | undefined>(undefined);
const ShapeContext = createContext<Shape | null>(null);
export const useShape = () => useContext(ShapeContext);

/** A recipe name in everyday words: brief.whyNow → why now. */
function human(name: string) {
  const words = name.replace(/\.(prompt|planPrompt|briefPrompt)$/, (_m, p: string) => (p === "prompt" ? "" : `.${p.replace(/Prompt$/, "")}`)).split(".").filter(Boolean);
  const last = words.length > 1 && /^(center|capability|prompt)$/.test(words.at(-1)!) ? words.slice(-2).join(" ") : words.at(-1) ?? name;
  const spaced = last.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
  return ({ items: "evidence", steps: "plan steps", answers: "answers to prep questions", suggested: "suggested people", notes: "notes on people", plan: "research plan", brief: "brief prompt" } as Record<string, string>)[spaced] ?? spaced;
}
const cleanLabel = (l: string) => l.replace(/<n>/g, "N").replace(/\{[^|}]*\|([^}]*)\}/g, "$1");
const refOf = (page: PageSpec, i: number): SectionRef => ({ component: page[i].component, nth: page.slice(0, i).filter((s) => s.component === page[i].component).length });

function whenText(s: PageSection) {
  if (s.when?.stage) return `shows in ${s.when.stage.map((x) => STAGE_NAMES[x]).join(", ")}`;
  if (s.when?.notStage) return `hidden in ${s.when.notStage.map((x) => STAGE_NAMES[x]).join(", ")}`;
  return "shows in every stage";
}

type Job = CustomizeJob & { target: { component: string; title: string; nth: number } | null; pointed: string; images?: string[] };

/** The page the record draws, customize mode's adapter for it, and the provider its sections read. */
export function useShapeMode({ object = "deal", base, markdown, recipeId, revision, recipeTitle, layoutTree, sectionEditor }: { object?: string; base: PageSpec; layoutTree?: LayoutTree; markdown: string | null; recipeId: string | null; revision: number | null; recipeTitle?: string; sectionEditor?: (section: PageSection, edit: (props: RecordProps) => void) => ReactNode }) {
  const customize = useCustomizeMode();
  // At rest the page draws `base` and `layoutTree`, which the page's own query already layered (role, then the
  // person's version). The editable recipe.md, its versions, the person's layer and the recipe editor itself load once
  // the pencil is engaged, and the page keeps drawing `base` until they have.
  const engaged = useCustomizeEngaged();
  const editor = useRecipeEditor();
  const personal = useQuery(api.workspaceRecipes.personal, recipeId && engaged ? { object, recipeId } : "skip");
  const [scope, setScope] = useState<PageVersion>("personal");
  const session = useViewerSession();
  const [drafts, setDrafts] = useState<string[]>([]);
  const [jobs, setJobs] = useState<Job[]>([]);
  // The person's version set aside: the page shows the workspace's, and an edit in their own scope starts from theirs
  // (saving puts it back), so it is never replaced by a copy of the workspace page.
  const shelved = Boolean(personal?.hasPersonal && !personal.personalActive);
  const editingShelved = shelved && scope === "personal" && (drafts.length > 0 || jobs.length > 0);
  const personalReady = personal !== undefined;
  const effectiveMarkdown = !personalReady ? null
    : scope === "workspace" ? personal?.workspaceMarkdown ?? markdown
      : editingShelved ? personal?.personalMarkdown ?? markdown : personal?.markdown ?? markdown;
  const [saved, setSaved] = useState<CustomizeAdapter["saved"]>(null);
  // The revision the draft was made from, so a teammate's save in between is refused rather than overwritten.
  const draftBase = useRef<number | null>(null);
  const personalBase = useRef<{ markdown: string; revision: number } | null>(null);
  const blockedSave = useRef<{ scope: PageVersion; into?: string } | null>(null);
  const clearSession = () => {
    setDrafts([]); setJobs([]); setSaved(null);
    blockedSave.current = null;
    draftBase.current = null; personalBase.current = null;
  };
  // An admin who set their version aside is on the workspace page, so their edits save there until they switch back.
  const startScope = personal?.canDecide && personal.hasPersonal && !personal.personalActive ? "workspace" : "personal";
  useEffect(() => {
    clearSession(); setScope(startScope);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [personal?.userId, object, recipeId]);
  const workflowDraft = customize?.workflow?.targets.find((t) => t.target === object);
  const draft = workflowDraft?.markdown ?? drafts.at(-1) ?? effectiveMarkdown;
  const parsed = useMemo(() => {
    if (!draft || !editor) return null;
    const recipe = editor.parseRecipe(draft).recipe;
    const page = pageOf(recipe, object);
    return { page, lens: lensFor(page, readLens(draft, object)), tree: recipe.layouts?.[object] };
  }, [editor, draft, object]);
  const baseLens = useMemo(() => lensFor(base, markdown ? readLens(markdown, object) : []), [base, markdown, object]);
  const page = parsed?.page ?? base;
  const lens = parsed?.lens ?? baseLens;
  const active = Boolean(editor && engaged && personalReady && effectiveMarkdown && recipeId);

  async function save(acceptFailingEvals = false, targetScope?: PageVersion) {
    if (!draft || !recipeId || !drafts.length) return;
    const dest = targetScope ?? (acceptFailingEvals ? blockedSave.current?.scope : undefined) ?? scope;
    const into = dest === "workspace" ? blockedSave.current?.into : undefined;
    setSaved({ state: "saving" });
    await session.run((client) => client.action(api.pageCustomize.save, {
        object, recipeId, markdown: draft, scope: dest, layerRevision: personalBase.current?.revision ?? personal?.layerRevision ?? 0, baseMarkdown: personalBase.current?.markdown ?? personal?.workspaceMarkdown ?? markdown ?? draft, acceptFailingEvals, ...(draftBase.current !== null ? { baseRevision: draftBase.current } : {}), ...(into ? { into } : {}),
        note: jobs.filter((j) => j.status === "done").map((j) => `${j.where}: ${j.request}`).join("; ").slice(0, 400),
    }), (r) => {
      if (r.blocked) {
        blockedSave.current = { scope: dest, into: r.copied ? r.recipeId : undefined };
        setSaved({ state: "blocked", message: `Evals failing: ${r.failing.join(", ")}.` });
        return;
      }
      // The recipe in force now is the saved one, so the page draws from it and the draft is spent. No job ran while
      // saving (the queue waits), so nothing unsaved is dropped here.
      setDrafts([]);
      blockedSave.current = null;
      draftBase.current = null;
      setSaved({ state: "saved", message: `${dest === "personal" ? "Saved just for you. " : "Saved for the workspace. "}Saved as revision ${r.revision}${r.copied ? ` of a workspace copy (${r.recipeId}), now the ${object} page for everyone` : ""}${r.evalsNotRun ? `. Evals not run: ${r.evalsNotRun}` : ""}.` });
    }, (e) => { setSaved({ state: "failed", message: getErrorMessage(e) }); });
  }
  function rememberBase() {
    if (drafts.length || !draft) return;
    draftBase.current = personal?.revision ?? revision;
    personalBase.current = { markdown: personal?.workspaceMarkdown ?? markdown ?? draft, revision: personal?.layerRevision ?? 0 };
  }

  const lastFresh = useRef<Set<string>>(new Set());

  // One job at a time, each on the draft as the jobs before it left it.
  const working = jobs.some((j) => j.status === "working");
  const next = jobs.find((j) => j.status === "queued");
  useEffect(() => {
    if (!editor || working || !next || !draft || saved?.state === "saving") return;
    const started = Date.now();
    setJobs((js) => js.map((j) => (j.id === next.id ? { ...j, images: undefined, status: "working" } : j)));
    // The section may have moved since the comment: find it again by its title.
    const i = next.target ? page.findIndex((s, k) => s.component === next.target!.component && (s.title ?? lens[k]?.title ?? s.component) === next.target!.title) : -1;
    const target = i >= 0 ? refOf(page, i) : next.target ? { component: next.target.component as SectionRef["component"], nth: next.target.nth } : undefined;
    void session.run((client) => client.action(api.pageCustomize.edit, { object, recipeId: recipeId!, markdown: draft, request: next.request, pointed: next.pointed, ...(next.images ? { images: next.images } : {}), ...(target ? { target } : {}) }), (r) => {
      if (r.markdown !== draft) {
        const before = new Set(pageOf(editor.parseRecipe(draft).recipe, object).map((s) => JSON.stringify(s)));
        lastFresh.current = new Set(pageOf(editor.parseRecipe(r.markdown).recipe, object).map((s) => JSON.stringify(s)).filter((k) => !before.has(k)));
        rememberBase();
        setDrafts((d) => [...d, r.markdown]);
        setSaved(null);
      }
      setJobs((js) => js.map((j) => (j.id === next.id ? { ...j, status: r.markdown !== draft ? "done" : "failed", summary: r.summary, by: r.by, ms: Date.now() - started, route: r.route, diff: r.diff, kind: r.kind } : j)));
    }, (e) => {
      setJobs((js) => js.map((j) => (j.id === next.id ? { ...j, status: "failed", summary: getErrorMessage(e), ms: Date.now() - started } : j)));
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor, working, next?.id, draft, saved?.state, session]);

  const sectionOf = (el: HTMLElement | null) => {
    const i = Number(el?.closest<HTMLElement>("[data-shape-section]")?.dataset.shapeSection ?? NaN);
    return Number.isNaN(i) ? null : i;
  };
  const adapter: CustomizeAdapter | null = active ? {
    object,
    label: `${object[0].toUpperCase()}${object.slice(1)} page`,
    sectionEditor: sectionEditor ? (el, close) => {
      const i = sectionOf(el);
      if (i === null || !page[i] || !draft || !editor) return null;
      return sectionEditor(page[i], (props) => {
        if (saved?.state === "saving" || customize?.workflow?.targets.length) return;
        // A member editing beside a version they set aside edits that saved version (saving puts it back), never a
        // copy of the workspace page: find the section again in it by its component and title, as a queued job does.
        let from = draft, section = refOf(page, i);
        if (shelved && scope === "personal" && !drafts.length && personal?.personalMarkdown) {
          from = personal.personalMarkdown;
          const found = editor.sectionIn(from, object, page[i], page[i].title ?? lens[i]?.title ?? page[i].component);
          if (!found) { setSaved({ state: "failed", message: "That part isn't in your saved version. Switch to Your version to edit it." }); return; }
          section = found;
        }
        const edited = editor.apply(from, { op: "setProps", object, section, props });
        if ("error" in edited) {
          setSaved({ state: "failed", message: edited.error });
          return;
        }
        if (edited.markdown !== from || from !== draft) {
          rememberBase();
          setDrafts((d) => [...d, edited.markdown]);
          setSaved(null);
        }
        close();
      });
    } : undefined,
    detail: recipeTitle,
    scope: personal?.canDecide ? scope : undefined,
    conflict: personal?.conflict,
    versions: personal ? {
      hasPersonal: personal.hasPersonal,
      active: scope === "workspace" ? "workspace" : !personal.hasPersonal || personal.personalActive || editingShelved ? "personal" : "workspace",
      roleLabel: personal.roleLabel,
      canEditWorkspace: personal.canDecide,
      switchable: personal.hasWorkspace,
      // Switching keeps both versions: it sets the person's aside or puts it back, and drops only this session's unsaved edits.
      selectVersion: (v) => {
        if (saved?.state === "saving") return;
        const layerId = personal.layerId;
        if (personal.hasPersonal && layerId && personal.hasWorkspace) {
          clearSession();
          setScope(v === "workspace" && personal.canDecide ? "workspace" : "personal");
          if (personal.personalActive !== (v === "personal")) {
            void session.run(
              (client) => client.mutation(api.workspaceRecipes.setPersonalActive, { object, layerId, active: v === "personal" }),
              () => {},
              (e) => { setSaved({ state: "failed", message: getErrorMessage(e) }); },
            );
          }
        }
      },
      deletePersonal: personal.hasPersonal && personal.layerId ? () => {
        void session.run(
          (client) => client.mutation(api.workspaceRecipes.resetPersonal, { object, layerId: personal.layerId! }),
          () => { clearSession(); setScope("personal"); },
          (e) => { setSaved({ state: "failed", message: getErrorMessage(e) }); },
        );
      } : undefined,
      promote: personal.canDecide && personal.hasPersonal && personal.layerId ? () => {
        void session.run((client) => client.action(api.pageCustomize.promote, { layerId: personal.layerId! }), (r) => {
          if (r.conflict) { setScope("workspace"); setDrafts([]); draftBase.current = personal.revision; setSaved({ state: "failed", message: "Resolve the workspace conflict markers in Customization before promoting." }); }
          else setSaved({ state: r.blocked ? "blocked" : "saved", message: r.blocked ? "Workspace evals failed. Review in Customization." : "Promoted to workspace." });
        }, (e) => { setSaved({ state: "failed", message: getErrorMessage(e) }); });
      } : undefined,
    } : undefined,
    describe: (el) => {
      const i = sectionOf(el);
      if (i === null || !page[i]) return null;
      const s = page[i], l = lens[i];
      const t: CustomizeTarget = {
        sectionId: sectionKey(refOf(page, i)),
        title: s.title ?? l?.title ?? s.component, purpose: l?.purpose, when: `${object === "deal" ? whenText(s) : "shows on this page"}${s.collapsed ? ", starts folded" : ""}`,
        reads: [...new Set([...(l?.settings ?? []).filter((x) => !x.includes(".")), ...(l?.actions.flatMap((a) => a.prompts) ?? [])].map(human))].slice(0, 5),
        does: (s.actions ?? []).map((a) => cleanLabel(a.label)),
        writes: [...new Set(l?.actions.flatMap((a) => a.writes).map(human) ?? [])].slice(0, 6),
      };
      return t;
    },
    submit: (text, el, pointed, images) => {
      if (customize?.workflow?.targets.length) return;
      const i = sectionOf(el);
      const s = i === null ? null : page[i];
      const target = s ? { component: s.component, title: s.title ?? lens[i!]?.title ?? s.component, nth: refOf(page, i!).nth ?? 0 } : null;
      const where = target?.title ?? (/"([^"]+)"/.exec(pointed.split("in the area headed")[1] ?? pointed)?.[1] ?? "Page");
      setJobs((js) => [...js, { id: `${Date.now()}-${js.length}`, request: text, where, pointed, status: "queued", target, images }]);
    },
    jobs,
    undo: () => setDrafts((d) => d.slice(0, -1)),
    reset: clearSession,
    kept: drafts.length,
    pending: jobs.some((j) => j.status === "queued" || j.status === "working"),
    saved,
    save: (accept, targetScope) => void save(accept, targetScope),
  } : null;
  useCustomizeAdapter(adapter, [active, jobs, drafts, markdown, base, recipeId, revision, recipeTitle, saved, object, personal, scope, customize?.workflow, sectionEditor]);

  // Compare like with like: the recipe in force as the browser parses it, not as the server sent it.
  const workspaceMarkdown = personal?.workspaceMarkdown ?? markdown;
  const baseKeys = useMemo(() => new Set((workspaceMarkdown && editor ? pageOf(editor.parseRecipe(workspaceMarkdown).recipe, object) : base).map((s) => JSON.stringify(s))), [editor, workspaceMarkdown, base, object]);
  // Reaching for the pencil changes nothing on the page: a hover loads the editable copy, and its sections can differ
  // from `base` (a custom object's first layout), which would remount a field someone is typing in.
  const shaping = active && Boolean(customize?.customizing || drafts.length || workflowDraft);
  const shownPage = shaping ? page : base;
  // Keep ShapeSection mounted whenever the page can customize, so first pencil hover never remounts section drafts.
  const shape: Shape | null = recipeId && customize ? {
    indexOf: (s) => shownPage.indexOf(s),
    changed: (s) => active && drafts.length > 0 && !baseKeys.has(JSON.stringify(s)),
    fresh: (s) => active && lastFresh.current.has(JSON.stringify(s)),
    stage: null,
  } : null;
  const tree = shaping && parsed ? parsed.tree : layoutTree;
  const provider = (children: ReactNode) => <LayoutTreeContext.Provider value={tree}><ShapeContext.Provider value={shape}>{children}</ShapeContext.Provider></LayoutTreeContext.Provider>;
  return { page: shownPage, provider };
}

/** A section of the record page: findable by customize mode's selector, outlined once this session's edits changed it. */
export function ShapeSection({ section, children }: { section: PageSection; children: ReactNode }) {
  const shape = useShape()!;
  // A section the page draws that its recipe doesn't list (an older recipe's header, products, splits and apps) can't change here.
  if (shape.indexOf(section) < 0) return <>{children}</>;
  const changed = shape.changed(section);
  return (
    <div data-shape-section={shape.indexOf(section)}
      className={cn("relative", changed && "rounded-sm outline outline-2 outline-offset-4 outline-violet-500/70", shape.fresh(section) && "animate-[pulse_1s_ease-out_2]")}>
      {changed && <span data-customize-chrome className="absolute -top-3 right-2 z-10 rounded-full bg-violet-600 px-2 py-px text-[10px] font-medium uppercase text-white shadow">customized</span>}
      {children}
    </div>
  );
}
