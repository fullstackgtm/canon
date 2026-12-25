/**
 * The /mcp tools inside Ask Canon (docs/ask-canon.md, "Changing records").
 *
 * The panel's model sees two tools instead of all of /mcp's at once (their
 * docs run past 100k characters): `canon_tool_help` reads one tool's argument
 * schema and description, and `canon` runs one tool. The route runs them as an
 * agent connection of the signed-in person, so Convex applies /mcp's rules.
 * Arguments are checked with the tool's own schema. A dangerous call never
 * runs inside a turn: it is held in /mcp's approval store (mcpApprovals.hold,
 * browser mode), the person approves or denies it in the panel
 * (mcpApprovals.decide, their own session), and the next request runs the
 * stored call once (`runHeld`: claim, integrity check, run, finish). A turn
 * may hold up to MAX_HELD calls, which the panel shows together as one change
 * set; once one is held, the turn makes no other change, so nothing runs ahead
 * of a call still waiting for the person.
 */
import { createHash } from "node:crypto";
import { z } from "zod/v4";
import type { AskTool } from "../../../convex/lib/ask/askLoop.ts";
import { approvalArgsJson } from "../../../convex/lib/mcpApproval.ts";
import { retiredToolAnswer } from "../../../convex/lib/objects/retiredTools.ts";
import { actionOf, answerOf, toolErrorMessage, toolRequiresApproval, type CanonTool, type Outcome, type ToolRisk } from "../../app/mcp/_canonTools.ts";

/** A dangerous call the model made, held in mcpApprovals until the person decides. */
export type PendingCall = { id: string; tool: string; action?: string; args: Record<string, unknown> };
/**
 * A call that ran this turn and was not a read: the next turn is told about it, so an approval can't repeat it. `error`
 * alone: it never started. With `unknown`: it threw, or its function answered a refusal, and either may come after a write.
 */
export type Change = { tool: string; action?: string; error?: string; unknown?: true };

/** A runner's refusal before the tool started (no access, out of budget): nothing ran, so nothing can have changed. */
export class NotRun extends Error {}
/** Runs the tool, or throws NotRun when it never started. */
export type CanonRunner = (tool: CanonTool, args: Record<string, unknown>) => Promise<unknown>;
/** mcpApprovals.hold as the route's agent connection: the pending id, or null when the workspace policy needs no approval. */
export type CanonHolder = (call: { tool: string; action?: string; args: Record<string, unknown>; argsHash: string }) => Promise<string | null>;

export const HELP_TOOL = "canon_tool_help";
/** Dangerous calls one turn may hold for the person's approval: the panel reviews them together. */
export const MAX_HELD = 10;
export const RUN_TOOL = "canon";
/** What canon_tool_help may spend on a description: the schema comes first, and the whole result fits one tool result. */
const HELP_DESCRIPTION_MAX = 4_000;

const riskOf = (tool: CanonTool, args: Record<string, unknown>): ToolRisk => tool.riskFor?.(args) ?? tool.risk;
export const argsHash = (args: unknown) => createHash("sha256").update(approvalArgsJson(args)).digest("hex");

/** A tool's first sentence, for the catalog the model reads every step. */
function summary(description: string): string {
  const first = description.replace(/^Preview\.\s*/, "").split(/(?<=[.!?])\s|\n/)[0] ?? "";
  return first.length > 180 ? `${first.slice(0, 177)}...` : first;
}

/** One line per tool: name, risk, its actions when it groups several, and what it does. */
export function catalog(tools: readonly CanonTool[]): string {
  return tools.map((t) => {
    const actions = t.actionRisks ? Object.keys(t.actionRisks) : [];
    const list = actions.length && actions.length <= 14 ? ` actions: ${actions.join(", ")};` : actions.length ? ` ${actions.length} actions;` : "";
    return `- ${t.name} [${t.risk}]${list} ${summary(t.description)}`;
  }).join("\n");
}

/** A long description cut to what the model needs: with an action, the lines that name it, else its head. */
function describe(description: string, action: string | undefined): string {
  if (description.length <= HELP_DESCRIPTION_MAX) return description;
  const lines = description.split("\n");
  if (action) {
    const named = lines.filter((l, i) => i === 0 || new RegExp(`\\b${action.replace(/[^a-z0-9_]/gi, "")}\\b`).test(l)).join("\n");
    if (named.length <= HELP_DESCRIPTION_MAX) return named;
  }
  return `${description.slice(0, HELP_DESCRIPTION_MAX)}\n[... cut. Pass action to read the lines about one action.]`;
}

function parse(tool: CanonTool, args: unknown): Record<string, unknown> {
  const parsed = z.object(tool.inputSchema).safeParse(args ?? {});
  if (parsed.success) return parsed.data;
  throw new Error(`${tool.name}: ${z.prettifyError(parsed.error).slice(0, 600)}. Call ${HELP_TOOL} for its arguments.`);
}

function find(tools: readonly CanonTool[], name: unknown): CanonTool {
  const tool = typeof name === "string" ? tools.find((t) => t.name === name) : undefined;
  // A retired tool, named by a model or by a call held before it was retired: its methods, and nothing run.
  const retired = !tool && typeof name === "string" ? retiredToolAnswer(name) : null;
  if (retired) throw new Error(retired);
  if (!tool) throw new Error(`No canon tool ${String(name).slice(0, 60)}. The tools are listed in ${RUN_TOOL}'s description.`);
  return tool;
}

/** Run a call, as /mcp would answer it; `notRun` when it never started. Errors carry /mcp's explanation (toolErrorMessage). */
async function runCall(tool: CanonTool, args: Record<string, unknown>, run: CanonRunner): Promise<Outcome & { notRun?: true }> {
  try {
    return answerOf(tool, args, await run(tool, args));
  } catch (error) {
    if (error instanceof NotRun) return { value: { refused: error.message }, refused: error.message, notRun: true };
    throw new Error(toolErrorMessage(tool, args, error));
  }
}

export function canonBridge(tools: readonly CanonTool[], deps: { run: CanonRunner; hold: CanonHolder }): {
  tools: AskTool[]; pending: () => PendingCall | null; pendingCalls: () => PendingCall[]; changes: () => Change[];
} {
  const held: PendingCall[] = [];
  const changes: Change[] = [];
  const help: AskTool = {
    name: HELP_TOOL,
    description: `One canon tool's argument schema, its actions and their risks, and its description. Read it before calling that tool with ${RUN_TOOL}. For a tool with many actions, pass action to read only that action's lines.`,
    args: "name (a tool from canon's list), action? (one of its actions)",
    reads: () => true,
    async run(input) {
      const tool = find(tools, input.name);
      const action = typeof input.action === "string" ? input.action.slice(0, 60) : undefined;
      return {
        name: tool.name, args: z.toJSONSchema(z.object(tool.inputSchema)), risk: tool.risk,
        ...(tool.actionRisks ? { actionRisks: tool.actionRisks } : {}), description: describe(tool.description, action),
      };
    },
  };
  const call: AskTool = {
    name: RUN_TOOL,
    description: "Run one of Canon's MCP tools as the user: reads, and changes to records, fields, views, reports and automations. "
      + `Pass the tool's arguments exactly as ${HELP_TOOL} gives them (grouped tools take { action, args }). `
      + `A dangerous call is not run: it waits for the user's approval. You may hold up to ${MAX_HELD} such calls in one turn, `
      + "which the user reviews together; after the first one, make no other change and answer saying what each will do.\nTools:\n"
      + catalog(tools),
    args: "tool (a tool name below), args (that tool's arguments)",
    // Judged on the arguments as they will run. Anything unclear is not a read, so it runs alone and gets its own error.
    reads(input) {
      try {
        const tool = find(tools, input.tool);
        const args = parse(tool, input.args);
        return riskOf(tool, args) === "read" && !toolRequiresApproval(tool, args);
      } catch {
        return false;
      }
    },
    async run(input) {
      const tool = find(tools, input.tool);
      const args = parse(tool, input.args);
      const action = actionOf(tool, args);
      const risk = riskOf(tool, args);
      const waiting = held.length > 0;
      if (toolRequiresApproval(tool, args)) {
        if (held.length >= MAX_HELD) return { error: `${MAX_HELD} calls are already waiting for the user's approval. Answer now.` };
        const id = await deps.hold({ tool: tool.name, ...(action ? { action } : {}), args, argsHash: argsHash(args) });
        if (id) {
          held.push({ id, tool: tool.name, ...(action ? { action } : {}), args });
          return { status: "awaiting_approval", note: `Not run yet. The user reviews ${held.length === 1 ? "this call" : `these ${held.length} calls`} with Approve and Skip. Hold any other dangerous call this request needs, or answer now: say what each will do.` };
        }
      }
      // A change made after a call that waits would run ahead of it: the person decides the held calls first.
      if (waiting && risk !== "read") return { error: "Calls are waiting for the user's approval, so nothing else changes this turn. Answer now." };
      if (risk === "read") return (await runCall(tool, args, deps.run)).value;
      try {
        const { value, refused, notRun } = await runCall(tool, args, deps.run);
        changes.push({ tool: tool.name, ...(action ? { action } : {}), ...(refused ? { error: refused.slice(0, 200), ...(notRun ? {} : { unknown: true as const }) } : {}) });
        return value;
      } catch (error) {
        // A write that threw may still have committed (a merge writes, then waits for the projector): say so.
        changes.push({ tool: tool.name, ...(action ? { action } : {}), unknown: true, error: (error instanceof Error ? error.message : String(error)).slice(0, 200) });
        throw error;
      }
    },
  };
  return { tools: [help, call], pending: () => held[0] ?? null, pendingCalls: () => [...held], changes: () => [...changes] };
}

/** The stored call mcpApprovals.claim hands back once, after the person approved it. */
export type ClaimedCall = { tool: string; action?: string; args: unknown; argsHash: string };

/**
 * Run a held call the person approved. `ready` runs first (the route's budget and deadline), so a request that could
 * not run the call leaves the approval unspent for a retry. `claim` then consumes it before anything runs (a second
 * request finds it spent). The stored arguments must still match their hash and the tool's schema; `ready` is asked
 * again just before the call. Every outcome after the claim is returned, never thrown, and recorded with `finish` as
 * /mcp's canon_approvals does: the approval is spent either way, and the person must see whether it applied. `failed`
 * means the call never started. `unknown` means a write may have committed first: the call threw after it started (a
 * merge writes, then waits for the projector), or its function answered a refusal, which doesn't rule that out.
 */
export async function runHeld(
  tools: readonly CanonTool[],
  deps: { ready: (phase: "claim" | "run") => void | Promise<void>; claim: () => Promise<ClaimedCall | null>; finish: (result: string) => Promise<unknown>; run: CanonRunner },
): Promise<{ status: "denied" } | { status: "ran" | "failed" | "unknown"; tool: string; action?: string; result?: unknown; error?: string }> {
  await deps.ready("claim");
  const stored = await deps.claim();
  if (!stored) return { status: "denied" };
  const named = { tool: stored.tool, ...(stored.action ? { action: stored.action } : {}) };
  let tool: CanonTool;
  let args: Record<string, unknown>;
  try {
    await deps.ready("run");
    tool = find(tools, stored.tool);
    if (argsHash(stored.args) !== stored.argsHash) throw new Error("Stored arguments failed integrity verification.");
    args = parse(tool, stored.args);
  } catch (error) {
    // Refused before the call started: nothing ran.
    const message = error instanceof Error ? error.message : String(error);
    await deps.finish(`Not run: ${message}`).catch(() => {});
    // Longer than a run's error: a retired tool's refusal lists the method for each of its actions, which the model needs whole.
    return { ...named, status: "failed", error: message.slice(0, 2000) };
  }
  try {
    const { value: result, refused, notRun } = await runCall(tool, args, deps.run);
    // A refusal goes first, so an answer cut to fit the stored row still says it was one (/mcp's savedOutcome).
    await deps.finish(JSON.stringify(refused ? { refused, ...(result as object) } : result)).catch(() => {});
    // Unless the call never started, the person is told to check, not that it didn't apply.
    return refused ? { ...named, status: notRun ? "failed" : "unknown", result, error: refused } : { ...named, status: "ran", result };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await deps.finish(`Execution failed: ${message}`).catch(() => {});
    return { ...named, status: "unknown", error: message.slice(0, 300) };
  }
}
