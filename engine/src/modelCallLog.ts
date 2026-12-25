/**
 * One line in the server's log for each model call: which feature asked, which model answered, how long it took and how
 * many tokens it read and wrote. Never any text: no prompt, answer, record, or provider error.
 */

type Usage = {
  input_tokens?: number; output_tokens?: number; prompt_tokens?: number; completion_tokens?: number;
  input_tokens_details?: { cached_tokens?: number }; prompt_tokens_details?: { cached_tokens?: number };
  cache_read_input_tokens?: number; cache_creation_input_tokens?: number;
  output_tokens_details?: { reasoning_tokens?: number }; completion_tokens_details?: { reasoning_tokens?: number };
};
/** Add the usage a provider reported. OpenAI's two shapes, Anthropic's and Jev's are read; anything else counts nothing. */
export type CountTokens = (usage: unknown) => void;

/**
 * Run one model call and log it, failed or not. Retries inside `run` share its line: their time and tokens add up. `feature` is a name from Canon's own code. Only Convex logs: the CLI
 * and the MCP server speak on stdout.
 */
export async function loggedModelCall<T>(call: { feature: string; provider: string; model: string }, run: (count: CountTokens) => Promise<T>): Promise<T> {
  const tokens: Record<string, number> = {};
  const add = (name: string, value: unknown) => { if (Number.isFinite(value)) tokens[name] = (tokens[name] ?? 0) + (value as number); };
  const startedAt = Date.now();
  let ok = false;
  try {
    const answer = await run((raw) => {
      const usage = (raw ?? {}) as Usage;
      // Anthropic keeps cached tokens out of its input count; the others count them in, as this line does.
      add("inputTokens", (usage.input_tokens ?? usage.prompt_tokens ?? NaN) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0));
      add("cachedInputTokens", (usage.input_tokens_details ?? usage.prompt_tokens_details)?.cached_tokens ?? usage.cache_read_input_tokens);
      add("outputTokens", usage.output_tokens ?? usage.completion_tokens);
      add("reasoningTokens", (usage.output_tokens_details ?? usage.completion_tokens_details)?.reasoning_tokens);
    });
    ok = true;
    return answer;
  } finally {
    if (process.env.CONVEX_CLOUD_URL) {
      console.log(`[fsgtm:model] ${JSON.stringify({ feature: call.feature, provider: call.provider, model: call.model, ms: Date.now() - startedAt, ok, ...tokens })}`);
    }
  }
}
