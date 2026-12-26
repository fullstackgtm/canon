/**
 * A person's own API key at a model provider (convex/aiKey.ts): which provider a pasted key is from, the model Canon
 * runs on it, and what went wrong with it in words its owner can act on. Unlike a plan it costs them money per call.
 * Pure, so the page and Convex's default runtime can import it. The calls themselves are llm.ts's.
 */

export const OPENROUTER_API_BASE = "https://openrouter.ai/api";

export const OWN_KEY_PROVIDERS = {
  openai: {
    name: "OpenAI", model: "gpt-6-luna",
    keys: "https://platform.openai.com/settings/organization/api-keys", billing: "https://platform.openai.com/settings/organization/billing",
    limits: "https://platform.openai.com/settings/organization/limits",
  },
  anthropic: {
    name: "Anthropic", model: "claude-haiku-5-5",
    keys: "https://platform.claude.com/settings/keys", billing: "https://platform.claude.com/settings/billing",
    limits: "https://platform.claude.com/settings/limits",
  },
  openrouter: {
    name: "OpenRouter", model: "anthropic/claude-haiku-5.5",
    keys: "https://openrouter.ai/keys", billing: "https://openrouter.ai/credits",
    limits: "https://openrouter.ai/keys",
  },
} as const;
export type OwnKeyProvider = keyof typeof OWN_KEY_PROVIDERS;

/** The most one answer may hold. OpenRouter sets money aside for this much before it answers, so an open end can refuse a small balance. */
export const OWN_KEY_MAX_TOKENS = 16_000;

/** The provider whose key this looks like; null when it is none of them, or a Claude plan's setup token. */
export function ownKeyProvider(key: string): OwnKeyProvider | null {
  if (!/^sk-[\x21-\x7e]{8,512}$/.test(key) || key.startsWith("sk-ant-oat")) return null;
  return key.startsWith("sk-ant-") ? "anthropic" : key.startsWith("sk-or-") ? "openrouter" : "openai";
}

/** A model provider's refusal. `said`: its error codes, for telling refusals apart. The message holds the status line only. */
export class ProviderRefusal extends Error {
  readonly status: number;
  readonly said: string;
  constructor(message: string, status: number, said = "") {
    super(message);
    this.status = status;
    this.said = said;
  }
}

/** What went wrong with a person's own key, ready to show them. `passing`: the next call may well work. */
export class OwnKeyProblem extends Error {
  readonly passing: boolean;
  constructor(message: string, passing: boolean) {
    super(message);
    this.name = "OwnKeyProblem";
    this.passing = passing;
  }
}

/** The codes in a provider's error body. Never its message, which can repeat what was sent; only Anthropic's words for an empty account and a reached limit are looked for, since it gives those no code. */
export function refusalCodes(body: unknown): string {
  const error = (body as { error?: unknown } | null)?.error as Record<string, unknown> | undefined;
  if (!error || typeof error !== "object") return "";
  const more = (value: unknown, ...names: string[]) => names.map((name) => (value as Record<string, unknown> | null | undefined)?.[name]);
  const codes = [error.code, error.type, ...more(error.metadata, "error_type", "limit_source"), ...more(error.details, "error_code")];
  if (typeof error.message === "string" && /credit balance is too low/i.test(error.message)) codes.push("credit_balance_exhausted");
  if (typeof error.message === "string" && /reached your specified .*usage limits/i.test(error.message)) codes.push("spend_limit");
  return codes.filter((code) => typeof code === "string" || typeof code === "number").join(" ").slice(0, 400);
}

/** `error` from a call on a person's own key, in words that name the key and the fix. */
export function ownKeyProblem(provider: OwnKeyProvider, error: unknown): OwnKeyProblem {
  const { name, model, billing, limits } = OWN_KEY_PROVIDERS[provider];
  const { status, said } = error instanceof ProviderRefusal ? error : { status: 0, said: "" };
  const at = (url: string) => url.replace("https://", "");
  const stop = (words: string) => new OwnKeyProblem(words, false);
  if (status === 402 && /key_limit/.test(said) || /spend_limit|usage_limit|key_limit/.test(said)) return stop(`Your ${name} key has reached its spending limit. Raise the limit at ${at(limits)}, or wait until it resets.`);
  if (status === 402 || /credit_balance|insufficient_quota|billing_error|payment_required|openrouter_credits/.test(said)) return stop(`Your ${name} key has no credit left, or too little for one answer. Add credit at ${at(billing)}, then try again.`);
  if (status === 401 || /invalid_api_key|authentication/.test(said)) return stop(`${name} refused your key: it is wrong, expired or was deleted. Replace it in Integrations → AI key.`);
  if (status === 404 || /model_not_found/.test(said)) return stop(`Your ${name} key can't use ${model}, the model Canon runs on it. Allow that model at ${name}, or replace the key in Integrations → AI key.`);
  if (status === 403) return stop(`${name} doesn't allow your key to do this. Check the key's permissions there, or replace it in Integrations → AI key.`);
  if (status === 429 || /rate_limit|slow_down/.test(said)) return stop(`Your ${name} key is at its rate limit. Wait a minute, then try again.`);
  if (status >= 500 || /overloaded|unavailable|server_error/.test(said)) return stop(`${name} is busy or down right now, so your key got no answer. Try again in a few minutes.`);
  if (status) return new OwnKeyProblem(`${name} refused this request on your key. Try again; if it keeps happening, replace the key in Integrations → AI key.`, true);
  if (error instanceof Error && /^Cannot reach /.test(error.message)) return stop(`Canon couldn't reach ${name} with your key. Check that this server can reach the internet, then try again.`);
  return new OwnKeyProblem(`${name} gave no usable answer on your key. Try again.`, true);
}
