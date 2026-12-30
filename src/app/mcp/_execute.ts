import { createHash, randomBytes } from "node:crypto";
import { z } from "zod/v4";
import { getFunctionName, type FunctionReference } from "convex/server";
import { api } from "../../../convex/_generated/api.js";
import type { Id } from "../../../convex/_generated/dataModel.js";
import { rehearsalOf, rehearsed, REHEARSED_ACTIONS, REHEARSED_MUTATIONS } from "../../../convex/lib/rehearsal.ts";
import { approvalArgsJson, approvalMode, type ApprovalMode } from "../../../convex/lib/mcpApproval.ts";
import { isSelfHost } from "../../../convex/lib/integrationsAvailable.ts";
import { isRetiredTool, RETIRED_TOOLS, retiredToolAnswer } from "../../../convex/lib/objects/retiredTools.ts";
import type { ConvexHttpClient } from "convex/browser";
import * as tools from "./_tools.ts";
import { explainConvexError } from "../../lib/convexErrorText.ts";
import { ran } from "./_outcome.ts";
import { actionOf, answerOf, canonTools, toolErrorMessage, toolRequiresApproval, type CanonTool, type Outcome } from "./_canonTools.ts";

type ToolClient = Pick<ConvexHttpClient, "query" | "mutation" | "action">;
type Args = Record<string, unknown>;
type Options = {
  requestedMode?: ApprovalMode;
  dangerousTools?: boolean;
  request?: Request;
  context?: Parameters<CanonTool["run"]>[3];
  canElicit?: boolean;
  continuation?: { id: Id<"pendingActions">; continuationHash: string; approve: boolean };
};

const approvalId = (args: Record<string, unknown>) => {
  const { id } = (args.args ?? {}) as { id?: string };
  if (!id) throw new Error("args.id is required.");
  return id as Id<"pendingActions">;
};
export const approvals: CanonTool = {
  name: "canon_approvals", title: "Agent approvals", risk: "write",
  actionRisks: { get: "read", list: "read", confirm: "write" },
  riskFor: args => args.action === "confirm" ? "write" : "read",
  description: "get [read] or list [read] your pending actions; confirm [write] executes the stored call once. In browser mode Canon runs it when the person approves, and confirm answers with its result. Sent again, confirm runs nothing and answers alreadyRan with the saved result. Confirm takes only the id, never replacement arguments.",
  inputSchema: { action: z.enum(["get", "list", "confirm"]), args: z.object({ id: z.string().optional() }).strict().optional().describe("{ id } for get and confirm; list takes none") },
  // `confirm` runs in execute: its outcome is the stored call's.
  refused: ran,
  run: async (convex, input) => (input.action === "list" ? convex.query(api.mcpApprovals.list, {}) : convex.query(api.mcpApprovals.get, { id: approvalId(input) })),
};

export function publicTools(selfHost = isSelfHost()) {
  return [
    ...selfHost ? [] : [{
      name: "get_leaderboard", title: "CRM Ops leaderboard",
      description: "CRM-Ops Bench results: per-model completion-under-policy (CuP), violations, and run counts across raw / informed / CanonCRM tool arms, with provenance (source commit of runs.jsonl). Same data as GET /api/public/leaderboard.",
      text: tools.getLeaderboardText,
    }],
    { name: "get_docs", title: "Canon documentation",
      description: "llms.txt-style summary of CanonCRM: what the product does and how agents get read or org access.",
      text: () => tools.getDocsText({ selfHost }),
    },
  ].map(tool => ({ ...tool, risk: "read" as const, inputSchema: {}, run: async () => publicValue(tool.text()) }));
}

export function publicValue(text: string): unknown {
  try { return JSON.parse(text); } catch { return text; }
}

export const workspaceTools = () => [...canonTools, approvals];
export const hostedTools = (): CanonTool[] => [...publicTools(), ...workspaceTools()];
export const toolNamed = (name: string, tools = hostedTools()) => tools.find(t => t.name === name);
export { isRetiredTool, RETIRED_TOOLS, retiredToolAnswer };
export const inputOf = (tool: CanonTool) => z.object(tool.inputSchema);
export const parseToolArgs = (tool: CanonTool, input: unknown): Args => inputOf(tool).parse(input);
export const callKind = (tool: CanonTool, args: Args): "read" | "write" => (tool.riskFor?.(args) ?? tool.risk) === "read" ? "read" : "write";
export const digest = (text: string) => createHash("sha256").update(text).digest("hex");

/**
 * Try a call that would wait for a person before asking them: it runs and is rolled back (convex/lib/rehearsal.ts), and
 * a refusal is thrown to the agent, which can fix it. A call Canon can't try, or whose trial breaks, passes. A tool's
 * `run` may change things only through `convex`: anything else would happen here, before the approval.
 */
export async function rehearseCall(convex: ToolClient, tool: CanonTool, args: Args): Promise<void> {
  type Ref = FunctionReference<"mutation" | "action">;
  const trial = {
    query: convex.query.bind(convex),
    async mutation(ref: Ref, input: unknown) {
      const fn = getFunctionName(ref);
      if (!REHEARSED_MUTATIONS.has(fn)) throw rehearsed();
      return convex.mutation(api.mcpApprovals.rehearse, { fn, args: input ?? {} }).catch((error: unknown) => {
        const data = error && typeof error === "object" && "data" in error ? error.data as { badArguments?: unknown } | null : null;
        throw typeof data?.badArguments === "string" ? new Error(data.badArguments) : error;
      });
    },
    async action(ref: Ref, input: Args) {
      if (!REHEARSED_ACTIONS.has(getFunctionName(ref))) throw rehearsed();
      return convex.action(ref as FunctionReference<"action">, { ...input, rehearse: true });
    },
  } as ToolClient;
  let refused: string | null;
  try {
    ({ refused } = answerOf(tool, args, await tool.run(trial, args)));
  } catch (error) {
    if (rehearsalOf(error)) return;
    // What Convex or the network broke says nothing about the call. Everything else was thrown to be read.
    const own = error instanceof Error && error.constructor !== TypeError && !/Server Error/.test(error.message);
    if (explainConvexError(error).kind === "internal" && !own) return;
    throw error;
  }
  if (refused !== null) throw new Error(`Nobody was asked to approve this, because it would be refused: ${refused}`);
}

export async function holdCall(convex: ToolClient, tool: CanonTool, args: Args, options: Options = {}) {
  if (!toolRequiresApproval(tool, args)) return null;
  if (options.dangerousTools === false) throw new Error("Dangerous tools are disabled by dangerous_tools=false. Remove the URL filter to request this operation.");
  const token = randomBytes(32).toString("hex");
  const action = actionOf(tool, args);
  const named = { tool: tool.name, ...(action ? { action } : {}) };
  if (approvalMode(await convex.query(api.mcpApprovals.restMode, named), options.requestedMode) !== "automatic") await rehearseCall(convex, tool, args);
  const id = await convex.mutation(api.mcpApprovals.hold, {
    ...named, args, argsHash: digest(approvalArgsJson(args)),
    requested: options.requestedMode ?? "automatic", canElicit: !!options.canElicit, continuationHash: digest(token),
  });
  if (!id) return null;
  const { mode } = await convex.query(api.mcpApprovals.get, { id });
  const url = `${process.env.NEXT_PUBLIC_SITE_URL?.replace(/\/+$/, "") ?? ""}/dashboard/settings/approvals`;
  return { id, mode, url, token, action };
}

export type Hold = NonNullable<Awaited<ReturnType<typeof holdCall>>>;

async function run(convex: ToolClient, tool: CanonTool, args: Args, options: Options) {
  return answerOf(tool, args, await tool.run(convex, args, options.request, options.context));
}

export async function executeCall(convex: ToolClient, tool: CanonTool, args: Args, options: Options = {}): Promise<Outcome | { pending: Hold }> {
  if (options.continuation) {
    const { id } = options.continuation;
    const stored = await convex.query(api.mcpApprovals.get, { id });
    if (stored.tool !== tool.name) throw new Error("Approval belongs to another tool.");
    Object.assign(args, parseToolArgs(tool, stored.args));
    return confirm(convex, id, options);
  }
  const pending = await holdCall(convex, tool, args, options);
  if (pending) return { pending };
  if (tool === approvals && args.action === "confirm") return confirm(convex, approvalId(args), options);
  return run(convex, tool, args, options);
}

/**
 * What a call that already ran answered, for a confirm sent again (its first answer timed out or was lost). Nothing runs.
 * Null when no answer was kept: the call never ran, is still running, or failed part way.
 */
async function savedOutcome(convex: ToolClient, id: Id<"pendingActions">): Promise<Outcome | null> {
  const row = await convex.query(api.mcpApprovals.get, { id }).catch(() => null);
  if (row?.status !== "executed" || !row.result) return null;
  let result: unknown;
  try {
    result = JSON.parse(row.result);
  } catch {
    // A sentence says the call failed or its answer was lost. An indented object is one an older version cut, which cannot
    // say whether it was a refusal. Anything else is an answer cut to fit the stored row.
    if (!/^(\[|"|\{")/.test(row.result)) throw new Error(`This approval was already used, so nothing more will run. ${row.result}`);
    const refused = row.result.startsWith('{"refused":"') ? "the stored call was refused; resultText says why" : null;
    return { value: { alreadyRan: true, truncated: true, ...(refused ? { refused } : {}), resultText: row.result }, refused };
  }
  const refused = result && typeof result === "object" && "refused" in result && typeof result.refused === "string" ? result.refused : null;
  return { value: { alreadyRan: true, ...(refused ? { refused } : {}), result }, refused };
}

/** Run a stored call once. Its answer is the stored tool's, read as that tool reads it. */
async function confirm(convex: ToolClient, id: Id<"pendingActions">, options: Options): Promise<Outcome> {
  const { dangerousTools = true, requestedMode = "automatic", continuation } = options;
  const answered = continuation ? { continuationHash: continuation.continuationHash, approve: continuation.approve } : {};
  if (!dangerousTools) throw new Error("Dangerous calls are disabled by dangerous_tools=false.");
  const stored = await convex.mutation(api.mcpApprovals.claim, { id, requested: requestedMode, ...answered }).catch(async (error: unknown) => {
    // A form's answer is good once (its token is spent), so sending it again stays refused.
    const again = continuation ? null : await savedOutcome(convex, id);
    if (!again) throw error;
    return { again };
  });
  if (stored && "again" in stored) return stored.again;
  if (!stored) return { value: { status: "denied", pendingActionId: id, refused: "the person denied this call" }, refused: "the person denied this call" };
  // Claim already consumed the call. Losing the session while recording its receipt cannot change the outcome.
  const finish = (result: string) => convex.mutation(api.mcpApprovals.finish, { id, result })
    .catch(() => console.warn("Could not record the result of a claimed MCP call"));
  const target = toolNamed(stored.tool, canonTools);
  if (!target) {
    // A call held before its tool was retired: refused, never run as a method.
    const message = isRetiredTool(stored.tool) ? `This approval was for ${stored.tool}, which was retired before it ran. ${retiredToolAnswer(stored.tool)}` : "Stored tool is no longer available; nothing ran.";
    await finish(`Not run: ${message}`);
    throw new Error(message);
  }
  if (digest(approvalArgsJson(stored.args)) !== stored.argsHash) {
    const message = "Stored arguments failed integrity verification.";
    await finish(`Not run: ${message}`);
    throw new Error(message);
  }
  try {
    const out = await run(convex, target, parseToolArgs(target, stored.args), options);
    // A refusal goes first, so a stored answer cut to fit still says it was one (savedOutcome).
    await finish(JSON.stringify(out.refused === null ? out.value : { refused: out.refused, ...(out.value as object) }));
    return out;
  } catch (error) {
    const known = explainConvexError(error);
    await finish(`Execution failed: ${known.kind !== "internal" ? known.message : error instanceof Error ? error.message : String(error)}`);
    throw error;
  }
}

export function toolFailure(tool: CanonTool, args: Args, error: unknown, requestUrl?: string) {
  const data = error && typeof error === "object" && "data" in error ? error.data : undefined;
  if (data && typeof data === "object" && "kind" in data && data.kind === "connect_required" && "path" in data && typeof data.path === "string" && /^\/dashboard\//.test(data.path)) {
    const reason = "message" in data ? String(data.message) : "Connect the external account";
    try {
      const incoming = requestUrl ? new URL(requestUrl) : undefined;
      const localBase = incoming && ["localhost", "127.0.0.1"].includes(incoming.hostname) ? incoming.origin : undefined;
      const url = new URL(data.path, process.env.NEXT_PUBLIC_SITE_URL || localBase).href;
      return { url, message: `${reason} Open ${url}, then retry after connecting.` };
    } catch {
      return { path: data.path, message: `${reason}. Open ${data.path} in Canon, then retry. Configure NEXT_PUBLIC_SITE_URL to enable connect links.` };
    }
  }
  return { message: toolErrorMessage(tool, args, error).slice(0, 2000) };
}
