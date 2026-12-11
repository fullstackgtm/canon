/**
 * An ICP's Auto-import switch (docs/icp-auto-import.md): it creates, pauses or resumes the ICP's own import rule, an
 * `icp` automation whose one condition names this ICP and which has an Import people step. A broader rule (every ICP,
 * or several) that imports this ICP too is shown, and edited on the Automations page; the switch never adds a second
 * rule beside it.
 */
import { ConvexError, v } from "convex/values";
import { mutation, query, type QueryCtx } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import { adminReader, approveVersion, proposeVersion, requirePerson, setRuleStatus, timezoneOf } from "./automations";
import { agentClientOf, getCurrentUser } from "./lib";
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
    const canToggle = !!admin && !(await agentClientOf(ctx));
    const keys = (await readIcps(ctx, user.orgId)).map((i) => i.key);
    const { own, broader } = await importRules(ctx, user.orgId, keys);
    return {
      canToggle,
      canEditRule: !!admin,
      timezone: await timezoneOf(ctx, user.orgId),
      rules: [...own].map(([key, rule]) => ({
        key, id: rule._id, status: rule.status, trigger: rule.trigger, pausedReason: rule.pausedReason ?? null, review: importStep(rule)?.review ?? "hold",
      })),
      broader: [...broader].map(([key, rule]) => ({ key, id: rule._id, name: rule.name, trigger: rule.trigger, review: importStep(rule)?.review ?? "hold" })),
    };
  },
});

export const set = mutation({
  args: { icpKey: v.string(), enabled: v.boolean() },
  handler: async (ctx, { icpKey, enabled }): Promise<Id<"automationRules"> | null> => {
    const user = await requirePerson(ctx);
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
    const proposal = await proposeVersion(ctx, user, {
      name: `Auto-import: ${icp.name}`, object: "icp",
      trigger: { kind: "schedule", cadence: "daily", minute: 360 },
      conditions: [{ field: "id", op: "eq", value: icpKey }],
      actions: [{ kind: "call_method", method: "importPeople" }],
    }, { agent: null });
    return approveVersion(ctx, user, proposal);
  },
});
