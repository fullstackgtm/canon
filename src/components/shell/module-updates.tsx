"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import type { FunctionReturnType } from "convex/server";
import { X } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import { can } from "../../../convex/lib/capabilities";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";
import { lazyPart, PartFailed } from "@/lib/lazy-part";
import { useOptionalQuery } from "@/lib/use-optional-query";
import { cn } from "@/lib/utils";

type Module = FunctionReturnType<typeof api.shell.modules>[number];
/** Customization's own install screen: a download of its own, for the few visits that open it. */
const sheetPart = lazyPart(() => import("@/app/dashboard/customization/recipe-modules"));

const HIDDEN_MAX = 50;
/** Rows shown at once; the rest open in place. */
const SHOWN = 3;

/** What an update that isn't finished means for the person now, or null when none is on its way. */
function progress({ title, upgrade }: Module): string | null {
  if (!upgrade || upgrade.error) return null;
  if (upgrade.phase === "cutover") return `Putting the new version in place. ${title} opens again in a moment.`;
  if (upgrade.phase === "migrate") return `You can read everything in ${title} meanwhile. Changes wait until it is done.`;
  return `${title} keeps working meanwhile.`;
}

/**
 * For whoever may update modules: a module they use has a newer version, what that brings and the way to it; one on its
 * way in; or one that stopped, with the old version still working. Everyone else sees nothing, since they can't act on
 * it. `only`: one module's, on its own pages. Hiding one lasts until its next version, and never hides that an update stopped.
 */
export function ModuleUpdates({ only, className }: { only?: string; className?: string }) {
  const { me, mine } = useViewerSnapshot();
  const mayUpdate = !mine.preview && can(me, "recipes.decide");
  const modules = useOptionalQuery(api.shell.modules, mayUpdate ? {} : "skip");
  const key = `canon-module-updates-hidden:${me.orgId}`;
  const [hidden, setHidden] = useState<string[] | null>(null);
  const [all, setAll] = useState(false);
  const [source, setSource] = useState<string | null>(null);
  const { part, failed } = sheetPart.usePart(source !== null);
  useEffect(() => {
    let saved: unknown = [];
    try { saved = JSON.parse(window.localStorage.getItem(key) ?? "[]"); } catch { /* No storage: hidden until reload. */ }
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setHidden(Array.isArray(saved) ? saved.filter((id): id is string => typeof id === "string") : []);
  }, [key]);
  const idOf = (m: Module) => `${m.slug}@${m.update?.version}`;
  function hide(id: string) {
    const next = [id, ...(hidden ?? [])].slice(0, HIDDEN_MAX);
    setHidden(next);
    try { window.localStorage.setItem(key, JSON.stringify(next)); } catch { /* Hidden until reload. */ }
  }
  const rank = (m: Module) => (m.upgrade?.error ? 0 : m.upgrade ? 1 : 2);
  const rows = !mayUpdate || !modules || !hidden ? [] : modules
    .filter((m) => (only === undefined || m.slug === only) && (m.upgrade || (m.update && !hidden.includes(idOf(m)))))
    .sort((a, b) => rank(a) - rank(b));
  const shown = all ? rows : rows.slice(0, SHOWN);
  return (
    <>
      {rows.length > 0 && (
        <section aria-label="Module updates" className={cn("border border-border bg-muted/30 text-sm", className)}>
          <ul className="divide-y divide-border">
            {shown.map((m) => {
              const stopped = m.upgrade?.error, waiting = progress(m);
              return (
                <li key={m.moduleId} className="flex flex-wrap items-center gap-3 px-3 py-3">
                  <div className="min-w-0 flex-1 basis-48" role={waiting ? "status" : undefined}>
                    <p className="font-medium">{stopped ? `${m.title} couldn’t be updated` : waiting ? `Updating ${m.title}…` : `A new version of ${m.title} is ready`}</p>
                    <p className="text-muted-foreground">{stopped ? `Nothing was lost, and ${m.title} works as it did before.` : waiting ?? m.update?.news[0] ?? "It replaces the version you have. Everything in it stays."}</p>
                    {stopped && <details open={only !== undefined} className="mt-1 text-xs text-muted-foreground"><summary className="cursor-pointer">What went wrong, and what to do</summary><p className="mt-1 break-words">{stopped}</p></details>}
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    {m.update && !waiting && <button type="button" className="view-action view-action-primary shrink-0" aria-label={`${stopped ? "Try again to update" : "Update"} ${m.title}`}
                      onPointerEnter={sheetPart.warm} onFocus={sheetPart.warm} onClick={() => setSource(m.update!.source)}>{stopped ? "Try again" : "Update"}</button>}
                    {stopped && !m.update && <Link className="view-action shrink-0" href="/dashboard/customization?tab=applied">Open Customization</Link>}
                    {!stopped && !waiting && <button type="button" aria-label={`Hide the new version of ${m.title}`} onClick={() => hide(idOf(m))} className="shrink-0 p-1 text-muted-foreground hover:text-foreground"><X className="size-4" /></button>}
                  </div>
                </li>
              );
            })}
          </ul>
          {rows.length > shown.length && <button type="button" className="w-full border-t border-border px-3 py-2 text-left text-muted-foreground hover:text-foreground" onClick={() => setAll(true)}>{rows.length - shown.length} more</button>}
          {source !== null && failed && <div className="border-t border-border px-3 py-2"><PartFailed name="The update" /> <Link className="underline" href="/dashboard/customization?tab=applied">Update it in Customization</Link></div>}
        </section>
      )}
      {source !== null && part && <part.InstallModuleSheet initial={source} onClose={() => setSource(null)} />}
    </>
  );
}
