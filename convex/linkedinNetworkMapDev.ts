import { internalMutation } from "./_generated/server";
import { requireUser } from "./lib";
import { RISK_TEXT_VERSION } from "./lib/linkedin/risk";

// A local-only account for exercising the mapper without a LinkedIn session or external calls.
export const seed = internalMutation({ args: {}, handler: async ctx => {
  if (process.env.CANONCRM_LOCAL_STACK !== "true") throw new Error("Local stacks only");
  const user = await requireUser(ctx);
  const old = await ctx.db.query("linkedinAccounts").withIndex("by_userId", q => q.eq("userId", user._id)).first();
  if (old) return old._id;
  return ctx.db.insert("linkedinAccounts", { orgId: user.orgId, userId: user._id, unipileAccountId: "local-network-fixture", publicIdentifier: "local-member", profileName: "Local network fixture", status: "ok", tier: "free", connectionCount: 3, timezone: "UTC", window: { days: [1, 2, 3, 4, 5], startMinute: 540, endMinute: 1020 }, overrides: {}, rampStep: 0, rampAdvancedAt: Date.now(), riskAcceptedAt: Date.now(), riskTextVersion: RISK_TEXT_VERSION, connectedAt: Date.now(), updatedAt: Date.now() });
} });
