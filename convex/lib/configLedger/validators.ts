import { ruleDocValidator } from "../../../modules/kernel/automation";
import { v } from "convex/values";
export const stream = v.object({ kind: v.string(), key: v.string() });
export const actor = v.object({ person: v.union(v.id("users"), v.null()), via: v.union(v.literal("app"), v.literal("system"), v.object({ agent: v.string() }), v.object({ rule: v.string() }), v.object({ integration: v.string() })) });
export const body = v.union(v.object({ status: v.union(v.literal("active"), v.literal("paused")) }), v.object({ doc: v.any(), live: v.optional(v.literal(true)) }), v.object({ removed: v.literal(true) }), v.object({ publish: v.number() }), v.object({ discard: v.number(), reason: v.optional(v.string()) }));

export const documentValidators = { automation_rule: ruleDocValidator } as const;
