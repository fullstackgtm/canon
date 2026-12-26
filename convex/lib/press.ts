import { v } from "convex/values";
import type { OwnKeyProvider } from "../../engine/src/ownKey.ts";

export const keyProviderV = v.union(v.literal("openai"), v.literal("anthropic"), v.literal("openrouter"));

/**
 * What a press runs on when it isn't the presser's ChatGPT plan: their Claude plan or their own AI key
 * (convex/aiKey.ts). The page says which, from useClickPlan (src/lib/use-click-plan.ts), so nothing moves to a key,
 * which costs money per use, unless the button named it. `useKey` is the provider it named: a key replaced by another
 * provider's while an answer is being written gets none of the rest.
 */
export const pressArgs = { useClaude: v.optional(v.literal(true)), useKey: v.optional(keyProviderV) };
export type Press = { useClaude?: true; useKey?: OwnKeyProvider };
