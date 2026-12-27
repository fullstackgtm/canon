"use client";

/**
 * A module page's side of the pencil (docs/module-page-versions.md): the person's own version of the page, drawn from
 * the draft while they edit it, and the adapter customize mode changes it through. The controls and the code that
 * applies an edit load once the pencil is used.
 */
import { useMemo, useState } from "react";
import type { FunctionReturnType } from "convex/server";
import { api } from "../../../convex/_generated/api";
import type { Node } from "../../../modules/kernel/manifest";
import type { PartEdit, PartLine } from "../../../modules/kernel/pageVersion";
import { useCustomizeAdapter, useCustomizeMode, type CustomizeAdapter } from "@/components/customize/customize-mode";
import { useViewerSession } from "@/components/shell/viewer-session";
import { lazyPart } from "@/lib/lazy-part";
import { getErrorMessage } from "@/lib/utils";

type View = Exclude<NonNullable<FunctionReturnType<typeof api.modules.page>>, { upgrading: unknown }>;
type Ready = View & { page: NonNullable<View["page"]> };

const editorPart = lazyPart(() => import("./page-version-editor"));

const CONFLICT = "The module changed parts of this page that you changed too. Yours are kept.";
const lostNote = (n: number) => (n === 1 ? "One of your changes no longer applies: the module replaced that part." : `${n} of your changes no longer apply: the module replaced those parts.`);

/** The page to draw, and the line that says an upgrade met the person's own changes. */
export function useModulePageVersion(view: Ready): { body: Node[]; notice: React.ReactNode } {
  const session = useViewerSession(), customize = useCustomizeMode();
  const version = view.preview ? null : view.page.version;
  const own = version?.own ?? null;
  // A version set aside isn't on the page, so it isn't changed from it either: the person switches to it first.
  const aside = own !== null && !own.active, edit = aside ? null : version?.edit ?? null;
  const { part: kernel } = editorPart.usePart(edit !== null);
  // Each edit's whole outcome, newest last, and the page they started on.
  const [draft, setDraft] = useState<{ stamp: string; steps: PartLine[][] } | null>(null);
  const [saved, setSaved] = useState<CustomizeAdapter["saved"]>(null);
  const lines = draft?.steps.at(-1) ?? null;
  // What an edit starts from: the draft, else the page as it is drawn.
  const now = useMemo(() => (kernel && edit ? kernel.settle(edit.parts, lines ?? edit.lines, edit.offered) : null), [kernel, edit, lines]);
  const body = (lines && now ? now.body : view.page.body) as Node[];

  function change(e: PartEdit) {
    if (!kernel || !edit || !version || saved?.state === "saving") return;
    const next = kernel.editParts(edit.parts, lines ?? edit.lines, edit.offered, e);
    if ("error" in next) { setSaved({ state: "failed", message: next.error }); return; }
    const step = kernel.linesOf(next);
    setDraft((d) => ({ stamp: d?.stamp ?? version.stamp, steps: [...(d?.steps ?? []), step] }));
    setSaved(null);
  }
  const fail = (e: unknown): undefined => { setSaved({ state: "failed", message: getErrorMessage(e) }); };
  async function save(what: PartLine[], stamp: string) {
    if (!kernel || !version) return;
    setSaved({ state: "saving" });
    await session.run((client) => client.mutation(api.modulePages.save, { module: view.module.slug, page: version.pageId, text: kernel.renderLines(what), stamp }), (r) => {
      setDraft(null);
      setSaved({ state: "saved", message: r.kept ? "Saved just for you." : "Saved. This is the module's own page again." });
    }, fail);
  }
  const clear = (): undefined => { setDraft(null); setSaved(null); };
  const conflicts = own?.active ? version!.conflicts : [];
  const lost = own?.active ? version!.lost : 0;
  const ready = kernel !== null && edit !== null && now !== null;

  useCustomizeAdapter(version ? {
    object: null, direct: true,
    label: view.module.title,
    hint: aside ? "Your version is set aside. Switch to it to change it." : customize?.customizing ? "Click a part to rename, move or hide it." : "Click the pencil, then a part of the page to rename, move or hide it.",
    versions: {
      hasPersonal: own !== null, active: !aside && (own || draft) ? "personal" : "workspace", canEditWorkspace: false, switchable: true,
      beneathLabel: "The module's page",
      conflictNote: [conflicts.length ? CONFLICT : "", lost ? lostNote(lost) : ""].filter(Boolean).join(" "),
      selectVersion: (v) => {
        if (!own || saved?.state === "saving") return;
        clear();
        void session.run((client) => client.mutation(api.modulePages.setActive, { id: own.id, active: v === "personal" }), () => {}, fail);
      },
      deletePersonal: own ? () => void session.run((client) => client.mutation(api.modulePages.reset, { id: own.id }), clear, fail) : undefined,
    },
    conflict: conflicts.length > 0 || lost > 0,
    parts: ready ? <kernel.HiddenParts parts={now.parts} beneath={edit.beneath} conflicts={conflicts} change={change}
      settle={conflicts.length || lost ? () => void save(lines ?? edit.lines, draft?.stamp ?? version.stamp) : undefined} /> : null,
    describe: (el) => {
      const part = now?.parts.find((p) => p.id === el.dataset.shapeSection);
      return part && kernel ? { sectionId: part.id, title: kernel.partName(part), reads: [], does: [], writes: [] } : null;
    },
    sectionEditor: (el, close) => {
      const id = el.dataset.shapeSection;
      return ready && id ? <kernel.PartEditor id={id} parts={now.parts} offered={edit.offered} source={edit.parts} change={change} close={close} error={saved?.state === "failed" ? saved.message : undefined} /> : null;
    },
    submit: () => {},
    jobs: [],
    undo: () => setDraft((d) => (d && d.steps.length > 1 ? { ...d, steps: d.steps.slice(0, -1) } : null)),
    reset: clear,
    kept: draft?.steps.length ?? 0,
    pending: false,
    save: () => { if (draft && lines) void save(lines, draft.stamp); },
    saved,
  } : null, [version, ready, draft, saved, view.module.slug, customize?.customizing]);

  const notice = conflicts.length > 0 || lost > 0 ? (
    <div role="status" className="mb-4 flex flex-wrap items-center justify-between gap-3 border-l-2 border-border bg-muted/40 px-4 py-2 text-sm print:hidden">
      <p>{conflicts.length ? CONFLICT : lostNote(lost)}</p>
      <button type="button" className="underline underline-offset-2" onClick={() => customize?.setCustomizing(true)}>Review</button>
    </div>
  ) : null;
  return { body, notice };
}
