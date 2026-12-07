"use client";

import { IntegrationGate } from "@/components/integration-gate";

import { Fragment, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useMutation, useQuery } from "convex/react";
import { Check, CheckCheck, List, Loader2, MessageSquare, Plus, SendHorizontal, ShieldAlert, Trash2, X } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import { cn, getErrorMessage } from "@/lib/utils";
import { formatRelativeTime } from "@/lib/background-activity";
import {
  askThreads, changeText, decisionOf, undecided, useAskThreads,
  type AskDecide, type AskReply, type AskSend, type AskThread, type AskTurn, type Decided, type PendingCall,
} from "@/lib/ask-canon-threads";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { ChatgptConnect } from "@/app/dashboard/integrations/chatgpt-card";

import { OPEN_ASK_EVENT, type OpenAskDetail } from "@/lib/open-ask-canon";

/** Opens the panel from anywhere: openAskCanon() in lib/open-ask-canon.ts. */
export { OPEN_ASK_EVENT };

async function post(body: Record<string, unknown>): Promise<AskReply> {
  const response = await fetch("/api/ask", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const reply = (await response.json().catch(() => null)) as { status?: AskReply["status"]; error?: string } | null;
  if (reply?.status) return reply as AskReply;
  return { status: "error", message: reply?.error ?? `Ask Canon failed (${response.status}).` };
}

const callButton = "inline-flex items-center gap-1 border border-border px-2 py-1 text-xs hover:bg-muted disabled:opacity-50";

/** The call as the person reads it before approving: the tool, its action and its arguments. */
function PendingCard({ call, decided, busy, onApprove, onSkip, index }: { call: PendingCall; decided?: Decided; busy: boolean; onApprove(): void; onSkip(): void; index?: number }) {
  // Every argument, however long: a person approves only what they can read (mcpApprovals.hold caps a call at 100 KB).
  const args = JSON.stringify(call.args, null, 2);
  const button = callButton;
  return (
    <div className={cn("space-y-2 border border-border p-2", index === undefined && "mt-2")} data-held-call={call.id}>
      <p className="flex items-center gap-1.5 text-xs font-medium">
        <ShieldAlert className="size-3.5" /> {index === undefined ? "Needs your approval: " : `${index + 1}. `}{call.tool}{call.action ? ` ${call.action}` : ""}
      </p>
      <pre className="max-h-60 overflow-auto bg-muted p-2 font-mono text-[11px] whitespace-pre-wrap break-all">{args}</pre>
      {decided === "approving" ? (
        <p className="flex items-center gap-1.5 text-xs text-muted-foreground"><Loader2 className="size-3.5 animate-spin" /> Running…</p>
      ) : decided === "authorized" ? (
        <div className="flex items-center gap-2">
          <p className="text-xs text-muted-foreground">Approved, but it hasn&apos;t run yet.</p>
          <button type="button" disabled={busy} onClick={onApprove} className={button}><Check className="size-3.5" /> Retry</button>
        </div>
      ) : decided ? (
        <p className="text-xs text-muted-foreground">
          {decided === "approved" ? "Approved and run."
            : decided === "failed" ? "Approved, but it did not apply. Nothing changed."
            : decided === "unknown" ? "Approved. It may or may not have applied: check the record before asking again."
            : decided === "expired" ? "This approval expired before it ran. Nothing changed; ask again to redo it."
            : "Skipped. Nothing was changed."}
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
  return (
    <div className="mt-2 space-y-2 border border-border p-2" aria-label="Change set">
      <div className="flex flex-wrap items-center gap-2">
        <p className="flex flex-1 items-center gap-1.5 text-xs font-medium">
          <ShieldAlert className="size-3.5" /> Change set: {held.length} calls need your approval
        </p>
        {open > 0 && (
          <button type="button" disabled={busy} onClick={onApproveAll} className={callButton}>
            <CheckCheck className="size-3.5" /> Approve all{open < held.length ? ` ${open}` : ""}
          </button>
        )}
      </div>
      <p className="text-[11px] text-muted-foreground">Each runs on its own, in this order, once you approve it.</p>
      {held.map((call, i) => (
        <PendingCard key={call.id} index={i} call={call} decided={decisionOf(turn, call.id)} busy={busy}
          onApprove={() => onApprove(call)} onSkip={() => onSkip(call)} />
      ))}
    </div>
  );
}

const STARTERS = [
  "Which open deals close this month?",
  "Who are the contacts at our biggest accounts?",
  "Log a note on my last meeting's account with the next steps from it",
];

const RECORD_LINK = /^\/dashboard\/records\/[^/]+\/[^/?#]+$/;

/** Bold and record links only: the server already dropped every other link. */
function inline(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /\[([^\]\n]+)\]\(([^)\s]+)\)|\*\*([^*\n]+)\*\*/g;
  let last = 0;
  let key = 0;
  for (const m of text.matchAll(re)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    if (m[3] !== undefined) out.push(<strong key={key++}>{m[3]}</strong>);
    else if (RECORD_LINK.test(m[2])) {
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

export function Answer({ text }: { text: string }) {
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
            {b.lines.map((l, j) => <li key={j}>{inline(l)}</li>)}
          </ul>
        ) : (
          <p key={i}>
            {b.lines.map((l, j) => <Fragment key={j}>{j > 0 && <br />}{inline(l)}</Fragment>)}
          </p>
        ),
      )}
    </div>
  );
}

function ConnectPrompt({ expired }: { expired: boolean }) {
  return (
    <div className="space-y-3 p-4">
      <p className="text-sm text-muted-foreground">
        {expired
          ? "Your ChatGPT session is no longer connected."
          : "Ask Canon runs on your own ChatGPT plan, so Canon never pays for your questions."}{" "}
        Connect ChatGPT to start asking.
      </p>
      <ChatgptConnect />
    </div>
  );
}

function ThreadList({ threads, activeId }: { threads: readonly AskThread[]; activeId: string | null }) {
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
          <button type="button" aria-label={`Delete thread ${t.title}`} onClick={() => askThreads.remove(t.id)}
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
  if (thread.busy) return "Working on it…";
  const questions = thread.turns.filter((t) => t.role === "user").length;
  const when = formatRelativeTime(thread.updatedAt);
  if (thread.unseen) return `New answer · ${when}`;
  return questions ? `${questions} ${questions === 1 ? "question" : "questions"} · ${when}` : "Empty";
}

function AskCanonEnabled() {
  const { threads, activeId, open, listing, lostPlan } = useAskThreads();
  const thread = threads.find((t) => t.id === activeId) ?? null;
  const turns = thread?.turns ?? [];
  const busy = thread?.busy ?? false;
  const running = threads.filter((t) => t.busy).length;
  const draft = thread?.draft ?? "";
  const setDraft = (text: string) => askThreads.setDraft(activeId ?? askThreads.create(), text);
  // A question typed in ⌘K, sent once the connection status is known; the tick re-runs that check.
  const pending = useRef<{ question: string; orgId: string | undefined } | null>(null);
  const [pendingTick, setPendingTick] = useState(0);
  const approval = useMutation(api.mcpApprovals.decide);
  const status = useQuery(api.chatgptAuth.status);
  // The active workspace: threads belong to one, so switching drops them and any reply still in flight.
  const orgId = useQuery(api.users.me)?.orgId;
  const orgRef = useRef(orgId);
  // The store names the workspace each run started in; a switch drops the threads and any late reply (lib/ask-canon-threads.ts).
  const send = useCallback<AskSend>(
    (body) => post(body).catch((cause: unknown) => ({ status: "error" as const, message: getErrorMessage(cause) })),
    [],
  );
  const decide = useCallback<AskDecide>(async (callId, approve) => {
    try {
      await approval({ id: callId as Id<"pendingActions">, approve });
    } catch (cause) {
      throw new Error(getErrorMessage(cause));
    }
  }, [approval]);
  const endRef = useRef<HTMLDivElement>(null);
  const promptRef = useRef<HTMLTextAreaElement>(null);
  const pathname = usePathname();

  // Following a cited record hides the panel; its threads keep running for the next open.
  useEffect(() => {
    askThreads.setOpen(false);
  }, [pathname]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "j") {
        e.preventDefault();
        askThreads.setOpen(!askThreads.get().open);
      }
    };
    // The ⌘K palette opens Ask and sends what was typed there, in a new thread. A draft (the pencil, a record's
    // Actions & rules) starts a new thread with it typed in, for the person to finish and send.
    const onOpen = (e: Event) => {
      const detail = (e as CustomEvent<OpenAskDetail | undefined>).detail;
      const question = detail?.question?.trim();
      const draft = detail?.draft;
      if (question) {
        pending.current = { question, orgId: orgRef.current };
        setPendingTick((n) => n + 1);
      } else if (draft?.trim()) askThreads.setDraft(askThreads.create(), draft);
      askThreads.setOpen(true);
      window.setTimeout(() => promptRef.current?.focus(), 0);
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener(OPEN_ASK_EVENT, onOpen);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener(OPEN_ASK_EVENT, onOpen);
    };
  }, []);

  useEffect(() => {
    endRef.current?.scrollIntoView({ block: "end" });
  }, [thread?.turns, busy]);

  useEffect(() => {
    orgRef.current = orgId;
    if (orgId) askThreads.scope(orgId);
  }, [orgId]);

  const connected = status?.status === "connected" && !lostPlan;
  // ⌘J opens straight into the prompt, also when the connection status lands after the sheet opens.
  useEffect(() => {
    if (open && connected && !listing) promptRef.current?.focus();
  }, [open, connected, listing, activeId]);
  useEffect(() => {
    if (status?.status === "connected") askThreads.setLostPlan(false);
  }, [status?.status]);

  useEffect(() => {
    const queued = pending.current;
    if (queued === null || status === undefined) return;
    pending.current = null;
    // Asked in another workspace before the switch: never send it here.
    if (queued.orgId !== orgId) return;
    const { question } = queued;
    const id = askThreads.create();
    // Without a connection, keep the question as the draft for after they connect.
    if (connected) void askThreads.ask(id, question, send);
    else askThreads.setDraft(id, question);
  }, [pendingTick, status, connected, send, orgId]);

  function submit(text: string) {
    const id = activeId ?? askThreads.create();
    if (!text.trim() || askThreads.get().threads.find((t) => t.id === id)?.busy) return;
    void askThreads.ask(id, text, send);
  }

  function startThread() {
    askThreads.create();
  }

  return (
    <Sheet open={open} onOpenChange={(next) => askThreads.setOpen(next)}>
      <SheetContent side="right" className="w-full gap-0 sm:max-w-md" aria-describedby="ask-canon-desc"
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
            Ask about or change your accounts, people, deals, meetings and conversations, as you could through Canon&apos;s MCP. It acts as you; deletes and other risky changes wait for your approval. Closing this panel keeps it working.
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
        ) : !connected ? (
          <div className="flex-1 overflow-y-auto"><ConnectPrompt expired={lostPlan || status?.status === "error"} /></div>
        ) : listing ? (
          <ThreadList threads={threads} activeId={activeId} />
        ) : (
          <>
            <div className="flex-1 space-y-4 overflow-y-auto p-4 text-sm" aria-live="polite">
              {turns.length === 0 && (
                <div className="space-y-2">
                  <p className="text-muted-foreground">Try asking:</p>
                  {STARTERS.map((s) => (
                    <button
                      key={s}
                      type="button"
                      onClick={() => submit(s)}
                      className="block w-full border border-border px-3 py-2 text-left hover:bg-muted"
                    >
                      {s}
                    </button>
                  ))}
                </div>
              )}
              {turns.map((t, i) =>
                t.role === "user" ? (
                  <div key={i} className="ml-8 whitespace-pre-wrap bg-muted px-3 py-2">{t.content}</div>
                ) : (
                  <div key={i} className={cn("mr-4", t.error && "text-destructive")}>
                    <Answer text={t.content} />
                    {!!t.held?.length && thread && (
                      <HeldCalls turn={t} busy={busy}
                        onApprove={(call) => void askThreads.approve(thread.id, call, send, decide)}
                        onSkip={(call) => void askThreads.skip(thread.id, call, decide)}
                        onApproveAll={() => void askThreads.approveAll(thread.id, t, send, decide)} />
                    )}
                    {!!t.changes?.length && (
                      <p className="mt-2 text-xs text-muted-foreground">Changed: {t.changes.map(changeText).join("; ")}</p>
                    )}
                    {!!t.sources?.length && (
                      <div className="mt-2 flex flex-wrap gap-1.5">
                        {t.sources.map((s) => (
                          <Link
                            key={s.href}
                            href={s.href}
                            className="border border-border px-2 py-0.5 font-mono text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground"
                          >
                            {s.object}: {s.title}
                          </Link>
                        ))}
                      </div>
                    )}
                  </div>
                ),
              )}
              {busy && (
                <div className="flex items-center gap-2 text-muted-foreground">
                  <Loader2 className="size-4 animate-spin" /> Working on it…
                </div>
              )}
              <div ref={endRef} />
            </div>
            <form
              className="flex items-end gap-2 border-t border-border p-3"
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
                rows={2}
                maxLength={2000}
                placeholder="Ask, or tell Canon what to change"
                aria-label="Your question"
                className="min-h-0 flex-1 resize-none border border-input bg-background px-3 py-2 text-sm outline-none focus-visible:ring-1 focus-visible:ring-ring"
              />
              <div className="flex flex-col gap-1">
                <button
                  type="submit"
                  disabled={busy || !draft.trim()}
                  aria-label="Send"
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
  return <IntegrationGate feature="chatgpt"><AskCanonEnabled /></IntegrationGate>;
}
