import { fromJSONSchema } from "zod";
import { getCredential } from "./credentials.ts";
import type { CallInsightType, ExtractedCallInsight } from "./calls.ts";
import { CALL_TYPE_IDS, type CallType } from "./callTypes.ts";
import { loggedModelCall, type CountTokens } from "./modelCallLog.ts";
import { OWN_KEY_MAX_TOKENS, ownKeyProblem, ProviderRefusal, refusalCodes, type OwnKeyProvider } from "./ownKey.ts";
import { readSseEvents } from "./portable/sse.ts";

/**
 * LLM-powered call extraction and scoring using API keys or a connected AI plan. Constrained tool calls keep the output in
 * the same canonical insight shape as the deterministic engine, with
 * mandatory verbatim-quote evidence; every insight is provenance-marked with
 * the extractor that produced it.
 */

export type LlmProvider = "anthropic" | "openai" | "chatgpt" | "claude-code";

export type LlmCredential = { provider: LlmProvider; apiKey: string; source: "env" | "stored" };

export const DEFAULT_MODELS: Record<LlmProvider, string> = {
  anthropic: "claude-haiku-4-5",
  "claude-code": "sonnet",
  openai: "gpt-4o-mini",
  // Small, fast tier on the ChatGPT (Codex) backend. Override per deployment
  // with CHATGPT_MODEL; the backend only serves the Codex model catalog.
  chatgpt: "gpt-6-luna",
};

const ANTHROPIC_URL = "https://api.anthropic.com/v1/messages";
const OPENAI_URL = "https://api.openai.com/v1/chat/completions";
const OPENAI_RESPONSES_URL = "https://api.openai.com/v1/responses";

/**
 * Resolve the effective endpoint, honoring an optional base-URL override.
 * Mirrors the `prospectSources.ts` idiom (`(base ?? default).replace(/\/$/, "")`):
 * trailing-slash-stripped; if the configured base already ends in the known
 * path suffix it is used as-is, otherwise the suffix is appended so callers can
 * pass either a bare origin (`https://glm.example`) or a full endpoint URL.
 * Unset override → the upstream default, so behavior is unchanged.
 */
function resolveLlmUrl(override: string | undefined, defaultUrl: string, pathSuffix: string): string {
  if (!override) return defaultUrl;
  const base = override.replace(/\/$/, "");
  return base.endsWith(pathSuffix) ? base : `${base}${pathSuffix}`;
}
// Bound cost and context: long calls keep the head and tail.
const MAX_TRANSCRIPT_CHARS = 28_000;

export function detectProviderFromKey(apiKey: string): LlmProvider {
  return apiKey.startsWith("sk-ant-") ? "anthropic" : "openai";
}

/** Env first (ANTHROPIC_API_KEY, then OPENAI_API_KEY), then the credential store. */
export function resolveLlmCredential(
  env: Record<string, string | undefined> = process.env,
): LlmCredential | null {
  if (env.ANTHROPIC_API_KEY) return { provider: "anthropic", apiKey: env.ANTHROPIC_API_KEY, source: "env" };
  if (env.OPENAI_API_KEY) return { provider: "openai", apiKey: env.OPENAI_API_KEY, source: "env" };
  for (const provider of ["anthropic", "openai"] as const) {
    const stored = getCredential(provider);
    if (stored?.accessToken) return { provider, apiKey: stored.accessToken, source: "stored" };
  }
  return null;
}

const INSIGHT_TYPES: CallInsightType[] = [
  "pain_point",
  "objection",
  "competitor_mention",
  "next_step",
  "feature_request",
  "pricing",
  "decision_criteria",
  "risk",
  "coaching_moment",
];

const EXTRACT_SCHEMA = {
  type: "object",
  required: ["insights"],
  properties: {
    insights: {
      type: "array",
      items: {
        type: "object",
        required: ["type", "text", "evidence", "importance", "confidence"],
        properties: {
          type: { type: "string", enum: INSIGHT_TYPES },
          text: { type: "string", description: "The insight, concise and specific (one sentence)." },
          evidence: { type: "string", description: "VERBATIM quote from the transcript that grounds this insight. Never paraphrase." },
          speaker: { type: "string", description: "Who said the evidence, exactly as named in the transcript." },
          importance: { type: "integer", minimum: 1, maximum: 5 },
          confidence: { type: "number", minimum: 0, maximum: 1 },
          owner: { type: "string", description: "next_step only: who committed to the action." },
          deadline: { type: "string", description: "next_step only: when, as stated (e.g. 'Thursday 2 PM')." },
          commitment: { type: "string", enum: ["firm", "tentative", "exploratory"], description: "next_step only." },
        },
      },
    },
  },
} as const;

const EXTRACT_INSTRUCTIONS = `Extract GTM insights from this sales call transcript.
Rules:
- evidence MUST be a verbatim quote from the transcript. If you cannot quote it, do not emit the insight.
- text is your concise restatement; one sentence, specific (names, numbers, dates).
- next_step insights are concrete commitments: include owner, deadline (as stated), and commitment level.
- importance: 5 = affects the deal outcome directly, 1 = color.
- Emit nothing for small talk. Quality over quantity.`;

export type LlmCallOptions = {
  provider: LlmProvider;
  apiKey: string;
  model?: string;
  fetchImpl?: typeof fetch;
  imageUrls?: readonly string[];
  /** What the log calls this call, when the tool's name is a workspace's own words. Unset → the tool's name. */
  feature?: string;
  /**
   * Override the Anthropic Messages endpoint — point the package at an
   * OpenAI/Anthropic-compatible gateway (GLM-5.2, z.ai, a local proxy) without
   * code changes. An origin (`https://...`) gets `/v1/messages` appended; a base
   * already ending in `/messages` is used verbatim. Threaded from
   * `ANTHROPIC_API_BASE_URL` at the LlmCallOptions-construction layer (cli.ts),
   * never read inside `forcedToolCall`. Unset → default api.anthropic.com.
   */
  anthropicBaseUrl?: string;
  /** OpenAI equivalent of `anthropicBaseUrl` (e.g. an Ollama OpenAI-compatible
   * endpoint). Origin → `/v1/chat/completions` appended; a base ending in
   * `/chat/completions` is used verbatim. Threaded from `OPENAI_API_BASE_URL`. */
  openaiBaseUrl?: string;
  /** Required when provider is "chatgpt": the ChatGPT workspace the OAuth
   * access token (in `apiKey`) acts for, sent as `chatgpt-account-id`. */
  chatgptAccountId?: string;
  /** Override the ChatGPT Codex backend base (default chatgpt.com/backend-api/codex). */
  chatgptBaseUrl?: string;
  chatgptReasoningEffort?: "low";
  chatgptSignal?: AbortSignal;
  /** Called when ChatGPT answers 401, before the call fails. */
  onChatgptRefused?: () => Promise<void>;
  /** `apiKey` is a person's own key at this provider: a failure is told in words for them (OwnKeyProblem). */
  ownKey?: OwnKeyProvider;
  claudeCode?: { userId: string; baseUrl: string; serviceToken: string };
  claudeCodeSignal?: AbortSignal;
  /** Optional OpenAI-compatible streaming telemetry. Raw reasoning text is
   * deliberately not exposed; only provider-authored summaries and activity. */
  onReasoningSummary?: (summary: string) => void;
  onReasoningActivity?: (receivedCharacters: number) => void;
  /** Safe, coarse phase inferred transiently from reasoning text. The raw text
   * is never passed to callers, logged, or retained after the request. */
  onReasoningPhase?: (phase: string) => void;
};

export type LlmExtractedInsight = ExtractedCallInsight & {
  owner?: string;
  deadline?: string;
  commitment?: "firm" | "tentative" | "exploratory";
};

export async function extractInsightsLlm(
  transcript: string,
  options: LlmCallOptions & { title?: string },
): Promise<{ insights: LlmExtractedInsight[]; model: string }> {
  const model = options.model ?? DEFAULT_MODELS[options.provider];
  const text = truncateTranscript(transcript);
  const prompt = `${EXTRACT_INSTRUCTIONS}\n\n${options.title ? `Call: ${options.title}\n` : ""}Transcript:\n${text}`;
  const result = (await forcedToolCall(prompt, "extract_call_insights", EXTRACT_SCHEMA, model, options)) as {
    insights?: LlmExtractedInsight[];
  };
  const normalizedTranscript = normalizeSpan(text);
  const insights = (result.insights ?? [])
    .filter((insight) => INSIGHT_TYPES.includes(insight.type))
    // Mechanical verbatim gate (mirrors market classify): the prompt asks for a
    // verbatim quote, but a prompt-injected or hallucinated transcript could
    // fabricate a grounded-looking insight that drives a governed writeback.
    // (1) The evidence quote must be a non-trivial verbatim span of the transcript.
    .filter((insight) => {
      const quote = normalizeSpan(insight.evidence ?? "");
      return quote.length >= 12 && normalizedTranscript.includes(quote);
    })
    // (2) For next_step — the only insight type whose `text` is WRITTEN to the CRM
    // (set_field nextStep / create_task body) — the written action must itself be
    // grounded in the verified quote, not just accompanied by an innocuous one.
    // This closes the decoupling attack: a prompt-injected transcript that emits a
    // malicious `text` while quoting an unrelated real span no longer survives.
    .filter((insight) => insight.type !== "next_step" || actionGroundedInEvidence(insight.text, insight.evidence ?? ""))
    .map((insight) => ({
      ...insight,
      title: insight.type.replace(/_/g, " "),
      importance: clamp(Math.round(insight.importance ?? 3), 1, 5),
      confidence: clamp(insight.confidence ?? 0.7, 0, 1),
    }))
    .sort((a, b) => b.importance - a.importance || b.confidence - a.confidence);
  return { insights, model };
}

/** Whitespace/punctuation-spacing-normalized match (same rule as market spans). */
function normalizeSpan(value: string): string {
  return value
    .replace(/\s+([.,;:!?])/g, "$1")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/**
 * Is the written next-step action grounded in its (already transcript-verified)
 * evidence quote? A legitimate next step paraphrases the quote, so it reuses the
 * quote's salient terms; a prompt-injected action ("wire $50,000 to account
 * 1234") quoting an unrelated innocuous span does not. Two checks: every
 * number/amount in the action must appear in the evidence (defeats the
 * financial-exfil class cleanly), and a meaningful share of the action's
 * distinctive (≥4-char) words must appear in the evidence.
 */
function actionGroundedInEvidence(text: string, evidence: string): boolean {
  const action = normalizeSpan(text);
  const quote = normalizeSpan(evidence);
  if (!action) return false;
  const numbers = action.match(/\d[\d,.]*/g) ?? [];
  for (const n of numbers) {
    if (!quote.includes(n)) return false; // an ungrounded amount/account/id is a red flag
  }
  const distinctive = [...new Set(action.split(/[^a-z0-9$]+/).filter((token) => token.length >= 4))];
  if (distinctive.length === 0) return false;
  const grounded = distinctive.filter((token) => quote.includes(token)).length;
  return grounded / distinctive.length >= 0.4;
}

// ── Rubric scoring ─────────────────────────────────────────────────────────

/** A qualitative band over the weighted overall (e.g. "developing" at >=2). */
export type ScoreBand = { label: string; min: number; meaning?: string };

export type RubricDimension = {
  name: string;
  weight: number;
  rubric: string;
  /** Anchored behavioral examples of a top score — sharpens the model and cuts variance. */
  anchorsHigh?: string[];
  /** Anchored behavioral examples of a bottom score. */
  anchorsLow?: string[];
  /** Verbatim phrases to listen for — tightens evidence grounding. */
  evidenceCues?: string[];
  /** Reflective questions surfaced to the rep alongside the score. */
  coachingPrompts?: string[];
};

export type Rubric = {
  scale: number;
  /** Display name (e.g. the call type this rubric is built for). */
  name?: string;
  /** The call type this rubric scores, when type-specific. */
  callType?: CallType;
  dimensions: RubricDimension[];
  /** Optional qualitative bands over the weighted overall. */
  bands?: ScoreBand[];
};

export const DEFAULT_RUBRIC: Rubric = {
  scale: 5,
  name: "Generic",
  dimensions: [
    { name: "Depth of Discovery", weight: 1.2, rubric: "Did the rep uncover concrete pain, current process, and cost of inaction with specifics — 5 — or stay at surface level — 1?" },
    { name: "Next Steps & Commitment", weight: 1.2, rubric: "Did the call end with a specific, time-bound, mutually agreed next step (5) or vague intentions (1)?" },
    { name: "Stakeholder Engagement", weight: 1.0, rubric: "Were decision makers and influencers identified and engaged (5) or is the rep single-threaded with an unknown buying group (1)?" },
    { name: "Value Articulation", weight: 1.0, rubric: "Was value tied to the prospect's own stated problems and numbers (5) or generic feature talk (1)?" },
    { name: "Objection Handling", weight: 1.0, rubric: "Were concerns surfaced, acknowledged, and resolved with evidence (5), or dismissed/avoided (1)?" },
  ],
};

export type ScoredDimension = {
  name: string;
  score: number;
  maxScore: number;
  weight: number;
  evidence: string[];
  coachingNote: string;
};

export type CallScorecard = {
  dimensions: ScoredDimension[];
  /** Weighted average, computed deterministically client-side. */
  overallScore: number;
  scale: number;
  /** Qualitative band for the overall, computed client-side from the rubric's bands. */
  band?: ScoreBand;
  /** The rubric used, for provenance in reports. */
  rubricName?: string;
  callType?: CallType;
  highlights: string[];
  missedItems: string[];
  model: string;
};

const SCORE_SCHEMA = (scale: number, dimensions: Rubric["dimensions"]) =>
  ({
    type: "object",
    required: ["dimensions", "highlights", "missed_items"],
    properties: {
      dimensions: {
        type: "array",
        items: {
          type: "object",
          required: ["name", "score", "evidence", "coaching_note"],
          properties: {
            name: { type: "string", enum: dimensions.map((d) => d.name) },
            score: { type: "integer", minimum: 1, maximum: scale },
            evidence: { type: "array", items: { type: "string" }, description: "Verbatim quotes supporting the score." },
            coaching_note: { type: "string", description: "One actionable sentence, max 25 words." },
          },
        },
      },
      highlights: { type: "array", items: { type: "string" } },
      missed_items: { type: "array", items: { type: "string" } },
    },
  }) as const;

export async function scoreCallLlm(
  transcript: string,
  rubric: Rubric,
  options: LlmCallOptions & { title?: string },
): Promise<CallScorecard> {
  const model = options.model ?? DEFAULT_MODELS[options.provider];
  const text = truncateTranscript(transcript);
  const rubricText = rubric.dimensions
    .map((d) => {
      const lines = [`- ${d.name} (weight ${d.weight}): ${d.rubric}`];
      if (d.anchorsHigh?.length) lines.push(`    a ${rubric.scale} looks like: ${d.anchorsHigh.join("; ")}`);
      if (d.anchorsLow?.length) lines.push(`    a 1 looks like: ${d.anchorsLow.join("; ")}`);
      if (d.evidenceCues?.length) lines.push(`    listen for: ${d.evidenceCues.join(", ")}`);
      return lines.join("\n");
    })
    .join("\n");
  const heading = rubric.name ? `${rubric.name} call` : "sales call";
  const prompt = `Score this ${heading} against the rubric. Score every dimension 1-${rubric.scale}, calibrating to the anchored examples where given. Ground every score in verbatim quotes; if the transcript gives no signal for a dimension, score it low and say why in the coaching note.\n\nRubric:\n${rubricText}\n\n${options.title ? `Call: ${options.title}\n` : ""}Transcript:\n${text}`;
  const result = (await forcedToolCall(prompt, "score_call", SCORE_SCHEMA(rubric.scale, rubric.dimensions), model, options)) as {
    dimensions?: Array<{ name: string; score: number; evidence?: string[]; coaching_note?: string }>;
    highlights?: string[];
    missed_items?: string[];
  };
  const byName = new Map((result.dimensions ?? []).map((d) => [d.name, d]));
  const dimensions: ScoredDimension[] = rubric.dimensions.map((dim) => {
    const scored = byName.get(dim.name);
    return {
      name: dim.name,
      score: clamp(Math.round(scored?.score ?? 1), 1, rubric.scale),
      maxScore: rubric.scale,
      weight: dim.weight,
      evidence: scored?.evidence ?? [],
      coachingNote: scored?.coaching_note ?? "No signal for this dimension in the transcript.",
    };
  });
  const totalWeight = dimensions.reduce((sum, d) => sum + d.weight, 0);
  const overallScore =
    Math.round((dimensions.reduce((sum, d) => sum + d.score * d.weight, 0) / totalWeight) * 100) / 100;
  const band = rubric.bands?.length
    ? [...rubric.bands].sort((a, b) => b.min - a.min).find((b) => overallScore >= b.min)
    : undefined;
  return {
    dimensions,
    overallScore,
    scale: rubric.scale,
    band,
    rubricName: rubric.name,
    callType: rubric.callType,
    highlights: result.highlights ?? [],
    missedItems: result.missed_items ?? [],
    model,
  };
}

const strArray = (value: unknown): string[] | undefined =>
  Array.isArray(value) && value.length ? value.map((v) => String(v)) : undefined;

export function parseRubric(json: string): Rubric {
  const parsed = JSON.parse(json) as Partial<Rubric>;
  if (!Array.isArray(parsed.dimensions) || parsed.dimensions.length === 0) {
    throw new Error("Rubric needs a dimensions array: { scale, dimensions: [{ name, weight, rubric }] }");
  }
  const bands = Array.isArray(parsed.bands)
    ? parsed.bands
        .filter((b) => b && typeof b.min === "number" && b.label)
        .map((b) => ({ label: String(b.label), min: Number(b.min), meaning: b.meaning ? String(b.meaning) : undefined }))
    : undefined;
  return {
    scale: parsed.scale ?? 5,
    name: parsed.name ? String(parsed.name) : undefined,
    callType: parsed.callType,
    bands: bands?.length ? bands : undefined,
    dimensions: parsed.dimensions.map((d) => ({
      name: String(d.name),
      weight: typeof d.weight === "number" ? d.weight : 1,
      rubric: String(d.rubric ?? ""),
      anchorsHigh: strArray(d.anchorsHigh),
      anchorsLow: strArray(d.anchorsLow),
      evidenceCues: strArray(d.evidenceCues),
      coachingPrompts: strArray(d.coachingPrompts),
    })),
  };
}

// ── Call-type classification (LLM tiebreak) ────────────────────────────────

const CLASSIFY_SCHEMA = {
  type: "object",
  required: ["type", "reason"],
  properties: {
    type: { type: "string", enum: CALL_TYPE_IDS },
    reason: { type: "string", description: "One sentence, citing what in the transcript decided it." },
  },
} as const;

export type LlmCallClassification = { type: CallType; reason: string; model: string; method: "llm" };

/**
 * Model tiebreak for call-type classification — the opt-in counterpart to the
 * deterministic `classifyCall`. Same forced-tool-call seam as every other LLM
 * feature; returns the canonical CallType plus a one-line reason.
 */
export async function classifyCallLlm(
  transcript: string,
  defs: Array<{ id: string; name: string; definition: string }>,
  options: LlmCallOptions & { title?: string },
): Promise<LlmCallClassification> {
  const model = options.model ?? DEFAULT_MODELS[options.provider];
  const text = truncateTranscript(transcript);
  const taxonomy = defs.map((d) => `- ${d.id} (${d.name}): ${d.definition}`).join("\n");
  const prompt = `Classify this sales call into exactly one type from the taxonomy. Pick the single best fit; use "other" only if none apply.\n\nTaxonomy:\n${taxonomy}\n\n${options.title ? `Call: ${options.title}\n` : ""}Transcript:\n${text}`;
  const result = (await forcedToolCall(prompt, "classify_call", CLASSIFY_SCHEMA, model, options)) as {
    type?: CallType;
    reason?: string;
  };
  return {
    type: (result.type as CallType) ?? "other",
    reason: result.reason ?? "Model did not give a reason.",
    model,
    method: "llm",
  };
}

// ── Provider plumbing (raw fetch, forced tool calls) ───────────────────────

/**
 * Shared constrained-tool-call plumbing: force the model to answer through a
 * single tool whose input_schema is the output contract. Exported for other
 * semi-deterministic features (market classification) — every LLM feature in
 * the package goes through this one seam. Each call leaves one line in the
 * log, without text (modelCallLog.ts).
 */
export async function forcedToolCall(
  prompt: string,
  toolName: string,
  schema: object,
  model: string,
  options: LlmCallOptions,
): Promise<unknown> {
  // OpenRouter speaks OpenAI's protocol, so callers name it by its address.
  const provider = options.provider === "openai" && options.openaiBaseUrl?.startsWith("https://openrouter.ai/") ? "openrouter" : options.provider;
  return loggedModelCall({ feature: options.feature ?? toolName, provider, model }, async (count) => {
    try {
      return await callTool(prompt, toolName, schema, model, options, count);
    } catch (error) {
      // A call Canon itself ended is no fault of the key.
      if (!options.ownKey || (error instanceof Error && error.name === "AbortError")) throw error;
      throw ownKeyProblem(options.ownKey, error);
    }
  });
}

async function callTool(prompt: string, toolName: string, schema: object, model: string, options: LlmCallOptions, count: CountTokens): Promise<unknown> {
  const fetchImpl = options.fetchImpl ?? fetch;
  if (options.provider !== "claude-code" && options.apiKey.startsWith("sk-ant-oat")) {
    throw new Error("Claude setup tokens require the Claude Code runner.");
  }
  // OpenAI's newer models take a tool with reasoning on the Responses API only, which is what the ChatGPT backend speaks.
  if (options.provider === "chatgpt" || options.ownKey === "openai") {
    return responsesToolCall(fetchImpl, prompt, toolName, schema, model, options, count);
  }
  if (options.imageUrls?.length) throw new Error("Image references require a connected ChatGPT plan.");
  if (options.provider === "claude-code") return claudeCodeToolCall(fetchImpl, prompt, schema, model, options, count);
  if (options.provider === "anthropic") {
    const anthropicUrl = resolveLlmUrl(options.anthropicBaseUrl, ANTHROPIC_URL, "/v1/messages");
    const response = await llmFetch(fetchImpl, anthropicUrl, options, {
      method: "POST",
      headers: {
        "x-api-key": options.apiKey,
        "anthropic-version": "2023-06-01",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        max_tokens: options.ownKey ? OWN_KEY_MAX_TOKENS : 4096,
        tools: [{ name: toolName, description: `Return the ${toolName} result.`, input_schema: schema }],
        tool_choice: { type: "tool", name: toolName },
        messages: [{ role: "user", content: prompt }],
      }),
    });
    count((response as { usage?: unknown }).usage);
    const block = (response as { content?: Array<{ type: string; input?: unknown }> }).content?.find(
      (item) => item.type === "tool_use",
    );
    if (!block?.input) throw new Error("Anthropic returned no tool call — try again or a different --model.");
    return block.input;
  }
  const openaiUrl = resolveLlmUrl(options.openaiBaseUrl, OPENAI_URL, "/v1/chat/completions");
  const requestBody = {
    model,
    ...(options.ownKey ? { max_tokens: OWN_KEY_MAX_TOKENS } : {}),
    messages: [{ role: "user", content: prompt }],
    tools: [{ type: "function", function: { name: toolName, parameters: schema } }],
    tool_choice: { type: "function", function: { name: toolName } },
  };
  if (options.onReasoningSummary || options.onReasoningActivity || options.onReasoningPhase) {
    return streamOpenAiToolCall(fetchImpl, openaiUrl, requestBody, options, count);
  }
  const response = await llmFetch(fetchImpl, openaiUrl, options, {
    method: "POST",
    headers: { Authorization: `Bearer ${options.apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify(requestBody),
  });
  count((response as { usage?: unknown }).usage);
  const call = (response as { choices?: Array<{ message?: { tool_calls?: Array<{ function?: { arguments?: string } }> } }> })
    .choices?.[0]?.message?.tool_calls?.[0];
  // OpenRouter reports a failure of the model behind it inside an answer with status 200.
  const failed = (response as { error?: { code?: unknown } }).error;
  if (failed) throw new ProviderRefusal("OpenRouter returned an error.", Number(failed.code) || 0, refusalCodes(response));
  if (!call?.function?.arguments) throw new Error("OpenAI returned no tool call — try again or a different --model.");
  return JSON.parse(call.function.arguments);
}

async function streamOpenAiToolCall(
  fetchImpl: typeof fetch,
  url: string,
  body: object,
  options: LlmCallOptions,
  count: CountTokens,
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${options.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ ...body, stream: true, stream_options: { include_usage: true }, reasoning: { enabled: true, exclude: false } }),
    });
  } catch (error) {
    const cause = error instanceof Error && error.cause instanceof Error ? `: ${error.cause.message}` : "";
    throw new Error(`Cannot reach ${new URL(url).hostname}${cause}. Check network access.`);
  }
  if (!response.ok) throw await llmApiError(response, url, options);
  if (!response.body) throw new Error("LLM API returned no streaming response body.");
  let argumentsJson = "";
  let reasoningCharacters = 0;
  let lastActivityReport = 0;
  let recentReasoning = "";
  // Each report covers the whole answer so far.
  let usage: unknown;
  const seenSummaries = new Set<string>();
  const seenPhases = new Set<string>();
  for await (const event of readSseEvents(response.body)) {
    const chunk = event as { usage?: unknown; choices?: Array<{ delta?: { reasoning?: string; reasoning_details?: Array<{ type?: string; summary?: string; text?: string }>; tool_calls?: Array<{ function?: { arguments?: string } }> } }> };
    usage = chunk.usage ?? usage;
    const delta = chunk.choices?.[0]?.delta;
    argumentsJson += delta?.tool_calls?.[0]?.function?.arguments ?? "";
    const detailText = (delta?.reasoning_details ?? []).filter((detail) => detail.type === "reasoning.text").map((detail) => detail.text ?? "").join("");
    const reasoningText = delta?.reasoning || detailText;
    reasoningCharacters += reasoningText.length;
    if (reasoningText) {
      recentReasoning = `${recentReasoning}${reasoningText}`.slice(-600);
      const phase = reasoningPhase(recentReasoning);
      if (phase && !seenPhases.has(phase)) { seenPhases.add(phase); options.onReasoningPhase?.(phase); }
    }
    for (const detail of delta?.reasoning_details ?? []) {
      if (detail.type !== "reasoning.summary" || !detail.summary) continue;
      const summary = detail.summary.replace(/\s+/g, " ").trim();
      if (summary && !seenSummaries.has(summary)) { seenSummaries.add(summary); options.onReasoningSummary?.(summary); }
    }
    if (reasoningCharacters - lastActivityReport >= 800) {
      lastActivityReport = reasoningCharacters;
      options.onReasoningActivity?.(reasoningCharacters);
    }
  }
  count(usage);
  if (!argumentsJson) throw new Error("OpenAI-compatible model returned no streamed tool call — try again or a different --model.");
  return JSON.parse(argumentsJson);
}

async function claudeCodeToolCall(
  fetchImpl: typeof fetch,
  prompt: string,
  schema: object,
  model: string,
  options: LlmCallOptions,
  count: CountTokens,
): Promise<unknown> {
  const runner = options.claudeCode;
  if (!runner) throw new Error("Claude Code runner is unavailable.");
  const validate = fromJSONSchema(schema as Parameters<typeof fromJSONSchema>[0]);
  const request = `${prompt}\n\nReturn only JSON matching this schema. Do not add Markdown or other text.\n${JSON.stringify(schema)}`;
  let hint = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    const instruction = attempt === 0 ? request : `${request}\nThe previous response was rejected: ${hint} Return one JSON value only, with no code fences.`;
    let response: Response;
    try {
      response = await fetchImpl(`${runner.baseUrl.replace(/\/$/, "")}/v1/claude-code/run`, {
        method: "POST",
        redirect: "error",
        signal: options.claudeCodeSignal,
        headers: { Authorization: `Bearer ${runner.serviceToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ userId: runner.userId, token: options.apiKey, prompt: instruction, model }),
      });
    } catch {
      throw new Error("Could not reach the Claude Code runner.");
    }
    if (response.status === 429) throw new Error("Claude Code is busy. Try again shortly.");
    if (response.status === 504) throw new Error("Claude Code timed out. Try again.");
    if (!response.ok) throw new Error("Claude Code could not complete the request. Check your plan or reconnect your token.");
    const result = (await response.json().catch(() => null)) as { text?: unknown; usage?: unknown } | null;
    count(result?.usage);
    // A response that echoes the token is fatal: never send the token again.
    if (typeof result?.text !== "string" || result.text.includes(options.apiKey)) {
      throw new Error("Claude Code returned an invalid response.");
    }
    let value: unknown;
    try {
      value = JSON.parse(stripJsonFence(result.text));
    } catch {
      hint = "it was not valid JSON.";
      continue;
    }
    // A schema that requires a field as null accepts the answer as it is; one with optional fields, without its nulls.
    const trimmed = validate.safeParse(dropNulls(value));
    if (trimmed.success) return trimmed.data;
    const checked = validate.safeParse(value);
    if (checked.success) return checked.data;
    hint = `it did not match the schema (${checked.error.issues.slice(0, 3).map((issue) => issue.path.join(".") || "root").join(", ")}).`;
  }
  throw new Error("Claude Code returned an invalid structured response. Try again.");
}

/** Claude often wraps JSON in one Markdown fence even when told not to. */
export function stripJsonFence(text: string): string {
  const match = /^\s*```(?:json)?\s*\n([\s\S]*?)\n?```\s*$/i.exec(text);
  return match ? match[1] : text;
}

/** Optional fields come back as null; schemas that don't allow null there treat them as absent. */
function dropNulls(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(dropNulls);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== null).map(([key, item]) => [key, dropNulls(item)]));
  }
  return value;
}

const CHATGPT_CODEX_URL = "https://chatgpt.com/backend-api/codex";

/**
 * Forced tool call against the ChatGPT Codex backend (Responses API shape),
 * billed to the signed-in user's ChatGPT plan rather than an API key. The
 * backend only accepts streamed, unstored requests, so this reads the SSE
 * stream and returns the single function call's parsed arguments. A person's
 * own OpenAI key makes the same request of the public Responses API.
 */
async function responsesToolCall(
  fetchImpl: typeof fetch,
  prompt: string,
  toolName: string,
  schema: object,
  model: string,
  options: LlmCallOptions,
  count: CountTokens,
): Promise<unknown> {
  const onPlan = options.provider === "chatgpt";
  if (onPlan && !options.chatgptAccountId) throw new Error("ChatGPT provider needs chatgptAccountId.");
  const url = onPlan ? resolveLlmUrl(options.chatgptBaseUrl, `${CHATGPT_CODEX_URL}/responses`, "/responses") : OPENAI_RESPONSES_URL;
  const images = options.imageUrls ?? [];
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      signal: options.chatgptSignal,
      headers: {
        Authorization: `Bearer ${options.apiKey}`,
        ...(onPlan ? { "chatgpt-account-id": options.chatgptAccountId!, "OpenAI-Beta": "responses=experimental", originator: "codex_cli_rs" } : {}),
        Accept: "text/event-stream",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        instructions: `You are a precise data-extraction assistant. Always answer by calling the ${toolName} function exactly once.`,
        input: [{ type: "message", role: "user", content: [
          { type: "input_text", text: prompt },
          ...images.map((image_url) => ({ type: "input_image", image_url, detail: "auto" })),
        ] }],
        tools: [{ type: "function", name: toolName, description: `Return the ${toolName} result.`, parameters: schema, strict: false }],
        tool_choice: "required",
        parallel_tool_calls: false,
        ...(options.chatgptReasoningEffort ? { reasoning: { effort: options.chatgptReasoningEffort } } : {}),
        store: false,
        stream: true,
      }),
    });
  } catch (error) {
    if (images.length) throw new Error("Cannot reach ChatGPT. Check network access.");
    if (options.ownKey && error instanceof Error && error.name === "AbortError") throw error;
    const cause = error instanceof Error && error.cause instanceof Error ? `: ${error.cause.message}` : "";
    throw new Error(`Cannot reach ${new URL(url).hostname}${cause}. Check network access.`);
  }
  if (!response.ok) throw onPlan ? await chatgptRefusal(response, options) : await llmApiError(response, url, options);
  if (!response.body) throw new Error("ChatGPT returned no streaming response body.");
  try {
    const argumentsJson = await readChatgptFunctionArguments(response.body, toolName, count);
    if (!argumentsJson) throw new Error("ChatGPT returned no tool call — try again or a different model.");
    return JSON.parse(argumentsJson);
  } catch (error) {
    if (images.length) throw new Error("ChatGPT could not process the image references. Try another image or check that your plan supports images.");
    throw error;
  }
}

export type WebSearchHit = { url: string; title: string };

/**
 * One web search on the ChatGPT Codex backend's built-in `web_search` tool, billed to
 * the signed-in user's plan. Returns the pages it found (its sources and the URLs its
 * answer cites), never its written answer: that is the model's paraphrase, not page
 * text, so callers fetch the pages themselves before quoting anything.
 */
export async function chatgptWebSearch(query: string, model: string, options: LlmCallOptions & { signal?: AbortSignal }): Promise<WebSearchHit[]> {
  if (options.provider !== "chatgpt" || !options.chatgptAccountId) throw new Error("Web search needs a ChatGPT sign-in.");
  return loggedModelCall({ feature: "web_search", provider: "chatgpt", model }, (count) => searchChatgpt(query, model, options, options.chatgptAccountId!, count));
}

async function searchChatgpt(query: string, model: string, options: LlmCallOptions & { signal?: AbortSignal }, accountId: string, count: CountTokens): Promise<WebSearchHit[]> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const url = resolveLlmUrl(options.chatgptBaseUrl, `${CHATGPT_CODEX_URL}/responses`, "/responses");
  const response = await fetchImpl(url, {
    method: "POST",
    signal: options.signal,
    headers: {
      Authorization: `Bearer ${options.apiKey}`,
      "chatgpt-account-id": accountId,
      "OpenAI-Beta": "responses=experimental",
      originator: "codex_cli_rs",
      Accept: "text/event-stream",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model,
      instructions: "Search the web for the user's query. Reply with a short list of the most relevant pages you found, citing each.",
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: query }] }],
      tools: [{ type: "web_search" }],
      tool_choice: "auto",
      include: ["web_search_call.action.sources"],
      store: false,
      stream: true,
    }),
  });
  if (!response.ok) throw await chatgptRefusal(response, options);
  if (!response.body) throw new Error("ChatGPT returned no streaming response body.");
  return readChatgptSearchHits(response.body, count);
}

/** How a streamed answer ends: `response.completed` holds its usage; `response.failed` holds the error under the response, an `error` event at its own top level. */
type StreamEnd = { code?: string | null; message?: string; response?: { usage?: unknown; error?: { code?: string; message?: string } } };

/** What the backend said went wrong, with its code: the code is what tells a rate limit apart (callGate.ts). */
function streamFailure(event: StreamEnd): string {
  const { message, code } = event.response?.error ?? event;
  return [message, message && code ? `(${code})` : code].filter(Boolean).join(" ") || "unknown error";
}

/** The pages a web-search response found: its search calls' sources, then its answer's URL citations. Exported for tests. */
export async function readChatgptSearchHits(body: ReadableStream<Uint8Array>, count?: CountTokens): Promise<WebSearchHit[]> {
  const hits = new Map<string, string>();
  const add = (u: unknown, t: unknown) => {
    if (typeof u !== "string" || !/^https?:\/\//i.test(u)) return;
    const clean = u.replace(/[?&]utm_source=openai$/, "");
    if (!hits.has(clean) || (!hits.get(clean) && typeof t === "string")) hits.set(clean, typeof t === "string" ? t : "");
  };
  for await (const raw of readSseEvents(body)) {
    const event = raw as { type?: string; item?: Record<string, unknown> } & StreamEnd;
    if (event.type === "response.completed") count?.(event.response?.usage);
    if (event.type === "response.failed" || event.type === "error") {
      throw new Error(`ChatGPT web search failed: ${streamFailure(event)}`);
    }
    if (event.type !== "response.output_item.done" || !event.item) continue;
    const item = event.item as { type?: string; action?: { sources?: Array<{ url?: unknown; title?: unknown }> }; content?: Array<{ annotations?: Array<{ type?: string; url?: unknown; title?: unknown }> }> };
    if (item.type === "web_search_call") for (const src of item.action?.sources ?? []) add(src.url, src.title);
    if (item.type === "message") {
      for (const part of item.content ?? []) for (const a of part.annotations ?? []) if (a.type === "url_citation") add(a.url, a.title);
    }
  }
  return [...hits].map(([url, title]) => ({ url, title }));
}

/** Parse a Responses-API SSE stream; returns the named function call's arguments. Exported for tests. */
export async function readChatgptFunctionArguments(body: ReadableStream<Uint8Array>, toolName: string, count?: CountTokens): Promise<string> {
  let deltas = "";
  let done = "";
  for await (const raw of readSseEvents(body)) {
    const event = raw as { type?: string; delta?: string; item?: { type?: string; name?: string; arguments?: string } } & StreamEnd;
    if (event.type === "response.completed") count?.(event.response?.usage);
    if (event.type === "response.function_call_arguments.delta") deltas += event.delta ?? "";
    if (event.type === "response.output_item.done" && event.item?.type === "function_call" && event.item.name === toolName) {
      done = event.item.arguments ?? "";
    }
    if (event.type === "response.failed" || event.type === "error") {
      // The backend's own message (model/plan errors); never request content.
      throw new ProviderRefusal(`ChatGPT request failed: ${streamFailure(event)}`, 0, (event.response?.error ?? event).code ?? "");
    }
  }
  return done || deltas;
}

async function chatgptRefusal(response: Response, options: LlmCallOptions): Promise<Error> {
  // The caller hears why the call failed even when the follow-up fails too.
  if (response.status === 401) await options.onChatgptRefused?.().catch(() => {});
  return chatgptApiError(response);
}

function chatgptApiError(response: Response): Error {
  const prefix = `ChatGPT API error ${response.status} ${response.statusText}.`;
  if (response.status === 401 || response.status === 403) {
    return new Error(`${prefix} The ChatGPT session expired or was revoked — reconnect ChatGPT in Integrations → ChatGPT.`);
  }
  if (response.status === 429) {
    return new Error(`${prefix} The ChatGPT plan's usage limit is reached; try again later.`);
  }
  return new Error(`${prefix} Check the model name (CHATGPT_MODEL) and the plan's Codex access.`);
}

function reasoningPhase(text: string): string | undefined {
  const normalized = text.toLowerCase();
  const phases: Array<[RegExp, string]> = [
    [/quote|evidence|verbatim|source text|supporting claim/, "checking candidate evidence against website quotes"],
    [/buyer|persona|job title|seniority|department|decision.?maker/, "resolving likely buyer roles, departments, and seniority"],
    [/industr|employee|company size|firmographic|geograph|target account/, "narrowing target-account industries, size, and geography"],
    [/intent|trigger|timing|why now|signal/, "identifying intent and timing signals"],
    [/offer|product|service|value proposition|capabilit/, "interpreting the company offer and value proposition"],
    [/schema|structured|json|field|assemble|final/, "assembling the structured ICP response"],
  ];
  return phases.find(([pattern]) => pattern.test(normalized))?.[1];
}

async function llmFetch(fetchImpl: typeof fetch, url: string, options: LlmCallOptions, init: RequestInit): Promise<unknown> {
  let response: Response;
  try {
    response = await fetchImpl(url, init);
  } catch (error) {
    if (options.ownKey && error instanceof Error && error.name === "AbortError") throw error;
    const cause = error instanceof Error && error.cause instanceof Error ? `: ${error.cause.message}` : "";
    throw new Error(`Cannot reach ${new URL(url).hostname}${cause}. Check network access.`);
  }
  if (!response.ok) {
    throw await llmApiError(response, url, options);
  }
  return response.json();
}

/** Status line only: provider error bodies can reflect request content. For a person's own key, the body's codes come along unshown. */
async function llmApiError(response: Response, url: string, { ownKey }: LlmCallOptions): Promise<Error> {
  const host = new URL(url).hostname;
  const prefix = `LLM API error ${response.status} ${response.statusText} from ${host}.`;
  if (ownKey) return new ProviderRefusal(prefix, response.status, refusalCodes(await response.json().catch(() => null)));
  if ((response.status === 401 || response.status === 403) && host === "openrouter.ai") {
    return new Error(`${prefix} Replace the saved key with \`fullstackgtm login openrouter\`. If OPENROUTER_API_KEY is set, update or unset it first because environment credentials override saved login.`);
  }
  if (response.status === 401 || response.status === 403) {
    return new Error(`${prefix} Replace the API key with \`fullstackgtm login anthropic|openai\` (choose one provider), then retry.`);
  }
  return new Error(`${prefix} Check the model name, provider availability, and account limits.`);
}

function truncateTranscript(transcript: string): string {
  if (transcript.length <= MAX_TRANSCRIPT_CHARS) return transcript;
  const half = MAX_TRANSCRIPT_CHARS / 2;
  return `${transcript.slice(0, half)}\n[... middle of transcript truncated ...]\n${transcript.slice(-half)}`;
}

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value));
}

/** Cheap key validation against the provider's model-list endpoint. Status line only. */
export async function validateLlmKey(
  provider: LlmProvider,
  apiKey: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: boolean; detail: string }> {
  if (provider === "claude-code" || apiKey.startsWith("sk-ant-oat")) {
    return { ok: false, detail: "Connect Claude setup tokens through Integrations → Claude." };
  }
  const url = provider === "anthropic" ? "https://api.anthropic.com/v1/models" : "https://api.openai.com/v1/models";
  const headers: Record<string, string> =
    provider === "anthropic"
      ? { "x-api-key": apiKey, "anthropic-version": "2023-06-01" }
      : { Authorization: `Bearer ${apiKey}` };
  let response: Response;
  try {
    response = await fetchImpl(url, { headers });
  } catch (error) {
    const cause = error instanceof Error && error.cause instanceof Error ? `: ${error.cause.message}` : "";
    return { ok: false, detail: `Cannot reach ${new URL(url).hostname}${cause}.` };
  }
  return response.ok
    ? { ok: true, detail: `Key accepted by the ${provider} API.` }
    : { ok: false, detail: `HTTP ${response.status} ${response.statusText}`.trim() };
}

// ── Chunked extraction (the TamTone "langextract" method) ───────────────────
//
// The quality property this encodes, validated on real call corpora in
// TamTone: transcripts are never sent whole. They are chopped into small
// (~1,500-char) speaker-turn-respecting chunks and each chunk gets its own
// focused extraction call — small chunks yielded ~95% more grounded signals
// than 4,000-char chunks in TamTone's testing, and whole-transcript passes
// (this module's original extractInsightsLlm, kept for tiny inputs) are the
// worst case: truncation drops the tail and one context window extracts
// shallowly. Per-chunk results pass the SAME verbatim-evidence and
// next-step-grounding gates as the single-shot path (checked against the
// chunk they came from), then a TamTone-style quality score
// (0.25·length + 0.40·specificity + 0.35·confidence, reject < 0.15) filters
// filler before per-call dedupe and ranking.

const CHUNK_MAX_CHARS = 1500;
const CHUNK_CONCURRENCY = 4;
const MAX_CHUNKS_PER_CALL = 80; // cost bound ≈ 120K chars of transcript
const MAX_INSIGHTS_PER_CALL = 40;

/**
 * Chop a "Speaker: text" transcript into ≤maxChars chunks on speaker-turn
 * (line) boundaries; a single oversize turn splits on sentence boundaries.
 * No overlap (per-chunk extraction + downstream dedupe make it unnecessary).
 */
export function chunkTranscript(transcript: string, maxChars = CHUNK_MAX_CHARS): string[] {
  const lines = transcript.split("\n").filter((line) => line.trim().length > 0);
  const pieces: string[] = [];
  for (const line of lines) {
    if (line.length <= maxChars) {
      pieces.push(line);
      continue;
    }
    // Oversize turn: split on sentence boundaries within the budget.
    let rest = line;
    while (rest.length > maxChars) {
      const window = rest.slice(0, maxChars);
      const cut = Math.max(
        window.lastIndexOf(". "),
        window.lastIndexOf("? "),
        window.lastIndexOf("! "),
      );
      const at = cut >= maxChars * 0.4 ? cut + 1 : maxChars;
      pieces.push(rest.slice(0, at).trim());
      rest = rest.slice(at).trim();
    }
    if (rest) pieces.push(rest);
  }

  const chunks: string[] = [];
  let current = "";
  for (const piece of pieces) {
    if (current && current.length + piece.length + 1 > maxChars) {
      chunks.push(current);
      current = piece;
    } else {
      current = current ? `${current}\n${piece}` : piece;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

// Few-shot examples are load-bearing (TamTone's extractor refuses to run
// without an example set): they anchor the "verbatim span, not paraphrase"
// contract and calibrate what NOT to extract far better than instructions.
const CHUNK_FEW_SHOT = `Examples:

Excerpt: "Prospect: honestly the big blocker is that our reps spend every Friday cleaning the pipeline by hand. Rep: how long does that take? Prospect: most of the day, easily five or six hours."
→ [{"type":"pain_point","text":"Reps lose ~5-6 hours every Friday manually cleaning the pipeline.","evidence":"our reps spend every Friday cleaning the pipeline by hand","speaker":"Prospect","importance":4,"confidence":0.9}]

Excerpt: "Prospect: we're also looking at Clari for this. Their forecasting is strong but the rollout quote scared us. Rep: what was the number? Prospect: about eighty thousand a year."
→ [{"type":"competitor_mention","text":"Evaluating Clari; strong forecasting but ~$80K/yr rollout quote is a concern.","evidence":"we're also looking at Clari for this","speaker":"Prospect","importance":4,"confidence":0.9},{"type":"pricing","text":"Clari quoted about $80K per year.","evidence":"about eighty thousand a year","speaker":"Prospect","importance":3,"confidence":0.85}]

Excerpt: "Rep: I'll send the security questionnaire answers by Thursday. Prospect: perfect, and I'll get you time with our CFO next week."
→ [{"type":"next_step","text":"Rep to send security questionnaire answers by Thursday.","evidence":"I'll send the security questionnaire answers by Thursday","speaker":"Rep","importance":4,"confidence":0.95,"owner":"Rep","deadline":"Thursday","commitment":"firm"},{"type":"next_step","text":"Prospect to schedule time with their CFO next week.","evidence":"I'll get you time with our CFO next week","speaker":"Prospect","importance":4,"confidence":0.9,"owner":"Prospect","deadline":"next week","commitment":"firm"}]

Excerpt: "Rep: how was the long weekend? Prospect: great, we took the kids camping. Rep: nice! okay, let me share my screen."
→ []

Do NOT extract: greetings, scheduling chatter, filler ("yeah", "makes sense"), screen-share logistics, or anything you cannot quote verbatim from THIS excerpt.`;

function chunkInstructions(index: number, total: number, title?: string): string {
  return `${EXTRACT_INSTRUCTIONS}

You are seeing excerpt ${index + 1} of ${total} from a longer call${title ? ` ("${title}")` : ""}.
Extract ONLY what this excerpt itself grounds — the other excerpts are handled separately.
evidence MUST be a verbatim span of THIS excerpt.

${CHUNK_FEW_SHOT}`;
}

// TamTone quality gate (analysis/quality_scorer.py):
// 0.25·length + 0.40·specificity + 0.35·confidence, hard caps for
// stopword-only/too-short, reject below 0.15. Specificity rewards the
// concrete: numbers, money, dates/durations, named things.
const STOPWORDS = new Set(
  "a an and are as at be but by for from had has have i if in into is it its me my not of on or our so that the their them they this to was we were what when which who will with you your yeah okay right sure like just really kind sort".split(" "),
);

export function scoreInsightQuality(insight: { text: string; evidence: string; confidence: number }): number {
  const text = `${insight.text} ${insight.evidence}`.trim();
  const words = text.toLowerCase().split(/[^a-z0-9$%']+/).filter(Boolean);
  if (text.length < 5) return 0.1;
  const nonStop = words.filter((word) => !STOPWORDS.has(word));
  if (nonStop.length === 0) return 0.1;

  const lengthScore = Math.min(1, words.length / 20);
  let specificity = 0;
  if (/\d/.test(text)) specificity += 0.3; // numbers/amounts/dates
  if (/[$€£]|\b(dollars?|thousand|million|percent|%)\b/i.test(text)) specificity += 0.2;
  if (/\b(q[1-4]|january|february|march|april|may|june|july|august|september|october|november|december|week|month|quarter|year|monday|tuesday|wednesday|thursday|friday)\b/i.test(text)) specificity += 0.2;
  if (/\b[A-Z][a-z]{2,}/.test(insight.text.slice(1))) specificity += 0.15; // named things
  specificity += Math.min(0.3, nonStop.length / 40);
  specificity = Math.min(1, specificity);

  return 0.25 * lengthScore + 0.4 * specificity + 0.35 * Math.min(1, Math.max(0, insight.confidence));
}

const QUALITY_REJECT_BELOW = 0.15;

export type ChunkedExtractResult = {
  insights: LlmExtractedInsight[];
  model: string;
  chunks: number;
  chunksUsed: number;
  chunksFailed: number;
};

/**
 * The chunked pipeline: chunk → per-chunk forced-tool extraction (bounded
 * concurrency) → per-chunk verbatim + grounding gates → quality gate →
 * per-call dedupe → rank. A failed chunk is skipped (best-effort); only
 * all-chunks-failed throws.
 */
export async function extractInsightsChunked(
  transcript: string,
  options: LlmCallOptions & { title?: string; maxChunks?: number; concurrency?: number },
): Promise<ChunkedExtractResult> {
  const model = options.model ?? DEFAULT_MODELS[options.provider];
  const allChunks = chunkTranscript(transcript);
  const chunks = allChunks.slice(0, options.maxChunks ?? MAX_CHUNKS_PER_CALL);
  if (chunks.length <= 1) {
    // Tiny transcript: the single-shot path is identical work with one call.
    const single = await extractInsightsLlm(transcript, options);
    return { ...single, chunks: allChunks.length, chunksUsed: chunks.length, chunksFailed: 0 };
  }

  const concurrency = Math.max(1, options.concurrency ?? CHUNK_CONCURRENCY);
  const perChunk: LlmExtractedInsight[][] = new Array(chunks.length);
  let failed = 0;
  let cursor = 0;
  async function worker() {
    while (cursor < chunks.length) {
      const index = cursor;
      cursor += 1;
      const chunk = chunks[index];
      try {
        const result = (await forcedToolCall(
          `${chunkInstructions(index, chunks.length, options.title)}\n\nExcerpt:\n${chunk}`,
          "extract_call_insights",
          EXTRACT_SCHEMA,
          model,
          options,
        )) as { insights?: LlmExtractedInsight[] };
        const normalizedChunk = normalizeSpan(chunk);
        perChunk[index] = (result.insights ?? [])
          .filter((insight) => INSIGHT_TYPES.includes(insight.type))
          // The SAME gates as the single-shot path, applied per chunk: the
          // evidence must be a verbatim span of the chunk it came from, and a
          // next_step's written action must be grounded in that evidence.
          .filter((insight) => {
            const quote = normalizeSpan(insight.evidence ?? "");
            return quote.length >= 12 && normalizedChunk.includes(quote);
          })
          .filter(
            (insight) =>
              insight.type !== "next_step" ||
              actionGroundedInEvidence(insight.text, insight.evidence ?? ""),
          )
          .map((insight) => ({
            ...insight,
            title: insight.type.replace(/_/g, " "),
            importance: clamp(Math.round(insight.importance ?? 3), 1, 5),
            confidence: clamp(insight.confidence ?? 0.7, 0, 1),
          }))
          .filter((insight) => scoreInsightQuality(insight) >= QUALITY_REJECT_BELOW);
      } catch {
        failed += 1;
        perChunk[index] = [];
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, chunks.length) }, worker));

  if (failed === chunks.length) {
    throw new Error(`LLM extraction failed for all ${chunks.length} chunks.`);
  }

  // Per-call dedupe: exact on (type, normalized evidence), then near-dup on
  // (type, normalized text) containment — chunks don't overlap, so dupes are
  // the model restating the same fact from adjacent context.
  const seen = new Map<string, LlmExtractedInsight>();
  const richness = (insight: LlmExtractedInsight) =>
    insight.confidence +
    (insight.owner ? 0.05 : 0) +
    (insight.deadline ? 0.05 : 0) +
    (insight.speaker ? 0.02 : 0);
  for (const insights of perChunk) {
    for (const insight of insights ?? []) {
      const key = `${insight.type}:${normalizeSpan(insight.evidence ?? "")}`;
      const kept = seen.get(key);
      // Same grounded fact stated twice: keep the richer statement (owner/
      // deadline/speaker attached, higher confidence), not the first seen.
      if (!kept || richness(insight) > richness(kept)) seen.set(key, insight);
    }
  }
  const merged: LlmExtractedInsight[] = [];
  for (const insight of seen.values()) {
    const text = normalizeSpan(insight.text);
    const dupe = merged.find(
      (kept) =>
        kept.type === insight.type &&
        (normalizeSpan(kept.text).includes(text) || text.includes(normalizeSpan(kept.text))),
    );
    if (!dupe) merged.push(insight);
    else if (insight.importance > dupe.importance) merged[merged.indexOf(dupe)] = insight;
  }

  merged.sort((a, b) => b.importance - a.importance || b.confidence - a.confidence);
  return {
    insights: merged.slice(0, MAX_INSIGHTS_PER_CALL),
    model,
    chunks: allChunks.length,
    chunksUsed: chunks.length,
    chunksFailed: failed,
  };
}
