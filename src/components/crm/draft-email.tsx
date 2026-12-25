"use client";

import { useState } from "react";
import { Loader2, Sparkles } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import { ConnectPlanLink } from "@/components/connect-plan";
import { useIntegrationAvailable } from "@/components/integration-gate";
import { useViewerTask } from "@/components/shell/use-viewer-task";
import { useClickPlan } from "@/lib/use-click-plan";
import { getErrorMessage } from "@/lib/utils";

type Drafted = { subject: string; body: string };
type Basis = { read: string | null; quote: string | null } | "conversation";

/**
 * Have the person's plan write the message in a box of theirs: the first email, or the answer to a reply that waits
 * (convex/emailDraftActions.ts). `button` starts it, `connect` says what to connect without a plan, and `note` says what
 * the draft came from or why there is none.
 */
export function useEmailDraft({ contactId, channel, answers, written, className, disabled, onDraft }: {
  contactId: string;
  /** A note for them on LinkedIn, not an email. */
  channel?: "linkedin";
  /** When the reply of theirs that waits came in, and this answers it; null for a first email. */
  answers: number | null;
  /** The box holds a message. */
  written: boolean;
  className: string; disabled: boolean;
  onDraft: (made: Drafted) => void;
}) {
  const available = useIntegrationAvailable("chatgpt");
  const { plan, loading, name, click } = useClickPlan();
  const { busy: drafting, run } = useViewerTask();
  const [basis, setBasis] = useState<Basis | null>(null);
  const [problem, setProblem] = useState("");
  /** What they wrote in the reply of `at`, pasted by the person where Canon holds only the subject. A newer reply asks again. */
  const [pasted, setPasted] = useState<{ at: number; text: string } | null>(null);
  const theirs = pasted && pasted.at === answers ? pasted.text : null;

  function draft() {
    setProblem("");
    void run(async (client): Promise<(Drafted & { basis: Basis }) | null> => {
      if (answers !== null) {
        const made = await client.action(api.emailDraftActions.answer, { contactId, ...click, ...(theirs?.trim() ? { theirs } : {}) });
        return "needsTheirs" in made ? null : { ...made, basis: "conversation" };
      }
      const made = await client.action(api.emailDraftActions.firstEmail, { contactId, ...click, ...(channel && { channel }) });
      return { ...made, basis: made };
    }, (made) => {
      if (!made) { if (answers !== null) setPasted((had) => had?.at === answers ? had : { at: answers, text: "" }); return; }
      setBasis(made.basis);
      onDraft(made);
    }, (cause) => { setProblem(getErrorMessage(cause)); });
  }

  return {
    drafting,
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
    </label>}{problem ? <p role="alert" className="text-xs text-destructive">{problem}</p> : basis && written && <p className="text-xs text-muted-foreground">
      {basis === "conversation" ? "Drafted from your conversation with them. Fill in anything left in [brackets]."
        : !basis.read ? "Drafted from this record alone: their website couldn't be read."
          : basis.quote ? <>Drafted from this record and {basis.read}, which says “{basis.quote}”</>
            : `Drafted from this record and ${basis.read}, with no sentence from it to check against.`} Check it before you send it.
    </p>}</>,
  };
}
