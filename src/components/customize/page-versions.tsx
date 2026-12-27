"use client";
import { useState } from "react";
import { cn } from "@/lib/utils";

/**
 * The pencil tray's "Page versions" shelf: the person's own version of this page and the workspace's (or their role's or team's)
 * sit side by side, and switching between them keeps both. Deleting the person's version is a separate, confirmed step.
 */
export type PageVersion = "personal" | "workspace";
export type PageVersions = {
  /** The person has a saved version of this page, in use or set aside. */
  hasPersonal: boolean;
  /** The selected version when a personal version exists. */
  active: PageVersion;
  /** The person's role or team that has its own version of the page, which is what they see under "Workspace": the closest one. */
  roleLabel?: string | null;
  /** An admin or manager can edit the workspace's page from here. */
  canEditWorkspace: boolean;
  /** False for a page only this person has: there is no workspace version to switch to. */
  switchable: boolean;
  selectVersion: (version: PageVersion) => void;
  deletePersonal?: () => void;
  /** Said for a conflict, in place of the sentence for a recipe's page. */
  conflictNote?: string;
  /** What the version underneath is called, when it isn't the workspace's. */
  beneathLabel?: string;
  promote?: () => void;
};

/** Show the shelf for a personal version, role version, or conflict. */
export const showVersionShelf = (versions: PageVersions | undefined, conflict?: boolean) =>
  Boolean(conflict || (versions && (versions.hasPersonal || versions.roleLabel)));

// The scope chips' colours (workflow-tray.tsx): green stays with you, amber reaches everyone.
const PILL = "inline-flex max-w-full items-center gap-1.5 truncate rounded-full border px-2.5 py-1 text-[11px] font-medium transition-colors";
const IDLE = "border-white/15 text-stone-400 hover:border-white/30 hover:text-stone-200";
const BUTTON = "rounded-md border border-white/15 bg-white/5 px-2.5 py-1 text-[11px] text-stone-200 hover:bg-white/10";

export function PageVersionsShelf({ versions, conflict }: { versions?: PageVersions; conflict?: boolean }) {
  const [confirming, setConfirming] = useState(false);
  if (!showVersionShelf(versions, conflict)) return null;
  const v = versions;
  const workspaceName = v?.roleLabel ? `${v.roleLabel} · Workspace` : v?.beneathLabel ?? "Workspace";
  const status = !v ? null
    : v.active === "personal" && v.hasPersonal ? "Viewing your version"
    : v.roleLabel ? `Viewing ${v.roleLabel} version`
    : v.beneathLabel ? `Viewing ${v.beneathLabel[0].toLowerCase()}${v.beneathLabel.slice(1)}`
    : "Viewing workspace";
  const hint = !v?.hasPersonal ? null
    : !v.switchable ? "This page is only yours."
    : v.active === "workspace" ? (v.beneathLabel ? "Your version is saved." : v.canEditWorkspace ? "Your version is saved. Edits here save for everyone." : "Your version is saved. Editing switches back to it.")
    : null;
  const pills = Boolean(v?.switchable && v.hasPersonal);
  return (
    <section aria-label="Page versions" data-page-versions className="space-y-2 px-4 py-3 text-xs">
      <div className="flex items-baseline justify-between gap-2">
        <p className="text-[10px] font-semibold uppercase tracking-[0.12em] text-stone-500">Page versions</p>
        {status && <p className="truncate text-[11px] text-stone-400" data-version-status>{status}</p>}
      </div>
      {v && pills && (
        <div role="radiogroup" aria-label="Page version" className="flex flex-wrap gap-1.5">
          <button type="button" role="radio" aria-checked={v.active === "personal"} data-version="personal" onClick={() => v.selectVersion("personal")}
            className={cn(PILL, v.active === "personal" ? "border-emerald-400/50 bg-emerald-500/15 text-emerald-200" : IDLE)}>
            <span aria-hidden className={cn("size-1.5 rounded-full", v.active === "personal" ? "bg-emerald-400" : "bg-stone-600")} />
            Your version
            {v.active !== "personal" && <span className="rounded bg-white/10 px-1 text-[10px] font-normal text-stone-300">Saved</span>}
          </button>
          <button type="button" role="radio" aria-checked={v.active === "workspace"} data-version="workspace" onClick={() => v.selectVersion("workspace")}
            className={cn(PILL, v.active === "workspace" ? (v.canEditWorkspace ? "border-amber-400/50 bg-amber-500/15 text-amber-200" : "border-white/40 bg-white/10 text-white") : IDLE)}>
            <span aria-hidden className={cn("size-1.5 rounded-full", v.active === "workspace" ? (v.canEditWorkspace ? "bg-amber-400" : "bg-white") : "bg-stone-600")} />
            {workspaceName}
          </button>
        </div>
      )}
      {hint && <p className="text-[11px] text-stone-500">{hint}</p>}
      {conflict && (
        <p role="status" className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-2 text-amber-200">
          {v?.conflictNote ?? "The workspace page changed since you saved your version. Yours is kept as it was; review it in Customization."}
        </p>
      )}
      {v?.hasPersonal && (v.promote || v.deletePersonal) && (
        <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
          {v.promote && <button type="button" onClick={v.promote} className={BUTTON}>Promote to workspace</button>}
          {v.deletePersonal && (confirming ? <>
            <button type="button" onClick={() => { setConfirming(false); v.deletePersonal!(); }}
              className="rounded-md border border-rose-400/40 bg-rose-500/15 px-2.5 py-1 text-[11px] text-rose-200 hover:bg-rose-500/25">Delete it for good</button>
            <button type="button" onClick={() => setConfirming(false)} className="px-1.5 py-1 text-[11px] text-stone-400 hover:text-white">Keep it</button>
          </> : (
            <button type="button" onClick={() => setConfirming(true)}
              className="ml-auto rounded-md border border-transparent px-2.5 py-1 text-[11px] text-stone-400 hover:border-rose-400/40 hover:bg-rose-500/10 hover:text-rose-200">Delete my version</button>
          ))}
        </div>
      )}
    </section>
  );
}
