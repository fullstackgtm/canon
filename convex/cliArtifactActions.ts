"use node";

import { v } from "convex/values";
import { action } from "./_generated/server";
import { internal } from "./_generated/api";
import { requireCliToken } from "./cliAuth";
import type { Doc, Id } from "./_generated/dataModel";

type UpsertResult = { artifactId: Id<"cliArtifacts">; updatedAt: number; created: boolean; revision: number; documentSha256: string; unchanged: boolean };
type ReadResult = { artifactId: Id<"cliArtifacts">; kind: "icp" | "signal_run" | "lead_run"; key: string; label: string; domain?: string; document: unknown; sourceVersion?: string; revision: number; documentSha256?: string; origin: "cli" | "hosted"; updatedAt: number };

export const upsert = action({
  args: {
    cliToken: v.string(), kind: v.union(v.literal("icp"), v.literal("signal_run"), v.literal("lead_run")),
    key: v.string(), label: v.string(), domain: v.optional(v.string()), document: v.any(),
    sourceVersion: v.optional(v.string()), expectedRevision: v.optional(v.number()),
    changeSummary: v.optional(v.string()),
  },
  handler: async (ctx, args): Promise<UpsertResult> => {
    const token = await requireCliToken(ctx, args.cliToken);
    return ctx.runMutation(internal.cliArtifacts.upsert, {
      orgId: token.orgId, userId: token.userId, cliTokenId: token._id,
      kind: args.kind, key: args.key, label: args.label, domain: args.domain,
      document: args.document, sourceVersion: args.sourceVersion,
      expectedRevision: args.expectedRevision, changeSummary: args.changeSummary,
    });
  },
});

export const get = action({
  args: { cliToken: v.string(), kind: v.union(v.literal("icp"), v.literal("signal_run"), v.literal("lead_run")), key: v.string() },
  handler: async (ctx, args): Promise<ReadResult | null> => {
    const token = await requireCliToken(ctx, args.cliToken, { enforcesReadOnly: true });
    const artifact: Doc<"cliArtifacts"> | null = await ctx.runQuery(internal.cliArtifacts.getForCli, { orgId: token.orgId, kind: args.kind, key: args.key });
    if (!artifact) return null;
    return { artifactId: artifact._id, kind: artifact.kind, key: artifact.key, label: artifact.label, domain: artifact.domain, document: artifact.document, sourceVersion: artifact.sourceVersion, revision: artifact.currentRevision ?? 1, documentSha256: artifact.documentSha256, origin: artifact.origin ?? "cli", updatedAt: artifact.updatedAt };
  },
});
