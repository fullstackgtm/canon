// Deterministic Scriptable LLM Digital Twin: handles OpenRouter, OpenAI, Anthropic, ChatGPT Codex
// SSE responses, and Jev/TypeSafe structured questions. Scenarios seed rules matching by tool name
// or prompt substring, with schema-aware fallback synthesis so AI flows are 100% deterministic.
import { parseRequestBody, sendJson, sendText, type LlmRuleSeed, type LlmSeed, type ParsedRequest } from "../types.ts";

type ActiveRule = LlmRuleSeed & { hits: number };

function synthesizeFromSchema(schema: Record<string, unknown> | undefined): unknown {
  if (!schema || typeof schema !== "object") return {};
  const type = schema.type;
  if (Array.isArray(schema.enum) && schema.enum.length > 0) return schema.enum[0];
  if (type === "string") return "twin-value";
  if (type === "number" || type === "integer") return 1;
  if (type === "boolean") return true;
  if (type === "array") return [];
  if (type === "object" || schema.properties) {
    const props = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
    const required = Array.isArray(schema.required) ? new Set(schema.required.map(String)) : null;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(props)) {
      if (!required || required.has(k)) out[k] = synthesizeFromSchema(v);
    }
    return out;
  }
  return null;
}

export class LlmTwin {
  rules: ActiveRule[] = [];
  defaultText = "Twin deterministic answer.";
  requests: Array<{ provider: string; model: string; toolName?: string; promptExcerpt: string }> = [];
  private seq = 0;

  constructor(seed?: LlmSeed) {
    this.reset(seed);
  }

  reset(seed?: LlmSeed) {
    this.seq = 0;
    this.rules = (seed?.rules ?? []).map((r) => ({ ...r, hits: 0 }));
    this.defaultText = seed?.defaultText ?? "Twin deterministic answer.";
    this.requests = [];
  }

  addRule(rule: LlmRuleSeed) {
    this.rules.push({ ...rule, hits: 0 });
  }

  private matchRule(toolName: string | undefined, promptText: string): ActiveRule | null {
    const lower = promptText.toLowerCase();
    for (const rule of this.rules) {
      if (rule.remaining !== undefined && rule.hits >= rule.remaining) continue;
      if (rule.toolName && rule.toolName !== toolName) continue;
      if (rule.promptIncludes && !lower.includes(rule.promptIncludes.toLowerCase())) continue;
      rule.hits += 1;
      return rule;
    }
    return null;
  }

  private extractPromptText(body: Record<string, unknown>): string {
    const parts: string[] = [];
    if (typeof body.instructions === "string") parts.push(body.instructions);
    if (typeof body.system === "string") parts.push(body.system);
    const msgs = Array.isArray(body.messages) ? body.messages : Array.isArray(body.input) ? body.input : [];
    for (const m of msgs as Array<Record<string, unknown>>) {
      if (typeof m.content === "string") parts.push(m.content);
      else if (Array.isArray(m.content)) {
        for (const c of m.content as Array<Record<string, unknown>>) {
          if (typeof c.text === "string") parts.push(c.text);
        }
      }
    }
    return parts.join("\n");
  }

  handleOpenAiCompatible(provider: "openrouter" | "openai", req: ParsedRequest): number {
    const { method, path, raw, res } = req;
    if (path === "/api/v1/key" && method === "GET") {
      return sendJson(res, 200, { data: { label: "twin-key", usage: 0, limit: 100 } });
    }
    if (!path.endsWith("/chat/completions") || method !== "POST") {
      return sendJson(res, 404, { error: { message: `Unknown ${provider} path ${path}` } });
    }
    const body = parseRequestBody(raw, req.contentType);
    const model = String(body.model ?? "twin-model");
    const promptText = this.extractPromptText(body);
    const tools = Array.isArray(body.tools) ? (body.tools as Array<{ function?: { name?: string; parameters?: Record<string, unknown> } }>) : [];
    const forced = (body.tool_choice as { function?: { name?: string } } | undefined)?.function?.name ?? tools[0]?.function?.name;
    const toolDef = tools.find((t) => t.function?.name === forced) ?? tools[0];
    const toolName = toolDef?.function?.name;
    this.requests.push({ provider, model, ...(toolName ? { toolName } : {}), promptExcerpt: promptText.slice(0, 200) });

    const matched = this.matchRule(toolName, promptText);
    const id = `chatcmpl_twin_${++this.seq}`;
    if (toolName) {
      const payload = matched ? matched.response : synthesizeFromSchema(toolDef?.function?.parameters);
      return sendJson(res, 200, {
        id,
        object: "chat.completion",
        model,
        choices: [
          {
            index: 0,
            finish_reason: "tool_calls",
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: `call_twin_${this.seq}`,
                  type: "function",
                  function: {
                    name: toolName,
                    arguments: typeof payload === "string" ? payload : JSON.stringify(payload),
                  },
                },
              ],
            },
          },
        ],
        usage: { prompt_tokens: 50, completion_tokens: 20, total_tokens: 70 },
      });
    }
    const text = matched ? (typeof matched.response === "string" ? matched.response : JSON.stringify(matched.response)) : this.defaultText;
    return sendJson(res, 200, {
      id,
      object: "chat.completion",
      model,
      choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: text } }],
      usage: { prompt_tokens: 50, completion_tokens: 20, total_tokens: 70 },
    });
  }

  handleAnthropic(req: ParsedRequest): number {
    if (req.path !== "/v1/messages" || req.method !== "POST") {
      return sendJson(req.res, 404, { error: { type: "not_found_error", message: `Unknown Anthropic path ${req.path}` } });
    }
    const body = parseRequestBody(req.raw, req.contentType);
    const model = String(body.model ?? "claude-twin");
    const promptText = this.extractPromptText(body);
    const tools = Array.isArray(body.tools) ? (body.tools as Array<{ name?: string; input_schema?: Record<string, unknown> }>) : [];
    const forced = (body.tool_choice as { name?: string } | undefined)?.name ?? tools[0]?.name;
    const toolDef = tools.find((t) => t.name === forced) ?? tools[0];
    const toolName = toolDef?.name;
    this.requests.push({ provider: "anthropic", model, ...(toolName ? { toolName } : {}), promptExcerpt: promptText.slice(0, 200) });

    const matched = this.matchRule(toolName, promptText);
    const id = `msg_twin_${++this.seq}`;
    if (toolName) {
      const input = matched ? matched.response : synthesizeFromSchema(toolDef?.input_schema);
      return sendJson(req.res, 200, {
        id,
        type: "message",
        role: "assistant",
        model,
        stop_reason: "tool_use",
        content: [{ type: "tool_use", id: `toolu_twin_${this.seq}`, name: toolName, input }],
        usage: { input_tokens: 50, output_tokens: 20 },
      });
    }
    const text = matched ? (typeof matched.response === "string" ? matched.response : JSON.stringify(matched.response)) : this.defaultText;
    return sendJson(req.res, 200, {
      id,
      type: "message",
      role: "assistant",
      model,
      stop_reason: "end_turn",
      content: [{ type: "text", text }],
      usage: { input_tokens: 50, output_tokens: 20 },
    });
  }

  handleChatGptCodex(req: ParsedRequest): number {
    if (req.method !== "POST") return sendJson(req.res, 404, { error: "not_found" });
    const body = parseRequestBody(req.raw, req.contentType);
    const model = String(body.model ?? "gpt-6-luna");
    const promptText = this.extractPromptText(body);
    const tools = Array.isArray(body.tools) ? (body.tools as Array<{ name?: string; parameters?: Record<string, unknown> }>) : [];
    const toolDef = tools[0];
    const toolName = toolDef?.name;
    this.requests.push({ provider: "chatgpt", model, ...(toolName ? { toolName } : {}), promptExcerpt: promptText.slice(0, 200) });
    const matched = this.matchRule(toolName, promptText);
    const id = `resp_twin_${++this.seq}`;

    const output = toolName
      ? [
          {
            type: "function_call",
            id: `fc_twin_${this.seq}`,
            call_id: `call_twin_${this.seq}`,
            name: toolName,
            arguments: JSON.stringify(matched ? matched.response : synthesizeFromSchema(toolDef?.parameters)),
          },
        ]
      : [
          {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: matched ? String(matched.response) : this.defaultText }],
          },
        ];

    // The engine reads each finished item (engine/src/llm.ts readChatgptFunctionArguments), as the real backend streams them.
    const items = output.map((item) => `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", item })}\n\n`).join("");
    const sse = items + `event: response.completed\ndata: ${JSON.stringify({
      type: "response.completed",
      response: { id, status: "completed", model, output, usage: { input_tokens: 40, output_tokens: 20 } },
    })}\n\n`;
    return sendText(req.res, 200, sse, "text/event-stream");
  }

  handleJev(req: ParsedRequest): number {
    if (req.method !== "POST") return sendJson(req.res, 404, { error: "not_found" });
    const body = parseRequestBody(req.raw, req.contentType);
    const promptText = JSON.stringify(body);
    this.requests.push({ provider: "jev", model: String(body.model ?? "jev"), promptExcerpt: promptText.slice(0, 200) });
    const matched = this.matchRule("jev", promptText);
    if (matched) return sendJson(req.res, 200, matched.response);
    const questions = (body.questions ?? {}) as Record<string, unknown>;
    const answers = Object.fromEntries(Object.keys(questions).map((k) => [k, true]));
    return sendJson(req.res, 200, { answers });
  }

  state() {
    return { rules: this.rules, requests: this.requests };
  }
}
