import { v } from "convex/values";
import { internalMutation, internalQuery } from "./_generated/server";
import { conversationClosed } from "./conversations";
import { personScope, systemScope } from "./lib/modules/scope";
import { foldText, quoteFound } from "../modules/kernel/evidence";

const moduleId = "@canon/account-thesis";
export const current = internalQuery({
  args: { orgId: v.id("organizations"), userId: v.id("users"), companyId: v.string() },
  handler: async (ctx, args) => {
    const scope = await personScope(ctx, args.orgId, args.userId, moduleId);
    const doc = await scope?.peek("theses", args.companyId);
    if (!doc || doc.data.status === "disproved") return null;
    return { companyId: args.companyId, version: Number(doc.data.version), observation: String(doc.data.observation), question: String(doc.data.question), buyerPremise: String(doc.data.buyerPremise ?? "") };
  },
});

export const suggest = internalMutation({
  args: {
    orgId: v.id("organizations"), userId: v.id("users"), companyId: v.string(), thesisVersion: v.number(),
    sourceId: v.string(), sourceKind: v.string(), day: v.string(), status: v.union(v.literal("confirmed"), v.literal("disproved")), evidence: v.string(), buyerText: v.string(),
  },
  handler: async (ctx, args) => {
    if (args.evidence.length > 2000 || !quoteFound(args.evidence, foldText(args.buyerText))) return;
    // A meeting's grade has no inbox behind it; a thread's is kept only while its owner lets Canon read it.
    if (args.sourceKind !== "call" && await conversationClosed(ctx, args.sourceId)) return;
    const person = await personScope(ctx, args.orgId, args.userId, moduleId);
    const doc = await person?.peek("theses", args.companyId);
    if (!doc || doc.data.version !== args.thesisVersion || doc.data.status === "disproved") return;
    const scope = await systemScope(ctx, args.orgId, moduleId);
    if (!scope || scope.migrating || !scope.manifest.ops.suggestGrade) return;
    const key = `${args.companyId}|${args.thesisVersion}|${args.sourceId}`;
    if (await scope.peek("gradeSuggestions", key)) return;
    await scope.op("suggestGrade", { key, data: {
      companyId: args.companyId, thesisVersion: args.thesisVersion, sourceId: args.sourceId, sourceKind: args.sourceKind,
      day: args.day, status: args.status, evidence: args.evidence, owner: args.userId, decision: "pending",
    } });
  },
});
