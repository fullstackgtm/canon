import type { PaginationResult } from "convex/server";
import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import { action, internalMutation, internalQuery, query } from "./_generated/server";
import { userBelongsToOrg } from "./lib";
import { can, refusal } from "./lib/capabilities";
// CP14: these pages read the CRM mirror and deal tables whole, so a role whose rules narrow its reads sees them empty.
import { unrestrictedUser } from "./permissions";
// Default-runtime functions may only import Node-free engine modules.
import { builtinAuditRules } from "../engine/src/rules.ts";
import { companyLinkOf } from "./lib/dealCompany";
import { ID } from "./lib/canon/identity";
import type { ActionCtx, QueryCtx } from "./_generated/server";
import type { CanonicalGtmSnapshot } from "../engine/src/types.ts";
import type { Preview, PlanResult } from "./workspaceAuditActions";
import { NOT_WRITTEN } from "./lib/syncUnchanged";
import { scopedMember } from "./lib/membership";
import { hygienePolicy, hygieneRules } from "./lib/hygienePolicy";
import { workspaceAudit, workspacePlan } from "./lib/workspaceAudit";
import { patchPlanToMarkdown } from "../engine/src/format.ts";
import { modelSettings } from "./lib/recipes";
import type { Doc, Id } from "./_generated/dataModel";

function mapUsers(users: Doc<"users">[]) {
  return users.map((user: Doc<"users">) => ({
    id: user._id,
    name: user.name,
    email: user.email,
    title: user.title,
    active: user.isActive,
  }));
}

function mapAccounts(accounts: Doc<"crmAccounts">[]) {
  return accounts.filter((account) => account.lastSyncAt !== NOT_WRITTEN).map((account: Doc<"crmAccounts">) => ({
      id: account._id,
      provider: account.provider,
      crmId: account.crmId,
      identities: [{ provider: account.provider, externalId: account.crmId }],
      name: account.name,
      domain: account.domain,
      industry: account.industry,
      ownerId: account.ownerId,
      employeeCount: account.employeeCount,
      annualRevenue:
        account.annualRevenue === undefined ? undefined : account.annualRevenue / 100,
    lastSyncAt: new Date(account.lastSyncAt).toISOString(),
  }));
}

function mapContacts(contacts: Doc<"crmContacts">[]) {
  return contacts.filter((contact) => contact.lastSyncAt !== NOT_WRITTEN).map((contact: Doc<"crmContacts">) => ({
      id: contact._id,
      provider: contact.provider,
      crmId: contact.crmId,
      identities: [{ provider: contact.provider, externalId: contact.crmId }],
      accountId: contact.accountId,
      firstName: contact.firstName,
      lastName: contact.lastName,
      email: contact.email,
      phone: contact.phone,
      title: contact.title,
      ownerId: contact.ownerId,
    // A row a sync made but has not written yet (convex/hubspot.ts prepareContacts) has no sync time: when it was made.
    lastSyncAt: new Date(contact.lastSyncAt || contact.createdAt).toISOString(),
  }));
}

function mapDeals(deals: Doc<"deals">[]) {
  return deals.map((deal: Doc<"deals">) => ({
      id: deal._id,
      provider: deal.crmProvider,
      crmId: deal.crmId,
      identities:
        deal.crmProvider && deal.crmId
          ? [{ provider: deal.crmProvider, externalId: deal.crmId }]
          : undefined,
      accountId: deal.accountId,
      ownerId: deal.primaryRepId,
      name: deal.name,
      amount: deal.amount === undefined ? undefined : deal.amount / 100,
      currency: deal.currency,
      stage: deal.stage,
      closeDate: deal.closeDate,
      forecastCategory: deal.forecastCategory,
      probability: deal.probability,
      isClosed: deal.isClosed,
      isWon: deal.isWon,
    lastSyncAt:
      deal.lastSyncAt === undefined
        ? new Date(deal.updatedAt).toISOString()
        : new Date(deal.lastSyncAt).toISOString(),
  }));
}

// Do not send the raw provider record, or copy its identities for rules
// which only use the account's provider identity.
function auditDeals(deals: Doc<"deals">[]) {
  return deals.map(deal => ({
    id: deal._id, name: deal.name, provider: deal.crmProvider, crmId: deal.crmId,
    accountId: deal.accountId, ownerId: deal.primaryRepId,
    amount: deal.amount === undefined ? undefined : deal.amount / 100,
    closeDate: deal.closeDate,
    isClosed: deal.isClosed, isWon: deal.isWon, lastSyncAt: new Date(deal.lastSyncAt ?? deal.updatedAt).toISOString(),
  }));
}

type CompanyId = Id<"canonEntities">;
type MergeBudget = { remaining: number; continuation?: { visited: CompanyId[]; next: CompanyId } };
const MERGE_READS = 1000;

// Archived and merged-away companies still count as links. A broken chain
// or a cycle ends at the last company we verified in this workspace.
async function companyPath(ctx: QueryCtx, orgId: Id<"organizations">, start: CompanyId, budget: MergeBudget) {
  const visited = new Set<CompanyId>();
  let id: CompanyId | undefined = start;
  while (id && !visited.has(id)) {
    if (budget.remaining === 0) {
      budget.continuation = { visited: [...visited], next: id };
      break;
    }
    budget.remaining--;
    const entity: Doc<"canonEntities"> | null = await ctx.db.get(id);
    if (!entity || entity.orgId !== orgId || entity.entityType !== "account") break;
    visited.add(id);
    id = entity.mergedInto;
  }
  return [...visited];
}

export const companyMergePage = internalQuery({
  args: { orgId: v.id("organizations"), start: v.id("canonEntities") },
  handler: async (ctx, { orgId, start }) => {
    const budget: MergeBudget = { remaining: MERGE_READS };
    const visited = await companyPath(ctx, orgId, start, budget);
    return { visited, next: budget.continuation?.next };
  },
});

async function companyStream(ctx: QueryCtx, orgId: Id<"organizations">, provider: string, externalId: string, budget: MergeBudget) {
  const claim = await ctx.db.query("canonExternalIds")
    .withIndex("by_orgId_provider_externalId", q => q.eq("orgId", orgId).eq("provider", provider).eq("externalId", externalId)).first();
  if (claim) return (await companyPath(ctx, orgId, claim.entityId, budget)).at(-1);
}

export const auditPage = internalQuery({
  args: {
    orgId: v.id("organizations"), cursor: v.union(v.null(), v.string()), limit: v.number(),
    table: v.union(v.literal("users"), v.literal("accounts"), v.literal("contacts"), v.literal("deals")),
  },
  handler: async (ctx, { orgId, cursor, limit, table }) => {
    const options = { cursor, numItems: limit, maximumBytesRead: 3 * 1024 * 1024 };
    const budget: MergeBudget = { remaining: MERGE_READS };
    // The raw read budget and the 1 MB Convex string limit are independent.
    // Retry the same cursor with fewer rows, never return a partial projection.
    function project<T>(result: PaginationResult<T>, rows: unknown[]) {
      const json = JSON.stringify(rows);
      // Split busy pages. A single chain can span multiple queries.
      const split = result.pageStatus === "SplitRequired" || new TextEncoder().encode(json).length >= 950_000
        || (budget.continuation !== undefined && rows.length > 1);
      return {
        continuation: split ? undefined : budget.continuation,
        json: split ? "[]" : json, scanned: split ? 0 : rows.length,
        split, isDone: result.isDone, continueCursor: result.continueCursor,
      };
    }
    switch (table) {
      case "deals": {
        const page = await ctx.db.query("deals")
          .withIndex("by_orgId_archivedAt", q => q.eq("orgId", orgId).eq("archivedAt", undefined))
          .paginate(options);
        // Leave room under the transaction read limit for ledger lookups.
        if (page.page.filter(d => d.companyId).length > 500) return project({ ...page, pageStatus: "SplitRequired" }, []);
        const deals = auditDeals(page.page);
        return project(page, await Promise.all(page.page.map(async (row, i) => {
          const link = companyLinkOf(row);
          if (link.kind !== "stored") return deals[i];
          const stream = await companyStream(ctx, orgId, ID.recordAccount, link.companyId, budget);
          // Only the record service knows an untouched register company
          // (recordReferences.ts). Missing ledger claims cannot disprove an
          // acc_ link. Archived and merged companies are still links too.
          const target = stream ?? (link.companyId.startsWith("acc_") ? link.companyId : undefined);
          return { ...deals[i], accountId: target, stream: target };
        })));
      }
      case "contacts": {
        const page = await ctx.db.query("crmContacts").withIndex("by_orgId", q => q.eq("orgId", orgId)).paginate(options);
        return project(page, page.page.map(row => row.lastSyncAt === NOT_WRITTEN
          ? { id: row._id, accountId: row.accountId, unwritten: true }
          : { id: row._id, accountId: row.accountId, provider: row.provider, crmId: row.crmId, firstName: row.firstName,
              lastName: row.lastName, email: row.email, lastSyncAt: new Date(row.lastSyncAt).toISOString() }));
      }
      case "accounts": {
        const page = await ctx.db.query("crmAccounts").withIndex("by_orgId", q => q.eq("orgId", orgId))
          .paginate({ ...options, numItems: Math.min(limit, 500) });
        return project(page, await Promise.all(page.page.map(async row => {
          if (row.lastSyncAt === NOT_WRITTEN) return { id: row._id, unwritten: true };
          const stream = await companyStream(ctx, orgId, ID.crmAccount(row.provider), row.crmId, budget);
          return { id: row._id, name: row.name, domain: row.domain, provider: row.provider, crmId: row.crmId, stream,
            identities: [{ provider: row.provider, externalId: row.crmId }], lastSyncAt: new Date(row.lastSyncAt).toISOString() };
        })));
      }
      case "users": {
        // Page home users then additional memberships in separate transactions.
        // Use the same stored user and active-role check as deal assignment.
        const secondary = cursor?.startsWith("members:") ?? false;
        const pageOptions = { ...options, numItems: Math.min(limit, 100) };
        const page = secondary
          ? await ctx.db.query("orgMemberships").withIndex("by_orgId", q => q.eq("orgId", orgId))
              .paginate({ ...pageOptions, cursor: cursor?.slice(8) || null })
          : await ctx.db.query("users").withIndex("by_orgId", q => q.eq("orgId", orgId)).paginate(pageOptions);
        const rows = await Promise.all(page.page.map(async row => {
          const user = "userId" in row ? await ctx.db.get(row.userId) : row;
          if (!user || (secondary && user.orgId === orgId)) return null;
          const member = await scopedMember(ctx, user, orgId);
          return member && { id: member._id, name: member.name, active: true };
        }));
        return {
          ...project<unknown>(page, rows.filter(Boolean)),
          isDone: secondary && page.isDone,
          continueCursor: secondary ? "members:" + page.continueCursor : page.isDone ? "members:" : page.continueCursor,
        };
      }
    }
  },
});

// Eight point reads stay below the transaction limit even with 1 MiB raw
// records. Return the canonical fields used for ranking, never the raw data.
export const survivorRows = internalQuery({
  args: { orgId: v.id("organizations"), object: v.string(), ids: v.array(v.string()) },
  handler: async (ctx, { orgId, object, ids }) => {
    if (ids.length > 8) throw new ConvexError("Too many records to rank at once.");
    const accounts: Doc<"crmAccounts">[] = [];
    const contacts: Doc<"crmContacts">[] = [];
    const deals: Doc<"deals">[] = [];
    for (const id of ids) {
      if (object === "account") {
        const key = ctx.db.normalizeId("crmAccounts", id);
        const row = key && await ctx.db.get(key);
        if (row && row.orgId === orgId) accounts.push(row);
      } else if (object === "contact") {
        const key = ctx.db.normalizeId("crmContacts", id);
        const row = key && await ctx.db.get(key);
        if (row && row.orgId === orgId) contacts.push(row);
      } else if (object === "deal") {
        const key = ctx.db.normalizeId("deals", id);
        const row = key && await ctx.db.get(key);
        if (row && row.orgId === orgId && !row.archivedAt) deals.push(row);
      }
    }
    return { accounts: mapAccounts(accounts), contacts: mapContacts(contacts), deals: mapDeals(deals) };
  },
});

// Only Stripe backfill uses the existing fixed window. It never runs hygiene checks.
const PAGE_ROWS = 4000;
export const snapshotUsersPage = internalQuery({
  args: { orgId: v.id("organizations") },
  handler: async (ctx, args) =>
    mapUsers(
      await ctx.db.query("users").withIndex("by_orgId", (q) => q.eq("orgId", args.orgId)).take(PAGE_ROWS),
    ),
});

export const snapshotAccountsPage = internalQuery({
  args: { orgId: v.id("organizations") },
  handler: async (ctx, args) =>
    mapAccounts(
      await ctx.db.query("crmAccounts").withIndex("by_orgId", (q) => q.eq("orgId", args.orgId)).take(PAGE_ROWS),
    ),
});

export const snapshotContactsPage = internalQuery({
  args: { orgId: v.id("organizations") },
  handler: async (ctx, args) =>
    mapContacts(
      await ctx.db.query("crmContacts").withIndex("by_orgId", (q) => q.eq("orgId", args.orgId)).take(PAGE_ROWS),
    ),
});

export const snapshotDealsPage = internalQuery({
  args: { orgId: v.id("organizations") },
  handler: async (ctx, args) =>
    mapDeals(
      await ctx.db.query("deals").withIndex("by_orgId_archivedAt", (q) => q.eq("orgId", args.orgId).eq("archivedAt", undefined)).take(PAGE_ROWS),
    ),
});

export async function snapshotFromPages(
  ctx: ActionCtx,
  orgId: Id<"organizations">,
): Promise<CanonicalGtmSnapshot> {
  const [users, accounts, contacts, deals] = await Promise.all([
    ctx.runQuery(internal.hygiene.snapshotUsersPage, { orgId }),
    ctx.runQuery(internal.hygiene.snapshotAccountsPage, { orgId }),
    ctx.runQuery(internal.hygiene.snapshotContactsPage, { orgId }),
    ctx.runQuery(internal.hygiene.snapshotDealsPage, { orgId }),
  ]);
  return {
    generatedAt: new Date().toISOString(),
    provider: "convex",
    users,
    accounts,
    contacts,
    deals,
    activities: [],
  };
}

export const auditOrg = internalQuery({
  args: {},
  handler: async (ctx) => (await unrestrictedUser(ctx))?.orgId ?? null,
});

const previewArgs = {
  staleDealDays: v.optional(v.number()),
  today: v.optional(v.string()),
  rule: v.optional(v.string()),
  format: v.optional(v.union(v.literal("json"), v.literal("markdown"))),
};

export const auditWorkspace = action({
  args: previewArgs,
  handler: async (ctx, args): Promise<Preview | null> => {
    const orgId = await ctx.runQuery(internal.hygiene.auditOrg, {});
    if (!orgId) return null;
    return ctx.runAction(internal.workspaceAuditActions.preview, { orgId, ...args });
  },
});

// Remove once all pre-action app versions have drained. Their query must
// remain callable while Convex deploys ahead of the app.
export const preview = query({
  args: previewArgs,
  handler: async (ctx, args) => {
    const user = await unrestrictedUser(ctx);
    if (!user) return null;
    const model = await modelSettings(ctx, user.orgId, "hygiene.policy");
    const policy = hygienePolicy(model, args.today);
    if (args.staleDealDays !== undefined) policy.staleDealDays = args.staleDealDays;
    const page = await ctx.db.query("deals")
      .withIndex("by_orgId_archivedAt", q => q.eq("orgId", user.orgId).eq("archivedAt", undefined))
      .paginate({ numItems: 100, maximumBytesRead: 2 * 1024 * 1024, cursor: null });
    const deals = auditDeals(page.page);
    const workspace = workspaceAudit({
      snapshot: { generatedAt: new Date().toISOString(), provider: "convex", deals, users: [], accounts: [], contacts: [], activities: [] },
      coverage: { complete: false, read: { deals: deals.length, users: 0, accounts: 0, contacts: 0 }, skippedRules: [] },
      preparedAccounts: new Set(), preparedContacts: new Map(), aliases: new Map(),
    }, policy, hygieneRules(model));
    const { plan } = workspacePlan(workspace, { rule: args.rule, limit: 20 });
    plan.summary = `Only individual deal checks ran on ${deals.length} deals. ${plan.summary}`;
    return args.format === "markdown" ? { plan, markdown: patchPlanToMarkdown(plan) } : { plan };
  },
});

const PATCHABLE_RULE_IDS = new Set(
  builtinAuditRules.filter((rule) => rule.emitsOperations !== false).map((rule) => rule.id),
);

/** The workspace's hygiene.policy model, for the actions that audit (createPlanForRule, healthSnapshots). */
export const modelFor = internalQuery({
  args: { orgId: v.id("organizations") },
  handler: (ctx, args) => modelSettings(ctx, args.orgId, "hygiene.policy"),
});

export const ruleCatalog = query({
  args: {},
  handler: async () => builtinAuditRules.map((rule) => ({
    id: rule.id,
    title: rule.title,
    description: rule.description,
    category: rule.category,
    patchable: PATCHABLE_RULE_IDS.has(rule.id),
  })),
});

export const createPlanForRule = action({
  args: { rule: v.string(), today: v.optional(v.string()) },
  handler: async (ctx, args): Promise<PlanResult> => {
    const user = await ctx.runQuery(internal.users.currentUser, {});
    if (!user) throw new ConvexError("Not authenticated");
    if (!can(user, "cleanup.run")) throw new ConvexError(refusal("cleanup.run"));
    await ctx.runQuery(internal.permissions.requireUnrestrictedCaller, { what: "hygiene plans over the CRM" });
    if (!PATCHABLE_RULE_IDS.has(args.rule)) {
      return { status: "manual_review", rule: args.rule, message: `${args.rule} is a findings-only rule. Review and resolve it manually.` };
    }

    return ctx.runAction(internal.workspaceAuditActions.createPlan, { ...args, orgId: user.orgId, userId: user._id });
  },
});

export const persistRulePlan = internalMutation({
  args: {
    userId: v.id("users"),
    orgId: v.id("organizations"),
    rule: v.string(),
    summary: v.string(),
    operations: v.array(v.any()),
    document: v.optional(v.any()),
    foundOperationCount: v.number(),
    // The CRM the plan writes to, for orgs with both connected; unset means the one active CRM.
    provider: v.optional(v.union(v.literal("hubspot"), v.literal("salesforce"))),
  },
  handler: async (ctx, args) => {
    const user = await ctx.db.get(args.userId);
    if (!user || !(await userBelongsToOrg(ctx, user, args.orgId))) throw new Error("User not found");
    const now = Date.now();
    const riskLevel = args.operations.some((op) => op.riskLevel === "high")
      ? "high"
      : args.operations.some((op) => op.riskLevel === "medium")
        ? "medium"
        : "low";
    const approvalRequirement = args.operations.some((op) => op.approvalRequired) ? "required" : "not_required";
    const storedCount = args.operations.length;
    const truncated = storedCount < args.foundOperationCount;
    const reason = truncated
      ? `${args.summary} Stored ${storedCount} of ${args.foundOperationCount} operation(s).`
      : args.summary;
    const patchPlanId = await ctx.db.insert("patchPlans", {
      orgId: args.orgId,
      createdBy: args.userId,
      verb: "do",
      operation: "hygiene.apply_operations",
      args: { rule: args.rule, foundOperationCount: args.foundOperationCount, storedOperationCount: storedCount, truncated, ...(args.provider ? { provider: args.provider } : {}) },
      reason,
      status: approvalRequirement === "required" ? "pending_approval" : "draft",
      riskLevel,
      approvalRequirement,
      createdAt: now,
      updatedAt: now,
      document: args.document,
      truncatedOperations: truncated,
      totalOperationCount: args.foundOperationCount,
      storedOperationCount: storedCount,
    });
    for (const operation of args.operations) {
      await ctx.db.insert("patchOperations", {
        orgId: args.orgId,
        patchPlanId,
        objectType: operation.objectType,
        objectId: operation.objectId,
        fieldOrAction: operation.field ?? operation.operation,
        beforeValue: operation.beforeValue,
        afterValue: operation.afterValue,
        reason: operation.reason,
        sourceRuleOrPolicy: operation.sourceRuleOrPolicy ?? args.rule,
        riskLevel: operation.riskLevel,
        approvalRequirement: operation.approvalRequired ? "required" : "not_required",
        rollback: operation.rollback,
        packageOpId: typeof operation.packageOpId === "string" ? operation.packageOpId : typeof operation.id === "string" ? operation.id : undefined,
        suggestion: operation.suggestion,
        status: "pending",
        createdAt: now,
        updatedAt: now,
      });
    }
    if (approvalRequirement === "required") {
      await ctx.db.insert("approvalRequests", {
        orgId: args.orgId,
        patchPlanId,
        requestedBy: args.userId,
        status: "pending",
        reason,
        createdAt: now,
        updatedAt: now,
      });
    }
    return { patchPlanId };
  },
});
