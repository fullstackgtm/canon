/** The admin's standing approval to write logged entries to HubSpot, read and judged (docs/crm-activity-writeback.md). */
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { CONFIGURABLE_ROLES } from "./access";
import { crmConnection } from "./crmHistory";
import { entryGrantSigned, WORDING, type EntryGrantTerms, type GrantKind, type EntryReason, type RoleRules } from "./crmEntries";
import { activeRoleIn } from "./membership";
import { derivedSecret } from "./runtimeConfig";

type Ctx = Pick<QueryCtx, "db">;
export const entryGrantKey = () => derivedSecret("crm-entry-grant.v1");

export const entryGrantTerms = (g: Doc<"crmEntryGrants">): EntryGrantTerms => ({
  grantId: g._id, orgId: g.orgId, provider: g.provider, portal: g.portal, kinds: g.kinds, wording: g.wording, createdBy: g.createdBy, createdAt: g.createdAt,
});

/** The workspace's approval, unless it was taken back. A new one replaces the last. */
export async function latestGrant(ctx: Ctx, orgId: Id<"organizations">): Promise<Doc<"crmEntryGrants"> | null> {
  const last = await ctx.db.query("crmEntryGrants").withIndex("by_orgId", (q) => q.eq("orgId", orgId)).order("desc").first();
  return last && last.revokedAt === undefined ? last : null;
}

/** Why an approval lets nothing through now, or null when it does. */
export async function grantStop(ctx: QueryCtx, g: Doc<"crmEntryGrants">): Promise<EntryReason | null> {
  if (g.revokedAt !== undefined) return "off";
  if (g.wording !== WORDING || !(await entryGrantSigned(entryGrantTerms(g), g.signature, await entryGrantKey()))) return "reapprove";
  if (await activeRoleIn(ctx, { _id: g.createdBy }, g.orgId) !== "admin") return "approver_left";
  const connection = await crmConnection(ctx, g.orgId, "hubspot");
  // A new connection needs a new approval, also one to the same account. Signing in again on this one keeps its date.
  if (!connection?.isActive || connection.externalOrgId !== g.portal || (connection.connectedAt ?? 0) > g.createdAt) return "portal";
  return (await crmConnection(ctx, g.orgId, "salesforce"))?.isActive ? "salesforce" : null;
}

/** Whether a kind stayed allowed, without a break, from the approval `since` to this one. */
export async function allowedSince(ctx: Ctx, g: Doc<"crmEntryGrants">, since: Id<"crmEntryGrants">, kind: GrantKind): Promise<boolean> {
  let at: Doc<"crmEntryGrants"> | null = g;
  while (at?.kinds.includes(kind)) {
    if (at._id === since) return true;
    at = at.continues ? await ctx.db.get(at.continues) : null;
  }
  return false;
}

const ROLES_MAX = 50;
/** What each role but the admin's may see. */
export async function roleRulesOf(ctx: Ctx, orgId: Id<"organizations">): Promise<RoleRules[]> {
  const own = await ctx.db.query("orgRoles").withIndex("by_orgId_and_key", (q) => q.eq("orgId", orgId)).take(ROLES_MAX);
  const named = [...CONFIGURABLE_ROLES.map((key) => ({ key: key as string, name: key as string })), ...own.map((r) => ({ key: r.key, name: r.name }))];
  return Promise.all(named.map(async ({ key, name }) => ({
    role: name,
    rules: (await ctx.db.query("rolePermissions").withIndex("by_orgId_and_role", (q) => q.eq("orgId", orgId).eq("role", key)).unique())?.rules ?? [],
  })));
}
