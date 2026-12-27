"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useQuery } from "convex/react";
import { useViewerTask } from "@/components/shell/use-viewer-task";
import { useId, useState } from "react";
import { api } from "../../../convex/_generated/api";
import { DEFAULT_IMAGE_REQUEST } from "../../../recipes/imageReferences";
import { SuggestedPrompt, useDealRecordId, usePromptSuggestions } from "./suggested-prompt";
import { useCustomizeMode } from "./customize-mode";
import { getErrorMessage } from "@/lib/utils";
import { isCustomObjectName } from "../../../modules/kernel/reportLanguage";
import { parseRecipe } from "../../../recipes/md/parse";
import { useReferenceImages } from "./use-reference-images";
import { SCOPE_TIERS, scopeTierAvailable, scopeTierLabel, scopedAskQuestion, suggestScopeTier, type ScopeRecord, type ScopeTier } from "./scope-tier";
import { openAskCanon } from "@/lib/open-ask-canon";
import { cn } from "@/lib/utils";
import { ChangeSetDrawer } from "@/components/proposals/change-set-drawer";
import type { Id } from "../../../convex/_generated/dataModel";

export function WorkflowTray() {
  const ctx = useCustomizeMode()!;
  const inputId = useId();
  const pathname = usePathname();
  const dealId = useDealRecordId();
  const target = ctx.adapter?.object ?? routeTarget(pathname);
  // A page that changes itself (a module's) takes the request on the spot, beside its own controls.
  const here = ctx.adapter?.direct ? ctx.adapter : null;
  const suggestions = usePromptSuggestions(ctx.suggestionCache, here ? null : { target });
  const { busy, run, session } = useViewerTask();
  // The pages the last save kept just for this person: they can go to an admin as one change set.
  const [saved, setSaved] = useState<{ layerIds: Id<"pageLayers">[]; summary: string; request: string } | null>(null);
  const [changeSet, setChangeSet] = useState<Id<"workspaceProposals"> | null>(null);
  const [request, setRequest] = useState("");
  const [message, setMessage] = useState("");
  const attachments = useReferenceImages();
  const proposal = ctx.workflow;
  const record = ctx.record;
  const admin = useQuery(api.users.me)?.role === "admin";
  // The tier the person picked, or else the one the request suggests; a picked tier holds until they pick again.
  const [picked, setPicked] = useState<ScopeTier | null>(null);
  const suggestion = suggestScopeTier(request, Boolean(record));
  const wanted = picked ?? suggestion?.tier ?? "page";
  const tier: ScopeTier = scopeTierAvailable(wanted, Boolean(record)) ? wanted : "page";
  const handoff = tier !== "page";
  const canSubmit = handoff
    ? !busy && !!request.trim()
    : !busy && !attachments.pending && (!!request.trim() || attachments.images.length > 0) && !proposal?.targets.length && (here !== null || (!ctx.adapter?.pending && !ctx.adapter?.kept));
  const failed = (cause: unknown): undefined => { setMessage(getErrorMessage(cause)); };
  function submit() {
    if (!canSubmit || !session.isActive()) return;
    // A record action or a workspace change goes to Ask Canon, which runs record methods with canon_call (admitted
    // again, risky ones held for approval) and proposes workspace changes for an admin; the pencil closes so its answer shows.
    if (tier !== "page") {
      openAskCanon(session, { mode: "act", question: scopedAskQuestion(tier, request, { record, admin }) });
      setRequest(""); setPicked(null); attachments.clear();
      ctx.setCustomizing(false);
      return;
    }
    setMessage("");
    const images = attachments.images.map((image) => image.url);
    if (here) {
      here.submit(request.trim() || DEFAULT_IMAGE_REQUEST, null, "", images.length ? images : undefined);
      setRequest(""); attachments.clear();
      return;
    }
    void run((client) => client.action(api.pageCustomize.workflow, {
      request,
      ...(dealId ? { dealId } : {}),
      ...(images.length ? { images, ...(target ? { currentTarget: target } : {}) } : {}),
    }), (plan) => {
      ctx.setWorkflow(plan, plan.targets.flatMap((t) => (parseRecipe(t.markdown).recipe.workspacePages ?? []).filter((p) => p.slug === t.target)));
      attachments.clear();
    }, failed);
  }
  function persist() {
    if (!proposal) return;
    setMessage("");
    void run((client) => client.mutation(api.workspaceRecipes.saveWorkflow, {
      targets: proposal.targets.map((t) => ({
        object: t.target, recipeId: t.recipeId, markdown: t.markdown, baseMarkdown: t.baseMarkdown, layerRevision: t.layerRevision,
      })),
    }), (revisions) => {
      setSaved({ layerIds: [...new Set(revisions.map((r) => r.layerId))], summary: proposal.summary, request });
      ctx.setWorkflow(null);
      setMessage("Saved all pages just for you.");
    }, failed);
  }
  function sendChangeSet() {
    if (!saved) return;
    setMessage("");
    const title = saved.request.trim().replace(/\s+/g, " ").slice(0, 80) || "Workflow pages";
    void run((client) => client.mutation(api.workspaceProposals.create, {
      title, summary: saved.summary, status: "submitted", ...(target ? { sourceContext: { pageTarget: target } } : {}),
      items: saved.layerIds.map((layerId) => ({ kind: "page_layer" as const, layerId, promoteTarget: { kind: "everyone" as const } })),
    }), (id) => {
      setSaved(null);
      setChangeSet(id);
    }, failed);
  }
  return <div className="space-y-2 border-t border-white/10 px-4 py-3 text-xs">
    <ScopeChips tier={tier} record={record} admin={admin} onPick={setPicked} />
    {!picked && suggestion && tier !== "page" && <p className="flex flex-wrap items-center gap-x-2 text-stone-400" data-testid="scope-suggestion">
      <span>{suggestion.reason}.</span>
      <button type="button" onClick={() => setPicked("page")} className="text-emerald-300 underline">Narrow to this page ↺</button>
    </p>}
    <label htmlFor={inputId} className="block font-semibold">{tier === "page" ? here ? "Say what should change on this page" : "Describe how you work" : tier === "record" ? "What should happen to this record?" : "What should change for the workspace?"}</label>
    <SuggestedPrompt id={inputId} rows={3} maxLength={2000} value={request} onValueChange={setRequest}
      onSubmit={submit} attachments={attachments} {...suggestions} disabled={busy || (!handoff && Boolean(proposal?.targets.length))} />
    <button type="button" disabled={!canSubmit} onClick={submit} className={cn("rounded-md px-3 py-1.5 disabled:opacity-50", TIER_STYLE[tier].button)}>
      {busy ? "Working…" : tier === "page" ? here ? "Change this page" : "Shape my pages" : tier === "record" ? "Ask Canon to do it" : admin ? "Ask Canon to set it up" : "Ask Canon to propose it"}
    </button>
    {handoff && <p className="text-stone-500">{tier === "record" ? "Ask Canon runs it on this record as you; risky changes wait for your approval." : admin ? "Ask Canon proposes it; you approve it for everyone." : "Ask Canon proposes it; an admin approves it for everyone."}</p>}
    {proposal && <div className="max-h-[35vh] space-y-2 overflow-y-auto" role="status">
      <p>{proposal.summary}</p>
      {!proposal.dropped.length && proposal.targets.length > 0 && <ul className="space-y-1">{proposal.plan.map((p) => <li key={p.target}><strong>{p.create?.title ?? p.target}</strong> · {p.why}</li>)}</ul>}
      {proposal.targets.map((t) => <Link key={t.target} href={workflowHref(t.target)} onClick={() => ctx.setCustomizing(false)} className="block text-violet-300 underline">{t.created ? "Created" : "Changed"} {t.target}</Link>)}
      <p className="text-stone-500">{proposal.model} · {(proposal.ms / 1000).toFixed(1)}s</p>
      {proposal.targets.length > 0 && <div className="flex gap-3"><button disabled={busy} onClick={() => ctx.setWorkflow(null)}>Undo workflow</button><button disabled={busy} onClick={persist} className="rounded bg-violet-600 px-2 py-1">Save all just for me</button></div>}
      {!proposal.targets.length && <button onClick={() => ctx.setWorkflow(null)}>Try again</button>}
    </div>}
    {message && <p role="status">{message}</p>}
    {saved && !proposal && <div className="flex flex-wrap items-center gap-2">
      <button type="button" disabled={busy} onClick={sendChangeSet} className="rounded-md bg-amber-600 px-2 py-1">Send to admin as change set</button>
      <span className="text-stone-500">{admin ? "Review and apply them for everyone." : "An admin reviews them for everyone."}</span>
    </div>}
    <ChangeSetDrawer id={changeSet} onClose={() => setChangeSet(null)} />
  </div>;
}
// One color per tier, on the editor's dark chrome: green stays with you, blue is this record, amber reaches everyone.
const TIER_STYLE: Record<ScopeTier, { chip: string; button: string }> = {
  page: { chip: "border-emerald-400/50 bg-emerald-500/15 text-emerald-200", button: "bg-violet-600" },
  record: { chip: "border-sky-400/50 bg-sky-500/15 text-sky-200", button: "bg-sky-600" },
  workspace: { chip: "border-amber-400/50 bg-amber-500/15 text-amber-200", button: "bg-amber-600" },
};

/** Who the request changes things for: this page only for you, this record, or the workspace. Always switchable. */
function ScopeChips({ tier, record, admin, onPick }: { tier: ScopeTier; record: ScopeRecord | null; admin: boolean; onPick: (tier: ScopeTier) => void }) {
  return <div role="radiogroup" aria-label="Who this changes" className="flex flex-wrap gap-1.5">
    {SCOPE_TIERS.filter((t) => scopeTierAvailable(t, Boolean(record))).map((t) => (
      <button key={t} type="button" role="radio" aria-checked={t === tier} data-scope-tier={t} onClick={() => onPick(t)}
        className={cn("max-w-full truncate rounded-full border px-2 py-0.5 text-[11px]", t === tier ? cn(TIER_STYLE[t].chip, "font-semibold") : "border-white/15 text-stone-400 hover:text-stone-200")}>
        {scopeTierLabel(t, { record, admin })}
      </button>
    ))}
  </div>;
}

function routeTarget(pathname: string): string | null {
  const [, , area, target, record] = pathname.split("/");
  if (area === "p" && target) return target;
  if (area === "records" && target && record) return target;
  if (area === "accounts" && target) return "account";
  return null;
}

export const workflowHref = (target: string) => ["deal", "account", "contact"].includes(target) ? `/dashboard/${{ deal: "deals", account: "accounts", contact: "contacts" }[target]}` : isCustomObjectName(target) ? `/dashboard/records/${target}` : `/dashboard/p/${target}`;
