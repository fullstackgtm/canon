/**
 * Where a deal's stage, amount and close date are with its CRM, and a person's word that Canon's go there
 * (docs/crm-deal-writeback.md). The writing is crmDealWrites.ts. Kept light: every deal page asks this.
 */
import { ConvexError, v } from "convex/values";
import { mutation, query, type QueryCtx } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import { crmFollowsKey, readDealDef, stagesNear } from "./canon";
import { dealOfStream } from "./dealCommittee";
import { agentClientOf, getCurrentUser, requireUser } from "./lib";
import { hiddenFields } from "./lib/access";
import { can } from "./lib/capabilities";
import { crmConnection, crmProvider, type CrmProvider } from "./lib/crmHistory";
import { asCanon, DEAL_FIELDS, dealField, mappedDealFields, saidIn, type DealIntent, type StageWords } from "./lib/crmDeals";
import { dealCrm, dealRowOf, dealValue, intentOf, isSame, saidNow, stillSays } from "./lib/crmDealQueue";
import { CRM_NAME, newRef, reasonText, roleKeeping, SENT_FIELDS, type EntryReason } from "./lib/crmEntries";
import { fieldClaimsOf } from "./lib/fieldClaimStore";
import { groupOf } from "./lib/canon/personHold";
import { grantStop, latestGrant, roleRulesOf } from "./lib/crmEntryGrants";
import { step } from "./lib/crmEntryQueue";
import { resolveObjectDef, STANDARD_OBJECTS } from "./lib/objects/registry";
import { mayWriteField } from "./lib/access";
import { accessFor, dealVisible, requireWriteAccess } from "./permissions";
import { requireWritable } from "./objects";

const value = v.union(v.string(), v.number(), v.null());
const fieldValue = v.object({ field: dealField, value });

const wordsOf = async (ctx: QueryCtx, deal: Doc<"deals">, crm: CrmProvider): Promise<StageWords> => {
  const stage = resolveObjectDef(STANDARD_OBJECTS.deal, (await readDealDef(ctx, deal.orgId)).ext).byApiName.get("stage");
  return { crm, options: stage && "options" in stage ? stage.options : [], near: await stagesNear(ctx, deal) };
};

/** The approval that lets deals go now, or why none does. */
async function dealGrant(ctx: QueryCtx, orgId: Id<"organizations">, crm: CrmProvider): Promise<Doc<"crmEntryGrants"> | EntryReason> {
  const grant = await latestGrant(ctx, orgId, crm);
  if (!grant?.kinds.includes("deal")) return "off";
  return await grantStop(ctx, grant) ?? (roleKeeping(await roleRulesOf(ctx, orgId), "deal") ? "role" : grant);
}

/** The deal fields an admin set to always follow the CRM. */
async function followed(ctx: QueryCtx, orgId: Id<"organizations">, crm: CrmProvider) {
  const groups = (await crmFollowsKey(ctx, orgId, crm)).split(",");
  return DEAL_FIELDS.filter((f) => groups.includes(groupOf("deal", f)));
}

/** Fields that say something else in Canon than the CRM did when Canon last read it, with the CRM's value as Canon would have it. */
async function apart(deal: Doc<"deals">, words: StageWords, clash: ReadonlySet<string>) {
  const said = saidIn(deal.rawData, words.crm);
  if (!said) return [];
  // A sync fills in a day where the CRM has none, so that is no difference anyone made, unless a colleague cleared it.
  return DEAL_FIELDS.filter((f) => !(f === "closeDate" && said.closeDate === null && !clash.has(f))).map((field) => ({ field, value: asCanon(words, field, said[field]) }))
    .filter(({ field, value: theirs }) => theirs !== dealValue(deal, field));
}

/** One deal's line. Null when nothing is written of it, or it was never changed here. */
export const status = query({
  args: { streamId: v.string() },
  returns: v.union(v.null(), v.object({
    crm: crmProvider,
    state: v.union(v.literal("in"), v.literal("waiting"), v.literal("out")),
    reason: v.optional(v.string()),
    /** The fields that aren't there, with what the CRM has. */
    apart: v.array(fieldValue),
    /** What a write replaced that Canon had not read yet. */
    replaced: v.array(fieldValue),
    /** Nothing waits and nobody was refused: something else than a person's edit under this approval changed it. */
    unsent: v.boolean(),
    /** Changed in both: trying again finds the same thing, so the person chooses. */
    choose: v.boolean(),
    maySend: v.boolean(),
  })),
  handler: async (ctx, { streamId }) => {
    const user = await getCurrentUser(ctx);
    if (!user) return null;
    const deal = await dealOfStream(ctx, user.orgId, streamId);
    const access = await accessFor(ctx, user);
    const crm = deal && dealCrm(deal);
    if (!deal || !crm || deal.archivedAt !== undefined || !dealVisible(access, deal)) return null;
    const hidden = hiddenFields(access, "deal");
    if (SENT_FIELDS.deal.some((f) => hidden.includes(f))) return null;
    const grant = await dealGrant(ctx, user.orgId, crm);
    const any = await dealRowOf(ctx, streamId);
    const row = any && await isSame(ctx, any, crm, deal.crmId, typeof grant === "string" ? null : grant) ? any : null;
    const line = row?.deal;
    const mine = line?.intents.filter((i) => stillSays(deal, i)) ?? [];
    if (typeof grant === "string" && !mine.length) return null;
    const mapped = mappedDealFields((await crmConnection(ctx, user.orgId, crm))?.fieldMappings, crm);
    const follows = await followed(ctx, user.orgId, crm);
    const words = await wordsOf(ctx, deal, crm);
    const all = (await apart(deal, words, new Set(mine.filter((i) => i.clash).map((i) => i.field)))).filter((d) => !mapped.includes(d.field));
    const differs = all.filter((d) => !follows.includes(d.field));
    const replaced = (line?.replaced ?? []).map((r) => ({ field: r.field, value: asCanon(words, r.field, r.value) }));
    const maySend = typeof grant !== "string" && !access.preview && can(user, "deals.write") && DEAL_FIELDS.every((f) => mayWriteField(access, "deal", f)) && await agentClientOf(ctx) === null;
    if (mine.length || row?.state === "sending") {
      if (typeof grant === "string" && row!.state !== "sending") return { crm, state: "out" as const, reason: reasonText(grant, crm), apart: differs, replaced, unsent: false, choose: false, maySend: false };
      if (row!.state !== "refused") return { crm, state: "waiting" as const, apart: differs, replaced, unsent: false, choose: false, maySend: false };
      const why = row!.reason ?? "refused", crmSaid = why === "needs" ? new Intl.ListFormat("en").format(line!.asks ?? []) : row!.said;
      const reason = why === "refused" ? `${CRM_NAME[crm]} refused it${crmSaid ? ` (${crmSaid})` : ""}. Try the change in ${CRM_NAME[crm]} to see why` : reasonText(why, crm, crmSaid);
      return { crm, state: "out" as const, reason, apart: differs, replaced, unsent: false, choose: row!.reason === "changed_there" && differs.length > 0, maySend: maySend && why !== "mapped" };
    }
    if (differs.length) return { crm, state: "out" as const, apart: differs, replaced, unsent: true, choose: false, maySend };
    // The next sync takes back a field that follows the CRM.
    return line?.sends.length && !all.length ? { crm, state: "in" as const, apart: [], replaced, unsent: false, choose: false, maySend: false } : null;
  },
});

const ADMINS_MAX = 100, ADMINS_NAMED = 2;
/**
 * What the person who just changed this deal is told once: the CRM it came from doesn't get that, and who can change
 * it. Null when the CRM gets it, or none is connected.
 */
export const staysHere = query({
  args: { streamId: v.string() },
  returns: v.union(v.null(), v.object({
    crm: crmProvider,
    /** Tells one time it wasn't allowed from the next, so turning it off again is said again. */
    since: v.union(v.string(), v.null()),
    /** Allowed, but nothing goes now: why. */
    stopped: v.union(v.string(), v.null()),
    mayAllow: v.boolean(), admins: v.array(v.string()),
  })),
  handler: async (ctx, { streamId }) => {
    const user = await getCurrentUser(ctx);
    const deal = user && await dealOfStream(ctx, user.orgId, streamId);
    const crm = deal && dealCrm(deal);
    if (!user || !deal || !crm || !dealVisible(await accessFor(ctx, user), deal)) return null;
    if (!(await crmConnection(ctx, user.orgId, crm))?.isActive) return null;
    const stop = await dealGrant(ctx, user.orgId, crm);
    if (typeof stop !== "string") return null;
    const last = await ctx.db.query("crmEntryGrants").withIndex("by_orgId_and_provider", (q) => q.eq("orgId", user.orgId).eq("provider", crm)).order("desc").first();
    const members = await ctx.db.query("users").withIndex("by_orgId", (q) => q.eq("orgId", user.orgId)).take(ADMINS_MAX);
    return { crm, since: last?.kinds.includes("deal") ? last._id : null, stopped: stop === "off" ? null : reasonText(stop, crm), mayAllow: user.role === "admin", admins: members.filter((m) => m.role === "admin" && m.isActive !== false).slice(0, ADMINS_NAMED).map((m) => m.name) };
  },
});

/**
 * A person's word on what goes to the deal's CRM. `over`: fields whose value in Canon replaces what the CRM has, each with what
 * they were shown it has. Without any: try again what waits.
 */
export const send = mutation({
  args: { streamId: v.string(), over: v.optional(v.array(v.object({ field: dealField, seen: value }))) },
  returns: v.null(),
  handler: async (ctx, { streamId, over }) => {
    const user = await requireUser(ctx);
    if (await agentClientOf(ctx)) throw new ConvexError("Only a person, signed in to Canon, can send a deal to its CRM.");
    const deal = await dealOfStream(ctx, user.orgId, streamId);
    if (!deal) throw new ConvexError("Deal not found");
    const crm = dealCrm(deal);
    if (!crm || !deal.crmId || deal.archivedAt !== undefined) throw new ConvexError("This deal isn’t in a connected CRM.");
    const name = CRM_NAME[crm];
    const row = await dealRowOf(ctx, streamId);
    const grant = await dealGrant(ctx, user.orgId, crm);
    const line = row && await isSame(ctx, row, crm, deal.crmId, typeof grant === "string" ? null : grant) ? row.deal : undefined;
    const waiting = (line?.intents ?? []).filter((i) => stillSays(deal, i));
    const fields = [...new Set([...waiting.map((i) => i.field), ...(over ?? []).map((o) => o.field)])];
    const access = await requireWriteAccess(ctx, user);
    await requireWritable(ctx, user, access, "deal", "edit", streamId as Id<"canonEntities">, Object.fromEntries(fields.map((f) => [f, dealValue(deal, f)])));
    if (!can(user, "deals.write")) throw new ConvexError("Your role can’t change deals.");
    if (typeof grant === "string") throw new ConvexError(grant === "off" ? `An admin hasn’t allowed deal changes to be written to ${name}.` : `Not written to ${name}: ${reasonText(grant, crm)}.`);
    if (!fields.length) return null;
    if (row?.state === "sending") throw new ConvexError(`It is on its way to ${name}. Look again in a minute.`);
    const connection = await crmConnection(ctx, user.orgId, crm);
    const follows = await followed(ctx, user.orgId, crm), mapped = mappedDealFields(connection?.fieldMappings, crm);
    if (over?.some((o) => follows.includes(o.field))) throw new ConvexError(`An admin set this to always follow ${name}. Change it there.`);
    if (over?.some((o) => mapped.includes(o.field))) throw new ConvexError(`Not written to ${name}: ${reasonText("mapped", crm)}.`);
    const said = saidNow(deal, crm, connection);
    if (over?.length && !said) throw new ConvexError(`Canon hasn’t read this deal since ${name} was connected. Sync ${name}, then look at it again.`);
    const words = await wordsOf(ctx, deal, crm);
    const shown = (await fieldClaimsOf(ctx, user.orgId, streamId)).find((c) => c.provider === crm && c.field === "closeDate")?.value;
    const save = Math.max(0, ...waiting.map((i) => i.save)) + 1;
    const chosen = (over ?? []).map(({ field, seen }): DealIntent => {
      // Where the CRM has no close date, a sync showed the day it read the deal.
      if (!said || (asCanon(words, field, said[field]) !== seen && !(field === "closeDate" && said.closeDate === null && seen === shown))) throw new ConvexError(`${name}’s value changed since. Look at it again.`);
      return { ...intentOf(deal, field), base: said[field], by: user._id, grantId: grant._id, save: waiting.find((i) => i.field === field)?.save ?? save };
    });
    const intents = [
      ...waiting.filter((i) => !chosen.some((c) => c.field === i.field)).map((i) => ({ ...i, by: user._id, grantId: grant._id })),
      ...chosen,
    ];
    const now = Date.now();
    const id = row?._id ?? await ctx.db.insert("crmEntryWrites", { orgId: user.orgId, streamId: streamId as Id<"canonEntities">, kind: "deal", provider: crm, ref: newRef(), by: user._id, grantId: grant._id, state: "waiting", dueAt: now, tries: 0, tick: 0, createdAt: now });
    await step(ctx, (await ctx.db.get(id))!, {
      deal: { crmId: deal.crmId, since: now, intents, sends: row?.deal?.sends ?? [], ...(line?.sent ? { sent: line.sent } : {}) },
      by: user._id, provider: crm, grantId: grant._id, ...(line ? {} : { portal: undefined }), state: "waiting", reason: undefined, said: undefined, tries: 0, dueAt: now,
    }, now);
    return null;
  },
});
