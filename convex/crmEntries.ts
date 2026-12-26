/**
 * What becomes of a call, note or meeting a person logs in Canon while a CRM is connected: it stays here, or the
 * CRM gets a copy too (docs/crm-activity-writeback.md). What the screens read of it. The writing is crmEntryWrites.ts.
 * Kept light: every log form and timeline asks this.
 */
import { v } from "convex/values";
import { internalQuery, mutation, query, type QueryCtx } from "./_generated/server";
import { ConvexError } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { agentClientOf, getCurrentUser, requireUser } from "./lib";
import { crmConnection, crmProvider, type CrmProvider } from "./lib/crmHistory";
import { entryTarget, FINAL, grantable, GRANT_KINDS, grantKind, reasonText, roleKeeping, type GrantKind } from "./lib/crmEntries";
import { dealField, mappedDealFields } from "./lib/crmDeals";
import { grantStop, latestGrant, roleRulesOf } from "./lib/crmEntryGrants";
import { accessFor, requireUnrestricted, sightJudge } from "./permissions";
import { crmOf, rerun } from "./lib/crmEntryQueue";

/** The connected CRMs, with the kinds of entry each gets a copy of. */
export const keptFrom = query({
  args: {},
  returns: v.array(v.object({ crm: crmProvider, writes: v.array(grantKind) })),
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user) return [];
    const found = await Promise.all((["hubspot", "salesforce"] as const).map(async (crm) => {
      if (!(await crmConnection(ctx, user.orgId, crm))?.isActive) return [];
      return [{ crm, writes: await kindsOn(ctx, user.orgId, crm) }];
    }));
    return found.flat();
  },
});

async function kindsOn(ctx: QueryCtx, orgId: Id<"organizations">, crm: CrmProvider): Promise<GrantKind[]> {
  const grant = await latestGrant(ctx, orgId, crm);
  if (!grant || await grantStop(ctx, grant)) return [];
  const roles = await roleRulesOf(ctx, orgId);
  return grant.kinds.filter((kind) => !roleKeeping(roles, kind));
}

const nullableString = v.union(v.string(), v.null());

const otherCrm = (crm: CrmProvider): CrmProvider => (crm === "hubspot" ? "salesforce" : "hubspot");
const NAME: Record<CrmProvider, string> = { hubspot: "HubSpot", salesforce: "Salesforce" };
/** HubSpot when absent, as pages opened before Salesforce had a switch ask. */
const whichCrm = v.optional(crmProvider);

/** The switch on a CRM's page. */
export const writing = query({
  args: { provider: whichCrm },
  returns: v.union(v.null(), v.object({
    kinds: v.array(grantKind), by: nullableString, at: v.union(v.number(), v.null()),
    /** Why nothing is written although it is on. */
    stopped: nullableString,
    /** The role that keeps all of a kind here. */
    keptBy: v.object({ call: nullableString, note: nullableString, meeting: nullableString, deal: nullableString }),
    /** The deal fields this workspace reads from another HubSpot property, which stay here. */
    mapped: v.array(dealField),
    /** Whether the other CRM is connected too, which keeps this off. */
    bothConnected: v.boolean(), mayChange: v.boolean(), viewer: v.string(),
  })),
  handler: async (ctx, { provider = "hubspot" }) => {
    const user = await getCurrentUser(ctx);
    const connection = user && await crmConnection(ctx, user.orgId, provider);
    if (!user || !connection?.isActive) return null;
    const grant = await latestGrant(ctx, user.orgId, provider);
    const stop = grant && await grantStop(ctx, grant);
    const roles = await roleRulesOf(ctx, user.orgId);
    const [call, note, meeting, deal] = GRANT_KINDS.map((kind) => roleKeeping(roles, kind));
    return {
      kinds: grant?.kinds ?? [], by: grant ? (await ctx.db.get(grant.createdBy))?.name ?? null : null, at: grant?.createdAt ?? null,
      stopped: stop ? reasonText(stop, provider) : null, keptBy: { call, note, meeting, deal }, mapped: mappedDealFields(connection.fieldMappings),
      bothConnected: Boolean((await crmConnection(ctx, user.orgId, otherCrm(provider)))?.isActive), mayChange: user.role === "admin", viewer: user.name,
    };
  },
});

/** The signed-in admin who may change what is written to the CRM. An agent acting as one may not. */
async function requireApprover(ctx: QueryCtx, crm: string): Promise<Doc<"users">> {
  const user = await requireUnrestricted(ctx, `what is written to ${crm}`);
  if (user.role !== "admin" || await agentClientOf(ctx)) throw new ConvexError(`Only an admin, signed in to Canon, can change what is written to ${crm}.`);
  return user;
}

/** Whether the caller may turn these kinds on, before the CRM is asked about the connection. Also checked as it is saved. */
export const approver = internalQuery({
  args: { provider: crmProvider, kinds: v.array(grantKind) },
  returns: v.object({ orgId: v.id("organizations"), userId: v.id("users") }),
  handler: async (ctx, { provider, kinds }) => {
    const crm = NAME[provider];
    const user = await requireApprover(ctx, crm);
    if ((await crmConnection(ctx, user.orgId, otherCrm(provider)))?.isActive) throw new ConvexError("HubSpot and Salesforce are both connected, and HubSpot can copy activities from one to the other. Canon would then bring them in a second time, so this stays off while both are connected.");
    const roles = await roleRulesOf(ctx, user.orgId);
    for (const kind of kinds) {
      const role = roleKeeping(roles, kind);
      if (!grantable(provider).includes(kind)) throw new ConvexError(`Canon doesn’t change deals in ${crm}. They stay here.`);
      if (role) throw new ConvexError(`The role ${role} can’t see ${kind === "deal" ? "every deal with its stage, amount and close date" : `every ${kind}`} here, and ${crm} shows them to its own users. Change that in Settings, Permissions, or leave this off.`);
    }
    return { orgId: user.orgId, userId: user._id };
  },
});

/** Stop writing. What still waits is not sent. */
export const turnOff = mutation({
  args: { provider: whichCrm },
  returns: v.null(),
  handler: async (ctx, { provider = "hubspot" }) => {
    await requireUser(ctx); // Refuses while they view as another member.
    const user = await requireApprover(ctx, NAME[provider]);
    const grant = await latestGrant(ctx, user.orgId, provider);
    if (grant) await ctx.db.patch(grant._id, { revokedAt: Date.now(), revokedBy: user._id });
    return null;
  },
});

const IDS_MAX = 400;
/** Where each of these entries is with the CRM, for whoever sees it. One logged while nothing was written is not listed. */
export const statuses = query({
  args: { ids: v.array(v.string()) },
  returns: v.array(v.object({
    id: v.string(), crm: crmProvider, state: v.union(v.literal("written"), v.literal("waiting"), v.literal("out"), v.literal("unsure")),
    reason: v.optional(v.string()), leftOff: v.array(entryTarget), notOn: v.array(entryTarget), changedSince: v.boolean(), mayRetry: v.boolean(),
  })),
  handler: async (ctx, { ids }) => {
    const user = await getCurrentUser(ctx);
    if (!user) return [];
    const asPerson = await agentClientOf(ctx) === null;
    const judge = sightJudge(ctx, [await accessFor(ctx, user)]);
    const rows = await Promise.all(ids.slice(0, IDS_MAX).map(async (id) => {
      const streamId = ctx.db.normalizeId("canonEntities", id);
      const row = streamId && await ctx.db.query("crmEntryWrites").withIndex("by_streamId", (q) => q.eq("streamId", streamId)).unique();
      if (!row || row.kind === "deal" || row.orgId !== user.orgId || !(await judge.entity(await ctx.db.get(row.streamId)))) return [];
      const state = row.state === "refused" ? "out" as const : row.state === "written" || row.state === "unsure" ? row.state : "waiting" as const;
      const later = row.state === "written" && row.sentAt !== undefined
        ? await ctx.db.query("ledgerEntries").withIndex("by_streamId_version", (q) => q.eq("streamId", row.streamId)).order("desc").first() : null;
      return [{
        id, crm: crmOf(row), state, ...(row.reason ? { reason: reasonText(row.reason, crmOf(row), row.said) } : {}), leftOff: row.leftOff ?? [], notOn: row.notOn ?? [],
        changedSince: Boolean(later && later.observedAt > row.sentAt!),
        mayRetry: asPerson && (state === "unsure" || (state === "out" && !FINAL.has(row.reason!))) && (row.by === user._id || user.role === "admin"),
      }];
    }));
    return rows.flat();
  },
});

/** Try an entry again that is not in the CRM. One it never answered for is only looked for again, never sent again. */
export const tryAgain = mutation({
  args: { id: v.string() },
  returns: v.null(),
  handler: async (ctx, { id }) => {
    const user = await requireUser(ctx);
    const streamId = ctx.db.normalizeId("canonEntities", id);
    const row = streamId && await ctx.db.query("crmEntryWrites").withIndex("by_streamId", (q) => q.eq("streamId", streamId)).unique();
    const seen = row?.orgId === user.orgId && await sightJudge(ctx, [await accessFor(ctx, user)]).entity(await ctx.db.get(row.streamId));
    if (!row || !seen || row.kind === "deal") throw new ConvexError("Entry not found");
    if (await agentClientOf(ctx) || (row.by !== user._id && user.role !== "admin")) throw new ConvexError("Only the person who logged it, or an admin, can try again.");
    await rerun(ctx, row);
    return null;
  },
});
