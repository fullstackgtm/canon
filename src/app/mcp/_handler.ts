import { randomBytes } from "node:crypto";
import { z } from "zod/v4";
import type { Id } from "../../../convex/_generated/dataModel.js";
import { approvalArgsJson, type ApprovalMode } from "../../../convex/lib/mcpApproval.ts";
import { createMcpHandler, McpServer, isInputRequiredResult, inputRequired, acceptedContent, UrlElicitationRequiredError, type AuthInfo, type ServerContext, type ClientCapabilities } from "@modelcontextprotocol/server";
import type { ConvexHttpClient } from "convex/browser";
import type { RateKind } from "../api/v1/_rateLimit.ts";
import { structuredResult } from "./_canonTools.ts";
import { callKind, digest, executeCall, inputOf, isRetiredTool, publicTools, publicValue, RETIRED_TOOLS, retiredToolAnswer, toolFailure, workspaceTools } from "./_execute.ts";

export const CANON_INSTRUCTIONS = `Canon is the person's CRM. Not sure what to do next, or setting up: call canon_home with action start, which gives the one next step towards a first email or call. "What should I do today?": canon_home with action today and their calendar day, in the order it gives. This connection acts as its authenticated user in their workspace; call canon_whoami to identify the user, organization and role. Money is in cents; dates are YYYY-MM-DD. Picklists take option values from canon_describe_object, not labels. Grouped tools take { action, args }; each action is tagged [read], [write] or [dangerous]. Reuse idempotencyKey when retrying writes that accept it. A write that was refused or failed answers as an error; a plan that failed part way says how many rows had applied. A [dangerous] call may answer status pending with a pendingActionId: nothing has run yet, so follow its next field, which says whether the user must approve before you confirm it with canon_approvals. Automation saves default to drafts; admins and their agents can publish them. Customization proposals wait for a human to approve them in the app. If a tool error, unclear docs or a missing capability blocks you, report it with canon_feedback.
Setting up a workspace: use canon_data_model to define objects, fields and pipelines (admin role), canon_members for owner ids, then record tools to create records. Set ownerId explicitly: only deals and activities default to their creator. Save and publish workflow versions with canon_automations; build views and reports with canon_views and canon_reports. Merges, links between people and companies, deal roles and finding people are record methods: canon_describe_object lists them, canon_call runs them. See get_docs and docs/remote-mcp.md, "Setting up a workspace".`;

type Caller = Partial<Pick<AuthInfo, "token" | "clientId" | "extra">>;
type Decision = { allowed: boolean; limit: number; resetSeconds: number };
function publicResult(text: string) {
  const value = publicValue(text);
  return { content: [{ type: "text" as const, text }], structuredContent: structuredResult(value) };
}

export function createCanonMcpHandler({ clientFor, budgetFor, requestedMode = "automatic", dangerousTools = true, selfHost }: {
  requestedMode?: ApprovalMode;
  dangerousTools?: boolean;
  selfHost?: boolean;
  clientFor: (caller: Caller | undefined) => ConvexHttpClient | Promise<ConvexHttpClient>;
  budgetFor: (caller: Caller | undefined, kind: RateKind) => Decision;
}) {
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
  const continuation = (state: string, ctx: ServerContext) => {
    if (!canElicit(ctx)) throw new Error("Form elicitation is required to resume this approval.");
    const boundary = state.lastIndexOf(":");
    const id = state.slice("canon-approval:".length, boundary), token = state.slice(boundary + 1);
    if (!id || !/^[a-f0-9]{64}$/.test(token ?? "")) throw new Error("Invalid approval continuation.");
    const answer = acceptedContent(ctx.mcpReq.inputResponses, "confirm", confirmationSchema);
    const response = ctx.mcpReq.inputResponses?.confirm as { action?: string } | undefined;
    if (!answer && response?.action !== "decline" && response?.action !== "cancel") throw new Error("A human confirmation answer is required.");
    return { id: id as Id<"pendingActions">, continuationHash: digest(token), approve: answer?.confirm === true };
  };

  return createMcpHandler(
    () => {
      const server = new McpServer(
        { name: "canon", version: process.env.RELEASE_GIT_SHA ?? "local" },
        { instructions: CANON_INSTRUCTIONS },
      );
      for (const { name, title, description, text } of publicTools(selfHost)) {
        server.registerTool(name, { title, description, inputSchema: z.object({}), annotations: { readOnlyHint: true, destructiveHint: false } }, readTool(text));
      }
      for (const tool of workspaceTools().filter(t => dangerousTools || t.risk !== "dangerous" || (t.actionRisks && Object.values(t.actionRisks).some(r => r !== "dangerous")))) {
        server.registerTool(
          tool.name,
          {
            description: tool.description,
            inputSchema: inputOf(tool),
            title: tool.title,
            // A held dangerous call answers with its pending action, not the tool's own shape.
            outputSchema: tool.risk === "dangerous" || Object.values(tool.actionRisks ?? {}).includes("dangerous") ? undefined : tool.outputSchema && (tool.outputSchema instanceof z.ZodObject ? tool.outputSchema : z.object(tool.outputSchema)),
            annotations: { readOnlyHint: tool.risk === "read", destructiveHint: tool.risk === "dangerous", openWorldHint: tool.openWorldHint ?? false },
          },
          async (args: Record<string, unknown>, ctx: ServerContext) => {
            // The record API's budgets (api/v1/_rateLimit.ts): a paired token shares one budget across /mcp and
            // /api/v1; an OAuth connection counts as its user. The second ceiling is the user's, as an OAuth token
            // carries no workspace.
            const state = ctx.mcpReq.requestState();
            const resume = typeof state === "string" && state.startsWith("canon-approval:");
            const kind = resume ? "write" : callKind(tool, args);
            const decision = budgetFor(ctx.http?.authInfo, kind);
            if (!decision.allowed) return rateLimited(decision, kind);
            try {
              if (kind !== "read" && ctx.http?.authInfo?.extra?.readOnly) throw new Error("This agent has read-only access.");
              const convex = await clientFor(ctx.http?.authInfo);
              const result = await executeCall(convex, tool, args, {
                requestedMode, dangerousTools, request: ctx.http?.authInfo?.extra?.researchRequest as Request | undefined,
                context: ctx, canElicit: canElicit(ctx), continuation: resume ? continuation(state, ctx) : undefined,
              });
              if ("pending" in result) {
                const { id, mode, token, action, url } = result.pending;
                const json = approvalArgsJson(args);
                if (mode === "elicitation") return inputRequired({
                  requestState: `canon-approval:${id}:${token}`,
                  inputRequests: { confirm: inputRequired.elicit({ mode: "form", message: `Allow ${tool.name} ${action ?? ""} with ${json.slice(0, 300)}${json.length > 300 ? `… (truncated; ${json.length} characters total)` : ""}?`, requestedSchema: confirmationSchema }) },
                });
                return publicResult(JSON.stringify({ pendingActionId: id, status: "pending", mode,
                  next: mode === "browser" ? `Ask the user to approve at ${url}. Canon runs it as soon as they do. Then call canon_approvals with {action:"confirm",args:{id:"${id}"}} for its answer; it never runs twice.` : `Call canon_approvals with {action:"confirm",args:{id:"${id}"}} to execute the stored call once.` }));
              }
              const { value, refused } = result;
              if (isInputRequiredResult(value)) return value;
              // A refused write is an error to the caller, with the function's own answer and the reason.
              return { ...(refused !== null ? { isError: true } : {}), content: [{ type: "text" as const, text: JSON.stringify(value) }], structuredContent: structuredResult(value) };
            } catch (error) {
              const { message, url } = toolFailure(tool, args, error, ctx.http?.req?.url);
              if (url) {
                const caps = envelopeOf(ctx)?.["io.modelcontextprotocol/clientCapabilities"] ?? server.server.getClientCapabilities();
                if (caps !== undefined && !caps.elicitation?.url) return { isError: true, content: [{ type: "text" as const, text: message }] };
                if (envelopeOf(ctx)?.["io.modelcontextprotocol/protocolVersion"] === "2026-07-28") return inputRequired({ inputRequests: { connect: inputRequired.elicitUrl({ message, url }) } });
                throw new UrlElicitationRequiredError([{ mode: "url", elicitationId: randomBytes(16).toString("hex"), message, url }], message);
              }
              return { isError: true, content: [{ type: "text" as const, text: message }] };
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
