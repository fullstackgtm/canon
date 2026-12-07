import { ConvexHttpClient } from "convex/browser";
import { api } from "../../../../convex/_generated/api.js";
import type { Id } from "../../../../convex/_generated/dataModel.js";
import { ask, resultText, seenKey, MAX_QUESTION_CHARS, type AskMessage, type AskTool, type Round, type Source } from "../../../../convex/lib/ask/askLoop.ts";
import { askTools, type AskData } from "../../../../convex/lib/ask/tools.ts";
import { isAllowedOrigin, isJsonContentType } from "../../../lib/httpOrigin.ts";
import { readBoundedJson } from "../../../lib/readBoundedJson.ts";
import { serverSession } from "../../../lib/serverSession.ts";
import { explainConvexError } from "../../../lib/convexErrorText.ts";
import { serviceJwtConfig, signServiceJwt } from "../../../lib/canonServiceJwt.ts";
import { canonBridge, runHeld, MAX_HELD, RUN_TOOL, type CanonRunner, type Change, type PendingCall } from "../../../lib/ask/canonBridge.ts";
import { canonTools } from "../../mcp/_canonTools.ts";
import { apiLimiter, limitsFrom, type RateKind } from "../v1/_rateLimit.ts";
import { clientIp } from "../cli/_lib.ts";

export const dynamic = "force-dynamic";

/** A turn with writes takes more steps than a read: look up, read the tool's arguments, write, report. */
const MAX_ROUNDS = 12;
/** Characters in one model call: the tool catalog is about 13k of them. */
const MAX_PROMPT_CHARS = 64_000;
/** Under the service token's 5-minute life, so every call in a turn carries a live token. */
const TURN_MS = 240_000;
/** The agent connection Ask Canon's /mcp tools run as (azp): held calls and the approvals list name it. */
const ASK_CLIENT_ID = "canon-ask";

export type AskRouteReply =
  /**
   * `approval` says what became of an approved call once it was claimed: it ran, or it was spent without applying.
   * `held` is every call this turn holds for approval, in order (the panel reviews them together); `pending` is its
   * first, for a panel from before a turn could hold more than one.
   */
  | { status: "ok"; answer: string; sources: Source[]; pending?: PendingCall; held?: PendingCall[]; changes?: Change[]; writes: boolean; approval?: "ran" | "failed" | "unknown" }
  | { status: "not_connected" }
  /** On an approval that could not run, what the stored approval now says: spent (it may have run), expired, denied, or still waiting. */
  | { status: "error"; message: string; held?: "spent" | "expired" | "denied" | "waiting" };

class NotConnected extends Error {}

/** Only the read tools' names and docs: each one runs in Convex (askCanon.read) as the caller. */
const READ_TOOL_DOCS: AskData = {
  describe: async () => null, list: async () => ({ rows: [], total: 0 } as never), search: async () => [], accountContacts: async () => [],
  facts: async () => null, receipts: async () => null, conversations: async () => [], thread: async () => null,
};

function readTools(convex: ConvexHttpClient, refresh: () => Promise<void>): AskTool[] {
  return askTools(READ_TOOL_DOCS).map((t) => ({
    ...t,
    async run(args, seen) {
      await refresh();
      const read = await convex.action(api.askCanon.read, { tool: t.name, args });
      for (const ref of read.seen) seen.set(seenKey(ref.object, ref.id), ref);
      return read.result;
    },
  }));
}

const errorText = (error: unknown) => explainConvexError(error).message.slice(0, 300) || "Ask Canon failed.";

/** A turn's held calls as the reply carries them: all of them, and the first as `pending` for an older panel. */
const heldOf = (held: PendingCall[]) => (held.length ? { pending: held[0], held } : {});

function historyOf(value: unknown): AskMessage[] {
  if (!Array.isArray(value)) return [];
  return value.slice(-20).flatMap((m) => {
    const o = (m ?? {}) as { role?: unknown; content?: unknown };
    return (o.role === "user" || o.role === "assistant") && typeof o.content === "string" ? [{ role: o.role, content: o.content }] : [];
  });
}

/**
 * Ask Canon's dashboard turn (docs/ask-canon.md, "Changing records"). The model runs on the person's own ChatGPT plan
 * (askCanon.step) and reads through askCanon.read with their own session, as askCanon.send does. The /mcp tools
 * (src/app/mcp/_canonTools.ts) run as an agent connection of that person, signed as /mcp signs its callers, so Convex
 * applies /mcp's rules to them: a connection can do what its person could do through /mcp, no more. A dangerous call
 * is held in mcpApprovals and comes back as `pending`; once the person approves it in the panel, the panel posts its
 * id back as `approve` and the held call runs once.
 */
export async function POST(request: Request): Promise<Response> {
  // Only Canon's own pages post here: JSON (which a form on another site can't send without asking first), from this origin.
  if (!isJsonContentType(request) || !isAllowedOrigin(request)) return Response.json({ error: "Ask from Canon." }, { status: 403 });
  const session = await serverSession();
  if (!session) return Response.json({ error: "Sign in first." }, { status: 401 });
  const limits = limitsFrom(process.env);
  const who = session.subject ?? clientIp(request);
  const turn = apiLimiter.admit([{ key: `ask:${who}:turn`, limit: limits.token.write }], Date.now());
  if (!turn.allowed) return Response.json({ status: "error", message: `Too many questions. Try again in ${turn.resetSeconds} s.` } satisfies AskRouteReply, { status: 429 });
  const body = await readBoundedJson(request, 256 * 1024);
  if (body instanceof Response) return body;

  const person = new ConvexHttpClient(process.env.NEXT_PUBLIC_CONVEX_URL!, { logger: false });
  if (session.token) person.setAuth(session.token);
  // A turn outlives a session token (Clerk's last about a minute): take the session's current token before each call.
  const fresh = async () => {
    const now = await serverSession();
    if (now?.token) person.setAuth(now.token);
  };
  const reply = (r: AskRouteReply) => Response.json(r);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TURN_MS);
  try {
    // The workspace the panel shows: begin refuses a session that resolves to any other.
    if (typeof body.orgId !== "string" || !body.orgId) return reply({ status: "error", message: "Reload the page and ask again." });
    const started = await person.action(api.askCanon.begin, { orgId: body.orgId });
    if (started.status === "not_connected") return reply({ status: "not_connected" });

    // The /mcp tools' identity: this person as an agent connection. Without a service key, or in a "view as" preview, Ask Canon only reads.
    const jwt = serviceJwtConfig();
    const agent = jwt && started.agent ? new ConvexHttpClient(process.env.NEXT_PUBLIC_CONVEX_URL!, { logger: false }) : null;
    if (agent && jwt && started.agent) agent.setAuth(signServiceJwt(jwt, { ...started.agent, clientId: ASK_CLIENT_ID }));
    // Every /mcp call counts against this person's budget by its own kind, as /mcp counts each call.
    const admit = (kind: RateKind) => {
      const call = apiLimiter.admit([{ key: `ask:${who}:${kind}`, limit: limits.token[kind] }], Date.now());
      if (!call.allowed) throw new Error(`Rate limited: retry after ${call.resetSeconds} s.`);
    };
    const runAs: CanonRunner = async (tool, args) => {
      if (!agent) throw new Error("Changes are off here.");
      return tool.run(agent, args, request);
    };
    const run: CanonRunner = async (tool, args) => {
      admit((tool.riskFor?.(args) ?? tool.risk) === "read" ? "read" : "write");
      return runAs(tool, args);
    };
    const inTime = () => {
      if (controller.signal.aborted) throw new Error("Ask Canon ran out of time, so the call was not run.");
    };

    let question = typeof body.question === "string" ? body.question.trim().slice(0, MAX_QUESTION_CHARS) : "";
    const seedRounds: Round[] = [];
    const approve = typeof body.approve === "string" && /^[a-z0-9]{16,64}$/i.test(body.approve) ? body.approve as Id<"pendingActions"> : null;
    let ran: Change | null = null;
    let approval: "ran" | "failed" | "unknown" | undefined;
    if (approve) {
      if (!agent) return reply({ status: "error", message: "Changes are off here, so nothing was run." });
      let done: Awaited<ReturnType<typeof runHeld>>;
      let charged = false;
      try {
        done = await runHeld(canonTools, {
          // The budget and the deadline are checked before the claim, so a refused request leaves the approval for a retry.
          ready: () => { inTime(); if (!charged) { admit("write"); charged = true; } },
          claim: async () => {
            const row = await agent.mutation(api.mcpApprovals.claim, { id: approve, requested: "browser" });
            return row ? { tool: row.tool, ...(row.action ? { action: row.action } : {}), args: row.args, argsHash: row.argsHash } : null;
          },
          finish: (result) => agent.mutation(api.mcpApprovals.finish, { id: approve, result }),
          run: runAs,
        });
      } catch (error) {
        // Before the claim: not approved yet, already spent, expired, or out of budget. Nothing ran in this request; the
        // stored approval says which, so the panel stops offering Retry for one that can never run again.
        const row = await agent.query(api.mcpApprovals.get, { id: approve }).catch(() => null);
        const held = !row ? undefined : row.status === "executed" ? "spent" as const : row.status === "expired" ? "expired" as const
          : row.status === "denied" ? "denied" as const : "waiting" as const;
        return reply({ status: "error", message: errorText(error), ...(held ? { held } : {}) });
      }
      if (done.status === "denied") return reply({ status: "error", message: "That call was denied, so nothing was run." });
      approval = done.status;
      ran = { tool: done.tool, ...(done.action ? { action: done.action } : {}), ...(done.error ? { error: done.error } : {}), ...(done.status === "unknown" ? { unknown: true as const } : {}) };
      const name = `${done.tool}${done.action ? ` ${done.action}` : ""}`;
      seedRounds.push({ tool: RUN_TOOL, args: { approved: name }, result: resultText({ approvedByUser: true, ...(done.error ? { applied: false, error: done.error } : {}), result: done.result ?? null }) });
      // Approve all runs a change set's calls one request each: the ones still waiting are not the model's to redo.
      const others = body.others === true ? " Other calls from the same request are still waiting for my decision: don't make them again." : "";
      question = (done.status === "ran"
        ? `I approved ${name}, and it ran; its result is above. Tell me what changed. Don't repeat any change listed earlier in our conversation.`
        : done.status === "unknown"
          ? `I approved ${name}. It started, then failed with the error above, so it may or may not have applied. Read the record to check what it shows now, tell me, and don't retry it.`
          : `I approved ${name}, but it did not apply; the error is above. Tell me why in a sentence, and don't retry it.`) + others;
    }
    if (!question) return reply({ status: "error", message: "Ask a question first." });

    const bridge = canonBridge(canonTools, {
      run,
      hold: async (call) => {
        if (!agent) throw new Error("Changes are off here.");
        const id = await agent.mutation(api.mcpApprovals.hold, { ...call, requested: "browser", canElicit: false });
        return id ?? null;
      },
    });
    const writes = agent !== null;
    let result;
    try {
      result = await ask(
        {
          tools: [...readTools(person, fresh), ...(writes ? bridge.tools : [])],
          glossary: started.glossary,
          writes,
          maxRounds: MAX_ROUNDS,
          maxPromptChars: MAX_PROMPT_CHARS,
          seedRounds,
          // Held calls wait for the person; the model may hold more (up to MAX_HELD) but changes nothing else meanwhile.
          answerNow: () => bridge.pendingCalls().length >= MAX_HELD,
          signal: controller.signal,
          call: async (prompt, _tool, schema) => {
            await fresh();
            const step = await person.action(api.askCanon.step, { prompt, schema });
            if (step.status === "not_connected") throw new NotConnected();
            return step.value;
          },
        },
        historyOf(body.history),
        question,
      );
    } catch (error) {
      // Writes that already ran, or a call now waiting for approval, must reach the panel even when the model failed:
      // a retried question would otherwise repeat them, and a held call would have no card.
      const held = bridge.pendingCalls();
      const changes = [...(ran ? [ran] : []), ...bridge.changes()];
      if (!changes.length && !held.length && !approval) throw error;
      const why = error instanceof NotConnected ? "your ChatGPT connection dropped" : controller.signal.aborted ? "it ran out of time" : errorText(error);
      const waiting = held.length === 1 ? " One call is waiting for your approval." : held.length ? ` ${held.length} calls are waiting for your approval.` : "";
      return reply({ status: "ok", answer: `Ask Canon stopped before it finished (${why}).${changes.length ? " It made the changes listed below." : ""}${waiting}`, sources: [], writes,
        ...heldOf(held), ...(changes.length ? { changes } : {}), ...(approval ? { approval } : {}) });
    }
    const changes = [...(ran ? [ran] : []), ...bridge.changes()];
    return reply({ status: "ok", answer: result.answer, sources: result.sources, writes, ...heldOf(bridge.pendingCalls()), ...(changes.length ? { changes } : {}), ...(approval ? { approval } : {}) });
  } catch (error) {
    if (error instanceof NotConnected) return reply({ status: "not_connected" });
    return reply({ status: "error", message: controller.signal.aborted ? "Ask Canon ran out of time. Try a narrower question." : errorText(error) });
  } finally {
    clearTimeout(timer);
  }
}
