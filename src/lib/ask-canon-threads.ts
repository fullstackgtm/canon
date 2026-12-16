/**
 * Ask Canon threads, shared by the panel and tray for one viewer session.
 *
 * Closing the Ask Canon sheet only hides it: a reply still in flight keeps
 * running here and lands in its thread. Threads stay in memory only (Ask
 * Canon keeps general history in the browser, convex/askCanon.ts), so a
 * reload or a workspace switch drops them.
 */
import { useSyncExternalStore } from "react";
import type { ViewerSession } from "./viewer-session.ts";
import { trimHistory, type BriefFocus } from "../../convex/lib/ask/askLoop.ts";
import type { AskMode, AskSubject } from "./open-ask-canon.ts";

export type AskSource = { object: string; id: string; title: string; href: string };
/** A dangerous call the model made, held in mcpApprovals; it runs only once the person approves it (src/app/api/ask/route.ts). */
export type PendingCall = { id: string; tool: string; action?: string; args: Record<string, unknown> };
export type AskChange = { tool: string; action?: string; error?: string; unknown?: true };
/**
 * Both authorized and unconfirmed can retry the same single-use approval. Only the first knows it hasn't run.
 * An unknown result has already spent the approval.
 */
export type Decided = "approving" | "authorized" | "unconfirmed" | "approved" | "failed" | "unknown" | "expired" | "skipped";
/**
 * `held`: the calls this answer holds for approval, in the order the model made them (one turn holds up to ten, shown
 * together as a change set); `decisions` says what became of each, by its approval id.
 */
export type AskTurn = {
  role: "user" | "assistant"; content: string; sources?: AskSource[]; error?: boolean;
  held?: PendingCall[]; decisions?: Record<string, Decided>; changes?: AskChange[];
};
export type AskThread = {
  id: string;
  title: string;
  mode: AskMode;
  focus?: AskSubject;
  turns: AskTurn[];
  /** The unsent question typed in this thread. */
  draft: string;
  busy: boolean;
  /** A reply arrived while this thread was not on screen. */
  unseen: boolean;
  createdAt: number;
  updatedAt: number;
};
export type AskReply =
  | { status: "ok"; answer: string; sources: AskSource[]; writes?: boolean; pending?: PendingCall; held?: PendingCall[]; changes?: AskChange[]; approval?: "ran" | "failed" | "unknown" }
  | { status: "not_connected" }
  | { status: "error"; message: string; held?: "spent" | "expired" | "denied" | "waiting" };

export async function readAskReply(response: Response): Promise<AskReply> {
  const reply = (await response.json().catch(() => null)) as (AskReply & { error?: string }) | null;
  if (response.status === 401 || response.status === 403) {
    return { status: "error", message: typeof reply?.error === "string" ? reply.error : "Sign in again to ask Canon." };
  }
  if (response.status < 500) {
    if (reply?.status === "error" && typeof reply.message === "string") return reply;
    if (response.ok && reply?.status === "not_connected") return reply;
    if (response.ok && reply?.status === "ok" && typeof reply.answer === "string" && Array.isArray(reply.sources)) return reply;
  }
  throw new Error(`Ask Canon couldn't confirm the result (HTTP ${response.status}).`);
}

type History = Array<{ role: "user" | "assistant"; content: string }>;
/**
 * One request to /api/ask: a question, or the approval of a held call, named by the workspace the run started in
 * (never the one current when the request goes out).
 */
type Session = { orgId: string; scope: string };
export type AskSend = (body: Session & { mode: AskMode; question?: string; brief?: string; focus?: BriefFocus; history: History; approve?: string; others?: boolean }) => Promise<AskReply>;
/** Approves or denies a held call as the person (mcpApprovals.decide). Throws an Error whose message reads well. */
export type AskDecide = (callId: string, approve: boolean) => Promise<void>;

export const callName = (c: { tool: string; action?: string }) => `${c.tool}${c.action ? ` ${c.action}` : ""}`;
export const changeText = (c: AskChange) => `${callName(c)}${c.unknown ? ` (may have applied; it failed with: ${c.error})` : c.error ? ` (did not apply: ${c.error})` : ""}`;
/** What the stored approval says after a request that couldn't run it: spent (it may have run), expired and denied are final. */
const SETTLED: Record<string, Decided> = { spent: "unknown", expired: "expired", denied: "skipped" };
/** What the model reads of a turn next time: its answer, and the changes it already made, so an approval never repeats them. */
const historyText = (t: AskTurn) => (t.changes?.length ? `[Action results: ${t.changes.map(changeText).join("; ")}]\n${t.content}` : t.content);
const historyOf = (turns: readonly AskTurn[]): History => trimHistory(turns.filter((t) => !t.error).map((t) => ({ role: t.role, content: historyText(t) })));
const messageOf = (cause: unknown) => (cause instanceof Error ? cause.message : "Ask Canon failed.");
const answerOf = (reply: Extract<AskReply, { status: "ok" }>): AskTurn => {
  // A route from before a turn could hold more than one call answers only `pending`.
  const held = reply.held?.length ? reply.held : reply.pending ? [reply.pending] : [];
  return { role: "assistant", content: reply.answer, sources: reply.sources, ...(held.length ? { held } : {}), ...(reply.changes ? { changes: reply.changes } : {}) };
};
/** What became of one held call in a turn. */
export const decisionOf = (turn: AskTurn, callId: string): Decided | undefined => turn.decisions?.[callId];
/** Held calls in a turn nobody has decided yet: what Approve all runs. */
export const undecided = (turn: AskTurn): PendingCall[] => (turn.held ?? []).filter((c) => !turn.decisions?.[c.id]);

/** `listing`: the sheet shows the thread list instead of the active thread. */
type State = { session: Session | null; threads: AskThread[]; activeId: string | null; open: boolean; listing: boolean; lostPlan: boolean };

/** Oldest idle threads drop past this; running ones never do. */
export const MAX_THREADS = 20;
const TITLE_CHARS = 60;

/** Set a held call's card by its approval id, never by position: the conversation may have moved since. */
const decide = (turns: AskTurn[], callId: string, decided: Decided | undefined) =>
  turns.map((turn) => {
    if (!turn.held?.some((c) => c.id === callId)) return turn;
    const rest = Object.fromEntries(Object.entries(turn.decisions ?? {}).filter(([id]) => id !== callId));
    return { ...turn, decisions: decided ? { ...rest, [callId]: decided } : rest };
  });

/** The thread an opened sheet shows: the latest one still running, else the one last shown, else the latest. */
export function defaultThreadId(threads: readonly AskThread[], activeId: string | null): string | null {
  const running = threads.filter((t) => t.busy).sort((a, b) => b.updatedAt - a.updatedAt)[0];
  if (running) return running.id;
  if (activeId && threads.some((t) => t.id === activeId)) return activeId;
  return [...threads].sort((a, b) => b.updatedAt - a.updatedAt)[0]?.id ?? null;
}

export function titleOf(question: string): string {
  const line = question.replace(/\s+/g, " ").trim();
  return line.length > TITLE_CHARS ? `${line.slice(0, TITLE_CHARS - 1)}…` : line;
}

type Owner = Pick<ViewerSession, "isActive">;
const stores = new WeakMap<Owner, ReturnType<typeof createThreads>>();

export function askThreadsFor(viewer: Owner) {
  let threads = stores.get(viewer);
  if (!threads) {
    threads = createThreads(viewer);
    stores.set(viewer, threads);
  }
  return threads;
}

function createThreads(viewer: Owner) {
  let state: State = { session: null, threads: [], activeId: null, open: false, listing: false, lostPlan: false };
  let sessionGeneration = 0;
  let sequence = 0;
  const listeners = new Set<() => void>();

  function set(next: Partial<State>) {
    if (!viewer.isActive() && next.session !== null) return;
    state = { ...state, ...next };
    for (const listener of listeners) listener();
  }

  function patch(id: string, change: (thread: AskThread) => Partial<AskThread>) {
    set({ threads: state.threads.map((t) => (t.id === id ? { ...t, ...change(t) } : t)) });
  }

  const onScreen = (id: string) => state.open && !state.listing && state.activeId === id;
  const threadOf = (id: string) => state.threads.find((t) => t.id === id);
  /** A reply landed: append its turns, end the run, and mark it new when its thread is not on screen. */
  function land(id: string, change: (turns: AskTurn[]) => AskTurn[], fresh: boolean) {
    patch(id, (t) => ({ turns: change(t.turns), busy: false, unseen: t.unseen || (fresh && !onScreen(id)), updatedAt: Date.now() }));
  }

  function prune(threads: AskThread[]): AskThread[] {
    if (threads.length <= MAX_THREADS) return threads;
    const drop = new Set(
      threads
        .filter((t) => !t.busy && t.id !== state.activeId)
        .sort((a, b) => a.updatedAt - b.updatedAt)
        .slice(0, threads.length - MAX_THREADS)
        .map((t) => t.id),
    );
    return threads.filter((t) => !drop.has(t.id));
  }

  const askThreads = {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    get: () => state,

    /** Opens the sheet on the default thread, or hides it. Hiding never stops a reply. */
    setOpen(open: boolean) {
      if (!open) return set({ open: false, listing: false });
      const activeId = defaultThreadId(state.threads, state.activeId);
      set({ open: true, activeId });
      if (activeId) patch(activeId, () => ({ unseen: false }));
    },

    /** Shows one thread, opening the sheet. */
    select(id: string) {
      if (!state.threads.some((t) => t.id === id)) return;
      set({ open: true, listing: false, activeId: id });
      patch(id, () => ({ unseen: false }));
    },

    /** Starts an empty thread, reusing one that has nothing in it yet. */
    create({ mode = "read", focus, draft = "" }: { mode?: AskMode; focus?: AskSubject; draft?: string } = {}): string {
      if (focus) mode = "read";
      const empty = state.threads.find((t) => !t.busy && !t.turns.length && !t.draft && t.mode === mode &&
        t.focus?.object === focus?.object && t.focus?.id === focus?.id);
      const title = titleOf(focus?.title || draft) || "New thread";
      if (empty) {
        patch(empty.id, () => ({ focus, draft, title, updatedAt: Date.now() }));
        set({ activeId: empty.id, listing: false });
        return empty.id;
      }
      const now = Date.now();
      const thread: AskThread = { id: `ask-${now}-${++sequence}`, title, mode, focus, turns: [], draft, busy: false, unseen: false, createdAt: now, updatedAt: now };
      set({ threads: prune([thread, ...state.threads]), activeId: thread.id, listing: false });
      return thread.id;
    },

    /** Removes a thread. A reply still running for it is discarded when it lands. */
    remove(id: string) {
      const threads = state.threads.filter((t) => t.id !== id);
      set({ threads, activeId: state.activeId === id ? defaultThreadId(threads, null) : state.activeId });
    },

    setDraft(id: string, draft: string) {
      patch(id, t => ({ draft, ...(!t.turns.length ? { title: titleOf(t.focus?.title || draft) || "New thread" } : {}) }));
    },

    setDraftMode(id: string, mode: AskMode) {
      patch(id, t => t.turns.length || t.focus || t.busy ? {} : { mode });
    },

    clear(id: string) {
      patch(id, (t) => (t.busy ? {} : { turns: [], title: titleOf(t.focus?.title || t.draft) || "New thread", unseen: false, updatedAt: Date.now() }));
    },

    /** Shows the thread list, or returns to the active thread, which marks its answer seen. */
    setListing(listing: boolean) {
      set({ listing });
      if (!listing && state.activeId) patch(state.activeId, () => ({ unseen: false }));
    },

    setLostPlan(lostPlan: boolean) {
      if (state.lostPlan !== lostPlan) set({ lostPlan });
    },

    scope(session: Session | null) {
      if (state.session?.scope === session?.scope && state.session?.orgId === session?.orgId) return;
      sessionGeneration++;
      set({ session, threads: [], activeId: null, open: false, listing: false, lostPlan: false });
    },

    /** Asks in a thread. The call outlives the sheet; its answer lands in the thread whether or not it is shown. */
    async ask(id: string, text: string, send: AskSend) {
      const question = text.trim();
      const thread = threadOf(id);
      if (!question || !thread || thread.busy || !state.session) return;
      const history = historyOf(thread.turns);
      const asked = sessionGeneration;
      const session = state.session;
      patch(id, (t) => ({
        turns: [...t.turns, { role: "user", content: question }],
        draft: "",
        busy: true,
        title: t.turns.length === 0 ? titleOf(t.focus?.title || question) : t.title,
        updatedAt: Date.now(),
      }));
      let answer: AskTurn;
      try {
        const focus = thread.focus && { object: thread.focus.object, id: thread.focus.id };
        const reply = await send(thread.mode === "read"
          ? { ...session, mode: "read", history, brief: question, ...(focus ? { focus } : {}) }
          : { ...session, mode: "act", history, question });
        if (reply.status === "ok") {
          answer = thread.mode === "read" ? { role: "assistant", content: reply.answer, sources: reply.sources } : answerOf(reply);
          if (thread.mode === "act" && reply.writes === false) answer.content = "Changes are unavailable in this session. This answer is read-only.\n\n" + answer.content;
        } else if (reply.status === "not_connected") {
          if (asked !== sessionGeneration) return;
          askThreads.setLostPlan(true);
          if (!threadOf(id)?.draft) {
            patch(id, t => ({ draft: question, turns: t.turns.slice(0, -1), busy: false }));
            return;
          }
          answer = { role: "assistant", content: "Reconnect your plan to ask this question again.", error: true };
        } else answer = { role: "assistant", content: reply.message, error: true };
      } catch (cause) {
        const check = thread.mode === "act" ? " Check the record before retrying. The change may have run." : "";
        answer = { role: "assistant", content: messageOf(cause) + check, error: true };
      }
      if (asked !== sessionGeneration) return;
      land(id, turns => {
        const sent = turns.at(-1)!;
        return answer.error ? [...turns.slice(0, -1), { ...sent, error: true }, answer] : [...turns, answer];
      }, true);
    },

    /**
     * Approves a held call, then has /api/ask run it once. The person's own session approves it (mcpApprovals.decide);
     * a retry after a failed request finds it already approved, which is fine: the route's claim is what spends it.
     */
    async approve(id: string, call: PendingCall, send: AskSend, decideCall: AskDecide, opts: { others?: boolean } = {}) {
      const thread = threadOf(id);
      if (!thread || thread.mode !== "act" || thread.busy || !state.session) return;
      const question = `Approve ${callName(call)}`;
      const history = historyOf(thread.turns);
      const owner = thread.turns.find((t) => t.held?.some((c) => c.id === call.id));
      if (!owner) return;
      const before = decisionOf(owner, call.id);
      if (before && before !== "authorized" && before !== "unconfirmed") return;
      const asked = sessionGeneration;
      const session = state.session;
      patch(id, (t) => ({ turns: decide(t.turns, call.id, "approving"), busy: true, updatedAt: Date.now() }));
      let authorized = before === "authorized" || before === "unconfirmed";
      const retryable = before === "unconfirmed" ? "unconfirmed" : "authorized";
      let result: (turns: AskTurn[]) => AskTurn[];
      let fresh = true;
      try {
        if (!authorized) {
          try {
            await decideCall(call.id, true);
          } catch (cause) {
            if (!/no longer awaiting/i.test(messageOf(cause))) throw cause;
          }
          authorized = true;
        }
        // The workspace switched while approving: never run this workspace's call in the next one.
        if (asked !== sessionGeneration) return;
        const reply = await send({ ...session, mode: "act", history, approve: call.id, ...(opts.others ? { others: true } : {}) });
        if (reply.status === "ok") {
          const decided: Decided = reply.approval === "ran" ? "approved" : reply.approval === "failed" ? "failed" : "unknown";
          result = (turns) => [...decide(turns, call.id, decided), { role: "user", content: question }, answerOf(reply)];
        } else if (reply.status === "not_connected") {
          if (asked === sessionGeneration) askThreads.setLostPlan(true);
          result = (turns) => decide(turns, call.id, retryable);
          fresh = false;
        } else {
          // No result. A spent, expired or denied approval is final; otherwise, once approved, the approval stands until
          // it runs or expires, so the card offers only Retry.
          const settled = (reply.held && SETTLED[reply.held]) || retryable;
          result = (turns) => [...decide(turns, call.id, settled), { role: "assistant", content: reply.message, error: true }];
        }
      } catch (cause) {
        const settled = authorized ? "unconfirmed" : undefined;
        result = (turns) => [...decide(turns, call.id, settled), { role: "assistant", content: messageOf(cause), error: true }];
      }
      if (asked !== sessionGeneration) return;
      land(id, result, fresh);
    },

    /**
     * Approve all in a change set: each call still undecided, in order, one /api/ask request each, exactly as its own
     * Approve would (mcpApprovals.decide, then the route's claim and run). Stops if the workspace switches or the thread
     * is gone; a call that fails keeps its card's outcome and the rest still run.
     */
    async approveAll(id: string, turn: AskTurn, send: AskSend, decideCall: AskDecide) {
      const asked = sessionGeneration;
      const calls = undecided(turn);
      for (const [i, call] of calls.entries()) {
        if (asked !== sessionGeneration || !threadOf(id)) return;
        await askThreads.approve(id, call, send, decideCall, { others: i < calls.length - 1 });
      }
    },

    /** Denies a held call first, so its card says skipped only when nothing can run it later. */
    async skip(id: string, call: PendingCall, decideCall: AskDecide) {
      const thread = threadOf(id);
      if (!thread || thread.mode !== "act" || thread.busy || !thread.turns.some(t => undecided(t).some(c => c.id === call.id))) return;
      const asked = sessionGeneration;
      patch(id, () => ({ busy: true }));
      try {
        await decideCall(call.id, false);
      } catch (cause) {
        if (asked === sessionGeneration) land(id, turns => [...turns, { role: "assistant", content: `Couldn't skip it: ${messageOf(cause)}`, error: true }], true);
        return;
      }
      if (asked !== sessionGeneration) return;
      // The next turn reads that the person declined it.
      land(id, turns => [...decide(turns, call.id, "skipped"), { role: "user", content: `Skip ${callName(call)}: don't do that.` }], false);
    },
  };
  return askThreads;
}

export function useAskThreads(askThreads: ReturnType<typeof createThreads>): State {
  return useSyncExternalStore(askThreads.subscribe, askThreads.get, askThreads.get);
}
