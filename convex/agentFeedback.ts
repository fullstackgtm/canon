import { ConvexError, v } from "convex/values";
import { internalAction, mutation, query } from "./_generated/server";
import { internal } from "./_generated/api";
import { agentClientOf, requireCap, requireUser } from "./lib";
import type { Doc } from "./_generated/dataModel";

const category = v.union(v.literal("bug"), v.literal("confusing_docs"), v.literal("missing_tool"), v.literal("wrong_result"), v.literal("other"));
const feedbackArgs = {
  category, message: v.string(), toolName: v.optional(v.string()), context: v.optional(v.string()),
};
const DAY = 86_400_000;

export const submit = mutation({
  args: feedbackArgs,
  handler: async (ctx, args) => {
    const user = await requireUser(ctx);
    if (!args.message.trim() || args.message.length > 4000 || (args.context?.length ?? 0) > 4000 || (args.toolName?.length ?? 0) > 100) {
      throw new ConvexError("Feedback requires a message of 1–4000 characters, context up to 4000, and toolName up to 100.");
    }
    const now = Date.now();
    const today = Math.floor(now / DAY) * DAY;
    const reports = await ctx.db.query("agentFeedback")
      .withIndex("by_userId_and_createdAt", q => q.eq("userId", user._id).gte("createdAt", today))
      .take(50);
    if (reports.length >= 50) throw new ConvexError("Feedback limit reached: 50 reports per user per UTC day. Try again tomorrow.");
    const clientId = await agentClientOf(ctx);
    const id = await ctx.db.insert("agentFeedback", {
      ...args, orgId: user.orgId, userId: user._id,
      ...(clientId ? { clientId } : {}), createdAt: now, status: "new",
    });
    await ctx.scheduler.runAfter(0, internal.agentFeedback.notify, {
      ...args, orgId: user.orgId, userId: user._id, clientId: clientId ?? undefined,
    });
    return { ok: true, id, note: "Thanks — a person at Canon reads these." };
  },
});

export const list = query({
  args: {},
  handler: async (ctx): Promise<Doc<"agentFeedback">[]> => {
    const user = await requireCap(ctx, "permissions.manage");
    return ctx.db.query("agentFeedback")
      .withIndex("by_orgId_and_createdAt", q => q.eq("orgId", user.orgId))
      .order("desc").take(50);
  },
});

export function slackText(report: { category: string; message: string; toolName?: string; context?: string; orgId: string; userId: string; clientId?: string }): string {
  const escape = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return ["Agent feedback", `Workspace: ${report.orgId}; user: ${report.userId}; client: ${report.clientId ?? "unknown"}`,
    `Category: ${report.category}; tool: ${report.toolName ?? "unspecified"}`, report.message, report.context ?? ""].map(escape).join("\n");
}

export const notify = internalAction({
  args: { ...feedbackArgs, orgId: v.id("organizations"), userId: v.id("users"), clientId: v.optional(v.string()) },
  handler: async (_ctx, args) => {
    const url = process.env.AGENT_FEEDBACK_SLACK_WEBHOOK_URL;
    if (!url) return null;
    const response = await fetch(url, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: slackText(args), mrkdwn: false, parse: "none", link_names: false }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`Feedback notification failed (${response.status})`);
    return null;
  },
});
