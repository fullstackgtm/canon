"use node";
/**
 * Derive an ICP from a company's website (the signup research's model call) and save it, inactive unless it
 * is the first. It runs on the caller's connected ChatGPT plan; without one, on the deployment's OpenRouter key; or,
 * when they press for it, on their Claude plan or their own AI key.
 */
import { requireWritableAgent } from "./agentIdentityData";
import { forcedToolCall, type LlmCallOptions } from "../engine/src/llm.ts";
import { DEFAULT_ICP_DERIVATION_MODEL, OPENROUTER_API_BASE } from "../engine/src/icpDerive.ts";
import { ConvexError, v } from "convex/values";
import { action, internalAction, type ActionCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { deriveWebsiteIcp } from "../engine/src/icpDerive.ts";
import { memoFetcher } from "./researchSessionActions";
import { icpFailureMessage, normalizeDomain } from "./lib/researchPipeline";
import { isSelfHost } from "./lib/integrationsAvailable";
import { specFromIcp } from "./lib/icps";
import { pressStopped, requireClickLlm, resolveLlm } from "./lib/llmResolver";
import { pressArgs } from "./lib/press";

type Ctx = ActionCtx;

/** The model call behind both a requested derivation and a suggestion; logs and throws a user-facing message on failure. */
async function deriveFor(ctx: Ctx, orgId: Id<"organizations">, userId: Id<"users">, domain: string, pressed: LlmCallOptions | null = null) {
  const llm = pressed ?? await resolveLlm(ctx, userId);
  const apiKey = process.env.OPENROUTER_API_KEY?.trim();
  const selfHost = isSelfHost();
  if (!llm && !apiKey) {
    throw new ConvexError(
      selfHost
        ? "Connect your ChatGPT plan or add an AI key in Integrations, or set OPENROUTER_API_KEY, to derive an ICP."
        : "Connect your ChatGPT plan or add an AI key in Integrations to derive an ICP.",
    );
  }
  try {
    return await deriveWebsiteIcp({ domain, ...(llm ? { llm } : { apiKey }), fetchPages: memoFetcher(ctx, orgId, "icp_derive"),
      derive: async (prompt, model, tool) => {
        let hit = false;
        try {
          const result = await forcedToolCall(prompt, tool.name, tool.schema, model || DEFAULT_ICP_DERIVATION_MODEL, llm ?? { provider: "openai", apiKey: apiKey!, openaiBaseUrl: OPENROUTER_API_BASE });
          hit = true;
          return result as Record<string, unknown>;
        } finally {
          if (!llm) await ctx.runMutation(internal.records.recordProviderCall, { orgId, provider: "openrouter", endpoint: "derive_website_icp", feature: "icp_derive", costMicro: 0, outcome: hit ? "hit" : "miss" });
        }
      } });
  } catch (error) {
    const message = pressStopped(error)?.data ?? icpFailureMessage(domain, error, { selfHost });
    await ctx.runMutation(internal.researchSessions.logFailure, {
      domain, stage: "deriving", message, detail: error instanceof Error ? error.message : String(error), orgId,
    });
    throw new ConvexError(message);
  }
}

export const deriveFromWebsite = action({
  args: { domain: v.string(), ...pressArgs },
  handler: async (ctx, args): Promise<{ icpId: Id<"icps"> }> => {
    await requireWritableAgent(ctx);
    const { orgId, userId } = await ctx.runQuery(internal.icps.editor, {});
    let domain: string;
    try {
      domain = normalizeDomain(args.domain);
    } catch (error) {
      throw new ConvexError(error instanceof Error ? error.message : "Invalid domain.");
    }
    const pressed = args.useClaude || args.useKey ? await requireClickLlm(ctx, userId, args, "derive an ICP") : null;
    await ctx.runMutation(internal.icps.reserveDerivation, { orgId });
    const derived = await deriveFor(ctx, orgId, userId, domain, pressed);
    const name = `${derived.company.name || domain} (from website)`;
    const icpId: Id<"icps"> = await ctx.runMutation(internal.icps.insertDerived, { orgId, userId, name, domain, spec: specFromIcp(derived.icp) });
    return { icpId };
  },
});

/** Derive a claimed suggestion and settle its row. Claiming it reserved the daily allowance (icpSuggestions.claim). */
async function fill(ctx: Ctx, suggestionId: Id<"icpSuggestions">, pressed: LlmCallOptions | null = null): Promise<void> {
  const row = await ctx.runQuery(internal.icpSuggestions.get, { suggestionId });
  if (!row || row.status !== "running") return;
  try {
    const derived = await deriveFor(ctx, row.orgId, row.requestedBy, row.domain, pressed);
    await ctx.runMutation(internal.icpSuggestions.settle, {
      suggestionId, name: `${derived.company.name || row.domain}`, summary: derived.company.summary || undefined, spec: specFromIcp(derived.icp),
    });
  } catch (error) {
    await ctx.runMutation(internal.icpSuggestions.settle, { suggestionId, error: error instanceof ConvexError ? String(error.data) : icpFailureMessage(row.domain, error, { selfHost: isSelfHost() }) });
  }
}

/** A suggestion that started by itself, on ChatGPT or the deployment's key (icpSuggestions.request). */
export const deriveSuggestion = internalAction({
  args: { suggestionId: v.id("icpSuggestions") },
  handler: (ctx, { suggestionId }) => fill(ctx, suggestionId),
});

/**
 * The same suggestion on the Claude plan, or with `useKey` the own AI key, of the person pressing the button. It is
 * checked before anything is claimed, so a press without one spends nothing. The result, or why it failed, shows on the suggestion's row.
 */
export const suggestWithClaude = action({
  args: { domain: v.optional(v.string()), ...pressArgs },
  handler: async (ctx, { domain, ...press }): Promise<null> => {
    await requireWritableAgent(ctx);
    const { userId } = await ctx.runQuery(internal.icps.editor, {});
    const pressed = await requireClickLlm(ctx, userId, press.useKey ? press : { useClaude: true }, "suggest who you sell to");
    const claimed: { suggestionId: Id<"icpSuggestions">; fresh: boolean } | null = await ctx.runMutation(internal.icpSuggestions.claimForClaude, { domain });
    if (claimed?.fresh) await fill(ctx, claimed.suggestionId, pressed);
    return null;
  },
});
