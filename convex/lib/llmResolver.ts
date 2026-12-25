import { ConvexError } from "convex/values";
import type { ActionCtx } from "../_generated/server";
import { integrationEnabled } from "./integrationsAvailable.ts";

import type { Id } from "../_generated/dataModel";
import { internal } from "../_generated/api";
// Type-only: llm.ts itself pulls in the Node credential store.
import type { LlmCallOptions } from "../../engine/src/llm.ts";
import { ChatgptReauthRequired, chatgptIdentity, refreshChatgptTokens } from "../../engine/src/chatgptAuth.ts";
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

/**
 * The plan one click runs on: the caller's Claude plan when the page says so (`useClaude`, from useClickPlan in
 * src/lib/use-click-plan.ts), else their ChatGPT plan. Never the other one instead: the button named the plan. Only for
 * an action a person starts and waits for, since resolveClaudeLlm answers nobody but the signed-in owner.
 */
export function clickLlm(ctx: ActionCtx, userId: Id<"users">, useClaude: true | undefined): Promise<LlmCallOptions | null> {
  return useClaude ? resolveClaudeLlm(ctx, userId, { trigger: "user-click", actingUserId: userId }) : resolveLlm(ctx, userId);
}

/** clickLlm, or an error that says what connecting a plan is for: "read company websites". */
export async function requireClickLlm(ctx: ActionCtx, userId: Id<"users">, useClaude: true | undefined, to: string): Promise<LlmCallOptions> {
  const llm = await clickLlm(ctx, userId, useClaude);
  if (!llm) throw new ConvexError(`Connect your ${useClaude ? "Claude" : integrationEnabled("claude") ? "ChatGPT or Claude" : "ChatGPT"} plan in Integrations to ${to}.`);
  return llm;
}

/** The plan as a person knows it. */
export const planName = (llm: Pick<LlmCallOptions, "provider">) => (llm.provider === "claude-code" ? "Claude" : "ChatGPT");

/** The Claude runner's own words for what went wrong (engine/src/llm.ts), such as a plan to check or a token to reconnect. Convex hides a plain error's text from the page. */
export function claudeProblem(error: unknown): ConvexError<string> | null {
  const said = error instanceof Error && !(error instanceof ConvexError) && /\bClaude Code\b/.test(error.message);
  return said ? new ConvexError(error.message) : null;
}
/** A problem the next call would meet too, unlike one answer that came late or malformed. */
export const claudeStopped = (error: unknown) => (/busy|could not complete|could not reach/i.test(error instanceof Error ? error.message : "") ? claudeProblem(error) : null);
