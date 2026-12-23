import { CRM_APPROVAL_REQUIRED, pairingFields, pairingIsLive, pairingLabel, renewalExpiry, TOKEN_TTL_MS, MAX_PAIRING_MS } from "./lib/agents/attribution";
import { rateLimitHit } from "./lib/rateLimit";
import { ConvexError, v } from "convex/values";
import { can, refusal } from "./lib/capabilities";
import { action, internalMutation, internalQuery, mutation, query, type ActionCtx, type MutationCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import { agentClientOf, getCurrentUser, requireUser, withRole } from "./lib";
import { credentialMember, revokePairing } from "./lib/membership";
import type { Doc, Id } from "./_generated/dataModel";

const crmProviderValidator = v.union(v.literal("hubspot"), v.literal("salesforce"));

/**
 * Device-flow pairing between the fullstackgtm CLI and this deployment.
 *
 * The CLI never sees Clerk or provider OAuth: it starts a pairing request,
 * the operator approves it in the dashboard (the one place a browser is
 * required), and the CLI claims a long-lived broker token. Provider access
 * tokens are minted on demand from the org's stored CRM credentials
 * (convex/cliAuthActions.ts). Raw secrets never land in the database — the
 * CLI holds them; rows store SHA-256 hashes.
 */

const PAIRING_TTL_MS = 10 * 60 * 1000;

async function sweepExpired(ctx: { db: any }, now: number) {
  const stale = await ctx.db
    .query("cliAuthRequests")
    .withIndex("by_expiresAt", (q: any) => q.lt("expiresAt", now))
    .take(50);
  for (const request of stale) {
    if (request.status === "pending") {
      await ctx.db.patch(request._id, { status: "expired" });
    }
  }
}

const startArgs = {
  deviceCodeHash: v.string(),
  userCode: v.string(),
  requesterLabel: v.optional(v.string()),
  provider: v.optional(crmProviderValidator),
  // RFC 8628 route asks for 900s; the legacy CLI route keeps the 600s
  // default. Clamped so a caller can never mint a long-lived pending code.
  ttlSeconds: v.optional(v.number()),
  registrationIpHash: v.string(),
};

export const startFromServer = action({
  args: startArgs,
  handler: async (ctx, args): Promise<{ expiresInSeconds: number }> => {
    await requireAuthBroker(ctx);
    return ctx.runMutation(internal.cliAuth.start, args);
  },
});

export const start = internalMutation({
  args: startArgs,
  handler: async (ctx, args) => {
    const now = Date.now();
    await sweepExpired(ctx, now);
    const ttlMs =
      args.ttlSeconds === undefined
        ? PAIRING_TTL_MS
        : Math.min(Math.max(Math.floor(args.ttlSeconds), 60), 900) * 1000;

    const key = `auth-pairing:${args.registrationIpHash}`;
    const bucket = await ctx.db.query("moduleRateLimits").withIndex("by_key", (q) => q.eq("key", key)).unique();
    const { allowed, next } = rateLimitHit(bucket, now, { limit: 10, windowMs: 60_000 });
    if (!allowed) throw new ConvexError("Too many pairing requests from this address");
    const value = { ...next, expiresAt: next.windowStart + 60_000 };
    if (bucket) await ctx.db.patch(bucket._id, value);
    else await ctx.db.insert("moduleRateLimits", { key, ...value });

    const cliAuthRequestId = await ctx.db.insert("cliAuthRequests", {
      deviceCodeHash: args.deviceCodeHash,
      userCode: args.userCode,
      status: "pending",
      requesterLabel: pairingLabel(args.requesterLabel),
      provider: args.provider,
      createdAt: now,
      expiresAt: now + ttlMs,
    });
    return { expiresInSeconds: ttlMs / 1000, cliAuthRequestId };
  },
});

/**
 * Public, secret-free lookup so the dashboard can show the approver WHO is
 * asking before they approve — the key defense against device-code phishing.
 */
export const describe = query({
  args: { userCode: v.string() },
  handler: async (ctx, args) => {
    const user = await getCurrentUser(ctx);
    if (!user || !can(user, "tokens.manage") || await agentClientOf(ctx)) return null;
    const requests = await ctx.db
      .query("cliAuthRequests")
      .withIndex("by_userCode", (q) => q.eq("userCode", args.userCode.trim().toUpperCase()))
      .order("desc")
      .take(5);
    const request = requests.find(
      (candidate) => candidate.status === "pending" && Date.now() <= candidate.expiresAt,
    );
    if (!request) return null;
    return {
      requestId: request._id,
      userCode: request.userCode,
      provider: request.provider ?? null,
      requesterLabel: pairingLabel(request.requesterLabel),
      createdAt: request.createdAt,
    };
  },
});

export const getPendingOAuthRequest = internalQuery({
  args: { userCode: v.string(), provider: crmProviderValidator },
  handler: async (ctx, args): Promise<{ _id: Id<"cliAuthRequests">; deviceCodeHash: string } | null> => {
    const requests = await ctx.db
      .query("cliAuthRequests")
      .withIndex("by_userCode", (q) => q.eq("userCode", args.userCode.trim().toUpperCase()))
      .order("desc")
      .take(5);
    const request = requests.find(
      (candidate) =>
        candidate.status === "pending" &&
        Date.now() <= candidate.expiresAt &&
        candidate.provider === args.provider,
    );
    if (!request) return null;
    return { _id: request._id, deviceCodeHash: request.deviceCodeHash };
  },
});

export const approveOAuth = internalMutation({
  args: {
    cliAuthRequestId: v.id("cliAuthRequests"),
    provider: crmProviderValidator,
    orgId: v.id("organizations"),
    userId: v.id("users"),
    deviceCodeHash: v.string(),
  },
  handler: async (ctx, args) => {
    const request = await ctx.db.get(args.cliAuthRequestId);
    if (!request || request.status !== "pending") return { ok: false, reason: "not_pending" };
    if (request.provider !== args.provider) return { ok: false, reason: "provider_mismatch" };
    if (request.deviceCodeHash !== args.deviceCodeHash) return { ok: false, reason: "device_mismatch" };
    if (Date.now() > request.expiresAt) {
      await ctx.db.patch(request._id, { status: "expired" });
      return { ok: false, reason: "expired" };
    }
    await ctx.db.patch(request._id, {
      status: "approved",
      orgId: args.orgId,
      userId: args.userId,
    });
    return { ok: true };
  },
});

export const poll = mutation({
  args: { deviceCodeHash: v.string() },
  handler: async (ctx, args) => {
    const request = await ctx.db
      .query("cliAuthRequests")
      .withIndex("by_deviceCodeHash", (q) => q.eq("deviceCodeHash", args.deviceCodeHash))
      .unique();
    if (!request) return { status: "expired" as const };
    if (request.status === "pending" && Date.now() > request.expiresAt) {
      await ctx.db.patch(request._id, { status: "expired" });
      return { status: "expired" as const };
    }
    return { status: request.status };
  },
});

async function requireUnusedTokenHash(ctx: MutationCtx, tokenHash: string) {
  if (await ctx.db.query("cliTokens").withIndex("by_tokenHash", q => q.eq("tokenHash", tokenHash)).first()) {
    throw new ConvexError("Could not create token. Try again with a new token.");
  }
}

export const claim = mutation({
  args: { deviceCodeHash: v.string(), tokenHash: v.string(), name: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const request = await ctx.db
      .query("cliAuthRequests")
      .withIndex("by_deviceCodeHash", (q) => q.eq("deviceCodeHash", args.deviceCodeHash))
      .unique();
    if (!request || request.status !== "approved" || request.cliTokenId) {
      throw new ConvexError("Pairing request is not claimable");
    }
    if (!request.orgId || !request.userId) {
      throw new ConvexError("Pairing request was approved without an organization");
    }
    if (Date.now() > request.expiresAt) {
      await ctx.db.patch(request._id, { status: "expired" });
      throw new ConvexError("Pairing request expired before it was claimed");
    }
    const now = Date.now();
    await requireUnusedTokenHash(ctx, args.tokenHash);
    const cliTokenId = await ctx.db.insert("cliTokens", {
      access: request.access, approvals: request.approvals, renews: request.renews,
      orgId: request.orgId,
      userId: request.userId,
      tokenHash: args.tokenHash,
      // Older clients still send name at claim time. Only the label shown for approval counts.
      requesterLabel: pairingLabel(request.requesterLabel),
      createdAt: now,
      expiresAt: now + TOKEN_TTL_MS,
    });
    await ctx.db.patch(request._id, { status: "claimed", cliTokenId });
    return { ok: true };
  },
});

type Choices = Pick<Doc<"cliTokens">, "access" | "approvals" | "renews">;

function choices({ access = "readWrite", approvals, renews = false }: Choices) {
  return { access, approvals: access === "readOnly" ? "ask" as const : approvals, renews };
}

async function approver(ctx: MutationCtx, options: Choices) {
  const user = await requireUser(ctx);
  if (!can(user, "tokens.manage")) throw new ConvexError(refusal("tokens.manage"));
  if (await agentClientOf(ctx)) throw new ConvexError("Review this request in Canon as a signed-in member.");
  if (options.access !== "readOnly" && options.approvals === "automatic" && user.role !== "admin") throw new ConvexError("Only admins can allow actions without asking.");
  return user;
}

async function auditPairing(ctx: MutationCtx, user: Pick<Doc<"users">, "_id" | "orgId">, operation: string, id: string, options: Choices) {
  const { access, approvals, renews } = choices(options);
  await ctx.db.insert("operationAuditLog", {
    orgId: user.orgId, userId: user._id, createdAt: Date.now(), operation: "pairing." + operation,
    verb: [access, approvals ?? "workspace", renews ? "renewing" : "fixed"].join(", "), status: "applied",
    details: { id, access, approvals, renews },
  });
}

export const createToken = mutation({
  args: { ...pairingFields, name: v.string(), tokenHash: v.string() },
  handler: async (ctx, args) => {
    const user = await approver(ctx, args);
    if (!/^[a-f0-9]{64}$/.test(args.tokenHash)) throw new ConvexError("Invalid token hash");
    await requireUnusedTokenHash(ctx, args.tokenHash);
    const now = Date.now();
    const grant = choices({ approvals: "ask", ...args });
    const id = await ctx.db.insert("cliTokens", {
      orgId: user.orgId, userId: user._id, requesterLabel: pairingLabel(args.name), tokenHash: args.tokenHash,
      ...grant, createdAt: now, expiresAt: now + TOKEN_TTL_MS,
    });
    await auditPairing(ctx, user, "created", id, grant);
    return id;
  },
});

export const approve = mutation({
  args: {
    ...pairingFields,
    requestId: v.optional(v.id("cliAuthRequests")),
    userCode: v.string(),
    decision: v.union(v.literal("approved"), v.literal("denied")),
  },
  handler: async (ctx, args) => {
    const user = await approver(ctx, args.decision === "approved" ? args : {});
    // Accept the old argument shape only to give stale tabs a useful recovery message.
    if (!args.requestId) throw new ConvexError("Refresh the pairing page and check the device before deciding.");
    const code = args.userCode.trim().toUpperCase();
    const request = await ctx.db.get(args.requestId);
    if (!request || request.userCode !== code || request.provider !== undefined ||
        request.status !== "pending" || Date.now() > request.expiresAt) {
      throw new ConvexError("This pairing request is no longer available. Start a new login.");
    }
    const grant = args.decision === "approved" ? choices({ approvals: "ask", ...args }) : null;
    await ctx.db.patch(request._id, {
      status: args.decision,
      ...grant,
      orgId: args.decision === "approved" ? user.orgId : undefined,
      userId: args.decision === "approved" ? user._id : undefined,
    });
    if (grant) await auditPairing(ctx, user, "approved", request._id, grant);
    const org = await ctx.db.get(user.orgId);
    return { status: args.decision, orgName: org?.name ?? null, approvals: grant?.approvals };
  },
});

export const list = query({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user || !can(user, "tokens.manage")) return [];
    const tokens = await ctx.db
      .query("cliTokens")
      .withIndex("by_orgId", (q) => q.eq("orgId", user.orgId))
      .order("desc")
      .take(100);
    return Promise.all(
      tokens.map(async (token) => {
        const owner = await ctx.db.get(token.userId);
        const expired = token.expiresAt !== undefined && Date.now() >= token.expiresAt;
        return {
          _id: token._id,
          ...choices(token),
          mine: token.userId === user._id,
          userName: owner?.name ?? "Unknown user",
          requesterLabel: pairingLabel(token.requesterLabel),
          createdAt: token.createdAt,
          lastUsedAt: token.lastUsedAt ?? null,
          expiresAt: token.expiresAt ?? null,
          revokedAt: token.revokedAt ?? null,
          expired,
        };
      }),
    );
  },
});

export const changeAccess = mutation({
  args: { cliTokenId: v.id("cliTokens"), ...pairingFields },
  handler: async (ctx, args) => {
    const user = await approver(ctx, args);
    const token = await ctx.db.get(args.cliTokenId);
    if (!token || token.orgId !== user.orgId || token.userId !== user._id || !pairingIsLive(token)) {
      throw new ConvexError("You can only change your own active pairings.");
    }
    const next = choices({ ...token, ...args });
    const cap = token.createdAt + MAX_PAIRING_MS;
    if (next.renews && cap <= Date.now()) throw new ConvexError("Pair again to renew this token.");
    const expiresAt = next.renews ? Math.min(token.expiresAt ?? Date.now() + TOKEN_TTL_MS, cap)
      : token.renews ? Math.min(token.expiresAt ?? Infinity, Date.now() + TOKEN_TTL_MS) : token.expiresAt;
    await ctx.db.patch(token._id, { ...next, expiresAt });
    await auditPairing(ctx, user, "changed", token._id, next);
  },
});

export const revoke = mutation({
  args: { cliTokenId: v.id("cliTokens") },
  handler: async (ctx, args) => {
    const user = await approver(ctx, {});
    const token = await ctx.db.get(args.cliTokenId);
    if (!token || token.orgId !== user.orgId) throw new ConvexError("CLI token not found");
    if (token.revokedAt) return { ok: true, alreadyRevoked: true };
    await revokePairing(ctx, args.cliTokenId);
    await auditPairing(ctx, user, "revoked", token._id, token);
    return { ok: true };
  },
});

export const getTokenByHash = internalQuery({
  args: { requiresAutomatic: v.optional(v.boolean()), enforcesReadOnly: v.optional(v.boolean()), tokenHash: v.string() },
  handler: async (ctx, args) => {
    const token = await ctx.db
      .query("cliTokens")
      .withIndex("by_tokenHash", (q) => q.eq("tokenHash", args.tokenHash))
      .unique();
    if (!token || !pairingIsLive(token) || (token.access === "readOnly" && !args.enforcesReadOnly)) return null;
    // Bound to the workspace it was paired in: its member must be active there now, and still hold what pairing took
    // (approve's tokens.manage, or the CRM OAuth's integrations.manage), read now and not when it was paired.
    const member = await withRole(ctx, await credentialMember(ctx, await ctx.db.get(token.userId), token.orgId));
    if (!member || !(can(member, "tokens.manage") || can(member, "integrations.manage"))) return null;
    if (args.requiresAutomatic && token.approvals !== undefined && (token.approvals !== "automatic" || member.role !== "admin")) {
      throw new ConvexError(CRM_APPROVAL_REQUIRED);
    }
    return { _id: token._id, access: token.access, orgId: token.orgId, userId: token.userId, expiresAt: token.expiresAt, lastUsedAt: token.lastUsedAt ?? null };
  },
});

/** The query tracks revocation and membership. A cached result can outlive its expiry, so check the action's clock too. */
export async function liveCliToken(ctx: ActionCtx, raw: string, options: { enforcesReadOnly?: true; requiresAutomatic?: boolean } = {}) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw));
  const tokenHash = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  const token = await ctx.runQuery(internal.cliAuth.getTokenByHash, { tokenHash, ...options });
  return token && pairingIsLive(token) ? token : null;
}

export async function requireCliToken(ctx: ActionCtx, raw: string, options?: Parameters<typeof liveCliToken>[2]) {
  const token = await liveCliToken(ctx, raw, options);
  if (!token) throw new ConvexError("Invalid or revoked CLI token");
  await touchCliToken(ctx, token);
  return token;
}

export const revokeFromServer = mutation({
  args: { tokenHash: v.string() },
  handler: async (ctx, args): Promise<boolean> => {
    await requireAuthBroker(ctx);
    const token = await ctx.runQuery(internal.cliAuth.getTokenByHash, { ...args, enforcesReadOnly: true });
    if (!token) return false;
    await revokePairing(ctx, token._id);
    return true;
  },
});

/** Raw provider credentials bypass record and field visibility. */
export const requireProviderPrincipal = internalQuery({
  args: { orgId: v.id("organizations"), userId: v.id("users") },
  handler: async (ctx, args) => {
    const member = await withRole(ctx, await credentialMember(ctx, await ctx.db.get(args.userId), args.orgId));
    if (!member || !can(member, "integrations.manage")) throw new ConvexError(refusal("integrations.manage"));
    return null;
  },
});

/**
 * How stale a credential's last-used time may get. It is shown in Settings and read by nothing else, so a minute is
 * precise enough, and a busy token writes once a minute instead of once a request: every request reads the token, and
 * writing it each time made parallel requests conflict on that one row.
 */
export const LAST_USED_INTERVAL_MS = 60_000;
export const lastUsedIsStale = (lastUsedAt: number | null | undefined, now: number) => lastUsedAt == null || now - lastUsedAt >= LAST_USED_INTERVAL_MS;

/** Stamp a token resolved by getTokenByHash as used, unless it was stamped within the interval: then nothing runs. */
export async function touchCliToken(ctx: ActionCtx, token: { _id: Id<"cliTokens">; lastUsedAt?: number | null }): Promise<void> {
  if (lastUsedIsStale(token.lastUsedAt, Date.now())) await ctx.runMutation(internal.cliAuth.touchToken, { cliTokenId: token._id });
}

export const touchToken = internalMutation({
  args: { cliTokenId: v.id("cliTokens") },
  handler: async (ctx, args) => {
    // Parallel requests can all find the stamp stale; the first writes it and the rest, retried, find it fresh.
    const token = await ctx.db.get(args.cliTokenId);
    const now = Date.now();
    if (!token || !pairingIsLive(token, now) || !lastUsedIsStale(token.lastUsedAt, now)) return;
    await ctx.db.patch(args.cliTokenId, { lastUsedAt: now, expiresAt: renewalExpiry(token, now) });
  },
});

export async function requireAuthBroker(ctx: Pick<ActionCtx, "auth">) {
  const identity = await ctx.auth.getUserIdentity();
  if (!process.env.CANON_SERVICE_JWT_ISSUER || identity?.issuer !== process.env.CANON_SERVICE_JWT_ISSUER || identity?.subject !== "auth_broker_server") {
    throw new ConvexError("Auth broker required");
  }
}
