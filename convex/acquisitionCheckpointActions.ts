"use node";

import { v } from "convex/values";
import { action } from "./_generated/server";
import { internal } from "./_generated/api";
import { requireCliToken } from "./cliAuth";

const keyArgs = {
  cliToken: v.string(),
  key: v.string(),
};

type CheckpointResult = { checkpoint: unknown; version: number; updatedAt: number };

export const get = action({
  args: keyArgs,
  handler: async (ctx, args): Promise<CheckpointResult | null> => {
    const token = await requireCliToken(ctx, args.cliToken, { enforcesReadOnly: true });
    const row = await ctx.runQuery(internal.acquisitionCheckpoints.get, {
      orgId: token.orgId,
      key: args.key,
    });
    if (!row) return null;
    return {
      checkpoint: row.checkpoint,
      version: row.version,
      updatedAt: row.updatedAt,
    };
  },
});

export const upsert = action({
  args: {
    ...keyArgs,
    expectedVersion: v.optional(v.number()),
    checkpoint: v.any(),
  },
  handler: async (ctx, args): Promise<CheckpointResult> => {
    const token = await requireCliToken(ctx, args.cliToken);
    const checkpoint = {
      key: args.key,
      expectedVersion: args.expectedVersion,
      checkpoint: args.checkpoint,
    };
    return await ctx.runMutation(internal.acquisitionCheckpoints.upsert, {
      orgId: token.orgId,
      userId: token.userId,
      cliTokenId: token._id,
      ...checkpoint,
    });
  },
});
