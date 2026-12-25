import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { awaitsLogin } from "./clerkRoles";

/**
 * Who is a member of a workspace now, and the one gate every credential passes on its way to a member.
 *
 * A member belongs to their home workspace (`users.orgId`) and to others through `orgMemberships`, each with its own
 * `isActive` and role. Turning a member off on the Team page clears `users.isActive` (and their home membership's);
 * Clerk turns off one membership, or all of them when the account is deleted.
 */

type Db = Pick<QueryCtx, "db">;

/**
 * Who may turn a member back on. A member turned off in Canon (the Team page) stays off until a person in Canon turns
 * them on; Clerk can only turn someone off, or turn back on someone Clerk turned off. A row turned off before
 * `deactivatedBy` existed reads as Canon's: a wrong "stays off" shows on the Team page, a wrong "back on" does not.
 */
export type TurnedOffBy = "canon" | "clerk";
type Switch = { isActive: boolean; deactivatedBy?: TurnedOffBy };

/** Whether a Clerk membership event or backfill may set this member or membership row active. */
export const clerkMayTurnOn = (row: Switch) => row.isActive || row.deactivatedBy === "clerk";

/** The patch that turns a row off as `by`; a row already off keeps who turned it off. */
export const turnOff = (row: Switch, by: TurnedOffBy): Partial<Switch> => (row.isActive ? { isActive: false, deactivatedBy: by } : {});

/** The patch that turns a row on. */
export const turnOn = { isActive: true, deactivatedBy: undefined } as const;

/**
 * The role `user` holds as an active member of `orgId`, or null when they are not one. Their home workspace needs
 * their member row on and, when it has one, its membership row on; any other needs its membership row on. Judged
 * from the stored member row: a member a session scoped to another workspace carries that workspace's `orgId`.
 */
export async function activeRoleIn(ctx: Db, user: Pick<Doc<"users">, "_id">, orgId: Id<"organizations">): Promise<string | null> {
  const stored = await ctx.db.get(user._id);
  return stored ? storedRoleIn(ctx, stored, orgId) : null;
}

async function storedRoleIn(ctx: Db, stored: Doc<"users">, orgId: Id<"organizations">): Promise<string | null> {
  const home = stored.orgId === orgId;
  if (home && !stored.isActive) return null;
  const membership = await ctx.db.query("orgMemberships").withIndex("by_userId_orgId", (q) => q.eq("userId", stored._id).eq("orgId", orgId)).first();
  if (membership) return membership.isActive ? membership.role : null;
  return home ? stored.role : null;
}

/** Whether `user` belonged to `orgId` and was turned off there, rather than never having joined. */
export async function membershipEnded(ctx: Db, user: Doc<"users">, orgId: Id<"organizations">): Promise<boolean> {
  if (await storedRoleIn(ctx, user, orgId) !== null) return false;
  if (user.orgId === orgId) return true;
  return (await ctx.db.query("orgMemberships").withIndex("by_userId_orgId", (q) => q.eq("userId", user._id).eq("orgId", orgId)).first()) !== null;
}

/** A stored principal acting with the role and active membership of this workspace. */
export async function scopedMember(ctx: Db, stored: Doc<"users"> | null, orgId: Id<"organizations">): Promise<Doc<"users"> | null> {
  const role = stored ? await storedRoleIn(ctx, stored, orgId) : null;
  return stored && role !== null ? { ...stored, orgId, role, isActive: true } : null;
}

/**
 * The member a credential names, as they act in `orgId` now (that workspace's `orgId` and role), or null. Every
 * credential resolves to a member through here: a session's identity (lib.ts scopeUserToActiveOrg), a paired CLI token
 * (cliAuth.getTokenByHash), a self-hosted session cookie, an export or import key and a logging address.
 * tests/credentialResolution.test.ts lists them and fails on one that doesn't. A record nobody signs in as (added on
 * the Team page, or a CRM owner) is never one: an invitation takes it over first.
 */
export async function credentialMember(ctx: Db, user: Doc<"users"> | null, orgId: Id<"organizations">): Promise<Doc<"users"> | null> {
  if (!user || awaitsLogin(user.clerkUserId)) return null;
  const role = await activeRoleIn(ctx, user, orgId);
  return role === null ? null : { ...user, orgId, role, isActive: true };
}

/** Ending a pairing also ends the browser calls only it could claim. Drain those outside the revocation transaction. */
export async function revokePairing(ctx: MutationCtx, id: Id<"cliTokens">) {
  await ctx.db.patch(id, { revokedAt: Date.now() });
  await ctx.scheduler.runAfter(0, internal.approvalNotices.closePairing, { id });
}

/** Revoke a member's paired agents and CLI devices, in one workspace or in all of them when `orgId` is null. */
export async function revokePairings(ctx: MutationCtx, userId: Id<"users">, orgId: Id<"organizations"> | null) {
  for (const token of await ctx.db.query("cliTokens").withIndex("by_userId", (q) => q.eq("userId", userId)).collect()) {
    if (token.revokedAt === undefined && (orgId === null || token.orgId === orgId)) await revokePairing(ctx, token._id);
  }
}

/** End every self-hosted session of a member, and any link that would let someone choose their password. */
export async function endLocalAccess(ctx: MutationCtx, userId: Id<"users">) {
  for (const session of await ctx.db.query("localSessions").withIndex("by_userId", (q) => q.eq("userId", userId)).collect()) await ctx.db.delete(session._id);
  for (const link of await ctx.db.query("localInvites").withIndex("by_userId", (q) => q.eq("userId", userId)).collect()) await ctx.db.delete(link._id);
}

/**
 * End what Canon issued a member for `orgId`, or for every workspace when it is null, in the transaction that turns
 * them off: their paired CLI tokens and logging addresses there are revoked (Settings lists them as revoked), and their
 * browser phone credentials, self-hosted sessions, invitations and workspace export and import keys are deleted. The gate above already refuses
 * all of these; revoking them means turning the member back on brings none back: they sign in and pair again.
 */
export async function revokeMemberCredentials(ctx: MutationCtx, user: Doc<"users">, orgId: Id<"organizations"> | null) {
  const now = Date.now();
  const inScope = (row: { orgId: Id<"organizations"> }) => orgId === null || row.orgId === orgId;
  await revokePairings(ctx, user._id, orgId);
  for (const address of await ctx.db.query("emailLogAddresses").withIndex("by_userId", (q) => q.eq("userId", user._id)).collect()) {
    if (address.revokedAt === undefined && inScope(address)) await ctx.db.patch(address._id, { revokedAt: now });
  }
  // A browser phone's Telnyx login outlives its Canon session by up to a day, so the credential behind it goes too.
  for (const phone of await ctx.db.query("dialerCredentials").withIndex("by_userId_and_orgId", (q) => q.eq("userId", user._id)).collect()) {
    if (!inScope(phone)) continue;
    await ctx.db.delete(phone._id);
    await ctx.scheduler.runAfter(0, internal.dialerActions.deleteCredential, { telnyxCredentialId: phone.telnyxCredentialId });
  }
  // A self-hosted session and invitation only ever sign in to the member's home workspace.
  if (orgId === null || orgId === user.orgId) await endLocalAccess(ctx, user._id);
  const orgs = orgId !== null ? [orgId]
    : [...new Set([user.orgId, ...(await ctx.db.query("orgMemberships").withIndex("by_userId", (q) => q.eq("userId", user._id)).collect()).map((m) => m.orgId)])];
  for (const org of orgs) {
    for (const table of ["workspaceExportKeys", "workspaceImportKeys"] as const) {
      // Creating a key replaces the workspace's others, so there are few.
      for (const row of await ctx.db.query(table).withIndex("by_orgId", (q) => q.eq("orgId", org)).take(20)) if (row.userId === user._id) await ctx.db.delete(row._id);
    }
  }
}
