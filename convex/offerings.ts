/**
 * Offerings (docs/offerings.md): what the workspace sells, the core object its ICPs are for. Records are ordinary
 * ledger records (lib/objects/registry.ts `offering`), listed, read and edited through the object layer like products.
 * This file adds the two things the generic layer does not: the ICPs page's view of them, and the first offering
 * made from what signup research found about the workspace's own company.
 */
import { ConvexError, v } from "convex/values";
import { internalMutation, internalQuery, mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import { agentClientOf, currentMemberInOrg, getCurrentUser, memberInOrg, requireUser } from "./lib";
import { accessFor, principalAccess, recordVisible, requireWriteAccess } from "./permissions";
import { may, withoutHidden, type Access } from "./lib/access";
import { fromStored } from "./lib/objects/validators";
import { GET_FOLD_CAP, requireWritable, saveAsCaller, view } from "./objects";
import { offeringFromResearch, websiteRefreshArgs, websiteRefreshPatch, type ResearchFindings } from "./lib/offerings";
import { admitMethod, CORE_METHODS, type MethodResult } from "./lib/objects/methods";
import type { IcpRow } from "./lib/icpsInterface";
import type { AutomationMark } from "./lib/automations";

/** Offerings the ICPs page shows. A workspace sells a handful; the generic list pages the rest. */
const LISTED_MAX = 25;

/** The most active offerings looked through for the oldest. */
const ACTIVE_MAX = 1024;

/** By the date the record keeps, not when its row was written: a workspace import rebuilds rows in the ledger's shard order. */
export const oldestFirst = (a: Doc<"recordRows">, b: Doc<"recordRows">) => a.createdAt - b.createdAt || a._creationTime - b._creationTime;

/** The workspace's active offerings, oldest first, so the first is the one an ICP that names none is for. */
export async function activeOfferings(ctx: QueryCtx, orgId: Id<"organizations">, limit: number): Promise<Doc<"recordRows">[]> {
  // Offerings keep a hot row for every record (residency "all"), so the active ones are one index range.
  const rows = await ctx.db.query("recordRows")
    .withIndex("by_orgId_object_parentStreamId_lifecycleStatus", (q) =>
      q.eq("orgId", orgId).eq("object", "offering").eq("parentStreamId", undefined).eq("lifecycle.status", "active"))
    .take(ACTIVE_MAX);
  return rows.sort(oldestFirst).slice(0, limit);
}

async function visibleOffering(ctx: QueryCtx, orgId: Id<"organizations">, access: Access, id: string | null) {
  if (!may(access, "offering", "read")) return null;
  // Pick the workspace default before checking visibility. A hidden first choice never promotes the next one.
  const streamId = id === null ? null : ctx.db.normalizeId("canonEntities", id);
  const row = id === null ? (await activeOfferings(ctx, orgId, 1))[0] : streamId && await ctx.db.query("recordRows")
    .withIndex("by_orgId_streamId", (q) => q.eq("orgId", orgId).eq("streamId", streamId)).unique();
  if (!row || row.object !== "offering" || (row.lifecycle.status !== "active" && row.lifecycle.status !== "deleted")) return null;
  if (!await recordVisible(ctx, access, { streamId: row.streamId, object: row.object, values: fromStored<Record<string, unknown>>(row.values) })) return null;
  return { id: row.streamId, name: row.title, isDefault: id === null, archived: row.lifecycle.status === "deleted" };
}

export async function resolveIcpOfferings(ctx: QueryCtx, orgId: Id<"organizations">, access: Access, icps: IcpRow[]) {
  const ids = new Set(icps.map((i) => i.offeringId));
  const offerings = new Map(await Promise.all([...ids].map(async (id) => [id, await visibleOffering(ctx, orgId, access, id)] as const)));
  return icps.map(({ offeringId, ...icp }) => ({ ...icp, offering: offerings.get(offeringId) ?? null }));
}

export async function requireOffering(ctx: QueryCtx, user: Doc<"users">, id: string) {
  const offering = await visibleOffering(ctx, user.orgId, await accessFor(ctx, user), id);
  if (!offering || offering.archived) throw new ConvexError("Offering unavailable.");
  return offering.id;
}

/** The research the workspace's creator claimed at signup, when it found the company. */
async function claimedResearch(ctx: QueryCtx, orgId: Id<"organizations">): Promise<Doc<"researchSessions"> | null> {
  const session = await ctx.db.query("researchSessions").withIndex("by_claimedByOrgId", (q) => q.eq("claimedByOrgId", orgId)).order("desc").first();
  return session?.companyFinding ? session : null;
}

/** The ICPs page's top level: the workspace's offerings as the caller may see them, and whether it can start one from research. */
export const list = query({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user) return null;
    const access = await accessFor(ctx, user);
    if (!may(access, "offering", "read")) return { offerings: [], canCreate: false, canEdit: false, research: null };
    const rows: Doc<"recordRows">[] = [];
    // Each offering as the caller's role sees it: a rule on the object hides records as it does on its list page.
    for (const row of await activeOfferings(ctx, user.orgId, LISTED_MAX + 1)) {
      if (await recordVisible(ctx, access, { streamId: row.streamId, object: "offering", values: fromStored<Record<string, unknown>>(row.values) })) rows.push(row);
    }
    const canCreate = may(access, "offering", "create");
    const research = rows.length === 0 && canCreate ? await claimedResearch(ctx, user.orgId) : null;
    return {
      offerings: rows.slice(0, LISTED_MAX).map((row) => ({
        streamId: row.streamId, title: row.title, version: row.version,
        values: withoutHidden(access, "offering", fromStored<Record<string, unknown>>(row.values)),
      })),
      more: rows.length > LISTED_MAX,
      canCreate,
      canEdit: may(access, "offering", "edit"),
      research: research && { domain: research.domain, name: research.companyFinding?.name ?? research.domain },
    };
  },
});

/**
 * Save research's offering as the workspace's first, as `user`, who read it on the signup page, unless the workspace
 * has one. Its values carry the research's quotes as evidence. Null when there is
 * nothing to save or the caller's role may not create offerings; `refused` says why the save itself was refused.
 */
export async function createFromResearch(
  ctx: MutationCtx, user: Doc<"users">, access: Access, session: ResearchFindings,
): Promise<{ streamId: Id<"canonEntities"> } | { refused: string } | null> {
  if (!may(access, "offering", "create")) return null;
  if ((await activeOfferings(ctx, user.orgId, 1)).length > 0) return null;
  const draft = offeringFromResearch(session);
  if (!draft) return null;
  await requireWritable(ctx, user, access, "offering", "create", undefined, draft.values);
  // A person's save: agent-class sources only propose on records that exist. The research's quotes ride along as its evidence.
  const result = await saveAsCaller(ctx, user, "offering", { op: "create", values: draft.values }, draft.evidence ? { evidence: draft.evidence } : {});
  if (result.status === "applied" || result.status === "proposed") return { streamId: result.streamId as Id<"canonEntities"> };
  // A workspace's rule on an offering field, most likely.
  return { refused: result.status === "invalid" ? result.errors.map((e) => `${e.field}: ${e.message}`).join("; ") : `the save answered ${result.status}` };
}

/**
 * offering.fillFromResearch (lib/objects/methods.ts), run by objects.call after admitMethod: the ICPs page's button
 * when the workspace has no offering yet, and the same call over MCP, the record API and the CLI.
 */
export async function fillFromResearch(ctx: MutationCtx, user: Doc<"users">): Promise<MethodResult> {
  const access = await requireWriteAccess(ctx, user);
  const session = await claimedResearch(ctx, user.orgId);
  if (!session) return { status: "invalid", errors: [{ message: "This workspace has no signup research to start from. Create an offering instead." }] };
  const created = await createFromResearch(ctx, user, access, session);
  if (created === null) return { status: "invalid", errors: [{ message: "This workspace has an offering already." }] };
  if ("refused" in created) return { status: "invalid", errors: [{ message: `The offering could not be saved (${created.refused}). Create it instead.` }] };
  return { status: "applied", id: created.streamId, created: { object: "offering", id: created.streamId } };
}

/** The ICPs page's "Fill from research" button: offering.fillFromResearch, answering the new record's stream id. */
export const fromResearch = mutation({
  args: {},
  handler: async (ctx) => {
    const result = await fillFromResearch(ctx, await requireUser(ctx));
    if (result.status === "invalid") throw new ConvexError(result.errors.map((e) => e.message).join(" "));
    if (result.status !== "applied" || !result.id) throw new ConvexError("The offering could not be started.");
    return result.id;
  },
});

async function websiteRefreshTarget(ctx: QueryCtx, args: {
  id: string; orgId: Id<"organizations">; userId: Id<"users">; automation?: AutomationMark;
}) {
  const { orgId, userId, automation } = args;
  const user = automation ? await memberInOrg(ctx, userId, orgId) : await currentMemberInOrg(ctx, orgId);
  if (user?._id !== userId) return null;
  const access = automation ? (await principalAccess(ctx, orgId, [userId]))?.[0] : await accessFor(ctx, user);
  if (!access) return null;
  const agent = automation ? "automation" : await agentClientOf(ctx);
  const problem = admitMethod({ access, member: user, agent }, { object: "offering", decl: CORE_METHODS.offering.refreshFromWebsite });
  if (problem) throw new ConvexError(problem);
  const id = ctx.db.normalizeId("canonEntities", args.id);
  const record = id && await view(ctx, orgId, id, GET_FOLD_CAP, new Map());
  if (!record || record.object !== "offering" || !record.complete || record.lifecycle.status !== "active" || !await recordVisible(ctx, access, record)) return null;
  return { user, access, record };
}

export const websiteRefreshInput = internalQuery({
  args: websiteRefreshArgs,
  handler: async (ctx, args) => {
    const target = await websiteRefreshTarget(ctx, args);
    if (!target) return null;
    const { record } = target;
    const text = (key: string) => typeof record.values[key] === "string" ? record.values[key].trim() : "";
    const organization = await ctx.db.get(args.orgId);
    return { website: text("website"), name: text("name"), category: text("category"), version: record.version, currency: organization?.defaultCurrency || "USD" };
  },
});

export const saveWebsiteRefresh = internalMutation({
  args: {
    ...websiteRefreshArgs,
    expectedVersion: v.number(),
    findings: v.record(v.string(), v.object({ value: v.union(v.string(), v.number()), evidence: v.string() })),
  },
  handler: async (ctx, args): Promise<MethodResult> => {
    const { id, expectedVersion } = args;
    const target = await websiteRefreshTarget(ctx, args);
    if (!target) return { status: "invalid", id, errors: [{ message: "Record not found" }] };
    const { user, access, record } = target;
    if (record.version !== expectedVersion) return { status: "conflict", id, version: record.version, errors: [{ message: "The offering changed while its website was being read. Try again." }] };
    const { values, evidenceByField } = websiteRefreshPatch(record.values, args.findings, args.overwrite);
    if (!Object.keys(values).length) return { status: "done", id, value: { connected: true, status: "unchanged", version: record.version } };
    await requireWritable(ctx, user, access, "offering", "edit", undefined, values);
    const result = await saveAsCaller(ctx, user, "offering", { op: "update", streamId: id, expectedVersion, values }, { evidenceByField, automation: args.automation });
    if (result.status === "invalid") return { status: "invalid", id, errors: result.errors.map(({ field, message }) => ({ field, message })) };
    if (result.status === "conflict") return { status: "conflict", id, version: result.version, errors: [{ message: "The offering changed while its website was being read. Try again." }] };
    if (result.status === "proposed") throw new ConvexError("The offering refresh could not be saved directly");
    return { status: "done", id, value: { connected: true, status: result.status === "applied" ? "found" : "unchanged", version: result.version } };
  },
});
