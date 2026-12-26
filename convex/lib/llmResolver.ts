import { ConvexError } from "convex/values";
import type { ActionCtx } from "../_generated/server";
import { integrationEnabled } from "./integrationsAvailable.ts";

import type { Id } from "../_generated/dataModel";
import { internal } from "../_generated/api";
// Type-only: llm.ts itself pulls in the Node credential store.
import type { LlmCallOptions } from "../../engine/src/llm.ts";
import { ChatgptReauthRequired, chatgptIdentity, refreshChatgptTokens } from "../../engine/src/chatgptAuth.ts";
import { OPENROUTER_API_BASE, OWN_KEY_PROVIDERS, OwnKeyProblem, type OwnKeyProvider } from "../../engine/src/ownKey.ts";
import type { Press } from "./press";
import { decryptFromStorage, encryptForStorage } from "./tokenHelpers";

/** Refresh this far ahead of expiry so a long run doesn't expire mid-flight. */
const REFRESH_MARGIN_MS = 10 * 60_000;

/**
 * The single place Convex picks an LLM for a task: the acting user's connected
 * ChatGPT plan, so inference is on their budget. There is deliberately no
 * server-key fallback: agent runs are unlimited on a flat plan, so Canon must
 * not pay for them (docs/pricing.md). Returns null when the user has no
 * connected plan; callers keep their no-LLM fallback.
 * Every new AI feature should resolve its LLM through here.
 */
export async function resolveLlm(
  ctx: ActionCtx,
  userId: Id<"users"> | null | undefined,
  options?: { refresh?: boolean },
): Promise<LlmCallOptions | null> {
  return userId ? chatgptLlmForUser(ctx, userId, options) : null;
}

/** The user's ChatGPT session as LLM options, refreshed if near expiry; null if not connected. */
export async function chatgptLlmForUser(ctx: ActionCtx, userId: Id<"users">, { refresh = true } = {}): Promise<LlmCallOptions | null> {
  if (!integrationEnabled("chatgpt")) return null;
  const row = await ctx.runQuery(internal.chatgptAuth.getRow, { userId });
  if (!row || row.status !== "connected" || !row.accessToken || !row.refreshToken || !row.idToken || !row.accountId) {
    return null;
  }
  const remaining = (row.accessTokenExpiresAt ?? 0) - Date.now();
  if (!refresh && remaining <= 0) return null;
  let accessToken = await decryptFromStorage(row.accessToken);
  // As stored: whoever acts on this session later names the one it used.
  let refreshToken = row.refreshToken;
  if (refresh && remaining < REFRESH_MARGIN_MS) {
    try {
      const tokens = await refreshChatgptTokens({
        accessToken,
        refreshToken: await decryptFromStorage(row.refreshToken),
        idToken: await decryptFromStorage(row.idToken),
      });
      const nextRefresh = await encryptForStorage(tokens.refreshToken);
      const saved = await ctx.runMutation(internal.chatgptAuth.saveRefreshed, {
        userId,
        expectedRefreshToken: row.refreshToken,
        accessToken: await encryptForStorage(tokens.accessToken),
        refreshToken: nextRefresh,
        idToken: await encryptForStorage(tokens.idToken),
        accessTokenExpiresAt: chatgptIdentity(tokens).accessTokenExpiresAt,
      });
      // Lost the race to a concurrent refresh: its tokens are the live ones.
      if (!saved) return chatgptLlmForUser(ctx, userId);
      accessToken = tokens.accessToken;
      refreshToken = nextRefresh;
    } catch (error) {
      if (!(error instanceof ChatgptReauthRequired)) throw error;
      await ctx.runMutation(internal.chatgptAuth.markError, {
        userId,
        error: error.message,
        expectedRefreshToken: row.refreshToken,
      });
      return null;
    }
  }
  return {
    provider: "chatgpt",
    apiKey: accessToken,
    chatgptAccountId: row.accountId,
    model: process.env.CHATGPT_MODEL || undefined,
    // Refused before its time (signed out everywhere, say): ask for a new one now, which finds out whether the plan needs a sign-in.
    onChatgptRefused: async () => {
      if (await ctx.runMutation(internal.chatgptAuth.expireSession, { userId, expectedRefreshToken: refreshToken })) await chatgptLlmForUser(ctx, userId);
    },
  };
}

type ClaudeClick = { trigger: "user-click"; actingUserId: Id<"users"> };

export async function resolveClaudeLlm(
  ctx: ActionCtx,
  userId: Id<"users">,
  click?: ClaudeClick,
): Promise<LlmCallOptions | null> {
  if (click?.trigger !== "user-click" || click.actingUserId !== userId || !integrationEnabled("claude")) return null;
  const row = await ctx.runQuery(internal.claudeAuth.getOwnConnection, { actingUserId: click.actingUserId });
  if (row?.status !== "connected" || row.userId !== userId) return null;
  return {
    provider: "claude-code",
    claudeCodeSignal: AbortSignal.timeout(8 * 60_000),
    apiKey: await decryptFromStorage(row.token),
    claudeCode: {
      userId,
      baseUrl: process.env.RECORD_SERVICE_URL!.trim(),
      serviceToken: process.env.RECORD_SERVICE_TOKEN!.trim(),
    },
  };
}

/** A person's own key as LLM options, with the model and address Canon runs it on. */
export function keyLlm(provider: OwnKeyProvider, apiKey: string): LlmCallOptions {
  const { model } = OWN_KEY_PROVIDERS[provider];
  // OpenRouter speaks OpenAI's chat format.
  return provider === "openrouter" ? { provider: "openai", openaiBaseUrl: OPENROUTER_API_BASE, apiKey, model, ownKey: provider } : { provider, apiKey, model, ownKey: provider };
}

/** The signed-in person's own AI key (convex/aiKey.ts); null when they saved none, or when it isn't they who ask. */
async function resolveKeyLlm(ctx: ActionCtx, userId: Id<"users">, named: OwnKeyProvider): Promise<LlmCallOptions | null> {
  const row = await ctx.runQuery(internal.aiKey.getOwn, { actingUserId: userId });
  if (!row) return null;
  if (row.provider !== named) throw new ConvexError(`Your AI key was replaced with one from ${OWN_KEY_PROVIDERS[row.provider].name}. Start again to use it.`);
  const key = await decryptFromStorage(row.key).catch(() => {
    throw new ConvexError("Canon can't read your saved AI key any more. Paste it again in Integrations → AI key.");
  });
  return keyLlm(row.provider, key);
}

/**
 * What one click runs on: the caller's Claude plan or their own AI key when the page says so (`press`, from
 * useClickPlan in src/lib/use-click-plan.ts), else their ChatGPT plan. Never another one instead: the button named it,
 * and a key costs money. Only for an action a person starts and waits for, since a Claude plan and a key answer nobody
 * but their signed-in owner.
 */
export function clickLlm(ctx: ActionCtx, userId: Id<"users">, press: Press): Promise<LlmCallOptions | null> {
  if (press.useKey) return resolveKeyLlm(ctx, userId, press.useKey);
  return press.useClaude ? resolveClaudeLlm(ctx, userId, { trigger: "user-click", actingUserId: userId }) : resolveLlm(ctx, userId);
}

/** clickLlm, or an error that says what connecting one is for: "read company websites". */
export async function requireClickLlm(ctx: ActionCtx, userId: Id<"users">, press: Press, to: string): Promise<LlmCallOptions> {
  const llm = await clickLlm(ctx, userId, press);
  if (llm) return llm;
  if (press.useKey) throw new ConvexError(`Add your AI key in Integrations → AI key to ${to}.`);
  if (press.useClaude) throw new ConvexError(`Connect your Claude plan in Integrations to ${to}.`);
  throw new ConvexError(`Connect your ${integrationEnabled("claude") ? "ChatGPT or Claude" : "ChatGPT"} plan, or add an AI key, in Integrations to ${to}.`);
}

/** The plan or key's provider as a person knows it. */
export const planName = (llm: Pick<LlmCallOptions, "provider" | "ownKey">) => (llm.ownKey ? OWN_KEY_PROVIDERS[llm.ownKey].name : llm.provider === "claude-code" ? "Claude" : "ChatGPT");

/** What went wrong with the Claude plan or the person's own key a press ran on, in words for them (engine/src/llm.ts, ownKey.ts). Convex hides a plain error's text from the page. */
export function pressProblem(error: unknown): ConvexError<string> | null {
  const said = error instanceof OwnKeyProblem || (error instanceof Error && !(error instanceof ConvexError) && /\bClaude Code\b/.test(error.message));
  return said ? new ConvexError((error as Error).message) : null;
}
/** A problem the next call would meet too, unlike one answer that came late or malformed. */
export const pressStopped = (error: unknown) => {
  const lasts = error instanceof OwnKeyProblem ? !error.passing : /busy|could not complete|could not reach/i.test(error instanceof Error ? error.message : "");
  return lasts ? pressProblem(error) : null;
};
