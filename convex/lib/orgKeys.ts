/**
 * Which workspace a sign-in organization is, in a row of its own. Every signed-in read starts by asking
 * (lib.ts scopeUserToActiveOrg), and an answer read from `organizations` runs again whenever that row changes, which
 * every credit charge, sync and nightly run does. An `orgKeys` row changes only if the answer does.
 *
 * A key names a workspace and never lets anyone in: the caller still needs an active membership there
 * (lib/membership.ts credentialMember). `organizations.clerkOrgId` stays the authority. It is set when the workspace is
 * created and never changes, and a workspace Clerk deletes keeps its row and its key: its members are turned off.
 */
import type { WithoutSystemFields } from "convex/server";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";

const keyRow = (ctx: Pick<QueryCtx, "db">, clerkOrgId: string) =>
  ctx.db.query("orgKeys").withIndex("by_clerkOrgId", (q) => q.eq("clerkOrgId", clerkOrgId)).unique();
const orgRow = (ctx: Pick<QueryCtx, "db">, clerkOrgId: string) =>
  ctx.db.query("organizations").withIndex("by_clerkOrgId", (q) => q.eq("clerkOrgId", clerkOrgId)).first();

/**
 * The workspace of a sign-in organization, or null. A workspace made before keys were has none until a person runs
 * orgKeys:backfill there, and is found by its row. Keep that lookup: nothing makes an install run the fill, and a
 * workspace with neither would lock its members out.
 */
export async function orgIdOf(ctx: Pick<QueryCtx, "db">, clerkOrgId: string): Promise<Id<"organizations"> | null> {
  const key = await keyRow(ctx, clerkOrgId);
  return key ? key.orgId : (await orgRow(ctx, clerkOrgId))?._id ?? null;
}

/** Make the key say what `organizations` says. True when it had to be written. */
export async function keepOrgKey(ctx: MutationCtx, clerkOrgId: string): Promise<boolean> {
  const [org, key] = [await orgRow(ctx, clerkOrgId), await keyRow(ctx, clerkOrgId)];
  if (!org || key?.orgId === org._id) return false;
  if (key) await ctx.db.patch(key._id, { orgId: org._id });
  else await ctx.db.insert("orgKeys", { clerkOrgId, orgId: org._id });
  return true;
}

/** The only way to make a workspace (tests/credentialResolution.test.ts): its row and its key in one transaction. */
export async function createOrganization(ctx: MutationCtx, org: WithoutSystemFields<Doc<"organizations">>): Promise<Id<"organizations">> {
  const orgId = await ctx.db.insert("organizations", org);
  await keepOrgKey(ctx, org.clerkOrgId);
  return orgId;
}
