"use client";
import { useState, type ReactNode } from "react";
import { useMutation, useQuery } from "convex/react";
import { api } from "../../../../convex/_generated/api";
import type { Id } from "../../../../convex/_generated/dataModel";
import { getErrorMessage } from "@/lib/utils";
import { toast } from "@/lib/toast";
import { PromoteTo, promoteNameOf, promoteTargetOf } from "./personal-versions";

/** Put a person's version of a module's page on everyone's, a role's or a team's: what changes for them, and who sees less of it. */
export function ModuleVersionPromotion({ id, buttonClass, actions }: { id: Id<"modulePageLayers">; buttonClass: string; actions?: ReactNode }) {
  const promote = useMutation(api.modulePages.promote);
  const [open, setOpen] = useState(false);
  const [who, setWho] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const preview = useQuery(api.modulePages.previewPromote, open ? { id, target: promoteTargetOf(who) } : "skip");
  // The choices come from the first look, at everyone: a team's look counts only its members, and the select holds still.
  const [choices, setChoices] = useState(preview);
  if (preview && who === "" && preview !== choices) setChoices(preview);
  const name = promoteNameOf(who, choices);

  function close() { setOpen(false); setWho(""); setMessage(""); }
  async function run() {
    if (!preview?.stamp) return;
    setBusy(true);
    setMessage("");
    try {
      await promote({ id, target: promoteTargetOf(who), stamp: preview.stamp });
      close();
      toast.success(`Promoted to ${name}`);
    } catch (e) { setMessage(getErrorMessage(e)); }
    finally { setBusy(false); }
  }

  return <>
    <div className="flex flex-wrap gap-1.5 sm:justify-end">
      {actions}
      <button type="button" className={buttonClass} aria-expanded={open} disabled={busy} onClick={() => (open ? close() : setOpen(true))}>Promote</button>
    </div>
    {open && <div className="col-span-full space-y-3 border-t border-border pt-3 text-xs">
      <PromoteTo who={who} choices={choices} disabled={busy} onChange={(next) => { setWho(next); setMessage(""); }} />
      <div aria-live="polite" className="space-y-2">
        {preview === undefined ? <p className="text-muted-foreground">Checking what changes for them…</p>
          : !preview || preview.idle ? <p className="text-muted-foreground">{preview?.idle ?? "This version is gone."}</p>
          : !preview.changes.length ? <p className="text-muted-foreground">They already see this page that way.</p>
          : <>
            <ul className="list-disc space-y-0.5 pl-4">{preview.changes.map((says, i) => <li key={i}>{says}</li>)}</ul>
            {preview.clashes > 0 && <p className="text-warning">Their page has its own changes in {preview.clashes === 1 ? "one of these places" : `${preview.clashes} of these places`}. This version replaces them.</p>}
            {preview.lost > 0 && <p className="text-muted-foreground">{preview.lost === 1 ? "One of its changes is" : `${preview.lost} of its changes are`} left out: the module no longer has that part.</p>}
            {preview.people.filter((p) => !p.page || p.without.length > 0 || p.set.length > 0 || p.instead).map((p, i) => <p key={i} className="text-muted-foreground">
              <span className="font-medium text-foreground">{p.who}</span> ({p.memberCount}): {!p.page ? "the module doesn't show them this page." : <>
                {p.without.length > 0 && <>not shown these, because the module keeps them from the role: {p.without.join("; ")}. </>}
                {p.set.length > 0 && <>not changed for them, because {p.setBy} own version of this page is nearer to them: {p.set.join("; ")}. </>}
                {p.instead && <>this takes the place of the {p.instead}&apos;s version they see now{p.also.length > 0 && <>. For them that means: {p.also.join("; ")}</>}.</>}
              </>}
            </p>)}
          </>}
      </div>
      {message && <p role="status">{message}</p>}
      <div className="flex flex-wrap gap-2">
        <button type="button" className={buttonClass} disabled={busy || !preview?.stamp || !preview.changes.length} onClick={() => void run()}>Promote to {name}</button>
        <button type="button" className={buttonClass} disabled={busy} onClick={close}>Cancel</button>
      </div>
    </div>}
  </>;
}
