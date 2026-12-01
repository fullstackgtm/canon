import { z } from "zod/v4";
import { createMcpHandler, McpServer, isInputRequiredResult, type AuthInfo, type ServerContext } from "@modelcontextprotocol/server";
import type { ConvexHttpClient } from "convex/browser";
import type { RateKind } from "../api/v1/_rateLimit.ts";
import * as tools from "./_tools.ts";
import { canonTools, structuredResult, toolResultText, toolResultValue, toolErrorMessage } from "./_canonTools.ts";

export const CANON_INSTRUCTIONS = `This connection acts as its authenticated user in their workspace; call canon_whoami to identify the user, organization and role. Money is in cents; dates are YYYY-MM-DD. Picklists take option values from canon_describe_object, not labels. Grouped tools take { action, args }; each action is tagged [read], [write] or [dangerous]. Reuse idempotencyKey when retrying writes that accept it. Automation and customization proposals wait for a human to approve them in the app. If a tool error, unclear docs or a missing capability blocks you, report it with canon_feedback.
Setting up a workspace: use canon_data_model to define objects, fields and pipelines (admin role), canon_members for owner ids, then record tools to create records. Set ownerId explicitly: only deals default to their creator. Propose workflows with canon_automations; build views and reports with canon_views and canon_reports. See get_docs and docs/remote-mcp.md, "Setting up a workspace".`;

type Caller = Partial<Pick<AuthInfo, "token" | "clientId" | "extra">>;
type Decision = { allowed: boolean; limit: number; resetSeconds: number };
function publicResult(text: string) {
  let value: unknown = text;
  try { value = JSON.parse(text); } catch { /* Documentation is plain text. */ }
  return { content: [{ type: "text" as const, text }], structuredContent: structuredResult(value) };
}

export function createCanonMcpHandler({ clientFor, budgetFor }: {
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

  return createMcpHandler(
    () => {
      const server = new McpServer(
        { name: "canon", version: process.env.RELEASE_GIT_SHA ?? "local" },
        { instructions: CANON_INSTRUCTIONS },
      );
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
      server.registerTool(
        "get_docs",
        {
          title: "Canon documentation",
          inputSchema: z.object({}),
          annotations: { readOnlyHint: true, destructiveHint: false },
          description:
            "llms.txt-style summary of CanonCRM: what the product does and how agents get read or org access.",
        },
        readTool(tools.getDocsText),
      );
      for (const tool of canonTools) {
        server.registerTool(
          tool.name,
          {
            description: tool.description,
            inputSchema: z.object(tool.inputSchema),
            title: tool.title,
            outputSchema: tool.outputSchema && (tool.outputSchema instanceof z.ZodObject ? tool.outputSchema : z.object(tool.outputSchema)),
            annotations: { readOnlyHint: tool.risk === "read", destructiveHint: tool.risk === "dangerous", openWorldHint: false },
          },
          async (args: Record<string, unknown>, ctx: ServerContext) => {
            // The record API's budgets (api/v1/_rateLimit.ts): a paired token shares one budget across /mcp and
            // /api/v1; an OAuth connection counts as its user. The second ceiling is the user's, as an OAuth token
            // carries no workspace.
            const kind = (tool.riskFor?.(args) ?? tool.risk) === "read" ? "read" : "write";
            const decision = budgetFor(ctx.http?.authInfo, kind);
            if (!decision.allowed) return rateLimited(decision, kind);
            try {
              const convex = await clientFor(ctx.http?.authInfo);
              const result = await tool.run(convex, args, ctx.http?.authInfo?.extra?.researchRequest as Request | undefined, ctx);
              if (isInputRequiredResult(result)) return result;
              return { content: [{ type: "text" as const, text: toolResultText(tool, args, result) }], structuredContent: structuredResult(toolResultValue(tool, args, result)) };
            } catch (error) {
              const message = toolErrorMessage(tool, args, error);
              return { isError: true, content: [{ type: "text" as const, text: message.slice(0, 2000) }] };
            }
          },
        );
      }
      return server;
    },
    { legacy: "stateless", responseMode: "auto" },
  );
}
