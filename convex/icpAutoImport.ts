/**
 * An ICP's Auto-import switch (docs/icp-auto-import.md): it creates, pauses or resumes the ICP's own import rule, an
 * `icp` automation whose one condition names this ICP and which has an Import people step. A broader rule (every ICP,
 * or several) that imports this ICP too is shown, and edited on the Automations page; the switch never adds a second
 * rule beside it.
 */
import { ConvexError, v } from "convex/values";
import { internalMutation, mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import { icpImporter, adminReader, publishVersion, saveVersion, requireAdmin, setRuleStatus, timezoneOf } from "./automations";
import { marketIsNarrow } from "./lib/addRecords";
import { nextSlot } from "./lib/automations";
import { getCurrentUser } from "./lib";
import { can, refusal } from "./lib/capabilities";
import { readIcps } from "./lib/icpsInterface";
import { RULES_MAX, importPeopleArgs, matchingIcps } from "../modules/kernel/automation";

const importStep = (rule: Doc<"automationRules">) => {
  const step = rule.actions.find((a) => a.kind === "call_method" && a.method === "importPeople");
  return step?.kind === "call_method" ? importPeopleArgs(step.args) : null;
};

/** The workspace's ICP import rules: each ICP's own (the oldest whose only condition names it), and every rule that imports it. */
async function importRules(ctx: QueryCtx, orgId: Id<"organizations">, keys: readonly string[]) {
  const rules = (await ctx.db.query("automationRules").withIndex("by_orgId_and_status", (q) => q.eq("orgId", orgId)).take(RULES_MAX))
    .filter((r) => r.object === "icp" && importStep(r))
    .sort((a, b) => a.createdAt - b.createdAt);
  const own = new Map<string, Doc<"automationRules">>();
  for (const rule of rules) {
    if (rule.conditions.length !== 1) continue;
    const { field, op, value } = rule.conditions[0];
    const key: unknown = op === "eq" ? value : op === "in" && Array.isArray(value) && value.length === 1 ? value[0] : null;
    if (field === "id" && typeof key === "string" && !own.has(key)) own.set(key, rule);
  }
  // A broader rule: one that isn't the ICP's own and imports it on a schedule while active. A run-on-request rule
  // imports nothing by itself, so it doesn't stand in for the switch.
  const broader = new Map<string, Doc<"automationRules">>();
  for (const key of keys) {
    const other = rules.find((r) => r.status === "active" && r.trigger.kind === "schedule" && own.get(key)?._id !== r._id && matchingIcps([{ key, active: true }], r.conditions).length > 0);
    if (other) broader.set(key, other);
  }
  return { own, broader };
}

export const states = query({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user) return null;
    const admin = await adminReader(ctx);
    const canToggle = !!admin;
    const keys = (await readIcps(ctx, user.orgId)).map((i) => i.key);
    const { own, broader } = await importRules(ctx, user.orgId, keys);
    return {
      canToggle,
      canEditRule: !!admin,
      timezone: await timezoneOf(ctx, user.orgId),
      rules: [...own].map(([key, rule]) => ({
        key, id: rule._id, nextSlotAt: rule.nextSlotAt, status: rule.status, trigger: rule.trigger, pausedReason: rule.pausedReason ?? null, review: importStep(rule)?.review ?? "hold",
      })),
      broader: [...broader].map(([key, rule]) => ({ key, id: rule._id, name: rule.name, trigger: rule.trigger, review: importStep(rule)?.review ?? "hold" })),
    };
  },
});

export const set = mutation({
  args: { icpKey: v.string(), enabled: v.boolean() },
  handler: async (ctx, { icpKey, enabled }): Promise<Id<"automationRules"> | null> => {
    const user = await requireAdmin(ctx);
    const icp = (await readIcps(ctx, user.orgId)).find((row) => row.key === icpKey);
    if (!icp) throw new ConvexError("ICP not found");
    const { own, broader } = await importRules(ctx, user.orgId, [icpKey]);
    const rule = own.get(icpKey);
    if (enabled) {
      // Its runs import as the admin who turns it on, so they must be able to import, or every run would fail.
      if (!can(user, "imports.run")) throw new ConvexError(refusal("imports.run"));
      const other = broader.get(icpKey);
      if (other) throw new ConvexError(`"${other.name}" already imports this ICP. Change it on the Automations page.`);
    }
    if (rule) {
      await setRuleStatus(ctx, user, rule, enabled ? "active" : "paused");
      return rule._id;
    }
    if (!enabled) return null;
    return createDefault(ctx, user, icp);
  },
});

async function createDefault(ctx: MutationCtx, user: Doc<"users">, icp: { name: string; key: string }) {
  const proposal = await saveVersion(ctx, user, {
    name: `Auto-import: ${icp.name}`, object: "icp",
    trigger: { kind: "schedule", cadence: "daily", minute: 360 },
    conditions: [{ field: "id", op: "eq", value: icp.key }],
    actions: [{ kind: "call_method", method: "importPeople" }],
  }, { agent: null, live: true });
  return publishVersion(ctx, user, proposal, true);
}

export const enableAtSignup = internalMutation({
  args: { orgId: v.id("organizations"), sessionId: v.id("researchSessions") },
  handler: async (ctx, { orgId, sessionId }): Promise<Id<"automationRules"> | null> => {
    const session = await ctx.db.get(sessionId);
    const org = await ctx.db.get(orgId);
    if (!session?.claimedByUserId || session.claimedByOrgId !== orgId || session.signupAutoImport !== "pending" ||
        org?.signupInvestigation?.sessionId !== sessionId || org.createdAt < session.createdAt) return null;
    const user = await icpImporter(ctx, orgId, session.claimedByUserId);
    if (!user) return null;
    const icp = (await readIcps(ctx, orgId)).find(i => i.source === "research" && i.sourceDomain === session.domain);
    if (!icp?.active || !marketIsNarrow(icp.spec.market)) return null;
    const { own, broader } = await importRules(ctx, orgId, [icp.key]);
    if (own.has(icp.key) || broader.has(icp.key)) return null;
    const id = await createDefault(ctx, user, icp);
    const rule = await ctx.db.get(id);
    if (rule?.trigger.kind === "schedule") {
      const after = rule.createdAt + 18 * 3_600_000 - 1;
      await ctx.db.patch(id, { nextSlotAt: nextSlot(rule.trigger, after, await timezoneOf(ctx, orgId)) });
    }
    return id;
  },
});

/** The daily search signup turned on, while nobody has changed it: and when it runs next. */
export const signupImport = query({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user) return null;
    const sessionId = (await ctx.db.get(user.orgId))?.signupInvestigation?.sessionId;
    const id = sessionId && (await ctx.db.get(sessionId))?.signupAutoImport;
    if (!id || id === "pending" || id === "skipped") return null;
    const rule = await ctx.db.get(id);
    if (rule?.orgId !== user.orgId || rule.status !== "active" || rule.version !== 1 || rule.object !== "icp") return null;
    const icpKey = matchingIcps(await readIcps(ctx, user.orgId), rule.conditions)[0]?.key;
    return icpKey && rule.nextSlotAt ? { icpKey, nextSlotAt: rule.nextSlotAt } : null;
  },
});
