import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalMutation } from "./_generated/server";
import { keepOrgKey } from "./lib/orgKeys";

const PAGE = 50;

/**
 * Give each workspace made before `orgKeys` existed its key, a page at a time. Nothing runs this by itself: a person does,
 * on each deployment (docs/agent-coordination.md §4). Reads work without a key (lib/orgKeys.ts orgIdOf), so nothing waits
 * for it, but until then a credit charge there still runs almost every open query again. Running it again writes nothing.
 */
export const backfill = internalMutation({
  args: { cursor: v.optional(v.union(v.string(), v.null())), written: v.optional(v.number()) },
  handler: async (ctx, args): Promise<null> => {
    const page = await ctx.db.query("organizations").paginate({ cursor: args.cursor ?? null, numItems: PAGE });
    let written = args.written ?? 0;
    for (const org of page.page) if (await keepOrgKey(ctx, org.clerkOrgId)) written++;
    if (!page.isDone) await ctx.scheduler.runAfter(0, internal.orgKeys.backfill, { cursor: page.continueCursor, written });
    else if (written) console.log(`orgKeys: wrote ${written}`);
    return null;
  },
});
