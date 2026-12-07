/**
 * Ask Canon threads, held in the browser tab and outside any component.
 *
 * Closing the Ask Canon sheet only hides it: a reply still in flight keeps
 * running here and lands in its thread. Threads stay in memory only (Ask
 * Canon keeps general history in the browser, convex/askCanon.ts), so a
 * reload or a workspace switch drops them.
 */
import { useSyncExternalStore } from "react";

export type AskSource = { object: string; id: string; title: string; href: string };
/** A dangerous call the model made, held in mcpApprovals; it runs only once the person approves it (src/app/api/ask/route.ts). */
export type PendingCall = { id: string; tool: string; action?: string; args: Record<string, unknown> };
export type AskChange = { tool: string; action?: string; error?: string; unknown?: true };
/**
 * approving: running now. authorized: approved, but the request failed before it ran (only Retry: the approval stands,
 * so Skip could no longer stop it). approved: it ran. failed: it was spent without applying. unknown: it started and
 * failed, or it was already spent when retried, so it may have applied. expired: approved too late. skipped: denied.
 */
export type Decided = "approving" | "authorized" | "approved" | "failed" | "unknown" | "expired" | "skipped";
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
  | { status: "ok"; answer: string; sources: AskSource[]; pending?: PendingCall; held?: PendingCall[]; changes?: AskChange[]; approval?: "ran" | "failed" | "unknown" }
  | { status: "not_connected" }
  | { status: "error"; message: string; held?: "spent" | "expired" | "denied" | "waiting" };
type History = Array<{ role: "user" | "assistant"; content: string }>;
/**
 * One request to /api/ask: a question, or the approval of a held call, named by the workspace the run started in
 * (never the one current when the request goes out). The caller turns a thrown error into an error reply.
 */
export type AskSend = (body: { question?: string; history: History; approve?: string; others?: boolean; orgId?: string }) => Promise<AskReply>;
/** Approves or denies a held call as the person (mcpApprovals.decide). Throws an Error whose message reads well. */
export type AskDecide = (callId: string, approve: boolean) => Promise<void>;

export const callName = (c: { tool: string; action?: string }) => `${c.tool}${c.action ? ` ${c.action}` : ""}`;
export const changeText = (c: AskChange) => `${callName(c)}${c.unknown ? ` (may have applied; it failed with: ${c.error})` : c.error ? ` (did not apply: ${c.error})` : ""}`;
/** What the stored approval says after a request that couldn't run it: spent (it may have run), expired and denied are final. */
const SETTLED: Record<string, Decided> = { spent: "unknown", expired: "expired", denied: "skipped" };
/** What the model reads of a turn next time: its answer, and the changes it already made, so an approval never repeats them. */
const historyText = (t: AskTurn) => (t.changes?.length ? `${t.content}\n[Changes made this turn: ${t.changes.map(changeText).join("; ")}]` : t.content);
const historyOf = (turns: readonly AskTurn[]): History => turns.filter((t) => !t.error).map((t) => ({ role: t.role, content: historyText(t) }));
const messageOf = (cause: unknown) => (cause instanceof Error ? cause.message : "Ask Canon failed.");
const answerOf = (reply: Extract<AskReply, { status: "ok" }>): AskTurn => {
  // A route from before a turn could hold more than one call answers only `pending`.
  const held = reply.held?.length ? reply.held : reply.pending ? [reply.pending] : [];
  return { role: "assistant", content: reply.answer, sources: reply.sources, ...(held.length ? { held } : {}), ...(reply.changes ? { changes: reply.changes } : {}) };
};
/** What became of one held call in a turn. */
export const decisionOf = (turn: AskTurn, callId: string): Decided | undefined => turn.decisions?.[callId];
/** Held calls in a turn nobody has decided yet: what Approve all runs. */
export const undecided = (turn: AskTurn): PendingCall[] => (turn.held ?? []).filter((c) => !turn.decisions?.[c.id] || turn.decisions[c.id] === "authorized");

/** `listing`: the sheet shows the thread list instead of the active thread. */
type State = { threads: AskThread[]; activeId: string | null; open: boolean; listing: boolean; lostPlan: boolean };

/** Oldest idle threads drop past this; running ones never do. */
export const MAX_THREADS = 20;
const TITLE_CHARS = 60;

let state: State = { threads: [], activeId: null, open: false, listing: false, lostPlan: false };
let orgId: string | undefined;
// Bumped on a workspace switch: replies from the old workspace are dropped.
let generation = 0;
let sequence = 0;
const listeners = new Set<() => void>();

function set(next: Partial<State>) {
  state = { ...state, ...next };
  for (const listener of listeners) listener();
}

function patch(id: string, change: (thread: AskThread) => Partial<AskThread>) {
  set({ threads: state.threads.map((t) => (t.id === id ? { ...t, ...change(t) } : t)) });
}

const onScreen = (id: string) => state.open && !state.listing && state.activeId === id;
const threadOf = (id: string) => state.threads.find((t) => t.id === id);
/** Set a held call's card by its approval id, never by position: the conversation may have moved since. */
const decide = (turns: AskTurn[], callId: string, decided: Decided | undefined) =>
  turns.map((turn) => {
    if (!turn.held?.some((c) => c.id === callId)) return turn;
    const rest = Object.fromEntries(Object.entries(turn.decisions ?? {}).filter(([id]) => id !== callId));
    return { ...turn, decisions: decided ? { ...rest, [callId]: decided } : rest };
  });
/** A reply landed: append its turns, end the run, and mark it new when its thread is not on screen. */
function land(id: string, change: (turns: AskTurn[]) => AskTurn[], fresh: boolean) {
  patch(id, (t) => ({ turns: change(t.turns), busy: false, unseen: t.unseen || (fresh && !onScreen(id)), updatedAt: Date.now() }));
}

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

export const askThreads = {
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
  create(): string {
    const empty = state.threads.find((t) => !t.busy && t.turns.length === 0);
    if (empty) {
      set({ activeId: empty.id, listing: false });
      return empty.id;
    }
    const now = Date.now();
    const thread: AskThread = { id: `ask-${now}-${++sequence}`, title: "New thread", turns: [], draft: "", busy: false, unseen: false, createdAt: now, updatedAt: now };
    set({ threads: prune([thread, ...state.threads]), activeId: thread.id, listing: false });
    return thread.id;
  },

  /** Removes a thread. A reply still running for it is discarded when it lands. */
  remove(id: string) {
    const threads = state.threads.filter((t) => t.id !== id);
    set({ threads, activeId: state.activeId === id ? defaultThreadId(threads, null) : state.activeId });
  },

  setDraft(id: string, draft: string) {
    patch(id, () => ({ draft }));
  },

  clear(id: string) {
    patch(id, (t) => (t.busy ? {} : { turns: [], title: "New thread", unseen: false, updatedAt: Date.now() }));
  },

  /** Shows the thread list, or returns to the active thread, which marks its answer seen. */
  setListing(listing: boolean) {
    set({ listing });
    if (!listing && state.activeId) patch(state.activeId, () => ({ unseen: false }));
  },

  setLostPlan(lostPlan: boolean) {
    if (state.lostPlan !== lostPlan) set({ lostPlan });
  },

  /** A workspace switch drops every thread and any reply still in flight. */
  scope(nextOrgId: string) {
    if (orgId && orgId !== nextOrgId) {
      generation++;
      set({ threads: [], activeId: null, lostPlan: false });
    }
    orgId = nextOrgId;
  },

  /** Asks in a thread. The call outlives the sheet; its answer lands in the thread whether or not it is shown. */
  async ask(id: string, text: string, send: AskSend) {
    const question = text.trim();
    const thread = threadOf(id);
    if (!question || !thread || thread.busy) return;
    const history = historyOf(thread.turns);
    const asked = generation;
    const askedIn = orgId;
    patch(id, (t) => ({
      turns: [...t.turns, { role: "user", content: question }],
      draft: "",
      busy: true,
      title: t.turns.length === 0 ? titleOf(question) : t.title,
      updatedAt: Date.now(),
    }));
    let answer: AskTurn | null = null;
    try {
      const reply = await send({ question, history, orgId: askedIn });
      if (reply.status === "ok") answer = answerOf(reply);
      else if (reply.status === "not_connected") {
        if (asked === generation) askThreads.setLostPlan(true);
      } else answer = { role: "assistant", content: reply.message, error: true };
    } catch (cause) {
      answer = { role: "assistant", content: messageOf(cause), error: true };
    }
    if (asked !== generation) return;
    land(id, (turns) => (answer ? [...turns, answer] : turns), Boolean(answer));
  },

  /**
   * Approves a held call, then has /api/ask run it once. The person's own session approves it (mcpApprovals.decide);
   * a retry after a failed request finds it already approved, which is fine: the route's claim is what spends it.
   */
  async approve(id: string, call: PendingCall, send: AskSend, decideCall: AskDecide, opts: { others?: boolean } = {}) {
    const thread = threadOf(id);
    if (!thread || thread.busy) return;
    const question = `Approve ${callName(call)}`;
    const history = historyOf(thread.turns);
    const owner = thread.turns.find((t) => t.held?.some((c) => c.id === call.id));
    const before = owner ? decisionOf(owner, call.id) : undefined;
    const asked = generation;
    const askedIn = orgId;
    patch(id, (t) => ({ turns: decide(t.turns, call.id, "approving"), busy: true, updatedAt: Date.now() }));
    let authorized = before === "authorized";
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
      if (asked !== generation) return;
      const reply = await send({ history, approve: call.id, ...(opts.others ? { others: true } : {}), orgId: askedIn });
      if (reply.status === "ok") {
        const decided: Decided = reply.approval === "failed" ? "failed" : reply.approval === "unknown" ? "unknown" : "approved";
        result = (turns) => [...decide(turns, call.id, decided), { role: "user", content: question }, answerOf(reply)];
      } else if (reply.status === "not_connected") {
        if (asked === generation) askThreads.setLostPlan(true);
        result = (turns) => decide(turns, call.id, "authorized");
        fresh = false;
      } else {
        // No result. A spent, expired or denied approval is final; otherwise, once approved, the approval stands until
        // it runs or expires, so the card offers only Retry.
        const settled = (reply.held && SETTLED[reply.held]) || "authorized";
        result = (turns) => [...decide(turns, call.id, settled), { role: "assistant", content: reply.message, error: true }];
      }
    } catch (cause) {
      const settled = authorized ? "authorized" : undefined;
      result = (turns) => [...decide(turns, call.id, settled), { role: "assistant", content: messageOf(cause), error: true }];
    }
    if (asked !== generation) return;
    land(id, result, fresh);
  },

  /**
   * Approve all in a change set: each call still undecided, in order, one /api/ask request each, exactly as its own
   * Approve would (mcpApprovals.decide, then the route's claim and run). Stops if the workspace switches or the thread
   * is gone; a call that fails keeps its card's outcome and the rest still run.
   */
  async approveAll(id: string, turn: AskTurn, send: AskSend, decideCall: AskDecide) {
    const asked = generation;
    const calls = undecided(turn);
    for (const [i, call] of calls.entries()) {
      if (asked !== generation || !threadOf(id)) return;
      await askThreads.approve(id, call, send, decideCall, { others: i < calls.length - 1 });
    }
  },

  /** Denies a held call first, so its card says skipped only when nothing can run it later. */
  async skip(id: string, call: PendingCall, decideCall: AskDecide) {
    const asked = generation;
    try {
      await decideCall(call.id, false);
    } catch (cause) {
      if (asked === generation) patch(id, (t) => ({ turns: [...t.turns, { role: "assistant", content: `Couldn't skip it: ${messageOf(cause)}`, error: true }] }));
      return;
    }
    if (asked !== generation) return;
    // The next turn reads that the person declined it.
    patch(id, (t) => ({ turns: [...decide(t.turns, call.id, "skipped"), { role: "user", content: `Skip ${callName(call)}: don't do that.` }], updatedAt: Date.now() }));
  },
};

export function useAskThreads(): State {
  return useSyncExternalStore(askThreads.subscribe, askThreads.get, askThreads.get);
}
