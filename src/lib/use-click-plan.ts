"use client";

import { api } from "../../convex/_generated/api";
import { OWN_KEY_PROVIDERS } from "../../engine/src/ownKey";
import { useOptionalQuery } from "./use-optional-query";

/** Kept as they are, so a callback that depends on one stays the same between renders. */
const CLICKS = { chatgpt: {}, claude: { useClaude: true as const }, key: { openai: { useKey: "openai" as const }, anthropic: { useKey: "anthropic" as const }, openrouter: { useKey: "openrouter" as const } } };

/**
 * What something the person presses here runs on: their ChatGPT plan when it is connected, else their Claude plan, else
 * their own AI key. Spread `click` into the action's arguments (convex/lib/llmResolver.ts clickLlm) and say `name` where
 * the button is. Only for a press: nothing may run on a Claude plan or a key by itself.
 */
export function useClickPlan() {
  const chatgpt = useOptionalQuery(api.chatgptAuth.status);
  const claude = useOptionalQuery(api.claudeAuth.status);
  const aiKey = useOptionalQuery(api.aiKey.status);
  // A ChatGPT status that couldn't be read doesn't move the person to Claude. A key costs money, so it is used only
  // where the server says no plan comes first, also one that waits for a sign-in.
  const plan = chatgpt?.status === "connected" ? "chatgpt" as const
    : chatgpt && claude?.status === "connected" ? "claude" as const
    : aiKey?.saved && !aiKey.behind ? "key" as const : null;
  const yourKey = aiKey?.saved ? `your ${OWN_KEY_PROVIDERS[aiKey.saved.provider].name} key` : "your AI key";
  const name = plan === "claude" ? "Claude" : plan === "key" ? yourKey : "ChatGPT";
  return {
    chatgpt,
    loading: plan === null && (chatgpt === undefined || claude === undefined || aiKey === undefined),
    /** What to use, or null when nothing is connected. */
    plan,
    /** As a button says it: "Draft with Claude", "Draft with your OpenAI key". */
    name,
    /** As a sentence says it: "Runs on your Claude plan". */
    runsOn: plan === "key" ? yourKey : `your ${name} plan`,
    /** It runs only while the person waits: a Claude plan or a key. */
    pressOnly: plan === "claude" || plan === "key",
    click: plan === "key" && aiKey?.saved ? CLICKS.key[aiKey.saved.provider] : CLICKS[plan === "claude" ? "claude" : "chatgpt"],
    /** Whether this install can connect a Claude plan. */
    offersClaude: Boolean(claude),
    /** Whether this install can keep a person's own key. */
    offersKey: Boolean(aiKey),
    /** A key is saved, whether or not a plan comes before it. */
    keySaved: Boolean(aiKey?.saved),
  };
}
