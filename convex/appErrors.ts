import { v } from "convex/values";
import { internalAction, mutation, type MutationCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import { requireAuthBroker } from "./cliAuth";
import { errorFacts, pageOf } from "./lib/errorText";

const DAY = 86_400_000;
/** New failures kept a day from each source. Browsers have their own, so a stranger posting to the public route can't use up the server's. */
const NEW_PER_DAY = 60;
/** One failure hitting everyone at once writes its row this often, not once a person: they would all wait on the same row. */
const COUNT_EVERY = 5_000;
const KEEP = 90 * DAY;

/**
 * Note a failure someone met, grouped by where and how it failed. Only the app's server calls this
 * (src/lib/server-error-report.ts), so a browser can't write here without its rate limit.
 */
export const record = mutation({
  args: { source: v.union(v.literal("browser"), v.literal("server")), path: v.string(), message: v.string(), at: v.optional(v.string()), ref: v.optional(v.string()), release: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, args) => {
    await requireAuthBroker(ctx);
    const now = Date.now();
    // The server sends the route as the code names it, /dashboard/p/[slug]; a browser sends the address.
    const path = args.source === "server" && /^\/[\w/[\].()-]{0,200}$/.test(args.path) ? args.path : pageOf(args.path);
    const { message, at, requestId } = errorFacts(args);
    const seen = { at, requestId, release: args.release && /^[a-f0-9]{7,40}$/.test(args.release) ? args.release : undefined, lastSeenAt: now };
    const known = await ctx.db.query("appErrors")
      .withIndex("by_source_and_path_and_message", (q) => q.eq("source", args.source).eq("path", path).eq("message", message)).first();
    if (known) {
      if (now - known.lastSeenAt < COUNT_EVERY) return null;
      const count = known.count + 1;
      await ctx.db.patch(known._id, { ...seen, count });
      // Quiet for a day and back again is news.
      if (now - known.lastSeenAt > DAY) await tell(ctx, { path, message, at, requestId, release: seen.release, count });
      return null;
    }
    const today = await ctx.db.query("appErrors")
      .withIndex("by_source_and_firstSeenAt", (q) => q.eq("source", args.source).gt("firstSeenAt", now - DAY)).take(NEW_PER_DAY);
    if (today.length >= NEW_PER_DAY) {
      console.error(`App errors: new ${args.source} failures are over the daily limit, so this one is not kept`);
      return null;
    }
    for (const old of await ctx.db.query("appErrors").withIndex("by_lastSeenAt", (q) => q.lt("lastSeenAt", now - KEEP)).take(5)) await ctx.db.delete(old._id);
    await ctx.db.insert("appErrors", { source: args.source, path, message, ...seen, count: 1, firstSeenAt: now });
    await tell(ctx, { path, message, at, requestId, release: seen.release, count: 1 });
    return null;
  },
});

const reportArgs = { path: v.string(), message: v.string(), at: v.optional(v.string()), requestId: v.optional(v.string()), release: v.optional(v.string()), count: v.number() };
type Report = { path: string; message: string; at?: string; requestId?: string; release?: string; count: number };

async function tell(ctx: MutationCtx, report: Report) {
  await ctx.scheduler.runAfter(0, internal.appErrors.notify, report);
}

export const notify = internalAction({
  args: reportArgs,
  returns: v.null(),
  handler: async (_ctx, report) => {
    // The log line reaches `convex logs` even where no Slack webhook is set.
    console.error("App error", JSON.stringify(report));
    const url = process.env.APP_ERRORS_SLACK_WEBHOOK_URL;
    if (!url) return null;
    const escape = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const text = [report.count === 1 ? "New error in Canon" : `An error in Canon is back `, `Page: ${report.path}`, report.message, ...(report.at ? [`At: ${report.at}`] : []),
      `Release: ${report.release?.slice(0, 12) ?? "unknown"}; ref: ${report.requestId ?? "none"}`].map(escape).join("\n");
    const response = await fetch(url, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, mrkdwn: false, parse: "none", link_names: false }), signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`Error notification failed (${response.status})`);
    return null;
  },
});
