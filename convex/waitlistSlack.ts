/**
 * Posts each domain entered on /start and each new waitlist signup to #project_canoncrm with the same
 * Slack bot the fsgtm agent uses (FSGTM_AGENT_SLACK_BOT_TOKEN). Without the
 * token (local stacks, CI) it does nothing; a Slack failure never affects the
 * signup, which is already saved in researchWaitlist.
 */
import { v } from "convex/values";
import { internalAction } from "./_generated/server";
import { twinFetch } from "./lib/twins";
import { domainSlackText, waitlistSlackText } from "./lib/waitlistSlackText";

const DEFAULT_CHANNEL = "C0C77TKV7RR"; // #project_canoncrm

async function post(text: string) {
  const token = process.env.FSGTM_AGENT_SLACK_BOT_TOKEN;
  if (!token) return;
  const response = await twinFetch("https://slack.com/api/chat.postMessage", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify({ channel: process.env.WAITLIST_SLACK_CHANNEL || DEFAULT_CHANNEL, text, unfurl_links: false }),
  });
  const body = (await response.json().catch(() => ({}))) as { ok?: boolean; error?: string };
  if (!body.ok) console.error(`waitlist Slack post failed: ${body.error ?? response.status}`);
}

export const notify = internalAction({
  args: { email: v.string(), domain: v.string(), role: v.optional(v.string()), teamSize: v.optional(v.string()) },
  handler: async (_ctx, lead) => {
    await post(waitlistSlackText(lead));
    return null;
  },
});

export const notifyDomain = internalAction({
  args: { domain: v.string(), cached: v.boolean() },
  handler: async (_ctx, args) => {
    await post(domainSlackText(args));
    return null;
  },
});

export const freeSearchPaused = internalAction({
  args: { provider: v.string() },
  handler: async (_ctx, { provider }) => {
    await post(`${provider} charged for a free search. Its free searches are paused for all workspaces. After confirming zero cost, run \`populateActions:resumeProvider '${JSON.stringify({ provider })}'\`.`);
  },
});

export const fillAlert = internalAction({
  args: { provider: v.string(), code: v.optional(v.string()), acrossWorkspaces: v.optional(v.boolean()) },
  handler: async (_ctx, { provider, code, acrossWorkspaces }) => {
    const event = acrossWorkspaces ? "Imports failed in 2 workspaces in an hour" : "3 consecutive imports failed in 24 hours";
    await post(code ? `${provider}: ${event} (${code}).` : `${provider} recovered. A search succeeded.`);
  },
});
