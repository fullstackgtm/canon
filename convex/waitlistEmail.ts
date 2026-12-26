/** Sends the waitlist confirmation (lib/waitlistEmail.ts). joinWaitlist decides who gets one, at most once per address. */
import { v } from "convex/values";
import { internalAction } from "./_generated/server";
import { sendPostmark } from "./lib/outbound/adapters";
import { appUrl } from "./lib/runtimeConfig";
import { waitlistEmail, waitlistEmailOn } from "./lib/waitlistEmail";

export const send = internalAction({
  args: { to: v.string(), token: v.string() },
  returns: v.null(),
  handler: async (_ctx, { to, token }) => {
    if (!waitlistEmailOn()) return null;
    const result = await sendPostmark({ to, ...waitlistEmail(`${appUrl()}/start/${token}`) });
    // Never tried again: Postmark can send and still answer an error, and nobody may get two. Their page has the link.
    if (!result.ok) console.error(`waitlist email not confirmed: ${result.error}`);
    return null;
  },
});
