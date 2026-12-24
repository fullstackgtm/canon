"use client";

import { useState } from "react";
import Link from "next/link";
import { useMutation, useQuery } from "convex/react";
import { api } from "../../../../convex/_generated/api";
import { MORE_TOOLS, type NavTool } from "@/components/shell/nav";
import { toast } from "@/lib/toast";
import { cn, getErrorMessage } from "@/lib/utils";
import { SECTION_TONE, pageStage, type StageId } from "./recipe-modules";

const btn = "inline-flex items-center gap-1 border border-border px-2 py-1 text-xs font-medium hover:bg-muted disabled:opacity-50";
const primary = cn(btn, "border-primary bg-primary text-primary-foreground hover:bg-primary/90");
const tag = "inline-flex items-center border border-border px-1.5 py-0.5 text-xs font-medium text-muted-foreground";

/** Reports is a module in Canon's catalog, which shows this page in its place: it is added by installing that. */
const FROM_THE_CATALOG: readonly string[] = ["reports"];

/**
 * Canon's own pages that start off the sidebar (src/components/shell/nav.ts MORE_TOOLS), each on or off it for this
 * workspace (workspace.nav's navShown). A page this deployment can't run, or whose place a module that is on already
 * fills, is left out.
 */
function useBuiltInPages() {
  const nav = useQuery(api.recipeViews.nav);
  const available = useQuery(api.integrationsAvailable.status);
  const modules = useQuery(api.shell.modules);
  const setShown = useMutation(api.recipes.setNavShown);
  const [busy, setBusy] = useState<string | null>(null);
  const taken = new Set((modules ?? []).flatMap((m) => [m.nav?.id, ...m.links.map((l) => l.id), m.moduleId === "@canon/icps" && m.nav ? "icps" : undefined]));
  const runs = (t: NavTool) => {
    if (t.id === "linkedin") return available?.unipile === true;
    if (t.id === "agents") return available?.chatgpt === true;
    if (t.id === "ai-fields") return available?.chatgpt === true || available?.openrouter === true;
    return true;
  };
  const pages = nav && available !== undefined && modules !== undefined
    ? MORE_TOOLS.filter((t) => !FROM_THE_CATALOG.includes(t.id) && !taken.has(t.id) && runs(t)).map((tool) => ({ tool, on: nav.shown.includes(tool.id) }))
    : null;
  const set = (tool: NavTool, shown: boolean) => {
    setBusy(tool.id);
    setShown({ page: tool.id, shown })
      .then(() => toast.success(shown ? `${tool.label} added to the sidebar` : `${tool.label} taken off the sidebar`))
      .catch((cause) => toast.error(getErrorMessage(cause)))
      .finally(() => setBusy(null));
  };
  return { pages, busy, set };
}

/** Applied: the Canon pages this workspace added to its sidebar, one row each, like a module that is on. */
export function AddedPages({ canEdit }: { canEdit: boolean }) {
  const { pages, busy, set } = useBuiltInPages();
  const added = pages?.filter((p) => p.on) ?? [];
  if (!added.length) return null;
  return (
    <ul className="mt-3 divide-y divide-border border border-border bg-card" data-testid="added-pages">
      {added.map(({ tool }) => (
        <li key={tool.id} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 px-4 py-3">
          <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <tool.icon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            <span className="text-sm font-medium">{tool.label}</span>
            <span className={cn(tag, "border-primary text-primary")}>On</span>
            <span className={tag}>Built into Canon</span>
            <span className="text-xs text-muted-foreground">{tool.section} · 1 page</span>
          </span>
          <span className="flex shrink-0 items-center gap-2">
            {canEdit && <button type="button" className={btn} disabled={busy !== null} onClick={() => set(tool, false)}>Take off the sidebar</button>}
            <Link className={primary} href={tool.href}>Open</Link>
          </span>
        </li>
      ))}
    </ul>
  );
}

/**
 * Browse: the Canon pages not on the sidebar yet, as small tiles in the modules grid (CanonModules), sized and styled
 * like a one-page module, each to open or add.
 */
export function AddablePageTiles({ canEdit, stage }: { canEdit: boolean; stage: StageId }) {
  const { pages, busy, set } = useBuiltInPages();
  if (!pages) return null;
  return pages.filter((p) => !p.on && pageStage(p.tool.id) === stage).map(({ tool }) => (
    <li key={tool.id} className={cn("col-span-1 flex min-w-0 flex-col gap-2 border border-t-2 border-border bg-card p-4", SECTION_TONE[tool.section] ?? "border-t-chart-4 text-chart-4")} data-testid="addable-page">
      <span className="flex min-w-0 items-center gap-2 text-sm font-semibold text-foreground"><tool.icon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />{tool.label}</span>
      <p className="text-xs text-muted-foreground">{tool.section} › {tool.label} · built into Canon</p>
      <div className="flex flex-wrap gap-0.5" aria-hidden="true" title="1 page"><span className="h-2 w-1.5 bg-current opacity-80" /></div>
      <p className="text-xs text-foreground">1 page</p>
      <p className="line-clamp-2 text-xs leading-5 text-muted-foreground" title={tool.about}>{tool.about}</p>
      <div className="mt-auto flex flex-wrap items-center justify-end gap-2 pt-1">
        <Link className={btn} href={tool.href}>Open</Link>
        {canEdit && <button type="button" className={primary} disabled={busy !== null} data-testid={`add-page-${tool.id}`} onClick={() => set(tool, true)}>{busy === tool.id ? "Adding…" : "Add to sidebar"}</button>}
      </div>
    </li>
  ));
}
