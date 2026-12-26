import { ConvexError, v } from "convex/values";
import type { Id } from "./_generated/dataModel";
import { internalMutation, internalQuery, mutation, query, type QueryCtx, type MutationCtx } from "./_generated/server";
import { agentClientOf, requireUser } from "./lib";
import { can, refusal } from "./lib/capabilities";
import { awaitsLogin } from "./lib/clerkRoles";
import { credentialMember, endLocalAccess, revokePairings } from "./lib/membership";
import { createOrganization } from "./lib/orgKeys";
import { NOBODY_CHOSE } from "./lib/region";
import { seedEnablements } from "./lib/recipes";
import { seedDefaultModules } from "./moduleDefaults";

async function requireBroker(ctx: QueryCtx | MutationCtx) {
  const identity = await ctx.auth.getUserIdentity();
  if (process.env.CANON_AUTH !== "local" || !identity ||
      identity.issuer !== process.env.CANON_SERVICE_JWT_ISSUER || identity.subject !== "local_auth_server") {
    throw new ConvexError("Local auth server required");
  }
}

/** An invitation waits for someone to join; a new password link is for someone waiting now; the server's is used at once. */
const INVITE_MS = 7 * 86400_000, PASSWORD_LINK_MS = 86400_000, RECOVERY_MS = 3600_000;
const LINK_GONE = "This link no longer works. It was already used, was replaced by a newer one, or has expired. Ask for a new one.";

/** Who a session cookie signs in, or null. */
async function sessionMember(ctx: QueryCtx | MutationCtx, tokenHash: string) {
  const session = await ctx.db.query("localSessions").withIndex("by_tokenHash", (q) => q.eq("tokenHash", tokenHash)).unique();
  if (!session || session.expiresAt <= Date.now()) return null;
  const found = await ctx.db.get(session.userId);
  const user = found && await credentialMember(ctx, found, found.orgId);
  const org = user && await ctx.db.get(user.orgId);
  return user && org?.clerkOrgId === "local" ? { user, org } : null;
}

/** An active member of the local workspace and the email and password they sign in with, or null when they have none. */
async function localLogin(ctx: QueryCtx | MutationCtx, userId: Id<"users">) {
  const found = await ctx.db.get(userId);
  const user = found && await credentialMember(ctx, found, found.orgId);
  if (!user || (await ctx.db.get(user.orgId))?.clerkOrgId !== "local") return null;
  const credential = await ctx.db.query("localCredentials").withIndex("by_userId", (q) => q.eq("userId", userId)).unique();
  return credential && { user, credential };
}

/** The login a live new password link is for. An invitation's member has no login, so it never opens one. */
async function linkedLogin(ctx: QueryCtx | MutationCtx, linkHash: string) {
  const link = await ctx.db.query("localInvites").withIndex("by_tokenHash", (q) => q.eq("tokenHash", linkHash)).unique();
  return link && link.expiresAt > Date.now() ? localLogin(ctx, link.userId) : null;
}

/** Give a member one live link to choose a password. A new one replaces the last. */
async function replaceLink(ctx: MutationCtx, userId: Id<"users">, tokenHash: string, lifetime: number) {
  const existing = await ctx.db.query("localInvites").withIndex("by_userId", (q) => q.eq("userId", userId)).unique();
  if (existing) await ctx.db.delete(existing._id);
  await ctx.db.insert("localInvites", { tokenHash, userId, expiresAt: Date.now() + lifetime });
}

const auditPassword = (ctx: MutationCtx, by: { _id?: Id<"users">; orgId: Id<"organizations"> }, operation: string, details: Record<string, unknown>) =>
  ctx.db.insert("operationAuditLog", { orgId: by.orgId, userId: by._id, verb: "do", operation, status: "applied", details, createdAt: Date.now() });

/** Store a new password, end every session and link the member had, and sign in the browser that chose it. */
async function setPassword(
  ctx: MutationCtx, { user, credential }: NonNullable<Awaited<ReturnType<typeof localLogin>>>,
  args: { passwordHash: string; tokenHash: string; expiresAt: number; disconnect: boolean }, via: "link" | "current password",
) {
  await ctx.db.patch(credential._id, { passwordHash: args.passwordHash });
  await endLocalAccess(ctx, user._id);
  if (args.disconnect) await revokePairings(ctx, user._id, null);
  await ctx.db.insert("localSessions", { tokenHash: args.tokenHash, userId: user._id, expiresAt: args.expiresAt });
  await ctx.db.patch(user._id, { lastLoginAt: Date.now() });
  await auditPassword(ctx, user, "password.changed", { via, disconnectedPairings: args.disconnect });
}

/** Whoever manages members, in person: an agent never makes a link that signs someone in. */
async function memberManager(ctx: MutationCtx) {
  if (process.env.CANON_AUTH !== "local") throw new ConvexError("Local auth is disabled");
  const actor = await requireUser(ctx);
  if (!can(actor, "members.manage")) throw new ConvexError(refusal("members.manage"));
  if (await agentClientOf(ctx)) throw new ConvexError("Only a person can make a sign-in link.");
  return actor;
}

const sessionArgs = { tokenHash: v.string(), expiresAt: v.number() };
const registrationArgs = { email: v.string(), name: v.string(), passwordHash: v.string(), subject: v.string(), ...sessionArgs };

export const setupNeeded = query({
  args: {},
  handler: async (ctx) => {
    await requireBroker(ctx);
    return !(await ctx.db.query("organizations").withIndex("by_clerkOrgId", (q) => q.eq("clerkOrgId", "local")).unique());
  },
});

/** Whether the first owner has yet to register. The container's entrypoint asks, to print the setup code only then. */
export const setupPending = internalQuery({
  args: {},
  handler: async (ctx) => process.env.CANON_AUTH === "convex"
    ? !(await ctx.db.query("users").first())
    : process.env.CANON_AUTH === "local" &&
      !(await ctx.db.query("organizations").withIndex("by_clerkOrgId", (q) => q.eq("clerkOrgId", "local")).unique()),
});

/** The clock a self-hosted install's nightly backup goes by: its first workspace's. The container's entrypoint asks. */
export const installTimeZone = internalQuery({
  args: {},
  returns: v.string(),
  handler: async (ctx) => (await ctx.db.query("organizations").first())?.timezone ?? "UTC",
});

export const credential = query({
  args: { email: v.string() },
  handler: async (ctx, { email }) => {
    await requireBroker(ctx);
    return ctx.db.query("localCredentials").withIndex("by_email", (q) => q.eq("email", email)).unique();
  },
});

export const session = query({
  args: { tokenHash: v.string() },
  handler: async (ctx, { tokenHash }) => {
    await requireBroker(ctx);
    return sessionMember(ctx, tokenHash);
  },
});

export const register = mutation({
  args: { ...registrationArgs, inviteHash: v.optional(v.string()), workspaceName: v.optional(v.string()) },
  handler: async (ctx, args) => {
    await requireBroker(ctx);
    const now = Date.now();
    if (!/^local_[a-f0-9-]{36}$/.test(args.subject)) throw new ConvexError("Invalid local identity");
    if (await ctx.db.query("localCredentials").withIndex("by_email", (q) => q.eq("email", args.email)).unique()) {
      throw new ConvexError("This email already has a login");
    }
    let userId;
    if (args.inviteHash) {
      const invite = await ctx.db.query("localInvites").withIndex("by_tokenHash", (q) => q.eq("tokenHash", args.inviteHash!)).unique();
      if (!invite || invite.expiresAt <= now) throw new ConvexError("Invitation is invalid or expired");
      const member = await ctx.db.get(invite.userId);
      if (!member?.isActive || member.email.trim().toLowerCase() !== args.email || !awaitsLogin(member.clerkUserId)) throw new ConvexError("Invitation does not match this email");
      userId = member._id;
      await ctx.db.patch(userId, { clerkUserId: args.subject, lastLoginAt: now });
      await ctx.db.delete(invite._id);
    } else {
      const org = await ctx.db.query("organizations").withIndex("by_clerkOrgId", (q) => q.eq("clerkOrgId", "local")).unique();
      if (org) throw new ConvexError("Setup is complete. Ask an admin for an invitation.");
      const orgId = await createOrganization(ctx, {
        clerkOrgId: "local", name: args.workspaceName || "My workspace", slug: "local",
        fiscalYearStartMonth: 1, defaultCurrency: "USD", timezone: "UTC", regionSource: NOBODY_CHOSE, planTier: "free", createdAt: now, updatedAt: now,
      });
      await seedEnablements(ctx, orgId, now);
      await seedDefaultModules(ctx, orgId);
      userId = await ctx.db.insert("users", {
        clerkUserId: args.subject, orgId, email: args.email, name: args.name, role: "admin",
        isActive: true, createdAt: now, lastLoginAt: now,
      });
    }
    const user = await ctx.db.get(userId);
    if (!user) throw new ConvexError("Member not found");
    await ctx.db.insert("orgMemberships", { userId, orgId: user.orgId, role: user.role, isActive: true, createdAt: now, updatedAt: now });
    await ctx.db.insert("localCredentials", { email: args.email, userId, passwordHash: args.passwordHash });
    await ctx.db.insert("localSessions", { tokenHash: args.tokenHash, userId, expiresAt: args.expiresAt });
    return null;
  },
});

export const signIn = mutation({
  args: { credentialId: v.id("localCredentials"), passwordHash: v.string(), ...sessionArgs },
  handler: async (ctx, args) => {
    await requireBroker(ctx);
    const credential = await ctx.db.get(args.credentialId);
    const found = credential && await ctx.db.get(credential.userId);
    const user = found && await credentialMember(ctx, found, found.orgId);
    if (!credential || credential.passwordHash !== args.passwordHash || !user) throw new ConvexError("Sign-in failed");
    await ctx.db.insert("localSessions", { tokenHash: args.tokenHash, userId: user._id, expiresAt: args.expiresAt });
    await ctx.db.patch(user._id, { lastLoginAt: Date.now() });
    return null;
  },
});

export const signOut = mutation({
  args: { tokenHash: v.string() },
  handler: async (ctx, { tokenHash }) => {
    await requireBroker(ctx);
    const session = await ctx.db.query("localSessions").withIndex("by_tokenHash", (q) => q.eq("tokenHash", tokenHash)).unique();
    if (session) await ctx.db.delete(session._id);
    return null;
  },
});

export const invite = mutation({
  args: { userId: v.id("users"), tokenHash: v.string() },
  handler: async (ctx, args) => {
    const actor = await memberManager(ctx);
    const member = await ctx.db.get(args.userId);
    if (!member?.isActive || member.orgId !== actor.orgId || !awaitsLogin(member.clerkUserId)) throw new ConvexError("This member cannot be invited");
    await replaceLink(ctx, member._id, args.tokenHash, INVITE_MS);
    await ctx.db.patch(member._id, { invitedAt: Date.now() });
    return null;
  },
});

/** Settings > Team, Reset password: a link for a member who has a login to choose a new password. It changes nothing until it is used. */
export const passwordLink = mutation({
  args: { userId: v.id("users"), tokenHash: v.string() },
  handler: async (ctx, args) => {
    const actor = await memberManager(ctx);
    if (args.userId === actor._id) throw new ConvexError("Change your own password from the menu under your name");
    const login = await localLogin(ctx, args.userId);
    if (!login || login.user.orgId !== actor.orgId) throw new ConvexError("This member has no active login");
    await replaceLink(ctx, login.user._id, args.tokenHash, PASSWORD_LINK_MS);
    await auditPassword(ctx, actor, "password.link_created", { memberId: login.user._id, member: login.user.name });
    return null;
  },
});

/**
 * scripts/selfhost/reset-password.mjs, run by whoever runs the install: a link for `email`, or for the one admin who
 * has a login. With several, or none, it returns the admins to choose from. An admin who never signed in gets their
 * invitation instead, so a workspace whose other admins left can still be entered.
 */
export const recover = internalMutation({
  args: { email: v.optional(v.string()), tokenHash: v.string() },
  handler: async (ctx, { email, tokenHash }) => {
    if (process.env.CANON_AUTH !== "local") throw new ConvexError("This install doesn't use local sign-in, so it has no passwords to reset here.");
    const org = await ctx.db.query("organizations").withIndex("by_clerkOrgId", (q) => q.eq("clerkOrgId", "local")).unique();
    if (!org) throw new ConvexError("This install has no owner yet. Create one with the setup code.");
    const admins = [];
    for (const admin of await ctx.db.query("users").withIndex("by_orgId_role", (q) => q.eq("orgId", org._id).eq("role", "admin")).collect()) {
      const login = await localLogin(ctx, admin._id);
      if (login || (admin.isActive && awaitsLogin(admin.clerkUserId))) admins.push({ id: admin._id, email: login?.credential.email ?? admin.email, name: admin.name, signsIn: Boolean(login) });
    }
    const wanted = email?.trim().toLowerCase();
    const withLogin = admins.filter((admin) => admin.signsIn);
    let chosen = wanted ? admins.find((admin) => admin.email.trim().toLowerCase() === wanted) : withLogin.length === 1 ? withLogin[0] : undefined;
    if (wanted && !chosen) {
      const credential = await ctx.db.query("localCredentials").withIndex("by_email", (q) => q.eq("email", wanted)).unique();
      const login = credential && await localLogin(ctx, credential.userId);
      if (login) chosen = { id: login.user._id, email: login.credential.email, name: login.user.name, signsIn: true };
    }
    if (!chosen) return { link: null, admins: admins.map(({ email, name, signsIn }) => ({ email, name, signsIn })) };
    await replaceLink(ctx, chosen.id, tokenHash, RECOVERY_MS);
    await auditPassword(ctx, { orgId: org._id }, "password.link_created", { memberId: chosen.id, member: chosen.name, via: "server command" });
    return { link: chosen.signsIn ? "password" as const : "invitation" as const, email: chosen.email, name: chosen.name };
  },
});

/** Whose password a link changes, so its page can say so. Opening the link doesn't use it up. */
export const linkedMember = query({
  args: { linkHash: v.string() },
  handler: async (ctx, { linkHash }) => {
    await requireBroker(ctx);
    const login = await linkedLogin(ctx, linkHash);
    if (!login) throw new ConvexError(LINK_GONE);
    return { name: login.user.name, email: login.credential.email };
  },
});

export const resetPassword = mutation({
  args: { linkHash: v.string(), passwordHash: v.string(), disconnect: v.boolean(), ...sessionArgs },
  handler: async (ctx, args) => {
    await requireBroker(ctx);
    const login = await linkedLogin(ctx, args.linkHash);
    if (!login) throw new ConvexError(LINK_GONE);
    await setPassword(ctx, login, args, "link");
    return null;
  },
});

/** The signed-in person's own email and stored hash, for the server to check their current password against. */
export const ownCredential = query({
  args: { tokenHash: v.string() },
  handler: async (ctx, { tokenHash }) => {
    await requireBroker(ctx);
    const session = await sessionMember(ctx, tokenHash);
    const login = session && await localLogin(ctx, session.user._id);
    return login && { email: login.credential.email, passwordHash: login.credential.passwordHash };
  },
});

export const changePassword = mutation({
  args: { sessionHash: v.string(), currentHash: v.string(), passwordHash: v.string(), disconnect: v.boolean(), ...sessionArgs },
  handler: async (ctx, args) => {
    await requireBroker(ctx);
    const session = await sessionMember(ctx, args.sessionHash);
    const login = session && await localLogin(ctx, session.user._id);
    // The server checked the current password against currentHash; a change since then makes that check stale.
    if (!login || login.credential.passwordHash !== args.currentHash) throw new ConvexError("Sign in again, then change your password.");
    await setPassword(ctx, login, args, "current password");
    return null;
  },
});
