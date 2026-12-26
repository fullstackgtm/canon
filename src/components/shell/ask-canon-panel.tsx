"use client";

import { useEffect, useRef } from "react";
import { Check, CheckCheck, Loader2, ShieldAlert, Trash2, X } from "lucide-react";
import { ApprovalReview } from "@/components/approval-review";
import { ConnectPlan, usePlanNames } from "@/components/connect-plan";
import {
  askThreadsFor, changeText, decisionOf, undecided,
  type AskDecide, type AskSend, type AskThread, type AskTurn, type Decided, type PendingCall,
} from "@/lib/ask-canon-threads";
import { SELLER_PROMPTS } from "@/lib/open-ask-canon";
import { cn } from "@/lib/utils";
import { Answer } from "./ask-answer";
import { callButton, ThreadStatus, threadDetail } from "./ask-canon";
import { useViewerSession } from "./viewer-session";

/** The call as the person reads it before approving: the tool, its action and its arguments. */
function PendingCard({ call, decided, busy, onApprove, onSkip, index }: { call: PendingCall; decided?: Decided; busy: boolean; onApprove(): void; onSkip(): void; index?: number }) {
  return (
    <div className={cn("space-y-2 border border-border p-2", index === undefined && "mt-2")} data-held-call={call.id}>
      <p className="flex items-center gap-1.5 text-xs font-medium">
        <ShieldAlert className="size-3.5" /> {index === undefined ? "Requested change" : `Change ${index + 1}`}
      </p>
      <ApprovalReview call={call} />
      {decided === "approving" ? (
        <p className="flex items-center gap-1.5 text-xs text-muted-foreground"><Loader2 className="size-3.5 animate-spin" /> Running…</p>
      ) : decided === "authorized" || decided === "unconfirmed" ? (
        <div className="flex items-center gap-2">
          <p className="text-xs text-muted-foreground">{decided === "unconfirmed"
            ? "Approved. The change may have run. Check the record before retrying."
            : "Approved, but it hasn't run yet."}</p>
          <button type="button" disabled={busy} onClick={onApprove} className={callButton}><Check className="size-3.5" /> Retry</button>
        </div>
      ) : decided ? (
        <p className="text-xs text-muted-foreground">
          {decided === "approved" ? "Approved and run."
            : decided === "failed" ? "This action did not apply. Other changes may have succeeded."
            : decided === "unknown" ? "Approved. It may or may not have applied: check the record before asking again."
            : decided === "expired" ? "This approval expired before it ran. Ask again to request this change."
            : "Skipped this action."}
        </p>
      ) : (
        <div className="flex gap-2">
          <button type="button" disabled={busy} onClick={onApprove}
            className="inline-flex items-center gap-1 border border-border px-2 py-1 text-xs hover:bg-muted disabled:opacity-50">
            <Check className="size-3.5" /> Approve
          </button>
          <button type="button" disabled={busy} onClick={onSkip}
            className="inline-flex items-center gap-1 border border-border px-2 py-1 text-xs text-muted-foreground hover:bg-muted disabled:opacity-50">
            <X className="size-3.5" /> Skip
          </button>
        </div>
      )}
    </div>
  );
}

/**
 * A turn's held calls. One reads as before; several are a change set: each call with its own Approve and Skip, and
 * Approve all, which decides and runs each still-undecided call in order through the same route its own Approve uses.
 */
function HeldCalls({ turn, busy, onApprove, onSkip, onApproveAll }: {
  turn: AskTurn; busy: boolean; onApprove(call: PendingCall): void; onSkip(call: PendingCall): void; onApproveAll(): void;
}) {
  const held = turn.held ?? [];
  if (held.length === 1) {
    const call = held[0];
    return <PendingCard call={call} decided={decisionOf(turn, call.id)} busy={busy} onApprove={() => onApprove(call)} onSkip={() => onSkip(call)} />;
  }
  const open = undecided(turn).length;
  const count = (...states: Decided[]) => held.filter(call => states.some(state => decisionOf(turn, call.id) === state)).length;
  return (
    <div className="mt-2 space-y-2 border border-border p-2" aria-label="Change set">
      <p className="text-xs font-medium" role="status">
        {open} waiting · {count("authorized")} approved but pending · {count("approved")} ran · {count("failed", "expired", "skipped")} did not apply · {count("unknown", "unconfirmed")} uncertain
      </p>
      {held.map((call, i) => (
        <PendingCard key={call.id} index={i} call={call} decided={decisionOf(turn, call.id)} busy={busy}
          onApprove={() => onApprove(call)} onSkip={() => onSkip(call)} />
      ))}
      {open > 0 && <>
        <p className="text-[11px] text-muted-foreground">Waiting actions run in order. If one fails, the others still run. Earlier changes stay in place.</p>
        <button type="button" disabled={busy} onClick={onApproveAll} className={callButton}>
          <CheckCheck className="size-3.5" /> Approve all {open} waiting
        </button>
      </>}
    </div>
  );
}

export function ConnectPrompt({ expired }: { expired: boolean }) {
  const planNames = usePlanNames();
  return (
    <div className="space-y-3 p-4">
      <p className="text-sm text-muted-foreground">
        {expired ? "Reconnect your plan to continue." : `Connect your ${planNames} to ask a question.`}{" "}
        When you send a question, the AI you connect may receive relevant records, meetings and messages you can access.
        You can review your draft before sending.
      </p>
      <ConnectPlan />
    </div>
  );
}

export function ThreadList({ threads, activeId }: { threads: readonly AskThread[]; activeId: string | null }) {
  const askThreads = askThreadsFor(useViewerSession());
  const sorted = [...threads].sort((a, b) => b.updatedAt - a.updatedAt);
  return (
    <div className="flex-1 overflow-y-auto p-2 text-sm">
      {sorted.length === 0 && <p className="px-2 py-6 text-center text-muted-foreground">No threads yet.</p>}
      {sorted.map((t) => (
        <div key={t.id} className={cn("group flex items-center gap-2 px-2 py-2 hover:bg-muted", t.id === activeId && "bg-muted")}>
          <button type="button" className="flex min-w-0 flex-1 items-center gap-2 text-left" onClick={() => askThreads.select(t.id)}>
            <ThreadStatus thread={t} />
            <span className="min-w-0 flex-1">
              <span className="block truncate">{t.title}</span>
              <span className="block text-[11px] text-muted-foreground">{threadDetail(t)}</span>
            </span>
          </button>
          <button type="button" disabled={t.busy} aria-label={`Delete thread ${t.title}`} onClick={() => askThreads.remove(t.id)}
            className="inline-flex size-7 shrink-0 items-center justify-center text-muted-foreground opacity-0 hover:text-foreground focus-visible:opacity-100 group-hover:opacity-100">
            <Trash2 className="size-3.5" />
          </button>
        </div>
      ))}
    </div>
  );
}

/** A thread's turns, or the drafts to start one from. */
export function Turns({ thread, busy, send, decide, onDraft }: {
  thread: AskThread | null; busy: boolean; send: AskSend; decide: AskDecide; onDraft(draft: string): void;
}) {
  const askThreads = askThreadsFor(useViewerSession());
  const turns = thread?.turns;
  const act = thread?.mode === "act";
  const focus = thread?.focus;
  const endRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    endRef.current?.scrollIntoView({ block: "end" });
  }, [turns, busy]);
  return (
    <div className="min-w-0 flex-1 space-y-4 overflow-y-auto p-4 text-sm [overflow-wrap:anywhere]" aria-live="polite">
      {!turns?.length && !thread?.draft && !act && !focus && (
        <div className="space-y-2">
          <p className="text-muted-foreground">Choose a draft to edit</p>
          {SELLER_PROMPTS.map(s => (
            <button key={s.label} type="button" onClick={() => onDraft(s.draft)}
              className="block w-full border border-border px-3 py-2 text-left hover:bg-muted">
              {s.label}
            </button>
          ))}
        </div>
      )}
      {turns?.map((t, i) =>
        t.role === "user" ? (
          <div key={i} className="ml-8 bg-muted px-3 py-2">
            <p className="whitespace-pre-wrap">{t.content}</p>
            {!act && !busy && <button type="button" className="mt-1 text-xs text-muted-foreground hover:underline"
              onClick={() => askThreads.create({ focus, draft: t.content })}>Edit in new thread</button>}
          </div>
        ) : (
          <div key={i} className={cn("mr-4", t.error && "text-destructive")}>
            <Answer text={t.content} sources={t.sources} />
            {act && !!t.held?.length && thread && (
              <HeldCalls turn={t} busy={busy}
                onApprove={(call) => void askThreads.approve(thread.id, call, send, decide)}
                onSkip={(call) => void askThreads.skip(thread.id, call, decide)}
                onApproveAll={() => void askThreads.approveAll(thread.id, t, send, decide)} />
            )}
            {!!t.changes?.length && (
              <p className="mt-2 text-xs text-muted-foreground">Action results · {t.changes.map(changeText).join(" · ")}</p>
            )}
          </div>
        ),
      )}
      {busy && (
        <div className="flex items-center gap-2 text-muted-foreground">
          <Loader2 className="size-4 animate-spin" />
          {act ? "Working on it… If you switch workspaces or your access changes, check the record before retrying." : "Working on it…"}
        </div>
      )}
      <div ref={endRef} />
    </div>
  );
}
