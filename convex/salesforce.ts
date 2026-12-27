import { holdWakes } from "./lib/heldWakes";
import { ConvexError, v, type Infer } from "convex/values";
import {
  action,
  internalMutation,
  internalQuery,
  mutation,
  query,
  type DatabaseReader,
  type MutationCtx,
} from "./_generated/server";
import { api, internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { awaitsLogin } from "./lib/clerkRoles";
import { getCurrentUser, requireCap, scopeUserToActiveOrg } from "./lib";
import { crmAccountEntity, crmContactEntity, crmFollowsKey, dealEntity, partySyncHasBudget, saveCrmAccount, saveCrmContact, saveDealLifecycle, saveDealValues } from "./canon";
import { workspaceCurrency } from "./lib/workspaceCurrency";
import { moneyIn } from "./lib/pipelines";
import { crmDealValues } from "./lib/canon/dealLedger";
import { providerModifiedAt } from "./lib/canon/ledger";
import { shardOf } from "./lib/objects/write";
import { clearCrmCompany } from "./crmCompanies";
import { NAMED_MAX } from "./lib/crmSyncNotes";
import { syncPartyBatch } from "./lib/canon/partyLedger";
import { crmCreatedAt } from "./lib/crmCreatedAt";
import { connectHistory, crmConnection } from "./lib/crmHistory";
import { NOT_WRITTEN, SYNC_STAMP_MS, syncFingerprint, unchangedRow } from "./lib/syncUnchanged";
import { forget, restored } from "./lib/connectionStops";
import { decryptFromStorage, encryptForStorage } from "./lib/tokenHelpers";

const PROVIDER = "salesforce";
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

export const getConnection = query({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user) return null;

    const integration = await ctx.db
      .query("integrations")
      .withIndex("by_orgId_provider", (q) =>
        q.eq("orgId", user.orgId).eq("provider", PROVIDER),
      )
      .first();

    if (!integration) return null;

    return {
      _id: integration._id,
      provider: integration.provider,
      instanceUrl: integration.instanceUrl,
      displayName: integration.displayName,
      externalOrgDomain: integration.externalOrgDomain,
      isActive: integration.isActive,
      lastSyncAt: integration.lastSyncAt,
      lastSyncStatus: integration.lastSyncStatus,
      lastSyncError: integration.lastSyncError,
      lastSyncDealCount: integration.lastSyncDealCount,
      connectedAt: integration.connectedAt,
      scopes: integration.scopes,
      authMethod: integration.clientCredentials ? ("key" as const) : ("oauth" as const),
      syncConfig: integration.syncConfig,
      fieldMappings: integration.fieldMappings,
    };
  },
});

// activeClerkOrgId (the JWT's active-org claim) re-scopes the returned row's
// orgId/role to the org the session has switched into — same contract as
// lib.ts:getCurrentUser. Action-layer callers MUST pass it or they operate on
// the user's home org regardless of the OrganizationSwitcher.
export const getUserByClerkId = internalQuery({
  args: { clerkUserId: v.string(), activeClerkOrgId: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const user = await ctx.db
      .query("users")
      .withIndex("by_clerkUserId", (q) => q.eq("clerkUserId", args.clerkUserId))
      .first();
    if (!user) return null;
    return scopeUserToActiveOrg(ctx, user, args.activeClerkOrgId ?? null);
  },
});

export const getIntegration = internalQuery({
  args: { orgId: v.id("organizations") },
  handler: async (ctx, args) => {
    return ctx.db
      .query("integrations")
      .withIndex("by_orgId_provider", (q) =>
        q.eq("orgId", args.orgId).eq("provider", PROVIDER),
      )
      .first();
  },
});

export const createOAuthState = internalMutation({
  args: {
    state: v.string(),
    orgId: v.id("organizations"),
    userId: v.id("users"),
    codeVerifier: v.string(),
    cliAuthRequestId: v.optional(v.id("cliAuthRequests")),
    cliAuthDeviceCodeHash: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const now = Date.now();
    await ctx.db.insert("oauthStates", {
      state: args.state,
      orgId: args.orgId,
      userId: args.userId,
      provider: PROVIDER,
      codeVerifier: args.codeVerifier,
      cliAuthRequestId: args.cliAuthRequestId,
      cliAuthDeviceCodeHash: args.cliAuthDeviceCodeHash,
      createdAt: now,
      expiresAt: now + OAUTH_STATE_TTL_MS,
    });
  },
});

export const consumeOAuthState = internalMutation({
  args: { state: v.string(), userId: v.id("users"), orgId: v.id("organizations") },
  handler: async (ctx, args) => {
    const record = await ctx.db
      .query("oauthStates")
      .withIndex("by_state", (q) => q.eq("state", args.state))
      .first();

    if (!record || record.userId !== args.userId || record.orgId !== args.orgId) return null;
    if (record.provider !== PROVIDER) return null;
    if (record.expiresAt && Date.now() > record.expiresAt) return null;
    if (!record.userId || !record.codeVerifier) return null;

    await ctx.db.delete(record._id);
    return {
      orgId: record.orgId,
      userId: record.userId,
      codeVerifier: record.codeVerifier,
      cliAuthRequestId: record.cliAuthRequestId,
      cliAuthDeviceCodeHash: record.cliAuthDeviceCodeHash,
    };
  },
});

export const storeTokens = internalMutation({
  args: {
    orgId: v.id("organizations"),
    userId: v.id("users"),
    accessToken: v.string(),
    refreshToken: v.string(),
    instanceUrl: v.string(),
    tokenExpiresAt: v.number(),
    scopes: v.optional(v.array(v.string())),
    displayName: v.optional(v.string()),
    externalOrgId: v.optional(v.string()),
    externalOrgDomain: v.optional(v.string()),
    // JSON of a key connection's SalesforceClientCredentials; omitted for OAuth, which drops any stored key.
    clientCredentials: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const now = Date.now();
    const existing = await ctx.db
      .query("integrations")
      .withIndex("by_orgId_provider", (q) =>
        q.eq("orgId", args.orgId).eq("provider", PROVIDER),
      )
      .first();

    const patch = {
      accessToken: await encryptForStorage(args.accessToken),
      refreshToken: await encryptForStorage(args.refreshToken),
      instanceUrl: args.instanceUrl,
      tokenExpiresAt: args.tokenExpiresAt,
      scopes: args.scopes,
      clientCredentials: args.clientCredentials ? await encryptForStorage(args.clientCredentials) : undefined,
      ...(args.displayName ? { displayName: args.displayName } : {}),
      externalOrgId: args.externalOrgId,
      ...(args.externalOrgDomain
        ? { externalOrgDomain: args.externalOrgDomain }
        : {}),
      isActive: true,
      connectedBy: args.userId,
      connectedAt: args.externalOrgId && args.externalOrgId === existing?.externalOrgId ? existing.connectedAt ?? now : now,
      ...connectHistory(args.userId, args.externalOrgId && args.externalOrgId === existing?.externalOrgId ? existing : null),
      updatedAt: now,
    };

    if (existing) {
      // Default to a daily scheduled sync when the org has never chosen one —
      // without a schedule, health/issues data goes stale after the initial sync.
      const syncConfig = (existing.syncConfig as { schedule?: string } | undefined)?.schedule
        ? existing.syncConfig
        : { ...(existing.syncConfig ?? {}), schedule: "daily" };
      await ctx.db.patch(existing._id, {
        ...patch, syncConfig,
        ...(!args.externalOrgId || args.externalOrgId !== existing.externalOrgId ? { syncCursors: undefined } : {}),
      });
      await restored(ctx, existing._id);
      await ctx.scheduler.runAfter(0, internal.salesforceActions.syncAllInternal, {
        orgId: args.orgId,
        trigger: "oauth",
      });
      return existing._id;
    }

    const integrationId = await ctx.db.insert("integrations", {
      orgId: args.orgId,
      provider: PROVIDER,
      ...patch,
      syncConfig: { schedule: "daily" },
      createdAt: now,
    });

    await ctx.scheduler.runAfter(0, internal.salesforceActions.syncAllInternal, {
      orgId: args.orgId,
      trigger: "oauth",
    });

    return integrationId;
  },
});

export const updateTokens = internalMutation({
  args: {
    integrationId: v.id("integrations"),
    accessToken: v.string(),
    refreshToken: v.optional(v.string()),
    tokenExpiresAt: v.number(),
  },
  handler: async (ctx, args) => {
    const updates: Record<string, unknown> = {
      accessToken: await encryptForStorage(args.accessToken),
      tokenExpiresAt: args.tokenExpiresAt,
      updatedAt: Date.now(),
    };
    if (args.refreshToken) {
      updates.refreshToken = await encryptForStorage(args.refreshToken);
    }
    await ctx.db.patch(args.integrationId, updates);
    await restored(ctx, args.integrationId);
  },
});

export const updateSyncStatus = internalMutation({
  args: {
    orgId: v.id("organizations"),
    status: v.union(
      v.literal("success"),
      v.literal("partial"),
      v.literal("error"),
      v.literal("in_progress"),
    ),
    error: v.optional(v.string()),
    dealCount: v.optional(v.number()),
    displayName: v.optional(v.string()),
    externalOrgId: v.optional(v.string()),
    externalOrgDomain: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const integration = await ctx.db
      .query("integrations")
      .withIndex("by_orgId_provider", (q) =>
        q.eq("orgId", args.orgId).eq("provider", PROVIDER),
      )
      .first();
    if (!integration) return;

    const updates: Record<string, unknown> = {
      lastSyncAt: Date.now(),
      lastSyncStatus: args.status,
      lastSyncDealCount: args.dealCount,
      lastSyncError: args.error,
      updatedAt: Date.now(),
    };
    if (!integration.displayName && args.displayName) {
      updates.displayName = args.displayName;
    }
    if (!integration.externalOrgId && args.externalOrgId) {
      updates.externalOrgId = args.externalOrgId;
    }
    if (!integration.externalOrgDomain && args.externalOrgDomain) {
      updates.externalOrgDomain = args.externalOrgDomain;
    }

    await ctx.db.patch(integration._id, updates);
    if (args.status === "success" || args.status === "partial") await restored(ctx, integration._id);
  },
});

// The signed-in member who may connect Salesforce (getCurrentUser, which a local stack's dev user also passes).
export const connector = internalQuery({
  args: {},
  handler: async (ctx) => {
    const user = await requireCap(ctx, "integrations.manage");
    return { orgId: user.orgId, userId: user._id };
  },
});

export const getDisconnectTarget = internalQuery({
  args: {},
  handler: async (ctx) => {
    const user = await requireCap(ctx, "integrations.manage");

    const integration = await ctx.db
      .query("integrations")
      .withIndex("by_orgId_provider", (q) =>
        q.eq("orgId", user.orgId).eq("provider", PROVIDER),
      )
      .first();

    if (!integration) throw new ConvexError("No Salesforce integration found");
    return {
      instanceUrl: integration.instanceUrl,
      refreshToken: integration.refreshToken,
    };
  },
});

export const disconnectWithRevocation = action({
  args: {},
  handler: async (ctx): Promise<null> => {
    const integration: { instanceUrl?: string; refreshToken?: string } =
      await ctx.runQuery(internal.salesforce.getDisconnectTarget, {});

    if (integration.refreshToken && integration.instanceUrl) {
      try {
        const refreshToken = await decryptFromStorage(integration.refreshToken);
        // A key connection has no refresh token to revoke; the admin revokes the app in Salesforce.
        if (!refreshToken) throw new Error("No refresh token to revoke");
        const response = await fetch(
          `${integration.instanceUrl.replace(/\/$/, "")}/services/oauth2/revoke`,
          {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({ token: refreshToken }),
          },
        );
        if (!response.ok) {
          throw new Error(`Salesforce revocation failed with ${response.status}`);
        }
      } catch {
        // Best-effort provider revocation; local disconnect must still complete.
      }
    }

    await ctx.runMutation(api.salesforce.disconnect, {});
    return null;
  },
});

export const disconnect = mutation({
  args: {},
  handler: async (ctx) => {
    const user = await requireCap(ctx, "integrations.manage");

    const integration = await ctx.db
      .query("integrations")
      .withIndex("by_orgId_provider", (q) =>
        q.eq("orgId", user.orgId).eq("provider", PROVIDER),
      )
      .first();

    if (!integration) throw new ConvexError("No Salesforce integration found");
    await ctx.db.delete(integration._id);
    await forget(ctx, integration._id);
  },
});

export const upsertOwners = internalMutation({
  args: {
    orgId: v.id("organizations"),
    owners: v.array(
      v.object({
        crmOwnerId: v.string(),
        name: v.string(),
        email: v.string(),
        title: v.optional(v.string()),
        isActive: v.boolean(),
      }),
    ),
  },
  handler: async (ctx, args) => {
    const now = Date.now();
    const results = { created: 0, updated: 0 };
    const ownerMap: Record<string, string> = {};

    for (const owner of args.owners) {
      const email = owner.email.toLowerCase();
      const existing = await ctx.db
        .query("users")
        .withIndex("by_orgId_email", (q) =>
          q.eq("orgId", args.orgId).eq("email", email),
        )
        .first();

      if (existing) {
        await ctx.db.patch(existing._id, {
          name: owner.name,
          title: owner.title ?? existing.title,
          // Persist the CRM owner id even when the owner merged onto an
          // existing Clerk user by email — owner suggestions key on this.
          crmOwnerId: owner.crmOwnerId,
          ...(awaitsLogin(existing.clerkUserId) && !existing.clerkUserId.startsWith("member:") && existing.deactivatedBy !== "canon" ? { isActive: owner.isActive } : {}),
        });
        ownerMap[owner.crmOwnerId] = existing._id;
        results.updated++;
        continue;
      }

      const userId = await ctx.db.insert("users", {
        clerkUserId: `${PROVIDER}:${args.orgId}:${owner.crmOwnerId}`,
        orgId: args.orgId,
        email,
        name: owner.name,
        title: owner.title,
        crmOwnerId: owner.crmOwnerId,
        role: "rep",
        isActive: owner.isActive,
        createdAt: now,
      });
      ownerMap[owner.crmOwnerId] = userId;
      results.created++;
    }

    return { ...results, ownerMap };
  },
});

// A sync's rows, as the action maps them from Salesforce (salesforceActions.ts writeSyncPage). Mirrors the HubSpot
// sync's rows (hubspot.ts): people and deals name their account by Salesforce id, resolved here.
const syncAccountRow = v.object({
  crmId: v.string(),
  name: v.string(),
  domain: v.optional(v.string()),
  industry: v.optional(v.string()),
  employeeCount: v.optional(v.number()),
  annualRevenue: v.optional(v.number()),
  // Null: Salesforce has none. Absent: the connected user can't read it, so the row and the record keep theirs.
  country: v.optional(v.union(v.string(), v.null())),
  crmOwnerId: v.optional(v.string()),
  ownerId: v.optional(v.id("users")),
  rawData: v.optional(v.any()),
});

const syncContactRow = v.object({
  crmId: v.string(),
  firstName: v.optional(v.string()),
  lastName: v.optional(v.string()),
  email: v.optional(v.string()),
  phone: v.optional(v.string()),
  title: v.optional(v.string()),
  accountId: v.optional(v.id("crmAccounts")),
  // The account's Salesforce id, resolved here when accountId is not given (a sync page holds no account ids).
  accountCrmId: v.optional(v.string()),
  crmOwnerId: v.optional(v.string()),
  ownerId: v.optional(v.id("users")),
  rawData: v.optional(v.any()),
});

const syncDealRow = v.object({
  crmId: v.string(),
  name: v.string(),
  amount: v.optional(v.number()),
  currency: v.optional(v.string()),
  closeDate: v.string(),
  dealType: v.union(
    v.literal("new_business"),
    v.literal("expansion"),
    v.literal("renewal"),
    v.literal("one_time"),
  ),
  revenueType: v.union(v.literal("one_time"), v.literal("recurring")),
  primaryRepId: v.optional(v.id("users")),
  crmOwnerId: v.optional(v.string()),
  accountId: v.optional(v.id("crmAccounts")),
  accountCrmId: v.optional(v.string()),
  stage: v.optional(v.string()),
  forecastCategory: v.optional(
    v.union(
      v.literal("omit"),
      v.literal("pipeline"),
      v.literal("best_case"),
      v.literal("commit"),
      v.literal("closed_won"),
      v.literal("closed_lost"),
    ),
  ),
  probability: v.optional(v.number()),
  isClosed: v.boolean(),
  isWon: v.boolean(),
  closedAt: v.optional(v.number()),
  rawData: v.optional(v.any()),
});

/** The mirror account of each Salesforce account id a batch names, read once per id (rows may ask at once). */
function accountResolver(ctx: { db: DatabaseReader }, orgId: Id<"organizations">) {
  const seen = new Map<string, Promise<Id<"crmAccounts"> | undefined>>();
  return (crmId: string | undefined) => {
    if (!crmId) return Promise.resolve(undefined);
    if (!seen.has(crmId)) {
      seen.set(crmId, ctx.db.query("crmAccounts").withIndex("by_orgId_crmId", (q) => q.eq("orgId", orgId).eq("crmId", crmId)).first().then((row) => row?._id));
    }
    return seen.get(crmId)!;
  };
}

/** What a sync writes to an account's mirror row. An owner a person or territory rule assigned stays. */
function accountSyncValue(existing: Doc<"crmAccounts"> | null, account: Infer<typeof syncAccountRow>, now: number) {
  const hasManualOwnerOverride =
    typeof existing?.rawData === "object" &&
    existing.rawData !== null &&
    ["manual", "territory_rule"].includes(existing.rawData.accountAssignmentSource);
  const manualAssignmentMetadata = hasManualOwnerOverride
    ? {
        accountAssignmentSource: existing.rawData.accountAssignmentSource,
        accountAssignmentUpdatedAt: existing.rawData.accountAssignmentUpdatedAt,
        accountAssignmentUpdatedBy: existing.rawData.accountAssignmentUpdatedBy,
        planningTerritoryId: existing.rawData.planningTerritoryId,
        planningTerritoryName: existing.rawData.planningTerritoryName,
        planningTerritoryAppliedAt: existing.rawData.planningTerritoryAppliedAt,
      }
    : {};
  const syncedRawData = typeof account.rawData === "object" && account.rawData !== null ? account.rawData : {};
  return {
    provider: PROVIDER,
    name: account.name,
    domain: account.domain,
    industry: account.industry,
    employeeCount: account.employeeCount,
    annualRevenue: account.annualRevenue,
    ...(account.country !== undefined ? { country: account.country ?? undefined } : {}),
    ownerId: hasManualOwnerOverride ? existing.ownerId : account.ownerId,
    crmOwnerId: account.crmOwnerId,
    rawData: { ...syncedRawData, ...manualAssignmentMetadata },
    lastSyncAt: now,
  };
}

/** What a sync writes to a person's mirror row. */
function contactSyncValue(contact: Infer<typeof syncContactRow>, accountId: Id<"crmAccounts"> | undefined, now: number) {
  return {
    provider: PROVIDER,
    firstName: contact.firstName,
    lastName: contact.lastName,
    email: contact.email?.toLowerCase(),
    phone: contact.phone,
    title: contact.title,
    accountId,
    ownerId: contact.ownerId,
    crmOwnerId: contact.crmOwnerId,
    rawData: contact.rawData,
    lastSyncAt: now,
  };
}

/**
 * What Salesforce says a deal's ledger fields are (canon.ts SYNCED_DEAL_ATTRIBUTES). They reach the row through the
 * ledger, which leaves a value a person set as it is (lib/canon/personHold.ts); a new row starts from them.
 */
function dealSyncValues(deal: Infer<typeof syncDealRow>) {
  return {
    name: deal.name,
    amount: deal.amount,
    ...(deal.currency !== undefined ? { currency: deal.currency } : {}),
    closeDate: deal.closeDate,
    dealType: deal.dealType,
    crmOwnerId: deal.crmOwnerId,
    stage: deal.stage,
    forecastCategory: deal.forecastCategory,
    probability: deal.probability,
    isClosed: deal.isClosed,
    isWon: deal.isWon,
  };
}

/**
 * The columns a sync writes to a deal's row itself: its Salesforce link, raw record and sync time. Every field a
 * person can hold is in dealSyncValues instead, and so is the owner (saveDealValues' `ownerId`).
 */
function dealSyncValue(deal: Infer<typeof syncDealRow>, accountId: Id<"crmAccounts"> | undefined, instanceUrl: string, now: number) {
  const createdAt = crmCreatedAt(deal.rawData, "salesforce");
  return {
    ...(createdAt !== undefined ? { createdAt } : {}),
    revenueType: deal.revenueType,
    accountId,
    crmProvider: PROVIDER,
    crmUrl: `${instanceUrl}/lightning/r/Opportunity/${deal.crmId}/view`,
    rawData: deal.rawData,
    closedAt: deal.closedAt,
    lastSyncAt: now,
    updatedAt: now,
  };
}

/** The fingerprint of what a sync last sent for a deal, its values and owner included: the same as when they were all the row's patch. */
const dealSyncHash = (deal: Infer<typeof syncDealRow>, value: ReturnType<typeof dealSyncValue>, follows = "") =>
  syncFingerprint({ ...value, ...dealSyncValues(deal), primaryRepId: deal.primaryRepId, ...(follows ? { crmFollows: follows } : {}) });

/** A sync's unchanged rows: their Salesforce ids, and the rows among them whose daily sync time is due. */
type UnchangedRows<T extends "crmAccounts" | "crmContacts" | "deals"> = { unchanged: string[]; stamp: Array<Id<T>> };


/** `stampAll`: a full sync stamps every row it sees, so a deal it did not see reads as gone (dealTotalsPage). */
function unchangedRows<T extends "crmAccounts" | "crmContacts" | "deals">(stampAll = false) {
  const out: UnchangedRows<T> = { unchanged: [], stamp: [] };
  return {
    out,
    add(crmId: string, row: { _id: Id<T>; lastSyncAt?: number }, now: number) {
      out.unchanged.push(crmId);
      if (stampAll || now - (row.lastSyncAt ?? 0) > SYNC_STAMP_MS) out.stamp.push(row._id);
    },
  };
}

/*
 * Which of a sync's rows would change nothing (lib/syncUnchanged.ts), asked before the upsert, as the HubSpot sync
 * does (hubspot.ts unchangedAccounts): queries, so the action sorts many batches at once while only the rows that
 * change wait for its write slot. The upserts still check every row they are given.
 */
export const unchangedAccounts = internalQuery({
  args: { orgId: v.id("organizations"), accounts: v.array(syncAccountRow) },
  handler: async (ctx, args) => {
    const now = Date.now();
    const rows = unchangedRows<"crmAccounts">();
    const follows = crmFollowsKey(ctx, args.orgId, "salesforce", "account");
    await Promise.all(args.accounts.map(async (account) => {
      const existing = await ctx.db.query("crmAccounts").withIndex("by_orgId_crmId", (q) => q.eq("orgId", args.orgId).eq("crmId", account.crmId)).first();
      if (existing && existing.lastSyncAt !== NOT_WRITTEN && unchangedRow(existing, { ...accountSyncValue(existing, account, now), followsKey: (await follows) || undefined })) rows.add(account.crmId, existing, now);
    }));
    return rows.out;
  },
});

export const unchangedContacts = internalQuery({
  args: { orgId: v.id("organizations"), contacts: v.array(syncContactRow) },
  handler: async (ctx, args) => {
    const now = Date.now();
    const rows = unchangedRows<"crmContacts">();
    const accountOf = accountResolver(ctx, args.orgId);
    const follows = crmFollowsKey(ctx, args.orgId, "salesforce", "contact");
    await Promise.all(args.contacts.map(async (contact) => {
      const [existing, accountId] = await Promise.all([
        ctx.db.query("crmContacts").withIndex("by_orgId_crmId", (q) => q.eq("orgId", args.orgId).eq("crmId", contact.crmId)).first(),
        contact.accountId ? Promise.resolve(contact.accountId) : accountOf(contact.accountCrmId),
      ]);
      if (existing && existing.lastSyncAt !== NOT_WRITTEN && unchangedRow(existing, { ...contactSyncValue(contact, accountId, now), followsKey: (await follows) || undefined })) rows.add(contact.crmId, existing, now);
    }));
    return rows.out;
  },
});

export const unchangedDeals = internalQuery({
  args: { orgId: v.id("organizations"), instanceUrl: v.string(), deals: v.array(syncDealRow), stampAll: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const now = Date.now();
    const rows = unchangedRows<"deals">(args.stampAll);
    const accountOf = accountResolver(ctx, args.orgId);
    const follows = crmFollowsKey(ctx, args.orgId, "salesforce");
    const repOrg = new Map<string, Promise<string | undefined>>();
    await Promise.all(args.deals.map(async (deal) => {
      // A rep from another org is the upsert's to skip and count.
      if (deal.primaryRepId) {
        const rep = deal.primaryRepId;
        if (!repOrg.has(rep)) repOrg.set(rep, ctx.db.get(rep).then((u) => u?.orgId));
        if ((await repOrg.get(rep)) !== args.orgId) return;
      }
      const [existing, accountId] = await Promise.all([
        ctx.db.query("deals").withIndex("by_orgId_crmId", (q) => q.eq("orgId", args.orgId).eq("crmId", deal.crmId)).first(),
        deal.accountId ? Promise.resolve(deal.accountId) : accountOf(deal.accountCrmId),
      ]);
      if (existing && existing.crmGoneAt === undefined && existing.syncHash === dealSyncHash(deal, dealSyncValue(deal, accountId, args.instanceUrl, now), await follows)) rows.add(deal.crmId, existing, now);
    }));
    return rows.out;
  },
});

/** Stamp the sync time on unchanged rows (they write nothing else, so this never waits for the sync's write slot). */
export const stampSynced = internalMutation({
  args: { ids: v.array(v.union(v.id("crmAccounts"), v.id("crmContacts"), v.id("deals"))) },
  handler: async (ctx, { ids }) => {
    const now = Date.now();
    for (const id of ids) if (await ctx.db.get(id)) await ctx.db.patch(id, { lastSyncAt: now });
  },
});

export const upsertAccounts = internalMutation({
  args: {
    hold: v.optional(v.boolean()),
    orgId: v.id("organizations"),
    accounts: v.array(syncAccountRow),
  },
  handler: async (ctx, args) => {
    if (args.hold) holdWakes(ctx);
    const now = Date.now();
    let synced = 0;
    let created = 0;
    // The fields this workspace set to always follow Salesforce: part of what an unchanged account compares (crmAccounts followsKey).
    const followsKey = (await crmFollowsKey(ctx, args.orgId, "salesforce", "account")) || undefined;

    const syncAccount = async (account: (typeof args.accounts)[number]) => {
      const existing = await ctx.db
        .query("crmAccounts")
        .withIndex("by_orgId_crmId", (q) => q.eq("orgId", args.orgId).eq("crmId", account.crmId))
        .first();
      const value = { ...accountSyncValue(existing, account, now), followsKey };

      // An unchanged account writes nothing to the ledger; its sync time is stamped at most daily (lib/syncUnchanged.ts).
      const written = existing && existing.lastSyncAt !== NOT_WRITTEN;
      if (written && unchangedRow(existing, value)) {
        if (now - existing.lastSyncAt > SYNC_STAMP_MS) await ctx.db.patch(existing._id, { lastSyncAt: now });
        synced++;
        return;
      }
      let accountId = existing?._id;
      if (accountId) {
        if (!written) created++;
        await ctx.db.patch(accountId, value);
      } else {
        created++;
        accountId = await ctx.db.insert("crmAccounts", { orgId: args.orgId, crmId: account.crmId, ...value, createdAt: now });
      }
      const saved = await ctx.db.get(accountId);
      // The `facts` mirror follows from its queue, off this transaction (convex/canon.ts queuePartyMirror).
      if (saved) await saveCrmAccount(ctx, saved, {}, { deferMirror: true, countryRead: account.country !== undefined });
      synced++;
    };
    // Rows past the transaction's facts-read budget go back to the action, which resubmits them.
    const { unprocessed } = await syncPartyBatch(args.accounts, { hasBudget: () => partySyncHasBudget(ctx), visit: syncAccount });

    return { synced, created, unprocessed: unprocessed.map((a) => a.crmId) };
  },
});

/**
 * The ledger shard each of a sync's accounts will be written on (lib/objects/write.ts shardOf), as prepareContacts for
 * people: the action writes accounts of different shards at once. An account new to the mirror gets its row here with
 * no sync time (NOT_WRITTEN) until upsertAccounts writes it, so an account whose write never ran is written by the
 * next sync.
 */
export const prepareAccounts = internalMutation({
  args: {
    orgId: v.id("organizations"),
    accounts: v.array(syncAccountRow),
  },
  handler: async (ctx, args) => {
    const now = Date.now();
    const shards: Array<{ crmId: string; shard: number | null }> = [];
    for (const account of args.accounts) {
      const existing = await ctx.db
        .query("crmAccounts")
        .withIndex("by_orgId_crmId", (q) => q.eq("orgId", args.orgId).eq("crmId", account.crmId))
        .first();
      const value = accountSyncValue(existing, account, now);
      const row = existing
        ? { ...existing, ...value }
        : await ctx.db.get(await ctx.db.insert("crmAccounts", { orgId: args.orgId, crmId: account.crmId, ...value, lastSyncAt: NOT_WRITTEN, createdAt: now }));
      const entityId = row && (await crmAccountEntity(ctx, row));
      shards.push({ crmId: account.crmId, shard: entityId ? shardOf(entityId) : null });
    }
    return shards;
  },
});

/**
 * The ledger shard each of a sync's people will be written on (lib/objects/write.ts shardOf), as hubspot.ts
 * prepareContacts: the action writes people of different shards at once. A person new to the mirror gets their row
 * here with no sync time (NOT_WRITTEN) until upsertContacts writes them, so a person whose write never ran is written
 * by the next sync.
 */
export const prepareContacts = internalMutation({
  args: {
    orgId: v.id("organizations"),
    contacts: v.array(syncContactRow),
  },
  handler: async (ctx, args) => {
    const now = Date.now();
    const accountOf = accountResolver(ctx, args.orgId);
    const shards: Array<{ crmId: string; shard: number | null }> = [];
    for (const contact of args.contacts) {
      const value = contactSyncValue(contact, contact.accountId ?? (await accountOf(contact.accountCrmId)), now);
      const existing = await ctx.db
        .query("crmContacts")
        .withIndex("by_orgId_crmId", (q) => q.eq("orgId", args.orgId).eq("crmId", contact.crmId))
        .first();
      const row = existing
        ? { ...existing, ...value }
        : await ctx.db.get(await ctx.db.insert("crmContacts", { orgId: args.orgId, crmId: contact.crmId, ...value, lastSyncAt: NOT_WRITTEN, createdAt: now }));
      const entityId = row && (await crmContactEntity(ctx, row));
      shards.push({ crmId: contact.crmId, shard: entityId ? shardOf(entityId) : null });
    }
    return shards;
  },
});

export const upsertContacts = internalMutation({
  args: {
    hold: v.optional(v.boolean()),
    orgId: v.id("organizations"),
    contacts: v.array(syncContactRow),
  },
  handler: async (ctx, args) => {
    if (args.hold) holdWakes(ctx);
    const now = Date.now();
    let synced = 0;
    let created = 0;
    const accountOf = accountResolver(ctx, args.orgId);
    const followsKey = (await crmFollowsKey(ctx, args.orgId, "salesforce", "contact")) || undefined;

    const syncContact = async (contact: (typeof args.contacts)[number]) => {
      const existing = await ctx.db
        .query("crmContacts")
        .withIndex("by_orgId_crmId", (q) => q.eq("orgId", args.orgId).eq("crmId", contact.crmId))
        .first();
      const value = { ...contactSyncValue(contact, contact.accountId ?? (await accountOf(contact.accountCrmId)), now), followsKey };

      const written = existing && existing.lastSyncAt !== NOT_WRITTEN;
      if (written && unchangedRow(existing, value)) {
        if (now - existing.lastSyncAt > SYNC_STAMP_MS) await ctx.db.patch(existing._id, { lastSyncAt: now });
        synced++;
        return;
      }
      let contactId = existing?._id;
      if (contactId) {
        if (!written) created++;
        await ctx.db.patch(contactId, value);
      } else {
        created++;
        contactId = await ctx.db.insert("crmContacts", { orgId: args.orgId, crmId: contact.crmId, ...value, createdAt: now });
      }
      const saved = await ctx.db.get(contactId);
      if (saved) await saveCrmContact(ctx, saved, {}, { deferMirror: true });
      synced++;
    };
    const { unprocessed } = await syncPartyBatch(args.contacts, { hasBudget: () => partySyncHasBudget(ctx), visit: syncContact });

    return { synced, created, unprocessed: unprocessed.map((c) => c.crmId) };
  },
});

/**
 * The ledger shard each of a sync's deals will be written on, as prepareAccounts. A deal new to the mirror gets its row
 * here archived, with no sync time (NOT_WRITTEN) and no syncHash: the pipeline, reports and audits read only live deals
 * (deals.archivedAt), so a deal whose write never ran shows nowhere, and upsertDeals writes it in full and makes it
 * live. A deal whose rep is from another org gets no row; upsertDeals skips it.
 */
export const prepareDeals = internalMutation({
  args: { orgId: v.id("organizations"), instanceUrl: v.string(), deals: v.array(syncDealRow) },
  handler: async (ctx, args) => {
    const now = Date.now();
    const accountOf = accountResolver(ctx, args.orgId);
    const repOrg = new Map<string, string | undefined>();
    const shards: Array<{ crmId: string; shard: number | null }> = [];
    for (const deal of args.deals) {
      if (deal.primaryRepId) {
        if (!repOrg.has(deal.primaryRepId)) repOrg.set(deal.primaryRepId, (await ctx.db.get(deal.primaryRepId))?.orgId);
        if (repOrg.get(deal.primaryRepId) !== args.orgId) {
          shards.push({ crmId: deal.crmId, shard: null });
          continue;
        }
      }
      const existing = await ctx.db
        .query("deals")
        .withIndex("by_orgId_crmId", (q) => q.eq("orgId", args.orgId).eq("crmId", deal.crmId))
        .first();
      const row = existing ?? (await ctx.db.get(await ctx.db.insert("deals", {
        orgId: args.orgId, crmId: deal.crmId, createdAt: now, ...dealSyncValue(deal, deal.accountId ?? (await accountOf(deal.accountCrmId)), args.instanceUrl, now), ...dealSyncValues(deal), currency: deal.currency ?? await workspaceCurrency(ctx, args.orgId),
        lastSyncAt: NOT_WRITTEN, archivedAt: now,
      })));
      const entityId = row && (await dealEntity(ctx, row, { kind: "salesforce", crmId: deal.crmId }));
      shards.push({ crmId: deal.crmId, shard: entityId ? shardOf(entityId) : null });
    }
    return shards;
  },
});

type DealSync = {
  now: number; instanceUrl: string; stampAll?: boolean; connectedAt: number; follows: string; accountOf: ReturnType<typeof accountResolver>; repOrg: Map<string, string | undefined>;
  results: { created: number; updated: number; skipped: number; skippedNames: string[] };
};
/** What the deals one transaction saves have in common. */
export const dealSync = async (ctx: MutationCtx, orgId: Id<"organizations">, instanceUrl: string, stampAll?: boolean): Promise<DealSync> => ({
  now: Date.now(), instanceUrl, stampAll,
  connectedAt: (await crmConnection(ctx, orgId, PROVIDER))?.connectedAt ?? 0,
  results: { created: 0, updated: 0, skipped: 0, skippedNames: [] },
  // The fields this workspace set to always follow Salesforce: part of each deal's fingerprint (lib/hubspotSyncValue.ts dealSyncHash).
  follows: await crmFollowsKey(ctx, orgId, "salesforce"),
  accountOf: accountResolver(ctx, orgId),
  repOrg: new Map(),
});

/** Save one deal as Salesforce has it. `sent`: it is read back after a write of Canon's. */
export async function upsertDeal(ctx: MutationCtx, orgId: Id<"organizations">, deal: Infer<typeof syncDealRow>, { now, instanceUrl, stampAll, connectedAt, follows, accountOf, repOrg, results }: DealSync, sent?: true): Promise<void> {
  // Ownerless deals sync into the mirror (the audit flags them and the deal.assign_owners plan proposes owners);
  // only a rep from ANOTHER org is rejected.
  if (deal.primaryRepId) {
    if (!repOrg.has(deal.primaryRepId)) repOrg.set(deal.primaryRepId, (await ctx.db.get(deal.primaryRepId))?.orgId);
    if (repOrg.get(deal.primaryRepId) !== orgId) {
      results.skipped++;
      if (results.skippedNames.length < NAMED_MAX) results.skippedNames.push(deal.name);
      return;
    }
  }

  const existing = await ctx.db
    .query("deals")
    .withIndex("by_orgId_crmId", (q) => q.eq("orgId", orgId).eq("crmId", deal.crmId))
    .first();
  const value = dealSyncValue(deal, deal.accountId ?? (await accountOf(deal.accountCrmId)), instanceUrl, now);

  // Undo only the archive we wrote. A later manual archive has a different timestamp.
  if (existing?.crmProvider === PROVIDER && existing.crmGoneAt !== undefined) {
    if (existing.archivedAt === existing.crmGoneAt) {
      const restored = await saveDealLifecycle(ctx, existing, "restore", { provider: PROVIDER, crmId: deal.crmId });
      if (restored.status !== "applied" && restored.status !== "unchanged") throw new ConvexError("Could not restore Salesforce deal");
    }
    await ctx.db.patch(existing._id, { crmGoneAt: undefined, lastSyncAt: now });
  }

  // Read before the record the row has was, as in hubspot.ts upsertDeal: it must not put the old record beside new values.
  // A sandbox connected since has the same ids with other dates, so only a record of this connection counts.
  if (existing && existing.lastSyncAt !== NOT_WRITTEN && (existing.lastSyncAt ?? 0) >= connectedAt && (providerModifiedAt(deal.rawData) ?? Infinity) < (providerModifiedAt(existing.rawData) ?? -Infinity)) {
    if (stampAll) await ctx.db.patch(existing._id, { lastSyncAt: now });
    results.updated++;
    return;
  }

  // A deal the sync wrote with these values before writes nothing to its ledger stream; its sync time is stamped
  // at most daily.
  const syncHash = dealSyncHash(deal, value, follows);
  if (existing && existing.syncHash === syncHash) {
    if (stampAll || now - (existing.lastSyncAt ?? 0) > SYNC_STAMP_MS) await ctx.db.patch(existing._id, { lastSyncAt: now });
    results.updated++;
    return;
  }
  // A new deal's row starts from what Salesforce says; an existing one's values reach it through the ledger, which
  // leaves those a person set as they are (lib/canon/personHold.ts), and the sync's own columns ride along. A deal
  // prepareDeals made goes live with its first write.
  const prepared = existing?.lastSyncAt === NOT_WRITTEN;
  const row = existing ?? (await ctx.db.get(await ctx.db.insert("deals", { orgId, crmId: deal.crmId, createdAt: now, ...value, ...dealSyncValues(deal), currency: deal.currency ?? await workspaceCurrency(ctx, orgId), syncHash })));
  if (!existing || prepared) results.created++;
  else results.updated++;
  // The `facts` mirror follows from its queue, off this transaction (convex/canon.ts queuePartyMirror).
  const moved = existing?.accountId !== undefined && existing.accountId !== value.accountId;
  if (row) {
    await saveDealValues(ctx, row, { kind: "salesforce", crmId: deal.crmId, rawData: deal.rawData }, { ...crmDealValues(dealSyncValues(deal)), ...(!existing || prepared ? { currency: deal.currency ?? await workspaceCurrency(ctx, orgId) } : {}), // Read back alone, the record has its owner's id without the member it is, which a sync matches by email.
      ...(sent && !deal.primaryRepId && deal.crmOwnerId ? {} : { ownerId: deal.primaryRepId ?? null }) }, {
      now, deferMirror: true, ...(sent ? { sent } : {}), ...(existing ? { columns: { ...value, syncHash, ...(prepared ? { archivedAt: undefined } : {}) } } : {}),
    });
    if (moved) await clearCrmCompany(ctx, row, { kind: "salesforce", crmId: deal.crmId });
  }
}

export const upsertDeals = internalMutation({
  args: {
    hold: v.optional(v.boolean()),
    orgId: v.id("organizations"),
    instanceUrl: v.string(),
    deals: v.array(syncDealRow),
    // A full sync: stamp every unchanged deal's sync time (dealTotalsPage counts only deals it saw).
    stampAll: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    if (args.hold) holdWakes(ctx);
    const sync = await dealSync(ctx, args.orgId, args.instanceUrl, args.stampAll);
    for (const deal of args.deals) await upsertDeal(ctx, args.orgId, deal, sync);
    return sync.results;
  },
});

/** What a sync plans from: where the last one left off, and the org's counts an incremental sync adds to. */
export const syncBaseline = internalQuery({
  args: { orgId: v.id("organizations") },
  handler: async (ctx, args) => {
    const integration = await ctx.db
      .query("integrations")
      .withIndex("by_orgId_provider", (q) => q.eq("orgId", args.orgId).eq("provider", PROVIDER))
      .first();
    const org = await ctx.db.get(args.orgId);
    return { cursors: integration?.syncCursors ?? null, counts: org?.crmCounts ?? null };
  },
});

/** A sync started: until one succeeds, the next sync reads every record (lib/hubspotSyncPlan.ts). */
export const markSyncOpen = internalMutation({
  args: { orgId: v.id("organizations"), at: v.number() },
  handler: async (ctx, args) => {
    const integration = await ctx.db
      .query("integrations")
      .withIndex("by_orgId_provider", (q) => q.eq("orgId", args.orgId).eq("provider", PROVIDER))
      .first();
    if (integration) await ctx.db.patch(integration._id, { syncCursors: { ...integration.syncCursors, openSince: args.at } });
  },
});

export const salesforceConnection = v.object({
  connectedAt: v.number(), instanceUrl: v.string(), externalOrgId: v.optional(v.string()),
});

export function sameSalesforceConnection(current: Partial<Infer<typeof salesforceConnection>>, expected: Infer<typeof salesforceConnection>) {
  return current.connectedAt === expected.connectedAt && current.instanceUrl === expected.instanceUrl && current.externalOrgId === expected.externalOrgId;
}

export const archiveArgs = {
  orgId: v.id("organizations"), crmIds: v.array(v.string()),
  sync: v.object({ ...salesforceConnection.fields, integrationId: v.id("integrations"), fullSyncAt: v.number(), modifiedSince: v.number() }),
};

/** A live deal the last full sync, which began reading at `fullSyncAt`, did not find. */
function unseenOpportunity(deal: Doc<"deals">, connectedAt: number, fullSyncAt: number): deal is Doc<"deals"> & { crmId: string; lastSyncAt: number } {
  return deal.crmProvider === PROVIDER && Boolean(deal.crmId) && deal.archivedAt === undefined && deal.crmGoneAt === undefined
    && deal.lastSyncAt !== undefined && deal.lastSyncAt !== NOT_WRITTEN && deal.lastSyncAt >= connectedAt && deal.lastSyncAt < fullSyncAt;
}

// A newer incremental read can leave both fullSyncAt and an unchanged deal's lastSyncAt intact.
// Its open mark invalidates the whole job before reads begin, then modifiedSince takes over. When that sync succeeds
// it starts its own cleanup of whatever this one left (setSyncCursors).
export function ownsCleanup(current: Doc<"integrations"> | null, orgId: Id<"organizations">, sync: Infer<typeof archiveArgs.sync>) {
  const cursors = current?.syncCursors;
  return current?.isActive && current._id === sync.integrationId && current.orgId === orgId && current.provider === PROVIDER
    && cursors?.fullSyncAt === sync.fullSyncAt && cursors.modifiedSince === sync.modifiedSince && cursors.openSince === undefined
    && sameSalesforceConnection(current, sync);
}

/** Archive deals Salesforce just confirmed deleted. Null when a newer sync or connection took over: the job stops. */
export const archiveGoneDeals = internalMutation({
  args: archiveArgs,
  handler: async (ctx, { orgId, crmIds, sync }) => {
    const current = await ctx.db.get(sync.integrationId);
    if (!ownsCleanup(current, orgId, sync)) return null;
    holdWakes(ctx);
    let archived = 0;
    for (const crmId of crmIds) {
      const deal = await ctx.db.query("deals").withIndex("by_orgId_crmId", q => q.eq("orgId", orgId).eq("crmId", crmId)).first();
      if (!deal || !unseenOpportunity(deal, sync.connectedAt, sync.fullSyncAt)) continue;
      const result = await saveDealLifecycle(ctx, deal, "delete", { provider: PROVIDER, crmId });
      if (result.status !== "applied" && result.status !== "unchanged") continue;
      await ctx.db.patch(deal._id, { crmGoneAt: (await ctx.db.get(deal._id))?.archivedAt });
      archived++;
    }
    return archived;
  },
});

/**
 * Record a completed sync: the next one reads records modified since `modifiedSince` (the sync's start). Only a run
 * that finished as a success records anything, and it clears only its own open mark (as hubspot.ts setSyncCursors).
 * Every successful sync, full or incremental, then checks the deals the last full sync did not find for deletion, so
 * one that interrupts a cleanup also picks up what was left of it.
 */
export const setSyncCursors = internalMutation({
  args: { orgId: v.id("organizations"), syncRunId: v.id("integrationSyncRuns"), modifiedSince: v.number(), fullSyncAt: v.optional(v.number()), mappingsKey: v.string(),
    cleanup: v.optional(v.object({ ...salesforceConnection.fields, crmIds: v.array(v.string()), cursor: v.union(v.string(), v.null()), limit: v.number() })) },
  handler: async (ctx, args) => {
    const run = await ctx.db.get(args.syncRunId);
    if (run?.status !== "success") return;
    const integration = await ctx.db
      .query("integrations")
      .withIndex("by_orgId_provider", (q) => q.eq("orgId", args.orgId).eq("provider", PROVIDER))
      .first();
    if (!integration || (integration.connectedAt !== undefined && run.startedAt < integration.connectedAt)) return;
    const { openSince, ...rest } = integration.syncCursors ?? {};
    // A run that ended before a newer sync finished must not move the marks back over it.
    if (rest.modifiedSince !== undefined && rest.modifiedSince > args.modifiedSince) return;
    const cursors = openSince === undefined || openSince === args.modifiedSince ? rest : { ...rest, openSince };
    await ctx.db.patch(integration._id, {
      syncCursors: {
        ...cursors,
        modifiedSince: args.modifiedSince,
        mappingsKey: args.mappingsKey,
        ...(args.fullSyncAt !== undefined ? { fullSyncAt: args.fullSyncAt } : {}),
      },
    });
    const { cleanup, modifiedSince, orgId } = args;
    const fullSyncAt = args.fullSyncAt ?? rest.fullSyncAt;
    if (cleanup && fullSyncAt !== undefined && integration.isActive && run.integrationId === integration._id &&
        run.orgId === orgId && run.provider === PROVIDER && sameSalesforceConnection(integration, cleanup)) {
      const { crmIds, cursor, limit, ...identity } = cleanup;
      await ctx.scheduler.runAfter(0, internal.salesforceActions.archiveGone, {
        orgId, crmIds, cursor, limit, sync: { ...identity, integrationId: integration._id, fullSyncAt, modifiedSince },
      });
    }
  },
});

/** The domain and name of each mirror account a page of people names, for the register's links (lib/crmLinks.ts). */
export const accountsByCrmIds = internalQuery({
  args: { orgId: v.id("organizations"), crmIds: v.array(v.string()) },
  handler: async (ctx, args) => {
    const rows = await Promise.all([...new Set(args.crmIds)].map((crmId) =>
      ctx.db.query("crmAccounts").withIndex("by_orgId_crmId", (q) => q.eq("orgId", args.orgId).eq("crmId", crmId)).first()));
    return rows.flatMap((row) => (row ? [{ crmId: row.crmId, domain: row.domain, name: row.name }] : []));
  },
});

/**
 * One page of the org's Salesforce deals, totalled for organizations.crmCounts (rows carry rawData, so pages stay
 * small). A full sync stamps every deal it reads, so a deal not synced since `seenSince` (the last full sync's start)
 * drops out of the Salesforce totals. Only a positive deletion check can archive it in Canon. `gone` counts those
 * already archived since that sync, which use up its limit.
 */
export const dealTotalsPage = internalQuery({
  args: { orgId: v.id("organizations"), cursor: v.union(v.string(), v.null()), currency: v.optional(v.string()), seenSince: v.optional(v.number()), connectedAt: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const page = await ctx.db.query("deals").withIndex("by_orgId", (q) => q.eq("orgId", args.orgId)).paginate({ cursor: args.cursor, numItems: 500 });
    const currency = args.currency ?? await workspaceCurrency(ctx, args.orgId);
    const totals = { deals: 0, openDeals: 0, openPipeline: 0, wonRevenue: 0, unownedDeals: 0 };
    const unseen: string[] = [];
    let gone = 0;
    for (const deal of page.page) {
      if (deal.crmProvider !== PROVIDER) continue;
      if (args.connectedAt !== undefined && args.seenSince !== undefined && unseenOpportunity(deal, args.connectedAt, args.seenSince)) {
        unseen.push(deal.crmId);
      }
      if (args.seenSince !== undefined && deal.crmGoneAt !== undefined && deal.crmGoneAt >= args.seenSince) gone++;
      if (args.seenSince !== undefined && (deal.lastSyncAt ?? 0) < args.seenSince) continue;
      totals.deals++;
      if (!deal.isClosed) {
        totals.openDeals++;
        totals.openPipeline += moneyIn(currency, [deal]);
      }
      if (deal.isWon) totals.wonRevenue += moneyIn(currency, [deal]);
      if (!deal.primaryRepId) totals.unownedDeals++;
    }
    return { totals, currency, unseen, gone, cursor: page.isDone ? null : page.continueCursor };
  },
});

/**
 * One page of the org's users by email, so each sync step maps Salesforce owners to users as upsertOwners did: by
 * email, which keeps every Salesforce user that shares one (users.crmOwnerId holds only the last).
 */
export const ownerMapPage = internalQuery({
  args: { orgId: v.id("organizations"), cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, args) => {
    const page = await ctx.db.query("users").withIndex("by_orgId", (q) => q.eq("orgId", args.orgId)).paginate({ cursor: args.cursor, numItems: 1000 });
    return {
      users: page.page.flatMap((u) => (u.email ? [{ email: u.email.toLowerCase(), userId: u._id }] : [])),
      cursor: page.isDone ? null : page.continueCursor,
    };
  },
});
