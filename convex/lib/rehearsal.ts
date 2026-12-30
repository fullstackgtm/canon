/**
 * Rehearsing an agent's call before a person is asked to approve it: the call's own function runs, and everything it
 * wrote or scheduled is rolled back (mcpApprovals.rollBack), so a call that can't work is refused while the agent can
 * still fix it. src/app/mcp/_execute.ts rehearseCall is the caller.
 */
import { ConvexError, v } from "convex/values";
import { getFunctionName, makeFunctionReference, type FunctionReference } from "convex/server";
import type { ActionCtx } from "../_generated/server";

const REHEARSED = "rehearsed";
/** mcpApprovals.rollBack by name: the app server loads this file too, which has no `internal`. */
const rollBack = makeFunctionReference<"mutation", { fn: string; args: Record<string, unknown> }, unknown>("mcpApprovals:rollBack") as unknown as FunctionReference<"mutation", "internal", { fn: string; args: Record<string, unknown> }, unknown>;
/** Thrown where a rehearsal ends: after a rolled-back mutation (with its answer), or at a step that can't be rolled back. */
export const rehearsed = (answer: unknown = null) => new ConvexError({ kind: REHEARSED, answer: (answer ?? null) as never });
/** The answer a rehearsal ended with, or null when `error` is the call's own refusal. */
export function rehearsalOf(error: unknown): { answer: unknown } | null {
  const data = error && typeof error === "object" && "data" in error ? error.data : null;
  return data && typeof data === "object" && "kind" in data && data.kind === REHEARSED ? { answer: "answer" in data ? data.answer : null } : null;
}

/**
 * An action's ctx for a rehearsal: reads are real, a mutation answers and is rolled back, nothing is scheduled, and
 * another action ends it, since what that does can't be rolled back. Only for an action that changes nothing except
 * through `ctx` (REHEARSED_ACTIONS).
 */
export function rehearsalCtx(ctx: ActionCtx): ActionCtx {
  const end = async (): Promise<never> => { throw rehearsed(); };
  const nothing = async () => "" as never;
  return {
    ...ctx,
    runMutation: (async (ref: FunctionReference<"mutation", "public" | "internal">, args: Record<string, unknown> = {}) => {
      try {
        return await ctx.runMutation(rollBack, { fn: getFunctionName(ref), args });
      } catch (error) {
        const done = rehearsalOf(error);
        if (!done) throw error;
        return done.answer;
      }
    }) as ActionCtx["runMutation"],
    runAction: end as ActionCtx["runAction"],
    scheduler: { runAfter: nothing, runAt: nothing, cancel: nothing },
  };
}

/**
 * The ctx of an action that sends, spends or calls another service: `ctx` itself, or in a rehearsal one that ends at the
 * action's first change (rolled back) or first action, so nothing after it happens. Only for an action that does nothing
 * outside Canon before that point.
 */
export function trialCtx(ctx: ActionCtx, rehearse: boolean | undefined): ActionCtx {
  if (!rehearse) return ctx;
  const trial = rehearsalCtx(ctx);
  const runMutation = async (ref: FunctionReference<"mutation", "public" | "internal">, args: Record<string, unknown> = {}): Promise<never> => {
    await trial.runMutation(ref, args);
    // What the change answered is the action's own business.
    throw rehearsed();
  };
  return { ...trial, runMutation: runMutation as ActionCtx["runMutation"] };
}

/** What makes a call to one of REHEARSED_ACTIONS a rehearsal. */
export const rehearseArg = { rehearse: v.optional(v.boolean()) };

/** The actions that take `rehearse`: records' own through rehearsalCtx, the rest through trialCtx (tests/mcpApprovals.test.ts names every other one and why). */
export const REHEARSED_ACTIONS: ReadonlySet<string> = new Set([
  "moduleObjects:call", "modules:writeOp", "objects:bulkScoped", "objects:callScoped", "records:bulkRegister",
  "addRecords:startAccounts", "addRecords:startMarket", "audienceActions:push", "callProviderActions:syncProvider", "dealPlays:queueLinkedin", "dealPlays:removeStep",
  "emailActions:sendToContact", "expleeActions:syncNow", "fieldConsolidationActions:preview", "importUndo:start", "linkedinCadences:enroll", "marketActions:runCapture", "meetingInvitations:send",
  "paidRuns:start", "patchPlanActions:apply", "providerTests:run", "reportViews:create", "salesforceImport:start", "targets:set",
]);

/** The mutations a held call may rehearse: every one a dangerous tool action runs (tests/mcpApprovals.test.ts holds the list complete). */
export const REHEARSED_MUTATIONS: ReadonlySet<string> = new Set([
  "accountHierarchy:startResearch", "agentTurns:archive", "agentTurns:create", "agentTurns:setCrmTrigger",
  "agentTurns:setRouting", "agentTurns:setSlack", "agentTurns:testRun", "agents:setPaused", "audiences:remove",
  "automations:publish", "automations:remove", "automations:revert", "automations:runIcpNow",
  "automations:runOnRecord", "automations:save", "automations:setStatus", "callImports:remove", "customObjects:setArchived",
  "dashboards:remove", "dataModel:setArchived", "dataModel:updateFieldDef", "dealChats:remove",
  "fieldConsolidations:applyRun", "fieldConsolidations:remove", "fieldConsolidations:undoRun", "icpAutoImport:set",
  "icpTree:removeNode", "icps:remove", "integrations:updateSettings", "leadScoring:updateRoutingRule",
  "linkedinCadences:setStatus", "linkedinCadences:update", "market:deleteMap", "moduleDrafts:discard",
  "modules:extendLink", "modules:op", "modules:removeDashboard", "modules:removeReport", "modules:retryBulk",
  "modules:revokeLink", "modules:transition", "objects:remove", "objects:restore", "organizations:updateSettings",
  "patchPlans:approve", "pipelines:save", "reportViews:revoke", "reportViews:setPolicy", "reports:remove",
  "researchAgents:remove", "salesforceMetadata:setObjectSyncEnabled", "savedViews:remove", "staging:approve",
  "staging:discard", "tamSuggestions:start",
]);
