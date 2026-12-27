/** Whom a page version is promoted to, a Canon page's or a module page's: everyone, a role or a team, and who that is. */
import { ConvexError, v, type Infer } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { MAX_TEAMS, orgRolesOf, requireRoleKey, workspaceMembers } from "../permissions";
import { BUILT_IN_ROLES } from "./roles";
import { inTeamOrder, onTeam, teamKey, teamOfKey } from "./sharedPageLayers";

export const sharedTarget = v.union(v.object({ kind: v.literal("role"), roleKey: v.string() }), v.object({ kind: v.literal("team"), teamId: v.id("teamGroups") }));
export const promoteTarget = v.union(v.object({ kind: v.literal("everyone") }), ...sharedTarget.members);
export type PromoteTarget = Infer<typeof promoteTarget>;

/** The role or team a version is promoted to, by the key its versions are kept under; it must be this workspace's. */
export async function sharedWho(ctx: QueryCtx, orgId: Id<"organizations">, target: PromoteTarget | undefined): Promise<{ key: string; id: string | null } | null> {
  if (target?.kind === "role") return { key: target.roleKey, id: (await requireRoleKey(ctx, orgId, target.roleKey))?._id ?? null };
  if (target?.kind !== "team") return null;
  const team = await ctx.db.get(target.teamId);
  if (team?.orgId !== orgId) throw new ConvexError("That team isn't in this workspace.");
  return { key: teamKey(team._id), id: team._id };
}

const ROLE_NAMES = { admin: "Admin", manager: "Manager", rep: "Rep", other: "Other" };
async function promotionRoles(ctx: QueryCtx, orgId: Id<"organizations">) {
  const custom = await orgRolesOf(ctx, orgId);
  return [
    ...BUILT_IN_ROLES.map((role) => ({ role, name: ROLE_NAMES[role], capabilities: undefined, base: role as string })),
    ...custom.map(({ key: role, name, capabilities, base }) => ({ role, name, capabilities, base })),
  ];
}

/** What a member calls the role or team whose version they see. */
export async function sharedName(ctx: QueryCtx, orgId: Id<"organizations">, key: string) {
  const teamId = teamOfKey(key);
  if (teamId) return `${(await ctx.db.get(teamId))?.name ?? "Removed"} (team)`;
  return (await promotionRoles(ctx, orgId)).find(({ role }) => role === key)?.name ?? key;
}

/** Whom an admin can promote to, and the members `to` reaches by role, or null `targets` when it is gone. `inOrder` are all teams, the one whose version wins first. */
export async function promotionAudience(ctx: QueryCtx, orgId: Id<"organizations">, to: PromoteTarget) {
  const [roles, everyone, teamRows] = await Promise.all([promotionRoles(ctx, orgId), workspaceMembers(ctx, orgId),
    ctx.db.query("teamGroups").withIndex("by_orgId", (q) => q.eq("orgId", orgId)).take(MAX_TEAMS)]);
  const membersOf = (t: Doc<"teamGroups">) => everyone.filter(({ id }) => onTeam(t, id));
  const inOrder = inTeamOrder(teamRows), teams = inOrder.map((t) => ({ teamId: t._id, name: t.name, memberCount: membersOf(t).length }));
  const team = to.kind === "team" ? teamRows.find((t) => t._id === to.teamId) : undefined;
  if (to.kind === "team" && !team) return { roles: [], teams, targets: null, team, inOrder };
  const members = team ? membersOf(team) : everyone;
  const groups = roles.map((member) => {
    const assigned = members.filter(({ role }) => role === member.role);
    return { member, userId: assigned[0]?.id ?? null, ids: assigned.map(({ id }) => id), role: { roleKey: member.role, roleName: member.name, memberCount: assigned.length } };
  });
  const targets = groups.filter(({ role }) => (to.kind === "role" ? role.roleKey === to.roleKey : role.memberCount > 0));
  return { roles: groups.map(({ role }) => role), teams, targets: to.kind === "role" && !targets.length ? null : targets, team, inOrder };
}
