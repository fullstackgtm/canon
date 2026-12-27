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

const TEAMS_READ = 100;
type Team = Doc<"teamGroups">;
export const onTeam = (t: Team, userId: Id<"users">) => t.managerId === userId || t.memberIds.includes(userId);
/** A team in a sentence, once "team" where its name says it. */
export const teamWords = (t: { name: string }) => (/\bteam$/i.test(t.name) ? t.name : `${t.name} team`);
/** By name: the order in which one team's version of a page wins over another's. */
export const inTeamOrder = (teams: Team[]) => [...teams].sort((a, b) => a.name.localeCompare(b.name) || a._id.localeCompare(b._id));
/** The teams a person is in or leads, in that order. */
export async function viewerTeams(ctx: Pick<QueryCtx, "db">, user: Pick<Doc<"users">, "_id" | "orgId">) {
  const teams = await ctx.db.query("teamGroups").withIndex("by_orgId", (q) => q.eq("orgId", user.orgId)).take(TEAMS_READ);
  return inTeamOrder(teams.filter((t) => onTeam(t, user._id)));
}

/**
 * A version of a module's page (`modulePageLayers`) says whose it is in `scope`: everyone's, a role's, a team's or one
 * person's. The order of these texts puts every shared one but the workspace's below `user:`.
 */
export const WORKSPACE_SCOPE = "workspace";
export const roleScope = (roleKey: string) => `role:${roleKey}`;
export const ownScope = (userId: string) => `user:${userId}`;
/** The most module pages one person, role, team or the workspace keeps a version of. */
export const MODULE_PAGES_EACH = 40;
export const moduleLayersOf = (ctx: Pick<QueryCtx, "db">, orgId: Id<"organizations">, scope: string) => ctx.db.query("modulePageLayers")
  .withIndex("by_orgId_and_scope_and_moduleId_and_pageId", (q) => q.eq("orgId", orgId).eq("scope", scope)).take(MODULE_PAGES_EACH);
