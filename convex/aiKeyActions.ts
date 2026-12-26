"use node";
/** Save a person's own AI key (aiKey.ts) once one very small call with it has worked, made just as the real ones are. */
import { ConvexError, v } from "convex/values";
import { action } from "./_generated/server";
import { internal } from "./_generated/api";
import { forcedToolCall } from "../engine/src/llm.ts";
import { ownKeyProvider, type OwnKeyProvider } from "../engine/src/ownKey.ts";
import { agentClientOf } from "./lib";
import { integrationEnabled } from "./lib/integrationsAvailable";
import { keyLlm, pressProblem } from "./lib/llmResolver";
import { twinFetch } from "./lib/twins";

const TRY_MS = 60_000;

export const save = action({
  args: { key: v.string() },
  handler: async (ctx, args): Promise<{ provider: OwnKeyProvider }> => {
    if (!(await ctx.runQuery(internal.chatgptAuth.currentUserId, {}))) throw new ConvexError("Not authenticated");
    if (await agentClientOf(ctx)) throw new ConvexError("Only a person can save an AI key, in Canon itself.");
    if (!integrationEnabled("aiKey")) throw new ConvexError("This Canon can't keep keys: whoever runs it has set no encryption key.");
    const key = args.key.trim();
    if (key.startsWith("sk-ant-oat")) throw new ConvexError("That is a Claude plan's token, not an API key. Paste it in Integrations → Claude instead.");
    const provider = ownKeyProvider(key);
    if (!provider) throw new ConvexError("That isn't a key from OpenAI, Anthropic or OpenRouter. Theirs start with sk-. Copy the whole key again, with no spaces.");
    // The try sets as much aside for its answer as the real calls do: a balance too small for them fails here, not at the first press.
    const llm = keyLlm(provider, key);
    try {
      await forcedToolCall("Call the tool with ok set to true.", "ready", { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] }, llm.model!, {
        ...llm, feature: "ai_key_check", fetchImpl: (input, init) => twinFetch(input, { ...init, signal: AbortSignal.timeout(TRY_MS) }),
      });
    } catch (error) {
      throw new ConvexError(`${pressProblem(error)?.data ?? "Canon couldn't try this key. Try again in a few minutes."} Nothing was saved.`);
    }
    await ctx.runMutation(internal.aiKey.store, { provider, key });
    return { provider };
  },
});
