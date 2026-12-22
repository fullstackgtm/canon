import type { FunctionReturnType } from "convex/server";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import type { ActionCtx } from "../_generated/server";
import { isNoPlays } from "./recipes";

/** The most plays one read takes. */
export const PLAYS_MAX = 200;
type Page = FunctionReturnType<typeof internal.dealPlays.orgPlays>;

/** The workspace's deal plays, a bounded page at a time; none when the workspace has plays turned off. */
export async function orgPlayRows(ctx: Pick<ActionCtx, "runQuery">, orgId: string): Promise<Page["rows"]> {
  const plays: Page["rows"] = [];
  let cursor: string | null = null;
  do {
    const page: Page | null = await ctx.runQuery(internal.dealPlays.orgPlays, { orgId: orgId as Id<"organizations">, cursor, limit: PLAYS_MAX - plays.length })
      .catch((error) => { if (isNoPlays(error)) return null; throw error; });
    if (!page) return [];
    plays.push(...page.rows);
    cursor = page.isDone ? null : page.cursor;
  } while (cursor !== null && plays.length < PLAYS_MAX);
  return plays;
}
