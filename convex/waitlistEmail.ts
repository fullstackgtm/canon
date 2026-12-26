/** Sends the waitlist confirmation (lib/waitlistEmail.ts). joinWaitlist decides who gets one, at most once per address. */
import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalAction } from "./_generated/server";
import { sendPostmark } from "./lib/outbound/adapters";
import { appUrl } from "./lib/runtimeConfig";
import { waitlistEmail, waitlistEmailOn } from "./lib/waitlistEmail";

const MAX_ATTEMPTS = 3;

export const send = internalAction({
  args: { to: v.string(), token: v.string(), attempt: v.number() },
  returns: v.null(),
  handler: async (ctx, { to, token, attempt }) => {
    if (!waitlistEmailOn()) return null;
    const result = await sendPostmark({ to, ...waitlistEmail(`${appUrl()}/start/${token}`) });
    if (result.ok) return null;
    // Only a refusal that certainly sent nothing is tried again, so nobody gets two.
    if (result.retry && attempt < MAX_ATTEMPTS) await ctx.scheduler.runAfter(attempt * 60_000, internal.waitlistEmail.send, { to, token, attempt: attempt + 1 });
    else console.error(`waitlist email not sent: ${result.error}`);
    return null;
  },
});
