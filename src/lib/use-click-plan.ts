"use client";

import { api } from "../../convex/_generated/api";
import { useOptionalQuery } from "./use-optional-query";

/**
 * The person's plan for something they press here: ChatGPT when it is connected, else Claude. Spread `click` into the
 * action's arguments (convex/lib/llmResolver.ts clickLlm) and say `name` where the button is. Only for a press: nothing
 * may run on a Claude plan by itself.
 */
export function useClickPlan() {
  const chatgpt = useOptionalQuery(api.chatgptAuth.status);
  const claude = useOptionalQuery(api.claudeAuth.status);
  // A ChatGPT status that couldn't be read doesn't move the person to Claude.
  const plan = chatgpt?.status === "connected" ? "chatgpt" as const : chatgpt && claude?.status === "connected" ? "claude" as const : null;
  return {
    chatgpt,
    loading: chatgpt === undefined || (claude === undefined && plan === null),
    /** The plan to use, or null when neither is connected. */
    plan,
    name: plan === "claude" ? "Claude" : "ChatGPT",
    useClaude: plan === "claude",
    click: plan === "claude" ? { useClaude: true as const } : {},
    /** Whether this install can connect a Claude plan. */
    offersClaude: Boolean(claude),
  };
}
