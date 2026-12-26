import { CRM_APPROVAL_REQUIRED, pairingFields, pairingIsLive, pairingLabel, renewalExpiry, TOKEN_TTL_MS, MAX_PAIRING_MS } from "./lib/agents/attribution";
import { rateLimitHit } from "./lib/rateLimit";
import { ConvexError, v } from "convex/values";
import { can, refusal } from "./lib/capabilities";
import { action, internalMutation, internalQuery, mutation, query, type ActionCtx, type MutationCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import { agentClientOf, getCurrentUser, requireUser, withRole } from "./lib";
import { credentialMember, revokePairing } from "./lib/membership";
import { isCodeChallenge, isHash, redirectAddress } from "./lib/agents/connect";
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
    if (!request || request.connection) return { status: "expired" as const };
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
    if (!request || request.connection || request.status !== "approved" || request.cliTokenId) {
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

/**
 * Connecting an assistant by signing in, on an own install (docs/remote-mcp.md, "Signing in on an own install"). It ends
 * in the same pairing as canon login: the member approves on the same page, with the same choices, and it is listed,
 * changed and revoked like any other. Only its secrets differ: an access token for an hour and a renewal token.
 */
const CODE_TTL_MS = 5 * 60 * 1000;
const ACCESS_TTL_MS = 60 * 60 * 1000;
/** A renewal whose answer was lost, or two processes sharing one sign-in, may ask again this long and get the same answer. */
const RENEWAL_RETRY_MS = 60 * 1000;

export const approveConnection = mutation({
  args: {
    ...pairingFields, name: v.string(), codeHash: v.string(),
    clientHash: v.string(), redirectUri: v.string(), codeChallenge: v.string(),
  },
  handler: async (ctx, { name, codeHash, clientHash, redirectUri, codeChallenge, ...asked }) => {
    if (process.env.CANON_AUTH !== "local" && process.env.CANON_AUTH !== "convex") throw new ConvexError("Assistants sign in through Clerk here.");
    const user = await approver(ctx, asked);
    if (!isHash(codeHash) || !isHash(clientHash) || !redirectAddress(redirectUri) || !isCodeChallenge(codeChallenge)) throw new ConvexError("This request is not complete. Start again from your assistant.");
    if (await ctx.db.query("cliAuthRequests").withIndex("by_deviceCodeHash", (q) => q.eq("deviceCodeHash", codeHash)).first()) throw new ConvexError("Start again from your assistant.");
    const now = Date.now();
    const grant = choices({ approvals: "ask", ...asked });
    const id = await ctx.db.insert("cliAuthRequests", {
      deviceCodeHash: codeHash, userCode: "", status: "approved", requesterLabel: pairingLabel(name),
      connection: { clientHash, redirectUri, codeChallenge },
      ...grant, orgId: user.orgId, userId: user._id, createdAt: now, expiresAt: now + CODE_TTL_MS,
    });
    await auditPairing(ctx, user, "approved", id, grant);
    return null;
  },
});

/** The member a connection acts as now, if they may still pair one. */
async function connectionMember(ctx: MutationCtx, userId: Id<"users">, orgId: Id<"organizations">) {
  const member = await withRole(ctx, await credentialMember(ctx, await ctx.db.get(userId), orgId));
  return member && can(member, "tokens.manage") ? member : null;
}

async function endConnection(ctx: MutationCtx, id: Id<"cliTokens">) {
  const token = await ctx.db.get(id);
  if (token && token.revokedAt === undefined) await revokePairing(ctx, id);
}

const grantHashes = { accessTokenHash: v.string(), refreshTokenHash: v.string() };

async function addGrant(ctx: MutationCtx, token: Pick<Doc<"cliTokens">, "_id" | "orgId" | "expiresAt">, { accessTokenHash, refreshTokenHash }: { accessTokenHash: string; refreshTokenHash: string }, now: number) {
  const accessExpiresAt = Math.min(now + ACCESS_TTL_MS, token.expiresAt ?? Infinity);
  await ctx.db.insert("cliTokenGrants", { orgId: token.orgId, cliTokenId: token._id, accessTokenHash, refreshTokenHash, accessExpiresAt });
  return { expiresInSeconds: Math.floor((accessExpiresAt - now) / 1000) };
}

/** Null refuses. It is returned and not thrown, so that ending a pairing whose code was used twice is saved. */
export const exchangeCode = mutation({
  args: { codeHash: v.string(), clientHash: v.string(), redirectUri: v.string(), codeChallenge: v.string(), tokenHash: v.string(), ...grantHashes },
  handler: async (ctx, args): Promise<{ expiresInSeconds: number } | null> => {
    await requireAuthBroker(ctx);
    const request = await ctx.db.query("cliAuthRequests").withIndex("by_deviceCodeHash", (q) => q.eq("deviceCodeHash", args.codeHash)).unique();
    if (!request?.connection || !request.orgId || !request.userId) return null;
    if (request.cliTokenId) {
      await endConnection(ctx, request.cliTokenId);
      return null;
    }
    const now = Date.now();
    const { clientHash, redirectUri, codeChallenge } = request.connection;
    if (request.status !== "approved" || now > request.expiresAt || clientHash !== args.clientHash || redirectUri !== args.redirectUri || codeChallenge !== args.codeChallenge) return null;
    const member = await connectionMember(ctx, request.userId, request.orgId);
    if (!member) return null;
    await requireUnusedTokenHash(ctx, args.tokenHash);
    const token = {
      access: request.access, approvals: request.approvals === "automatic" && member.role !== "admin" ? "ask" as const : request.approvals, renews: request.renews,
      orgId: request.orgId, userId: request.userId, tokenHash: args.tokenHash, clientHash,
      requesterLabel: pairingLabel(request.requesterLabel), createdAt: now, expiresAt: now + TOKEN_TTL_MS,
    };
    const cliTokenId = await ctx.db.insert("cliTokens", token);
    await ctx.db.patch(request._id, { status: "claimed", cliTokenId });
    return addGrant(ctx, { ...token, _id: cliTokenId }, args, now);
  },
});

const grantByRefresh = (ctx: MutationCtx, hash: string) =>
  ctx.db.query("cliTokenGrants").withIndex("by_refreshTokenHash", (q) => q.eq("refreshTokenHash", hash)).unique();

/** Replace a renewal token. The server derives the next one from the one sent, so a retry names the same successor. */
export const renewConnection = mutation({
  args: { spentHash: v.string(), clientHash: v.string(), ...grantHashes },
  handler: async (ctx, { spentHash, clientHash, ...next }): Promise<{ expiresInSeconds: number } | null> => {
    await requireAuthBroker(ctx);
    const grant = await grantByRefresh(ctx, spentHash);
    const token = grant && await ctx.db.get(grant.cliTokenId);
    if (!grant || !token || token.clientHash !== clientHash || !pairingIsLive(token) || !await connectionMember(ctx, token.userId, token.orgId)) return null;
    const now = Date.now();
    if (grant.replacedAt !== undefined) {
      const successor = now - grant.replacedAt < RENEWAL_RETRY_MS && grant.replacedBy === next.refreshTokenHash ? await grantByRefresh(ctx, next.refreshTokenHash) : null;
      if (successor && successor.replacedAt === undefined) return { expiresInSeconds: Math.max(0, Math.floor((successor.accessExpiresAt - now) / 1000)) };
      await endConnection(ctx, token._id);
      return null;
    }
    const expiresAt = renewalExpiry(token, now);
    await ctx.db.patch(token._id, { lastUsedAt: now, expiresAt });
    await ctx.db.patch(grant._id, { replacedAt: now, replacedBy: next.refreshTokenHash });
    return addGrant(ctx, { ...token, expiresAt }, next, now);
  },
});

/** The assistant disconnects itself, with either of its tokens. */
export const disconnect = mutation({
  args: { tokenHash: v.string(), clientHash: v.string() },
  handler: async (ctx, { tokenHash, clientHash }) => {
    await requireAuthBroker(ctx);
    const grant = await grantByRefresh(ctx, tokenHash)
      ?? await ctx.db.query("cliTokenGrants").withIndex("by_accessTokenHash", (q) => q.eq("accessTokenHash", tokenHash)).unique();
    const token = grant && await ctx.db.get(grant.cliTokenId);
    if (token && token.clientHash === clientHash) await endConnection(ctx, token._id);
    return null;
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
          signedIn: token.clientHash !== undefined,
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
  // `connection`: the hash is a connected assistant's access token, which only /mcp takes (resolveConnection).
  args: { requiresAutomatic: v.optional(v.boolean()), enforcesReadOnly: v.optional(v.boolean()), connection: v.optional(v.boolean()), tokenHash: v.string() },
  handler: async (ctx, args) => {
    const grant = args.connection ? await ctx.db.query("cliTokenGrants").withIndex("by_accessTokenHash", (q) => q.eq("accessTokenHash", args.tokenHash)).unique() : null;
    const token = args.connection ? grant && await ctx.db.get(grant.cliTokenId)
      : await ctx.db.query("cliTokens").withIndex("by_tokenHash", (q) => q.eq("tokenHash", args.tokenHash)).unique();
    if (!token || Boolean(token.clientHash) !== Boolean(args.connection) || !pairingIsLive(token) || (token.access === "readOnly" && !args.enforcesReadOnly)) return null;
    const expiresAt = grant ? Math.min(grant.accessExpiresAt, token.expiresAt ?? Infinity) : token.expiresAt;
    if (grant && Date.now() >= grant.accessExpiresAt) return null;
    // Bound to the workspace it was paired in: its member must be active there now, and still hold what pairing took
    // (approve's tokens.manage, or the CRM OAuth's integrations.manage), read now and not when it was paired.
    const member = await withRole(ctx, await credentialMember(ctx, await ctx.db.get(token.userId), token.orgId));
    if (!member || !(can(member, "tokens.manage") || (!grant && can(member, "integrations.manage")))) return null;
    if (args.requiresAutomatic && token.approvals !== undefined && (token.approvals !== "automatic" || member.role !== "admin")) {
      throw new ConvexError(CRM_APPROVAL_REQUIRED);
    }
    return { _id: token._id, access: token.access, orgId: token.orgId, userId: token.userId, expiresAt, lastUsedAt: token.lastUsedAt ?? null };
  },
});

/** The query tracks revocation and membership. A cached result can outlive its expiry, so check the action's clock too. */
export async function liveCliToken(ctx: ActionCtx, raw: string, options: { enforcesReadOnly?: true; requiresAutomatic?: boolean; connection?: true } = {}) {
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
