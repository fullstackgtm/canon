"use node";

/**
 * Ask Canon: a chat over the caller's own organization.
 *
 * `send` is the read-only turn (deal chats, and /mcp canon_deal_chat). The
 * dashboard panel runs its turn in src/app/api/ask/route.ts instead, which adds
 * the /mcp tools so it can change records as the user; that route calls
 * `begin`, `step` and `read` here for the model and the read tools below.
 *
 * Runs on the caller's connected plan (lib/llmResolver; there is no
 * server-key fallback, docs/pricing.md D4). The tools (lib/ask/tools.ts) read
 * through the same org-scoped record client and Convex queries the dashboard
 * uses, bound to the org the server resolves for the caller. Nothing in
 * this file writes CRM data. General history lives in the browser; deal chats can retain
 * user questions and checked answers, behind dealChats' live access gate.
 */
import { requireWritableAgent } from "./agentIdentityData";
import { ConvexError, v } from "convex/values";
import { action, type ActionCtx } from "./_generated/server";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { DEFAULT_MODELS, forcedToolCall } from "../engine/src/llm.ts";
import { claudeProblem, clickLlm } from "./lib/llmResolver";
import { callerClient, requireCaller } from "./records";
import { agentClientOf } from "./lib";
import { admitThenRead } from "./lib/scopedRecordClient";
import { hiddenFields, viewerAccessHash, type Access } from "./lib/access";
import { ask, MAX_QUESTION_CHARS, STEP_TOOL, type AskMessage, type RecordRef, type SeenRecords, type Source } from "./lib/ask/askLoop";
import { buildPlane } from "./dealPlays";
import { dealChatContext } from "./lib/ask/dealContext";
import { twinFetch } from "./lib/twins";

/** How this workspace names the objects it renamed, for the model to answer in its words. */
const glossaryOf = (renamed: readonly { object: string; label: string; pluralLabel: string }[]) =>
  renamed.length ? `This workspace names some objects its own way; use its names in answers: ${renamed.map((r) => `${r.object} records are "${r.pluralLabel}" (one is a "${r.label}")`).join("; ")}.` : "";
import { askTools, recordAskData, type AskData, type ConversationInfo, type ConversationMessage, type FactInfo, type ObjectInfo } from "./lib/ask/tools";

/** One turn at most: a stuck model call stops here and the turn reports it. */
const TURN_MS = 120_000;

export type AskReply =
  | { status: "ok"; answer: string; sources: Source[] }
  | { status: "not_connected" }
  | { status: "error"; message: string };

/**
 * The Canon entity behind a record, when it has one. Account and contact ids are record-service ids; a deal's id is its stream.
 * Asked only after the caller's scoped client returned the record (lib/ask/tools.ts), so its id is admitted (CP14).
 */
async function entityOf(ctx: ActionCtx, orgId: string, access: Access, object: string, id: string): Promise<{ entityId: Id<"canonEntities">; fields: FactInfo[] } | null> {
  const as = { orgId: orgId as Id<"organizations">, accesses: [access], admitted: [id] };
  const found =
    object === "account" || object === "contact" ? await ctx.runQuery(internal.canonEntities.findFor, { ...as, entityType: object, recordId: id })
    : object === "deal" ? await ctx.runQuery(internal.canonEntities.findFor, { ...as, entityType: "opportunity", entityId: id })
    : null;
  if (!found) return null;
  return { entityId: found.entityId, fields: found.fields.map((f) => ({ attribute: f.attribute, value: f.value, state: f.state, sourceKind: f.sourceKind ?? null, updatedAt: f.updatedAt })) };
}

type Summary = { conversationId: string; channel: string; mine: boolean; lastMessageAt: number; contactIds: string[]; counterpart: ConversationInfo["counterpart"] & Record<string, unknown>; lastMessage: ConversationMessage | null };
const conversationInfo = (c: Summary & { subject?: string }): ConversationInfo => ({
  conversationId: c.conversationId, channel: c.channel, mine: c.mine, lastMessageAt: c.lastMessageAt, contactIds: c.contactIds,
  counterpart: { ...(c.counterpart.name ? { name: c.counterpart.name } : {}), ...(c.counterpart.email ? { email: c.counterpart.email } : {}), ...(c.counterpart.domain ? { domain: c.counterpart.domain } : {}), ...(c.counterpart.profileUrl ? { profileUrl: c.counterpart.profileUrl } : {}) },
  ...(c.subject ? { subject: c.subject } : {}), lastMessage: c.lastMessage,
});

/** Ask Canon reads only what the caller sees (CP14): every record it looks up goes through the caller's client, and a field hidden from them leaves its facts and receipts too. */
function dataFor(ctx: ActionCtx, orgId: string, access: Access): AskData {
  const client = callerClient(ctx, { orgId, access });
  // Conversations read as /mcp's canon_conversations does (convex/conversationsApi.ts): the caller's own, and others'
  // only through a contact their role sees, each message's text only where lib/conversations/store.ts allows.
  const conversations: AskData["conversations"] = async (contactIds, limit) => {
    const listed = await admitThenRead(client, orgId, (admitted) => ctx.runQuery(internal.conversationsApi.listFor, { ...(contactIds ? { contactIds } : {}), limit, admitted }));
    return listed.conversations.map((c) => conversationInfo(c as unknown as Summary));
  };
  const thread: AskData["thread"] = async (conversationId, limit) => {
    const read = await admitThenRead(client, orgId, (admitted) => ctx.runQuery(internal.conversationsApi.threadFor, { conversationId, limit, admitted }));
    if (!read) return null;
    return { conversation: conversationInfo(read as unknown as Summary), messages: read.messages as ConversationMessage[], more: read.more };
  };
  const data = recordAskData(client, orgId, {
    async describe(object): Promise<ObjectInfo | null> {
      const d = await ctx.runQuery(api.objects.describe, { object });
      if (!d?.readable) return null;
      return { object, label: d.label, fields: d.fields };
    },
    async facts(object, id) {
      return (await entityOf(ctx, orgId, access, object, id))?.fields ?? null;
    },
    async receipts(object, id, attribute) {
      const entity = await entityOf(ctx, orgId, access, object, id);
      return entity
        ? ctx.runQuery(internal.canonGate.entityReceiptsFor, { orgId: orgId as Id<"organizations">, accesses: [access], entityId: entity.entityId, attribute, admitted: [id] })
        : null;
    },
  }, (object) => new Set(hiddenFields(access, object)));
  return { ...data, viewerId: access.userId, conversations, thread };
}

export const send = action({
  args: {
    question: v.string(),
    timeZone: v.optional(v.string()),
    useClaude: v.optional(v.literal(true)),
    streamId: v.optional(v.string()),
    chatId: v.optional(v.id("dealChats")),
    history: v.optional(v.array(v.object({ role: v.union(v.literal("user"), v.literal("assistant")), content: v.string() }))),
  },
  handler: async (ctx, args): Promise<AskReply> => {
    await requireWritableAgent(ctx);
    const caller = await requireCaller(ctx, { read: !args.chatId && !args.useClaude });
    const question = args.question.trim().slice(0, MAX_QUESTION_CHARS);
    if (!question) return { status: "error", message: "Ask a question first." };
    if (args.chatId && args.streamId) return { status: "error", message: "Choose a chat or a deal." };
    // The caller's own plan pays. No plan, no answer: never a Canon key.
    const userId = caller.userId as Id<"users">;
    const llm = await clickLlm(ctx, userId, args.useClaude);
    if (!llm) return { status: "not_connected" };
    const model = llm.model ?? DEFAULT_MODELS[llm.provider];
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TURN_MS);
    const turnId = crypto.randomUUID();
    let claimed = false;
    try {
      const saved = args.chatId ? await ctx.runMutation(internal.dealChats.begin, { chatId: args.chatId, turnId }) : null;
      claimed = Boolean(saved);
      const streamId = saved?.streamId ?? args.streamId;
      const plane = streamId ? await buildPlane(ctx, caller, streamId) : null;
      if (streamId && !plane) throw new ConvexError("Deal not found, or you cannot see it");
      const result = await ask(
        {
          tools: askTools(dataFor(ctx, caller.orgId, caller.access)),
          timeZone: args.timeZone,
          glossary: glossaryOf(await ctx.runQuery(internal.dataModel.relabels, { orgId: caller.orgId as Id<"organizations"> })),
          signal: controller.signal,
          ...(plane ? { context: dealChatContext(plane) } : {}),
          call: (prompt, tool, schema) =>
            forcedToolCall(prompt, tool, schema, model, llm.provider === "claude-code"
              ? { ...llm, claudeCodeSignal: controller.signal }
              : { ...llm, fetchImpl: (input, init) => twinFetch(input, { ...init, signal: controller.signal }) }),
        },
        (saved?.history ?? args.history ?? []) as AskMessage[],
        question,
      );
      if (args.chatId) await ctx.runMutation(internal.dealChats.finish, { chatId: args.chatId, turnId, reply: { question, answer: result.answer, sources: result.sources } });
      claimed = false;
      return { status: "ok", answer: result.answer, sources: result.sources };
    } catch (error) {
      const message = controller.signal.aborted ? "Ask Canon ran out of time. Try a narrower question." : error instanceof Error ? error.message : "Ask Canon failed.";
      return { status: "error", message: message.slice(0, 300) };
    } finally {
      clearTimeout(timer);
      if (claimed && args.chatId) await ctx.runMutation(internal.dealChats.finish, { chatId: args.chatId, turnId }).catch(() => {});
    }
  },
});

/** The most a route step may send the model: the route's own prompt cap, with room to spare. */
const STEP_PROMPT_MAX = 100_000;

/**
 * The route's actions below answer a person's own dashboard session only. An agent token has /mcp itself, and must
 * not reach a model call on the person's plan, or the identity `begin` hands out, through them.
 */
async function personCaller(ctx: ActionCtx, expected?: string) {
  if (await agentClientOf(ctx)) throw new ConvexError("Ask Canon answers a person's own dashboard session. Agents use /mcp.");
  const caller = await requireCaller(ctx, { read: true });
  const scope = await viewerAccessHash(caller.orgId, caller.userId, caller.access);
  if (expected !== undefined && expected !== scope) throw new ConvexError("Your workspace or access changed. Reload the page and ask again.");
  return { ...caller, scope };
}

/**
 * Whether the caller can ask (a connected plan), how this workspace names its objects, and who the route's /mcp tools
 * act as: the caller's Clerk user in their active workspace, which the route signs as an agent connection
 * (src/lib/canonServiceJwt.ts), so those tools follow /mcp's rules (held automations, approvals), not a person's.
 * `agent` is null in a "view as" preview, where nothing may change. For src/app/api/ask/route.ts.
 */
export const begin = action({
  /** The workspace the panel shows. A request whose session resolves elsewhere is refused, never run in another workspace. */
  args: { orgId: v.optional(v.string()), scope: v.optional(v.string()), readOnly: v.optional(v.boolean()), useClaude: v.optional(v.literal(true)) },
  handler: async (ctx, args): Promise<
    | { status: "ok"; glossary: string; scope: string; agent: { clerkUserId: string; clerkOrgId: string | null } | null }
    | { status: "not_connected" }
  > => {
    const caller = await personCaller(ctx, args.scope);
    if (args.orgId !== undefined && args.orgId !== caller.orgId) throw new ConvexError("Ask Canon is signed in to another workspace than this page. Reload the page and ask again.");
    if (!(await clickLlm(ctx, caller.userId as Id<"users">, args.useClaude))) return { status: "not_connected" };
    const agent = args.readOnly || caller.access.preview ? null
      : await ctx.runQuery(internal.agentIdentityData.clerkIdentity, { userId: caller.userId as Id<"users">, orgId: caller.orgId as Id<"organizations"> });
    return { status: "ok", scope: caller.scope, glossary: glossaryOf(await ctx.runQuery(internal.dataModel.relabels, { orgId: caller.orgId as Id<"organizations"> })), agent };
  },
});

/** One Ask Canon model step on the caller's own plan (never a Canon key). For src/app/api/ask/route.ts. */
export const step = action({
  args: { prompt: v.string(), schema: v.any(), scope: v.optional(v.string()), useClaude: v.optional(v.literal(true)) },
  handler: async (ctx, args): Promise<{ status: "ok"; value: unknown } | { status: "not_connected" }> => {
    const caller = await personCaller(ctx, args.scope);
    if (args.prompt.length > STEP_PROMPT_MAX) throw new ConvexError("That step is too long.");
    if (!args.schema || typeof args.schema !== "object" || Array.isArray(args.schema)) throw new ConvexError("A step needs its schema.");
    const llm = await clickLlm(ctx, caller.userId as Id<"users">, args.useClaude);
    if (!llm) return { status: "not_connected" };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TURN_MS);
    try {
      const value = await forcedToolCall(args.prompt, STEP_TOOL, args.schema as object, llm.model ?? DEFAULT_MODELS[llm.provider], {
        ...llm, fetchImpl: (input, init) => twinFetch(input, { ...init, signal: controller.signal }),
      });
      return { status: "ok", value };
    } catch (error) {
      throw claudeProblem(error) ?? error;
    } finally {
      clearTimeout(timer);
    }
  },
});

/** Run one of Ask Canon's read tools (lib/ask/tools.ts) for the caller, with the records it showed. For src/app/api/ask/route.ts. */
export const read = action({
  args: { tool: v.string(), args: v.any(), scope: v.optional(v.string()) },
  handler: async (ctx, args): Promise<{ result: unknown; seen: RecordRef[] }> => {
    const caller = await personCaller(ctx, args.scope);
    const tool = askTools(dataFor(ctx, caller.orgId, caller.access)).find((t) => t.name === args.tool);
    if (!tool) throw new ConvexError(`No read tool ${args.tool.slice(0, 60)}.`);
    const input = args.args && typeof args.args === "object" && !Array.isArray(args.args) ? (args.args as Record<string, unknown>) : {};
    const seen: SeenRecords = new Map();
    const result = await tool.run(input, seen);
    return { result, seen: [...seen.values()] };
  },
});
