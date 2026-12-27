"use client";

/**
 * A module page's side of the pencil (docs/module-page-versions.md): the person's own version of the page, drawn from
 * the draft while they edit it, and the adapter customize mode changes it through. The controls and the code that
 * applies an edit load once the pencil is used.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import type { FunctionReturnType } from "convex/server";
import { api } from "../../../convex/_generated/api";
import type { Node } from "../../../modules/kernel/manifest";
import type { PartEdit, PartLine } from "../../../modules/kernel/pageVersion";
import { useCustomizeAdapter, useCustomizeMode, type CustomizeAdapter, type CustomizeJob } from "@/components/customize/customize-mode";
import { useViewerSession } from "@/components/shell/viewer-session";
import { lazyPart } from "@/lib/lazy-part";
import { getErrorMessage } from "@/lib/utils";

type View = Exclude<NonNullable<FunctionReturnType<typeof api.modules.page>>, { upgrading: unknown }>;
type Ready = View & { page: NonNullable<View["page"]> };

const editorPart = lazyPart(() => import("./page-version-editor"));

const ASIDE = "Your version is set aside. Switch to it to change it.";
const CONFLICT = "This page changed where you had changed it too. Yours are kept.";
const lostNote = (n: number) => (n === 1 ? "One of your changes no longer applies: that part is gone." : `${n} of your changes no longer apply: those parts are gone.`);

/** A change asked for in words, and the part it was asked about. */
type Ask = CustomizeJob & { part: string | null; images?: string[] };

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
  // One request at a time, each on the page as the changes before it left it.
  const [asks, setAsks] = useState<Ask[]>([]);
  const working = asks.some((j) => j.status === "working"), next = asks.find((j) => j.status === "queued");
  const settleAsk = (id: string, said: Partial<Ask>) => setAsks((js) => js.map((j) => (j.id === id ? { ...j, images: undefined, ...said } : j)));
  // The request whose answer counts: Reset, or a switch to another version, takes it back.
  const live = useRef<string | null>(null);
  // What came back, applied to the page as it is by then: the person may have changed it while the model worked.
  const [answer, setAnswer] = useState<{ id: string; edits: PartEdit[]; summary: string; by: string; ms: number; stamp: string } | null>(null);
  useEffect(() => {
    if (!kernel || !edit || !version || working || !next || saved?.state === "saving") return;
    const { stamp } = version;
    live.current = next.id;
    settleAsk(next.id, { status: "working" });
    void session.run((client) => client.action(api.pageCustomize.modulePage, {
      module: view.module.slug, page: version.pageId, text: kernel.renderLines(lines ?? edit.lines), request: next.request, ...(next.part ? { part: next.part } : {}), ...(next.images ? { images: next.images } : {}),
    }), (r) => { if (live.current === next.id) setAnswer({ id: next.id, stamp, ...r }); }, (e): undefined => { settleAsk(next.id, { status: "failed", summary: getErrorMessage(e) }); });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kernel, edit !== null, working, next?.id, saved?.state, session]);
  useEffect(() => {
    if (!answer || !kernel || !edit || !version || saved?.state === "saving") return;
    setAnswer(null);
    const { id, edits, stamp, ...said } = answer;
    if (!draft && stamp !== version.stamp) { settleAsk(id, { ...said, status: "failed", summary: "The page changed in the meantime. Ask again." }); return; }
    const done = kernel.editAll(edit.parts, lines ?? edit.lines, edit.offered, edits);
    if ("error" in done) { settleAsk(id, { ...said, status: "failed", summary: `The page changed in the meantime. ${done.error}` }); return; }
    if (edits.length) {
      setDraft((d) => ({ stamp: d?.stamp ?? version.stamp, steps: [...(d?.steps ?? []), kernel.linesOf(done)] }));
      setSaved(null);
    }
    settleAsk(id, { ...said, status: edits.length ? "done" : "failed" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [answer, kernel, edit, saved?.state]);
  function ask(text: string, part: string | null, images?: string[]) {
    const named = part ? now?.parts.find((p) => p.id === part) : undefined;
    setAsks((js) => [...js, { id: `${Date.now()}-${js.length}`, request: text, where: named && kernel ? kernel.partName(named) : "This page", part,
      ...(aside ? { status: "failed" as const, summary: ASIDE } : { status: "queued" as const, ...(images?.length ? { images } : {}) }) }]);
  }

  const fail = (e: unknown): undefined => { setSaved({ state: "failed", message: getErrorMessage(e) }); };
  async function save(what: PartLine[], stamp: string) {
    if (!kernel || !version) return;
    setSaved({ state: "saving" });
    await session.run((client) => client.mutation(api.modulePages.save, { module: view.module.slug, page: version.pageId, text: kernel.renderLines(what), stamp }), (r) => {
      setDraft(null);
      setSaved({ state: "saved", message: r.kept ? "Saved just for you." : "Saved. This is the page without changes of yours." });
    }, fail);
  }
  const clear = (): undefined => { live.current = null; setDraft(null); setSaved(null); setAsks([]); setAnswer(null); };
  const conflicts = own?.active ? version!.conflicts : [];
  const lost = own?.active ? version!.lost : 0;
  const ready = kernel !== null && edit !== null && now !== null;

  useCustomizeAdapter(version ? {
    object: null, direct: true,
    label: view.module.title,
    hint: aside ? ASIDE : customize?.customizing ? "Click a part to rename, move or hide it, or say what should change." : "Click the pencil, then a part of the page to rename, move or hide it, or say what should change.",
    versions: {
      hasPersonal: own !== null, active: !aside && (own || draft) ? "personal" : "workspace", canEditWorkspace: false, switchable: true,
      beneathLabel: version.beneath,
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
      return ready && id ? <kernel.PartEditor id={id} parts={now.parts} offered={edit.offered} source={edit.parts} change={change} close={close} ask={(text) => { ask(text, id); close(); }} error={saved?.state === "failed" ? saved.message : undefined} /> : null;
    },
    submit: (text, el, _pointed, images) => ask(text, el?.dataset.shapeSection ?? null, images),
    jobs: asks,
    undo: () => setDraft((d) => (d && d.steps.length > 1 ? { ...d, steps: d.steps.slice(0, -1) } : null)),
    reset: clear,
    kept: draft?.steps.length ?? 0,
    pending: working || next !== undefined || answer !== null,
    save: () => { if (draft && lines) void save(lines, draft.stamp); },
    saved,
  } : null, [version, ready, draft, asks, answer, saved, view.module.slug, customize?.customizing]);

  const notice = conflicts.length > 0 || lost > 0 ? (
    <div role="status" className="mb-4 flex flex-wrap items-center justify-between gap-3 border-l-2 border-border bg-muted/40 px-4 py-2 text-sm print:hidden">
      <p>{conflicts.length ? CONFLICT : lostNote(lost)}</p>
      <button type="button" className="underline underline-offset-2" onClick={() => customize?.setCustomizing(true)}>Review</button>
    </div>
  ) : null;
  return { body, notice };
}
