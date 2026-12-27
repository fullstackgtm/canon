"use client";
import { useState, type ReactNode } from "react";
import { useAction, useQuery } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { api } from "../../../../convex/_generated/api";
import type { Id } from "../../../../convex/_generated/dataModel";
import { getErrorMessage } from "@/lib/utils";
import { toast } from "@/lib/toast";

type Preview = NonNullable<FunctionReturnType<typeof api.workspaceRecipes.previewPromote>>["previews"][number];

function PermissionPreview({ previews }: { previews: Preview[] }) {
  if (!previews.length) return <p className="text-muted-foreground">Permission preview is unavailable for this draft.</p>;
  const restrictions = previews.filter((role) => role.hiddenActions.length || role.readOnlyFields.length || role.hiddenFields.length);
  if (!restrictions.length) return <p className="text-green-700 dark:text-green-400">All actions and fields allowed</p>;
  return <div className="space-y-3 border border-warning/40 p-3">
    <p className="font-medium text-warning">Some roles have restricted actions or fields</p>
    {restrictions.map((role) => (
      <div key={role.roleKey}>
        <p className="font-medium">{role.roleName} · {role.memberCount} {role.memberCount === 1 ? "member" : "members"}</p>
        <ul className="mt-1 list-disc space-y-0.5 pl-4 text-muted-foreground">
          {role.hiddenActions.map(({ id, label, reason }) => <li key={id}>Hidden action <strong>{label}</strong> ({id}). {reason}</li>)}
          {role.readOnlyFields.length > 0 && <li>Read-only fields · {role.readOnlyFields.map(({ label, apiName }) => label === apiName ? label : `${label} (${apiName})`).join(", ")}</li>}
          {role.hiddenFields.length > 0 && <li>Hidden fields · {role.hiddenFields.map(({ label, apiName }) => label === apiName ? label : `${label} (${apiName})`).join(", ")}</li>}
        </ul>
      </div>
    ))}
  </div>;
}

/** `who` as the select holds it: "" for everyone, `role:<key>` or `team:<id>`. */
export function promoteTargetOf(who: string) {
  const [kind, whose] = [who.slice(0, 4), who.slice(5)];
  return kind === "role" ? { kind: "role" as const, roleKey: whose } : kind === "team" ? { kind: "team" as const, teamId: whose as Id<"teamGroups"> } : { kind: "everyone" as const };
}
type Choices = Pick<NonNullable<FunctionReturnType<typeof api.workspaceRecipes.previewPromote>>, "roles" | "teams">;
export const promoteNameOf = (who: string, choices: Choices | null | undefined) =>
  (who.startsWith("team:") ? choices?.teams.find((t) => `team:${t.teamId}` === who)?.name : choices?.roles.find((r) => `role:${r.roleKey}` === who)?.roleName) ?? "everyone";
const members = (n: number) => `${n} ${n === 1 ? "member" : "members"}`;

/** Whom a version goes to: everyone, a role or a team, each with how many members it reaches. */
export function PromoteTo({ who, choices, disabled, onChange }: { who: string; choices: Choices | null | undefined; disabled: boolean; onChange: (who: string) => void }) {
  return <label className="flex flex-wrap items-center gap-2 font-medium">
    Promote to
    <select value={who} disabled={disabled || !choices} className="max-w-full border border-border bg-background px-2 py-1" onChange={(event) => onChange(event.target.value)}>
      <option value="">Everyone</option>
      {choices?.roles.map((role) => <option key={role.roleKey} value={`role:${role.roleKey}`}>Role: {role.roleName} ({members(role.memberCount)})</option>)}
      {choices?.teams.map((team) => <option key={team.teamId} value={`team:${team.teamId}`}>Team: {team.name} ({members(team.memberCount)})</option>)}
    </select>
  </label>;
}

export function VersionPromotion({ id, diff, buttonClass, actions }: { id: Id<"pageLayers">; diff: string; buttonClass: string; actions?: ReactNode }) {
  const promote = useAction(api.workspaceRecipes.promote);
  const [open, setOpen] = useState(false);
  const [who, setWho] = useState("");
  const [draft, setDraft] = useState<{ markdown: string; baseRevision: number | null; layerRevision: number; stamp: string; blocked: boolean } | null>(null);
  const [showDiff, setShowDiff] = useState(false);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const everyone = useQuery(api.workspaceRecipes.previewPromote, open ? { layerId: id, promoteTarget: { kind: "everyone" } } : "skip");
  const target = promoteTargetOf(who);
  const selected = useQuery(api.workspaceRecipes.previewPromote, open && (who || draft)
    ? { layerId: id, promoteTarget: target, markdown: draft?.markdown } : "skip");
  const preview = who || draft ? selected : everyone;
  const targetName = promoteNameOf(who, everyone);
  const stale = Boolean(draft && preview?.stamp && draft.stamp !== preview.stamp);

  function close() {
    setOpen(false);
    setWho("");
    setDraft(null);
    setMessage("");
  }

  async function run(acceptFailingEvals = false) {
    if (!preview?.stamp) return;
    setBusy(true);
    setMessage("");
    try {
      const result = await promote({ layerId: id, target, stamp: preview.stamp,
        ...(draft ? { markdown: draft.markdown, baseRevision: draft.baseRevision, layerRevision: draft.layerRevision } : {}), acceptFailingEvals });
      if (result.conflict || result.blocked) {
        setDraft(result);
        setMessage(result.conflict ? "Resolve the conflict markers, then promote." : "Recipe evals failed. Review the version before saving anyway.");
      } else {
        close();
        toast.success(`Promoted to ${targetName}`);
      }
    } catch (e) { setMessage(getErrorMessage(e)); }
    finally { setBusy(false); }
  }

  const disabled = busy || !preview?.stamp || stale || draft?.markdown.includes("<<<<<<< yours");
  return <>
    <div className="col-span-full flex flex-wrap gap-1.5 sm:col-span-1 sm:justify-end">
      {actions}
      <button type="button" className={buttonClass} aria-expanded={showDiff} onClick={() => setShowDiff(!showDiff)}>{showDiff ? "Hide diff" : "Show diff"}</button>
      <button type="button" className={buttonClass} aria-expanded={open} disabled={busy} onClick={() => open ? close() : setOpen(true)}>Promote</button>
    </div>
    {showDiff && <pre className="col-span-full max-h-48 overflow-auto whitespace-pre-wrap text-xs">{diff}</pre>}
    {open && <div className="col-span-full space-y-3 border-t border-border pt-3 text-xs">
      <PromoteTo who={who} choices={everyone} disabled={busy} onChange={(next) => { setWho(next); setDraft(null); setMessage(""); }} />
      <div aria-live="polite">
        {preview === undefined ? <p className="text-muted-foreground">Checking role permissions…</p>
          : preview?.stamp ? <PermissionPreview previews={preview.previews} />
          : <p className="text-muted-foreground">This promotion is no longer available.</p>}
      </div>
      {draft && <textarea aria-label="Review promotion markdown" disabled={busy} className="h-64 w-full border bg-background font-mono text-xs"
        value={draft.markdown} onChange={(event) => setDraft({ ...draft, markdown: event.target.value, blocked: false })} />}
      {stale && <p role="status">The page changed during review. Cancel and reopen promotion.</p>}
      {message && <p role="status">{message}</p>}
      <div className="flex flex-wrap gap-2">
        <button type="button" className={buttonClass} disabled={disabled} onClick={() => void run()}>{draft ? "Promote reviewed version" : `Promote to ${targetName}`}</button>
        {draft?.blocked && <button type="button" className={buttonClass} disabled={disabled} onClick={() => void run(true)}>Save anyway</button>}
        <button type="button" className={buttonClass} disabled={busy} onClick={close}>Cancel</button>
      </div>
    </div>}
  </>;
}
