import { createHash, randomBytes } from "node:crypto";
import { z } from "zod/v4";
import { api } from "../../../convex/_generated/api.js";
import type { Id } from "../../../convex/_generated/dataModel.js";
import { approvalArgsJson, type ApprovalMode } from "../../../convex/lib/mcpApproval.ts";
import { isSelfHost } from "../../../convex/lib/integrationsAvailable.ts";
import { isRetiredTool, RETIRED_TOOLS, retiredToolAnswer } from "../../../convex/lib/objects/retiredTools.ts";
import { createMcpHandler, McpServer, isInputRequiredResult, inputRequired, acceptedContent, UrlElicitationRequiredError, type AuthInfo, type ServerContext, type ClientCapabilities } from "@modelcontextprotocol/server";
import type { ConvexHttpClient } from "convex/browser";
import type { RateKind } from "../api/v1/_rateLimit.ts";
import * as tools from "./_tools.ts";
import { ran } from "./_outcome.ts";
import { actionOf, answerOf, canonTools, structuredResult, toolErrorMessage, toolRequiresApproval, type CanonTool, type Outcome } from "./_canonTools.ts";

export const CANON_INSTRUCTIONS = `This connection acts as its authenticated user in their workspace; call canon_whoami to identify the user, organization and role. Money is in cents; dates are YYYY-MM-DD. Picklists take option values from canon_describe_object, not labels. Grouped tools take { action, args }; each action is tagged [read], [write] or [dangerous]. Reuse idempotencyKey when retrying writes that accept it. A write that was refused or failed answers as an error; a plan that failed part way says how many rows had applied. A [dangerous] call may answer status pending with a pendingActionId: nothing has run yet, so follow its next field, which says whether the user must approve before you confirm it with canon_approvals. Automation saves default to drafts; admins and their agents can publish them. Customization proposals wait for a human to approve them in the app. If a tool error, unclear docs or a missing capability blocks you, report it with canon_feedback.
Setting up a workspace: use canon_data_model to define objects, fields and pipelines (admin role), canon_members for owner ids, then record tools to create records. Set ownerId explicitly: only deals default to their creator. Save and publish workflow versions with canon_automations; build views and reports with canon_views and canon_reports. Merges, links between people and companies, deal roles and finding people are record methods: canon_describe_object lists them, canon_call runs them. See get_docs and docs/remote-mcp.md, "Setting up a workspace".`;

type Caller = Partial<Pick<AuthInfo, "token" | "clientId" | "extra">>;
type Decision = { allowed: boolean; limit: number; resetSeconds: number };
function publicResult(text: string) {
  let value: unknown = text;
  try { value = JSON.parse(text); } catch { /* Documentation is plain text. */ }
  return { content: [{ type: "text" as const, text }], structuredContent: structuredResult(value) };
}

export function createCanonMcpHandler({ clientFor, budgetFor, requestedMode = "automatic", dangerousTools = true, selfHost }: {
  requestedMode?: ApprovalMode;
  dangerousTools?: boolean;
  selfHost?: boolean;
  clientFor: (caller: Caller | undefined) => ConvexHttpClient | Promise<ConvexHttpClient>;
  budgetFor: (caller: Caller | undefined, kind: RateKind) => Decision;
}) {
  const selfHosted = selfHost ?? isSelfHost();
  const rateLimited = (decision: ReturnType<typeof budgetFor>, kind: RateKind) => ({
    isError: true,
    content: [{ type: "text" as const, text: `Rate limited: ${decision.limit} ${kind}s a minute for this connection. Retry after ${decision.resetSeconds} s.` }],
  });
  const readTool = (run: () => string) => async (_args: unknown, ctx: ServerContext) => {
    const decision = budgetFor(ctx.http?.authInfo, "read");
    return decision.allowed ? publicResult(run()) : rateLimited(decision, "read");
  };

  const confirmationSchema = z.object({ confirm: z.boolean() });
  const envelopeOf = (ctx: ServerContext | undefined) => ctx?.mcpReq.envelope as { "io.modelcontextprotocol/clientCapabilities"?: ClientCapabilities; "io.modelcontextprotocol/protocolVersion"?: string } | undefined;
  const canElicit = (ctx: ServerContext | undefined) => !!envelopeOf(ctx)?.["io.modelcontextprotocol/clientCapabilities"]?.elicitation?.form;
  const execute = async (tool: CanonTool, convex: ConvexHttpClient, args: Record<string, unknown>, request: Request | undefined, ctx: ServerContext | undefined, satisfied = false): Promise<Outcome> => {
    const state = ctx?.mcpReq.requestState();
    if (!satisfied && typeof state === "string" && state.startsWith("canon-approval:")) {
      if (!canElicit(ctx)) throw new Error("Form elicitation is required to resume this approval.");
      const boundary = state.lastIndexOf(":");
      const id = state.slice("canon-approval:".length, boundary), token = state.slice(boundary + 1);
      if (!id || !/^[a-f0-9]{64}$/.test(token ?? "")) throw new Error("Invalid approval continuation.");
      const answer = acceptedContent(ctx?.mcpReq.inputResponses, "confirm", confirmationSchema);
      const response = ctx?.mcpReq.inputResponses?.confirm as { action?: string } | undefined;
      if (!answer && response?.action !== "decline" && response?.action !== "cancel") throw new Error("A human confirmation answer is required.");
      const stored = await convex.query(api.mcpApprovals.get, { id: id as Id<"pendingActions"> });
      if (stored.tool !== tool.name) throw new Error("Approval belongs to another tool.");
      // The outer result formatter must also describe the stored action, never retry arguments.
      Object.assign(args, z.object(tool.inputSchema).parse(stored.args));
      return confirm(convex, id as Id<"pendingActions">, request, ctx, { continuationHash: createHash("sha256").update(token).digest("hex"), approve: answer?.confirm === true });
    }
    if (toolRequiresApproval(tool, args)) {
      if (!dangerousTools) throw new Error("Dangerous tools are disabled by dangerous_tools=false. Remove the URL filter to request this operation.");
      if (!satisfied) {
        const token = randomBytes(32).toString("hex");
        const action = actionOf(tool, args);
        const id = await convex.mutation(api.mcpApprovals.hold, {
          tool: tool.name, ...(action ? { action } : {}), args,
          argsHash: createHash("sha256").update(approvalArgsJson(args)).digest("hex"), requested: requestedMode,
          canElicit: canElicit(ctx), continuationHash: createHash("sha256").update(token).digest("hex"),
        });
        if (id) {
          const pending = await convex.query(api.mcpApprovals.get, { id });
          if (pending.mode === "elicitation") return { value: inputRequired({
            requestState: `canon-approval:${id}:${token}`,
            inputRequests: { confirm: inputRequired.elicit({ mode: "form", message: `Allow ${tool.name} ${action ?? ""} with ${approvalArgsJson(args).slice(0, 300)}${approvalArgsJson(args).length > 300 ? `… (truncated; ${approvalArgsJson(args).length} characters total)` : ""}?`, requestedSchema: confirmationSchema }) },
          }), refused: null };
          const url = `${process.env.NEXT_PUBLIC_SITE_URL?.replace(/\/+$/, "") ?? ""}/dashboard/settings/approvals`;
          return { refused: null, value: { pendingActionId: id, status: "pending", mode: pending.mode,
            next: pending.mode === "browser" ? `Ask the user to approve at ${url}, then call canon_approvals with {action:"confirm",args:{id:"${id}"}}.` : `Call canon_approvals with {action:"confirm",args:{id:"${id}"}} to execute the stored call once.` } };
        }
      }
    }
    if (tool === approvals && args.action === "confirm") return confirm(convex, approvalId(args), request, ctx);
    return answerOf(tool, args, await tool.run(convex, args, request, ctx));
  };
  const approvalId = (args: Record<string, unknown>) => {
    const { id } = args.args as { id?: string };
    if (!id) throw new Error("args.id is required.");
    return id as Id<"pendingActions">;
  };
  /** Run a stored call once. Its answer is the stored tool's, read as that tool reads it. */
  const confirm = async (convex: ConvexHttpClient, id: Id<"pendingActions">, request: Request | undefined, ctx: ServerContext | undefined, answered: { continuationHash?: string; approve?: boolean } = {}): Promise<Outcome> => {
    if (!dangerousTools) throw new Error("Dangerous calls are disabled by dangerous_tools=false.");
    const stored = await convex.mutation(api.mcpApprovals.claim, { id, requested: requestedMode, ...answered });
    if (!stored) return { value: { status: "denied", pendingActionId: id, refused: "the person denied this call" }, refused: "the person denied this call" };
    // Claim already consumed the call. Losing the session while recording its receipt cannot change the outcome.
    const finish = (result: string) => convex.mutation(api.mcpApprovals.finish, { id, result })
      .catch(() => console.warn("Could not record the result of a claimed MCP call"));
    const target = canonTools.find(t => t.name === stored.tool);
    if (!target) {
      // A call held before its tool was retired: refused, never run as a method.
      const message = isRetiredTool(stored.tool) ? `This approval was for ${stored.tool}, which was retired before it ran. ${retiredToolAnswer(stored.tool)}` : "Stored tool is no longer available; nothing ran.";
      await finish(`Not run: ${message}`);
      throw new Error(message);
    }
    try {
      if (createHash("sha256").update(approvalArgsJson(stored.args)).digest("hex") !== stored.argsHash) throw new Error("Stored arguments failed integrity verification.");
      const out = await execute(target, convex, z.object(target.inputSchema).parse(stored.args), request, ctx, true);
      await finish(JSON.stringify(out.value, null, 2));
      return out;
    } catch (error) {
      await finish(`Execution failed: ${error instanceof Error ? error.message : String(error)}`);
      throw error;
    }
  };
  const approvals: CanonTool = {
    name: "canon_approvals", title: "Agent approvals", risk: "write",
    riskFor: args => args.action === "confirm" ? "write" : "read",
    description: "get [read] or list [read] your pending actions; confirm [write] executes the stored call once, after human approval in browser mode. Confirm takes only the id, never replacement arguments.",
    inputSchema: { action: z.enum(["get", "list", "confirm"]), args: z.object({ id: z.string().optional() }).strict() },
    // `confirm` runs in execute: its outcome is the stored call's.
    refused: ran,
    run: async (convex, input) => (input.action === "list" ? convex.query(api.mcpApprovals.list, {}) : convex.query(api.mcpApprovals.get, { id: approvalId(input) })),
  };

  return createMcpHandler(
    () => {
      const server = new McpServer(
        { name: "canon", version: process.env.RELEASE_GIT_SHA ?? "local" },
        { instructions: CANON_INSTRUCTIONS },
      );
      if (!selfHosted) {
        server.registerTool(
          "get_leaderboard",
          {
            title: "CRM Ops leaderboard",
            inputSchema: z.object({}),
            annotations: { readOnlyHint: true, destructiveHint: false },
            description:
              "CRM-Ops Bench results: per-model completion-under-policy (CuP), violations, and run counts across raw / informed / CanonCRM tool arms, with provenance (source commit of runs.jsonl). Same data as GET /api/public/leaderboard.",
          },
          readTool(tools.getLeaderboardText),
        );
      }
      server.registerTool(
        "get_docs",
        {
          title: "Canon documentation",
          inputSchema: z.object({}),
          annotations: { readOnlyHint: true, destructiveHint: false },
          description:
            "llms.txt-style summary of CanonCRM: what the product does and how agents get read or org access.",
        },
        readTool(() => tools.getDocsText({ selfHost: selfHosted })),
      );
      for (const tool of [...canonTools, approvals].filter(t => dangerousTools || t.risk !== "dangerous" || (t.actionRisks && Object.values(t.actionRisks).some(r => r !== "dangerous")))) {
        server.registerTool(
          tool.name,
          {
            description: tool.description,
            inputSchema: z.object(tool.inputSchema),
            title: tool.title,
            // A held dangerous call answers with its pending action, not the tool's own shape.
            outputSchema: tool.risk === "dangerous" || Object.values(tool.actionRisks ?? {}).includes("dangerous") ? undefined : tool.outputSchema && (tool.outputSchema instanceof z.ZodObject ? tool.outputSchema : z.object(tool.outputSchema)),
            annotations: { readOnlyHint: tool.risk === "read", destructiveHint: tool.risk === "dangerous", openWorldHint: tool.openWorldHint ?? false },
          },
          async (args: Record<string, unknown>, ctx: ServerContext) => {
            // The record API's budgets (api/v1/_rateLimit.ts): a paired token shares one budget across /mcp and
            // /api/v1; an OAuth connection counts as its user. The second ceiling is the user's, as an OAuth token
            // carries no workspace.
            const resumingApproval = typeof ctx.mcpReq.requestState() === "string" && String(ctx.mcpReq.requestState()).startsWith("canon-approval:");
            const kind = !resumingApproval && (tool.riskFor?.(args) ?? tool.risk) === "read" ? "read" : "write";
            const decision = budgetFor(ctx.http?.authInfo, kind);
            if (!decision.allowed) return rateLimited(decision, kind);
            try {
              if (kind !== "read" && ctx.http?.authInfo?.extra?.readOnly) throw new Error("This agent has read-only access.");
              const convex = await clientFor(ctx.http?.authInfo);
              const { value, refused } = await execute(tool, convex, args, ctx.http?.authInfo?.extra?.researchRequest as Request | undefined, ctx);
              if (isInputRequiredResult(value)) return value;
              // A refused write is an error to the caller, with the function's own answer and the reason.
              return { ...(refused !== null ? { isError: true } : {}), content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }], structuredContent: structuredResult(value) };
            } catch (error) {
              const data = error && typeof error === "object" && "data" in error ? error.data : undefined;
              if (data && typeof data === "object" && "kind" in data && data.kind === "connect_required" && "path" in data && typeof data.path === "string" && /^\/dashboard\//.test(data.path)) {
                let url: string;
                try {
                  const incoming = ctx.http?.req?.url ? new URL(ctx.http.req.url) : undefined;
                  const localBase = incoming && ["localhost", "127.0.0.1"].includes(incoming.hostname) ? incoming.origin : undefined;
                  url = new URL(data.path, process.env.NEXT_PUBLIC_SITE_URL || localBase).href;
                }
                catch { return { isError: true, content: [{ type: "text" as const, text: `${"message" in data ? String(data.message) : "Connect the external account"}. Open ${data.path} in Canon, then retry. Configure NEXT_PUBLIC_SITE_URL to enable connect links.` }] }; }
                const message = `${"message" in data ? String(data.message) : "Connect the external account"} Open ${url}, then retry after connecting.`;
                const caps = envelopeOf(ctx)?.["io.modelcontextprotocol/clientCapabilities"] ?? server.server.getClientCapabilities();
                if (caps !== undefined && !caps.elicitation?.url) return { isError: true, content: [{ type: "text" as const, text: message }] };
                if (envelopeOf(ctx)?.["io.modelcontextprotocol/protocolVersion"] === "2026-07-28") return inputRequired({ inputRequests: { connect: inputRequired.elicitUrl({ message, url }) } });
                throw new UrlElicitationRequiredError([{ mode: "url", elicitationId: randomBytes(16).toString("hex"), message, url }], message);
              }
              const message = toolErrorMessage(tool, args, error);
              return { isError: true, content: [{ type: "text" as const, text: message.slice(0, 2000) }] };
            }
          },
        );
      }
      // A retired tool (convex/lib/objects/retiredTools.ts) is left out of tools/list. A call to one answers with the
      // methods that replaced it, whatever it is passed, and runs nothing.
      for (const name of Object.keys(RETIRED_TOOLS)) {
        server.registerTool(name, { title: "Retired", description: "Retired: use canon_call.", inputSchema: z.looseObject({}), annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false } },
          async () => ({ isError: true, content: [{ type: "text" as const, text: retiredToolAnswer(name)! }] }));
      }
      const handlers = server.server as unknown as { _getRequestHandler(method: "tools/list"): ((request: never, ctx: never) => Promise<{ tools: Array<{ name: string }> }>) | undefined };
      const list = handlers._getRequestHandler("tools/list");
      if (!list) throw new Error("The MCP server registered no tools/list handler.");
      server.server.setRequestHandler("tools/list", async (request, ctx) => {
        const listed = await list(request as never, ctx as never);
        return { ...listed, tools: listed.tools.filter((t) => !isRetiredTool(t.name)) } as never;
      });
      return server;
    },
    { legacy: "stateless", responseMode: "auto" },
  );
}
