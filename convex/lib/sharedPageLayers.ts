/**
 * The rows of the page versions some members share. They sit apart from lib/pageLayers.ts, which composes pages and so
 * loads the recipe parser: convex/permissions.ts reads only these rows, and nearly every query loads that file
 * (docs/dev-loop.md, "What a Convex query loads").
 */
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";

/**
 * A version some members share is a `rolePageLayers` row: a role's under the role's key, a team's under `team:<id>`,
 * which no role key can be. Canon's order is workspace, role, team, person (modules/kernel/layers.ts).
 */
export type SharedLayer = Doc<"rolePageLayers">;
const TEAM = "team:";
export const teamKey = (id: Id<"teamGroups">) => `${TEAM}${id}`;
export const teamOfKey = (key: string) => (key.startsWith(TEAM) ? (key.slice(TEAM.length) as Id<"teamGroups">) : null);

export const MAX_ROLE_PAGES = 20;
/** Team versions one workspace keeps, over all its teams, so a page read stays small however many teams a person is in. */
export const MAX_TEAM_PAGES = 40;
export const roleLayers = (ctx: Pick<QueryCtx, "db">, orgId: Id<"organizations">, roleKey: string) => ctx.db.query("rolePageLayers")
  .withIndex("by_orgId_and_roleKey_and_target_point_and_target_key", (q) => q.eq("orgId", orgId).eq("roleKey", roleKey)).take(MAX_ROLE_PAGES);
export const roleLayer = (ctx: Pick<QueryCtx, "db">, orgId: Id<"organizations">, roleKey: string, target: SharedLayer["target"]) => ctx.db.query("rolePageLayers")
  .withIndex("by_orgId_and_roleKey_and_target_point_and_target_key", (q) => q.eq("orgId", orgId).eq("roleKey", roleKey).eq("target.point", target.point).eq("target.key", target.key)).unique();

export const teamLayers = (ctx: Pick<QueryCtx, "db">, orgId: Id<"organizations">) => ctx.db.query("rolePageLayers")
  .withIndex("by_orgId_and_roleKey_and_target_point_and_target_key", (q) => q.eq("orgId", orgId).gte("roleKey", TEAM).lt("roleKey", "team;")).take(MAX_TEAM_PAGES);
