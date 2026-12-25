"use client";

import { useCallback, useEffect, useRef } from "react";
import { usePathname } from "next/navigation";
import { IntegrationGate } from "@/components/integration-gate";
import { useClickPlan } from "@/lib/use-click-plan";
import { useViewerSession } from "./viewer-session";
import { useViewerSnapshot } from "./viewer-snapshot";
import type { ViewerClient, ViewerSession } from "@/lib/viewer-session";
import { List, Loader2, MessageSquare, Plus, SendHorizontal, Trash2, X } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import { cn, getErrorMessage } from "@/lib/utils";
import { formatRelativeTime } from "@/lib/background-activity";
import { askThreadsFor, readAskReply, useAskThreads, type AskDecide, type AskReply, type AskSend, type AskThread } from "@/lib/ask-canon-threads";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { currentAsk, OPEN_ASK_EVENT } from "@/lib/open-ask-canon";
import { lazyPart, PartFailed } from "@/lib/lazy-part";

// The answers, held changes and thread list load when Ask Canon first opens. The sheet and its question box are here, so typing starts at once.
const panelPart = lazyPart(() => import("./ask-canon-panel"));

export const callButton = "inline-flex items-center gap-1 border border-border px-2 py-1 text-xs hover:bg-muted disabled:opacity-50";

/** The thread store waits for a reply or an error. A lost reply to a write must stay an error. */
function askRequest<T>(session: ViewerSession, work: (client: ViewerClient) => Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    void session.run(work, (value) => { resolve(value); }, (cause) => { reject(cause); }).then((outcome) => {
      if (outcome === "cancelled") reject(new Error("The viewer changed."));
    }, reject);
  });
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
  const { part: panel, failed } = panelPart.usePart(open);
  const thread = threads.find((t) => t.id === activeId) ?? null;
  const turns = thread?.turns ?? [];
  const busy = thread?.busy ?? false;
  const running = threads.filter((t) => t.busy).length;
  const draft = thread?.draft ?? "";
  const setDraft = (text: string) => askThreads.setDraft(activeId ?? askThreads.create(), text);
  const session = useViewerSession();
  const { chatgpt: status, plan, loading, name: planName, useClaude } = useClickPlan();
  const send = useCallback<AskSend>((body) => askRequest<AskReply>(session, async (client) => {
    const response = await client.step((signal) => fetch("/api/ask", {
      method: "POST", signal, headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...body, ...(useClaude && { useClaude }), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }),
    }));
    return client.step(() => readAskReply(response));
  }), [session, useClaude]);
  const decide = useCallback<AskDecide>((callId, approve) => askRequest(session, async (client) => {
    try {
      await client.mutation(api.mcpApprovals.decide, { id: callId as Id<"pendingActions">, approve });
    } catch (cause) {
      throw new Error(getErrorMessage(cause));
    }
  }), [session]);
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

  const connected = plan !== null && !lostPlan;
  // ⌘J opens straight into the prompt, also when the connection status lands after the sheet opens.
  useEffect(() => {
    if (open && connected && !listing) promptRef.current?.focus();
  }, [open, connected, listing, activeId]);
  useEffect(() => {
    if (plan) askThreads.setLostPlan(false);
  }, [askThreads, plan]);

  function submit(text: string) {
    // Without its panel a reply, or a change to approve, could not be shown.
    if (!session.isActive() || failed) return;
    const id = activeId ?? askThreads.create();
    if (!text.trim() || askThreads.get().threads.find((t) => t.id === id)?.busy) return;
    void askThreads.ask(id, text, send);
  }

  if (!viewerMatches) return null;
  const act = thread?.mode === "act";
  const focus = thread?.focus;
  const startThread = () => askThreads.create();
  const waiting = <div className="flex-1" aria-busy={!failed}>{failed && <PartFailed name="Ask Canon" />}</div>;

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
              : "Read only. Ask about your records, prepare for a meeting or draft a reply. Canon can’t change records or send messages here."}{connected && ` Runs on your ${planName} plan.`}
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

        {loading ? (
          <div className="flex flex-1 items-center justify-center"><Loader2 className="size-5 animate-spin text-muted-foreground" /></div>
        ) : status === null ? (
          <p role="alert" className="p-4 text-sm text-muted-foreground">Canon couldn&apos;t check your plan. Refresh the page to try again.</p>
        ) : !connected ? (
          panel ? <div className="flex-1 overflow-y-auto"><panel.ConnectPrompt expired={lostPlan || status?.status === "error"} /></div> : waiting
        ) : listing ? (
          panel ? <panel.ThreadList threads={threads} activeId={activeId} /> : waiting
        ) : (
          <>
            {panel ? <panel.Turns thread={thread} busy={busy} send={send} decide={decide} onDraft={(text) => { setDraft(text); promptRef.current?.focus(); }} /> : waiting}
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
                  disabled={busy || failed || !draft.trim()}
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
