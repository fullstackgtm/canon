"use client";

import { useEffect, useRef, useState } from "react";
import { Loader2, Sparkles } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import { ConnectPlanLink } from "@/components/connect-plan";
import { useIntegrationAvailable } from "@/components/integration-gate";
import { useViewerTask } from "@/components/shell/use-viewer-task";
import { useClickPlan } from "@/lib/use-click-plan";
import { getErrorMessage } from "@/lib/utils";
import type { DraftSource } from "../../../convex/lib/email/history";
import { SourceLine } from "./last-note";

type Drafted = { subject: string; body: string };
/** What it was written from: entries on the person's timeline, the reply it answers among them, and their site. */
type Basis = { sources: readonly DraftSource[]; read: string | null; quote: string | null; /** Who it was written to: a deal's box can turn to someone else. */ to: string };

/**
 * Have the person's plan write the message in a box of theirs: the one that fits what happened with them last, or the
 * answer to a reply that waits (convex/emailDraftActions.ts). `button` starts it, `connect` says what to connect without a plan, and `note` says what
 * the draft came from or why there is none.
 */
export function useEmailDraft({ contactId, dealId, about, channel, answers: waiting, written, className, disabled, onDraft }: {
  contactId: string;
  /** The deal it is written on. */
  dealId?: string;
  /** The call or meeting they came from to write about. */
  about?: string;
  /** A note for them on LinkedIn, not an email. */
  channel?: "linkedin";
  /** When the reply of theirs that waits came in, and this answers it; null when none does. */
  answers: number | null;
  /** The box holds a message. */
  written: boolean;
  className: string; disabled: boolean;
  onDraft: (made: Drafted) => void;
}) {
  // Coming from a call or meeting, they write about that, not to the reply.
  const answers = about ? null : waiting;
  const available = useIntegrationAvailable("chatgpt");
  const { plan, loading, name, click } = useClickPlan();
  const { busy: drafting, run } = useViewerTask();
  const [basis, setBasis] = useState<Basis | null>(null);
  const [problem, setProblem] = useState("");
  /** What they wrote in the reply of `at`, pasted by the person where Canon holds only the subject. A newer reply asks again. */
  const [pasted, setPasted] = useState<{ at: number; text: string } | null>(null);
  const now = useRef(contactId);
  useEffect(() => { now.current = contactId; }, [contactId]);
  const theirs = pasted && pasted.at === answers ? pasted.text : null;

  function draft() {
    setProblem("");
    const asked = { contactId, ...click, ...(dealId && { dealId }), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone };
    void run(async (client): Promise<(Drafted & { basis: Basis }) | null> => {
      if (answers !== null) {
        const made = await client.action(api.emailDraftActions.answer, { ...asked, ...(theirs?.trim() ? { theirs } : {}) });
        return "needsTheirs" in made ? null : { ...made, basis: { sources: made.sources, read: null, quote: null, to: contactId } };
      }
      const made = await client.action(api.emailDraftActions.firstEmail, { ...asked, ...(channel && { channel }), ...(about && { about }) });
      return { ...made, basis: { ...made, to: contactId } };
    }, (made) => {
      if (contactId !== now.current) return;
      if (!made) { if (answers !== null) setPasted((had) => had?.at === answers ? had : { at: answers, text: "" }); return; }
      setBasis(made.basis);
      onDraft(made);
    }, (cause) => { setProblem(getErrorMessage(cause)); });
  }

  return {
    drafting,
    /** The box turned to someone else: what was drafted from the first person's conversations never goes to them. */
    stale: basis !== null && basis.to !== contactId,
    /** The box was emptied, so nothing in it is a draft. */
    clear: () => { setBasis(null); setProblem(""); setPasted(null); },
    connect: available && !loading && !plan && (
      <p className="text-sm text-muted-foreground"><ConnectPlanLink /> to have it draft the {answers ? "answer" : "message"}, or write it yourself.</p>
    ),
    button: available && plan && (
      <button type="button" className={className} disabled={disabled || drafting || (theirs !== null && !theirs.trim())} onClick={draft} data-testid="draft-email">
        {drafting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />} {drafting ? "Drafting…" : `${written ? "Draft again" : answers ? "Draft an answer" : "Draft"} with ${name}`}
      </button>
    ),
    note: <>{answers !== null && plan && theirs !== null && <label className="grid gap-1 text-sm">What they wrote
      <span className="text-xs text-muted-foreground">Canon doesn&apos;t read this mailbox&apos;s messages, so it has only the subject. Paste their reply to draft an answer from it. It isn&apos;t saved.</span>
      <textarea className="min-h-20 w-full border border-input bg-background px-2 py-1.5 text-base sm:text-sm" value={theirs} maxLength={3000} onChange={(e) => setPasted({ at: answers, text: e.target.value })} />
    </label>}{problem ? <p role="alert" className="text-xs text-destructive">{problem}</p> : basis && written && <div className="space-y-1 text-xs text-muted-foreground" data-testid="draft-basis">
      {basis.sources.length > 0 && <p>Drafted from:</p>}
      {basis.sources.length > 0 && <ul className="space-y-1">{basis.sources.map((s) => <li key={`${s.at}${s.label}`}><SourceLine source={s} /></li>)}</ul>}
      {basis.read && basis.quote ? <p>{basis.sources.length ? "And from" : "Drafted from this record and"} {basis.read}, which says “{basis.quote}”</p>
        : !basis.sources.length && <p>{basis.read ? `Drafted from this record and ${basis.read}, with no sentence from it to check against.` : "Drafted from this record alone: their website couldn't be read."}</p>}
      <p>Check it before you send it, and fill in anything left in [brackets].</p>
    </div>}</>,
  };
}
