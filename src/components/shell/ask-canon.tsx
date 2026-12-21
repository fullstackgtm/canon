"use client";

import { ApprovalReview } from "@/components/approval-review";
import { IntegrationGate } from "@/components/integration-gate";

import { Fragment, useCallback, useEffect, useRef, type ReactNode } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useOptionalQuery } from "@/lib/use-optional-query";
import { useViewerSession } from "./viewer-session";
import { useViewerSnapshot } from "./viewer-snapshot";
import type { ViewerClient, ViewerSession } from "@/lib/viewer-session";
import { Check, CheckCheck, List, Loader2, MessageSquare, Plus, SendHorizontal, ShieldAlert, Trash2, X } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import { cn, getErrorMessage } from "@/lib/utils";
import { formatRelativeTime } from "@/lib/background-activity";
import {
  askThreadsFor, changeText, decisionOf, readAskReply, undecided, useAskThreads,
  type AskDecide, type AskReply, type AskSend, type AskSource, type AskThread, type AskTurn, type Decided, type PendingCall,
} from "@/lib/ask-canon-threads";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { ChatgptConnect } from "@/app/dashboard/integrations/chatgpt-card";

import { currentAsk, OPEN_ASK_EVENT, SELLER_PROMPTS } from "@/lib/open-ask-canon";


/** The thread store waits for a reply or an error. A lost reply to a write must stay an error. */
function askRequest<T>(session: ViewerSession, work: (client: ViewerClient) => Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    void session.run(work, (value) => { resolve(value); }, (cause) => { reject(cause); }).then((outcome) => {
      if (outcome === "cancelled") reject(new Error("The viewer changed."));
    }, reject);
  });
}

const callButton = "inline-flex items-center gap-1 border border-border px-2 py-1 text-xs hover:bg-muted disabled:opacity-50";

/** The call as the person reads it before approving: the tool, its action and its arguments. */
function PendingCard({ call, decided, busy, onApprove, onSkip, index }: { call: PendingCall; decided?: Decided; busy: boolean; onApprove(): void; onSkip(): void; index?: number }) {
  const button = callButton;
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
          <button type="button" disabled={busy} onClick={onApprove} className={button}><Check className="size-3.5" /> Retry</button>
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

const RECORD_LINK = /^\/dashboard\/records\/[^/]+\/[^/?#]+$/;

/** Bold and record links only: the server already dropped every other link. */
function inline(text: string, links: ReadonlySet<string>): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /\[([^\]\n]+)\]\(([^)\s]+)\)|\*\*([^*\n]+)\*\*/g;
  let last = 0;
  let key = 0;
  for (const m of text.matchAll(re)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    if (m[3] !== undefined) out.push(<strong key={key++}>{m[3]}</strong>);
    else if (links.has(m[2])) {
      out.push(
        <Link key={key++} href={m[2]} className="underline underline-offset-2 hover:text-primary">
          {m[1]}
        </Link>,
      );
    } else out.push(m[1]);
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

export function Answer({ text, sources = [] }: { text: string; sources?: readonly AskSource[] }) {
  const records = sources.filter(s => RECORD_LINK.test(s.href));
  const links = new Set(records.map(s => s.href));
  const blocks: Array<{ list: boolean; lines: string[] }> = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const item = /^\s*(?:[-*]|\d+\.)\s+(.*)$/.exec(line);
    const list = Boolean(item);
    const last = blocks[blocks.length - 1];
    if (last && last.list === list) last.lines.push(item ? item[1] : line);
    else blocks.push({ list, lines: [item ? item[1] : line] });
  }
  return (
    <div className="space-y-2">
      {blocks.map((b, i) =>
        b.list ? (
          <ul key={i} className="list-disc space-y-1 pl-5">
            {b.lines.map((l, j) => <li key={j}>{inline(l, links)}</li>)}
          </ul>
        ) : (
          <p key={i}>
            {b.lines.map((l, j) => <Fragment key={j}>{j > 0 && <br />}{inline(l, links)}</Fragment>)}
          </p>
        ),
      )}
      {records.length > 0 && (
        <div aria-label="Sources" className="flex flex-wrap gap-1.5">
          {records.map(s => (
            <Link key={s.href} href={s.href} className="max-w-full truncate border border-border px-2 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground">
              {s.object} · {s.title}
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}

function ConnectPrompt({ expired }: { expired: boolean }) {
  return (
    <div className="space-y-3 p-4">
      <p className="text-sm text-muted-foreground">
        {expired ? "Reconnect ChatGPT to continue." : "Connect your ChatGPT plan to ask a question."}{" "}
        When you send a question, ChatGPT may receive relevant records, meetings and messages you can access.
        You can review your draft before sending.
      </p>
      <ChatgptConnect />
    </div>
  );
}

function ThreadList({ threads, activeId }: { threads: readonly AskThread[]; activeId: string | null }) {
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

export function ThreadStatus({ thread }: { thread: AskThread }) {
  if (thread.busy) return <Loader2 className="size-3.5 shrink-0 animate-spin text-primary" aria-label="Running" />;
  if (thread.unseen) return <span className="size-2 shrink-0 rounded-full bg-primary" aria-label="New answer" />;
  return <MessageSquare className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />;
}

export function threadDetail(thread: AskThread): string {
  if (thread.busy) return thread.mode === "act" ? "Working with changes enabled…" : "Reading records…";
  const questions = thread.turns.filter((t) => t.role === "user").length;
  const when = formatRelativeTime(thread.updatedAt);
  const detail = thread.unseen ? `New answer · ${when}` : questions ? `${questions} ${questions === 1 ? "question" : "questions"} · ${when}` : thread.draft ? "Draft" : "Empty";
  return `${thread.mode === "act" ? "Changes enabled" : "Read only"} · ${detail}`;
}

export function useAskSession() {
  const { mine: view, signal } = useViewerSnapshot();
  const askThreads = askThreadsFor(useViewerSession());
  const state = useAskThreads(askThreads);
  const orgId = view?.orgId;
  const scope = view?.scope;
  useEffect(() => {
    if (!signal.aborted) askThreads.scope(orgId && scope ? { orgId, scope } : null);
  }, [askThreads, orgId, scope, signal]);
  const viewerMatches = !!scope && (!state.session || (state.session.scope === scope && state.session.orgId === orgId));
  return { askThreads, state, viewerMatches, preview: !!view?.preview };
}

function AskCanonEnabled() {
  const { askThreads, state, viewerMatches, preview } = useAskSession();
  const { threads, activeId, open, listing, lostPlan } = state;
  const thread = threads.find((t) => t.id === activeId) ?? null;
  const turns = thread?.turns ?? [];
  const busy = thread?.busy ?? false;
  const running = threads.filter((t) => t.busy).length;
  const draft = thread?.draft ?? "";
  const setDraft = (text: string) => askThreads.setDraft(activeId ?? askThreads.create(), text);
  const session = useViewerSession();
  const status = useOptionalQuery(api.chatgptAuth.status);
  const send = useCallback<AskSend>((body) => askRequest<AskReply>(session, async (client) => {
    const response = await client.step((signal) => fetch("/api/ask", {
      method: "POST", signal, headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...body, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }),
    }));
    return client.step(() => readAskReply(response));
  }), [session]);
  const decide = useCallback<AskDecide>((callId, approve) => askRequest(session, async (client) => {
    try {
      await client.mutation(api.mcpApprovals.decide, { id: callId as Id<"pendingActions">, approve });
    } catch (cause) {
      throw new Error(getErrorMessage(cause));
    }
  }), [session]);
  const endRef = useRef<HTMLDivElement>(null);
  const promptRef = useRef<HTMLTextAreaElement>(null);
  const pathname = usePathname();

  // Following a cited record hides the panel; its threads keep running for the next open.
  useEffect(() => {
    askThreads.setOpen(false);
  }, [askThreads, pathname]);

  useEffect(() => {
    if (!viewerMatches) return;
    const onKey = (e: KeyboardEvent) => {
      if (!session.isActive()) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "j") {
        e.preventDefault();
        askThreads.setOpen(!askThreads.get().open);
      }
    };
    const onOpen = (e: Event) => {
      const detail = currentAsk(session, e);
      if (!detail) return;
      const draft = detail.question?.trim() || detail.draft;
      if (draft?.trim() || detail.focus) {
        const mode = !preview && detail.mode === "act" ? "act" : "read";
        askThreads.select(askThreads.create({ mode, draft, focus: detail.focus }));
      } else askThreads.setOpen(true);
      window.setTimeout(() => { if (session.isActive()) promptRef.current?.focus(); }, 0);
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener(OPEN_ASK_EVENT, onOpen);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener(OPEN_ASK_EVENT, onOpen);
    };
  }, [askThreads, viewerMatches, preview, session]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ block: "end" });
  }, [thread?.turns, busy]);

  const connected = status?.status === "connected" && !lostPlan;
  // ⌘J opens straight into the prompt, also when the connection status lands after the sheet opens.
  useEffect(() => {
    if (open && connected && !listing) promptRef.current?.focus();
  }, [open, connected, listing, activeId]);
  useEffect(() => {
    if (status?.status === "connected") askThreads.setLostPlan(false);
  }, [askThreads, status?.status]);

  function submit(text: string) {
    if (!session.isActive()) return;
    const id = activeId ?? askThreads.create();
    if (!text.trim() || askThreads.get().threads.find((t) => t.id === id)?.busy) return;
    void askThreads.ask(id, text, send);
  }

  if (!viewerMatches) return null;
  const act = thread?.mode === "act";
  const focus = thread?.focus;
  const startThread = () => askThreads.create();

  return (
    <Sheet open={open} onOpenChange={(next) => askThreads.setOpen(next)}>
      <SheetContent side="right" data-ask-mode={act ? "act" : "read"} className="w-full gap-0 sm:max-w-md" aria-describedby="ask-canon-desc"
        onOpenAutoFocus={(event) => {
          if (!promptRef.current) return;
          event.preventDefault();
          promptRef.current.focus();
        }}>
        <SheetHeader className="border-b border-border">
          <SheetTitle className="flex items-center gap-2 pr-8">
            <MessageSquare className="size-4" /> Ask Canon
          </SheetTitle>
          <SheetDescription id="ask-canon-desc" className="text-xs">
            {act
              ? "Changes enabled. Routine edits and paid research can run immediately. Risky actions follow your workspace’s approval rules. Closing this panel won’t stop a request."
              : "Read only. Ask about your records, prepare for a meeting or draft a reply. Canon can’t change records or send messages here."}
          </SheetDescription>
          {connected && (
            <div className="flex items-center gap-2 pt-1 text-xs">
              <button type="button" onClick={() => askThreads.setListing(!listing)} aria-expanded={listing}
                className="inline-flex min-w-0 flex-1 items-center gap-1.5 border border-border px-2 py-1 text-left hover:bg-muted">
                <List className="size-3.5 shrink-0" />
                <span className="truncate">{listing ? "Back to thread" : thread?.title ?? "New thread"}</span>
                {threads.length > 1 && <span className="ml-auto shrink-0 text-muted-foreground">{threads.length} threads{running ? ` · ${running} running` : ""}</span>}
              </button>
              <button type="button" onClick={startThread} aria-label="New thread"
                className="inline-flex items-center gap-1 border border-border px-2 py-1 hover:bg-muted">
                <Plus className="size-3.5" /> New
              </button>
            </div>
          )}
        </SheetHeader>

        {status === undefined ? (
          <div className="flex flex-1 items-center justify-center"><Loader2 className="size-5 animate-spin text-muted-foreground" /></div>
        ) : status === null ? (
          <p role="alert" className="p-4 text-sm text-muted-foreground">Canon couldn&apos;t check your ChatGPT connection. Refresh the page to try again.</p>
        ) : !connected ? (
          <div className="flex-1 overflow-y-auto"><ConnectPrompt expired={lostPlan || status?.status === "error"} /></div>
        ) : listing ? (
          <ThreadList threads={threads} activeId={activeId} />
        ) : (
          <>
            <div className="min-w-0 flex-1 space-y-4 overflow-y-auto p-4 text-sm [overflow-wrap:anywhere]" aria-live="polite">
              {!turns.length && !draft && !act && !focus && (
                <div className="space-y-2">
                  <p className="text-muted-foreground">Choose a draft to edit</p>
                  {SELLER_PROMPTS.map(s => (
                    <button key={s.label} type="button" onClick={() => { setDraft(s.draft); promptRef.current?.focus(); }}
                      className="block w-full border border-border px-3 py-2 text-left hover:bg-muted">
                      {s.label}
                    </button>
                  ))}
                </div>
              )}
              {turns.map((t, i) =>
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
            <div className="flex min-w-0 items-center gap-2 border-t border-border px-3 pt-3 text-xs">
              {focus ? (
                <>
                  <span className="min-w-0 flex-1 truncate font-medium" title={focus.title}>{focus.title || focus.object}</span>
                  {!turns.length && <button type="button" className={callButton} onClick={() => askThreads.create()}>
                    <X className="size-3" /> New question
                  </button>}
                  {!preview && !busy && turns.at(-1)?.role === "assistant" && !turns.at(-1)?.error && (
                    <button type="button" className={cn(callButton, "shrink-0")} onClick={() => askThreads.create({ mode: "act",
                      draft: `Create one follow-up task for this ${focus.object} (id ${focus.id}). Check the record and most recent conversation first. Use only a confirmed next step and ask me if anything is missing.` })}>
                      Draft a task
                    </button>
                  )}
                </>
              ) : preview ? <span>Viewing as another member · Read only</span> : (
                <>
                  <span className={cn("font-medium", act && "text-amber-700 dark:text-amber-300")}>{act ? "Changes enabled" : "Read only"}</span>
                  <button type="button" className={cn(callButton, "ml-auto")} disabled={busy} onClick={() => {
                    const mode = act ? "read" : "act";
                    if (activeId && !turns.length) askThreads.setDraftMode(activeId, mode);
                    else askThreads.create({ mode });
                    promptRef.current?.focus();
                  }}>
                    {turns.length ? act ? "New read-only thread" : "New action thread" : act ? "Switch to read only" : "Allow changes"}
                  </button>
                </>
              )}
            </div>
            <form
              className="flex items-end gap-2 p-3"
              onSubmit={(e) => {
                e.preventDefault();
                submit(draft);
              }}
            >
              <textarea
                ref={promptRef}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    submit(draft);
                  }
                }}
                rows={draft.length > 100 ? 5 : 2}
                maxLength={2000}
                placeholder={act ? "Describe the change to make" : "Ask about your CRM"}
                aria-label="Your question"
                className="min-h-0 flex-1 resize-none border border-input bg-background px-3 py-2 text-sm outline-none focus-visible:ring-1 focus-visible:ring-ring"
              />
              <div className="flex flex-col gap-1">
                <button
                  type="submit"
                  disabled={busy || !draft.trim()}
                  aria-label={act ? "Send with changes enabled" : "Send question"}
                  className="inline-flex size-8 items-center justify-center border border-border hover:bg-muted disabled:opacity-50"
                >
                  <SendHorizontal className="size-4" />
                </button>
                {thread && turns.length > 0 && (
                  <button
                    type="button"
                    onClick={() => askThreads.clear(thread.id)}
                    disabled={busy}
                    aria-label="Clear conversation"
                    className="inline-flex size-8 items-center justify-center border border-border text-muted-foreground hover:bg-muted disabled:opacity-50"
                  >
                    <Trash2 className="size-4" />
                  </button>
                )}
              </div>
            </form>
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}

export function AskCanon() {
  const askThreads = askThreadsFor(useViewerSession());
  const { signal } = useViewerSnapshot();
  useEffect(() => {
    const clear = () => askThreads.scope(null);
    signal.addEventListener("abort", clear, { once: true });
    return () => {
      signal.removeEventListener("abort", clear);
      clear();
    };
  }, [askThreads, signal]);
  return <IntegrationGate feature="chatgpt"><AskCanonEnabled /></IntegrationGate>;
}
