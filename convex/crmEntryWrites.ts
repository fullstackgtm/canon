/**
 * Writes the entries people log in Canon to HubSpot or Salesforce, each at most once, under an admin's standing approval
 * (docs/crm-activity-writeback.md). Everything that decides is a transaction here; the requests are in
 * crmEntryActions.ts. The one request for an entry is recorded (`claim`) before it is made. After a request whose
 * answer is not known nothing here ever makes a second one.
 */
import { ConvexError, v, type Infer } from "convex/values";
import { internalMutation, internalQuery, type QueryCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { survivorOf } from "./canon";
import { requireUser } from "./lib";
import { targetObjectOf } from "./lib/activities";
import { ID } from "./lib/canon/identity";
import { crmConnection, crmProvider, type CrmProvider } from "./lib/crmHistory";
import { normalizeSfId } from "../engine/src/sync/salesforceImport/mapping.ts";
import { DESCRIPTION_MAX, placeOf, salesforceRequest, salesforceTakes, type SalesforceRequest } from "./lib/crmEntriesSalesforce";
import { BODY_MAX, entryKind, entryReason, entryRequest, entryTarget, grantKind, HUBSPOT_BODY, requestDigest, roleKeeping, signEntryGrant, WORDING, type EntryKind, type EntryReason, type EntryRequest, type EntryTarget } from "./lib/crmEntries";
import { allowedSince, entryGrantKey, entryGrantTerms, grantStop, latestGrant, roleRulesOf } from "./lib/crmEntryGrants";
import { again, AGAIN_AFTER, arrived, crmOf, dueAt, LEASE_MS, LOOK_AFTER, LOOK_MS, settle, step } from "./lib/crmEntryQueue";
import { convexObjectStore, view } from "./objects";

type EntryRow = Doc<"crmEntryWrites"> & { kind: EntryKind };
const isEntry = (row: Doc<"crmEntryWrites">): row is EntryRow => row.kind !== "deal";
const EDGES_MAX = 50;
const MERGED_MAX = 20;
const ENTRY_VERSIONS_MAX = 200;

/** The approval, given by the admin who calls crmEntryActions.save. It is checked again here, where it is signed. */
export const approve = internalMutation({
  args: { provider: crmProvider, kinds: v.array(grantKind), portal: v.string(), /** When the connection that was asked was made. */ connectedAt: v.optional(v.number()) },
  returns: v.null(),
  handler: async (ctx, { provider, kinds, portal, connectedAt }) => {
    await requireUser(ctx); // Refuses while they view as another member.
    const { orgId, userId }: { orgId: Id<"organizations">; userId: Id<"users"> } = await ctx.runQuery(internal.crmEntries.approver, { provider, kinds });
    const connection = await crmConnection(ctx, orgId, provider);
    // Salesforce's sign-in doesn't always say which organization it is for. It has just been asked.
    if (provider === "salesforce" && connection?.isActive && connection.connectedAt === connectedAt && connection.externalOrgId !== portal
      && (connection.externalOrgId === undefined || normalizeSfId(connection.externalOrgId) === portal)) {
      await ctx.db.patch(connection._id, { externalOrgId: portal });
      connection.externalOrgId = portal;
    }
    if (!connection?.isActive || connection.externalOrgId !== portal) throw new ConvexError("The connection changed meanwhile. Try again.");
    const key = await entryGrantKey();
    if (!key) throw new ConvexError("This can’t be turned on yet: this Canon has no encryption key set.");
    const now = Date.now();
    const last = await latestGrant(ctx, orgId, provider);
    const continues = last && !(await grantStop(ctx, last)) ? last._id : undefined;
    if (last) await ctx.db.patch(last._id, { revokedAt: now, revokedBy: userId });
    const id = await ctx.db.insert("crmEntryGrants", { orgId, provider, portal, kinds: [...new Set(kinds)], wording: WORDING[provider], createdBy: userId, createdAt: now, signature: "", ...(continues ? { continues } : {}) });
    const grant = (await ctx.db.get(id))!;
    await ctx.db.patch(id, { signature: await signEntryGrant(entryGrantTerms(grant), key) });
    return null;
  },
});

const target = v.object({
  object: entryTarget, id: v.string(),
  /** The Canon record. One merged from several can have several in the CRM. */
  of: v.string(),
  /** What the CRM called it when Canon last read it, when its id is from before this connection and may be another account's. */
  known: v.union(v.null(), v.array(v.string())),
});
type Target = Infer<typeof target>;
const ownerArg = v.object({ id: v.union(v.string(), v.null()), email: v.string() });
type Plan = { stop: EntryReason } | { later: number } | {
  grant: Doc<"crmEntryGrants">; values: Record<string, unknown>; createdAt: number; targets: Target[];
  /** What it is about that the CRM does not have. */
  missing: EntryTarget[];
  by: string; owner: { id: string | null; email: string } | null;
};

/** The ledger stream behind each company and person that only the register knows it of: one a sync made and nobody has edited yet. */
const streamsArg = v.record(v.string(), v.string());

/** The company or person behind a register id, or another record by its stream, as the ledger knows it now. */
async function entityOf(ctx: QueryCtx, orgId: Id<"organizations">, id: string, streams: Record<string, string>): Promise<Doc<"canonEntities"> | null> {
  const streamId = ctx.db.normalizeId("canonEntities", id);
  const provider = targetObjectOf(id) === "account" ? ID.recordAccount : ID.recordContact;
  const named = streamId ?? (await ctx.db.query("canonExternalIds").withIndex("by_orgId_provider_externalId", (q) => q.eq("orgId", orgId).eq("provider", provider).eq("externalId", id)).first())?.entityId
    ?? (streams[id] ? ctx.db.normalizeId("canonEntities", streams[id]) : null);
  const entity = named ? await ctx.db.get(await survivorOf(ctx, named)) : null;
  return entity?.orgId === orgId ? entity : null;
}

/** An entity's records in the CRM, by the ids a sync or import left on it or on what was merged into it. */
async function recordsIn(ctx: QueryCtx, crm: CrmProvider, connectedAt: number, entity: Doc<"canonEntities">, object: EntryTarget): Promise<Target[]> {
  const orgId = entity.orgId;
  const of = entity._id;
  const names = (values: Array<string | undefined>) => values.flatMap((x) => (x?.trim() ? [x.trim().toLowerCase()] : []));
  if (object === "deal") {
    const id = ctx.db.normalizeId("deals", entity.projectionId);
    const deal = id && await ctx.db.get(id);
    if (!deal || deal.crmProvider !== crm || !deal.crmId) return [];
    return [{ object, of, id: deal.crmId, known: deal._creationTime >= connectedAt ? null : names([deal.name]) }];
  }
  const merged = await ctx.db.query("canonEntities").withIndex("by_orgId_mergedInto", (q) => q.eq("orgId", orgId).eq("mergedInto", entity._id)).take(MERGED_MAX);
  const ids = (await Promise.all([entity, ...merged].map((e) => ctx.db.query("canonExternalIds").withIndex("by_entityId", (q) => q.eq("entityId", e._id)).take(EDGES_MAX)))).flat();
  const provider = object === "account" ? ID.crmAccount(crm) : ID.crmContact(crm);
  return Promise.all(ids.filter((x) => x.provider === provider && (crm === "hubspot" || object === "account" || x.externalId.startsWith("003"))).map(async (link) => {
    const at = { object, of, id: link.externalId };
    if (link._creationTime >= connectedAt) return { ...at, known: null };
    if (object === "account") {
      const row = await ctx.db.query("crmAccounts").withIndex("by_orgId_crmId", (q) => q.eq("orgId", orgId).eq("crmId", link.externalId)).first();
      return { ...at, known: names([row?.name, row?.domain]) };
    }
    const row = await ctx.db.query("crmContacts").withIndex("by_orgId_crmId", (q) => q.eq("orgId", orgId).eq("crmId", link.externalId)).first();
    return { ...at, known: names([row?.email, [row?.firstName, row?.lastName].filter(Boolean).join(" ")]) };
  }));
}

/** The ids of the records an entry is about. */
async function aboutOf(ctx: QueryCtx, row: Doc<"crmEntryWrites">, values: Record<string, unknown>): Promise<Set<string>> {
  const edges = await ctx.db.query("associations")
    .withIndex("by_orgId_association_fromId_toId", (q) => q.eq("orgId", row.orgId).eq("association", "activity_target").eq("fromId", row.streamId)).take(EDGES_MAX);
  return new Set([...edges.filter((e) => e.active).map((e) => e.toId), ...[values.accountId, values.contactId, values.dealId].filter((x): x is string => typeof x === "string" && x !== "")]);
}

/** The companies and people a waiting entry is about whose stream only the register can tell. */
export const unbound = internalQuery({
  args: { id: v.id("crmEntryWrites") },
  returns: v.union(v.null(), v.object({ orgId: v.id("organizations"), account: v.array(v.string()), contact: v.array(v.string()) })),
  handler: async (ctx, { id }) => {
    const row = await ctx.db.get(id);
    if (row?.state !== "waiting" || !isEntry(row)) return null;
    const entry = await view(ctx, row.orgId, row.streamId, ENTRY_VERSIONS_MAX, new Map());
    const out = { orgId: row.orgId, account: [] as string[], contact: [] as string[] };
    for (const about of entry ? await aboutOf(ctx, row, entry.values as Record<string, unknown>) : []) {
      if (/^(acc|con)_/.test(about) && !(await entityOf(ctx, row.orgId, about, {}))) out[targetObjectOf(about) === "account" ? "account" : "contact"].push(about);
    }
    return out;
  },
});

/** What would be written for an entry as everything stands now, or why nothing is. */
async function planOf(ctx: QueryCtx, row: EntryRow, streams: Record<string, string>): Promise<Plan> {
  const { orgId, kind } = row;
  const crm = crmOf(row);
  const grant = await latestGrant(ctx, orgId, crm);
  if (!grant?.kinds.includes(kind)) return { stop: "off" };
  const stopped = await grantStop(ctx, grant);
  if (stopped) return { stop: stopped };
  if (!(await allowedSince(ctx, grant, row.grantId, kind))) return { stop: "off" };
  const entry = await view(ctx, orgId, row.streamId, ENTRY_VERSIONS_MAX, new Map());
  if (!entry || entry.lifecycle.status !== "active") return { stop: "deleted" };
  const versions = await ctx.db.query("ledgerEntries").withIndex("by_streamId_version", (q) => q.eq("streamId", row.streamId)).take(ENTRY_VERSIONS_MAX);
  if (row.notAllTheirs || !entry.complete || versions.length === ENTRY_VERSIONS_MAX || versions.some((e) => e.actor.kind !== "user" || e.via || !e.source.ref.startsWith("user:"))) return { stop: "agent" };
  const values = entry.values as Record<string, unknown>;
  const due = kind === "meeting" ? dueAt(kind, values, 0) : 0;
  if (due > Date.now()) return { later: due };

  const about = await aboutOf(ctx, row, values);
  const connectedAt = (await crmConnection(ctx, orgId, crm))?.connectedAt ?? Infinity;
  const objects = new Set<string>();
  const targets: Target[] = [];
  const missing: EntryTarget[] = [];
  for (const id of about) {
    const entity = await entityOf(ctx, orgId, id, streams);
    const object = entity ? (entity.entityType === "opportunity" ? "deal" : entity.entityType) : id.startsWith("acc_") || id.startsWith("con_") ? targetObjectOf(id) : null;
    // Something this can't judge: a module's own record, or one that is gone.
    if (!object) return { stop: "only_canon" };
    objects.add(object);
    if (object !== "account" && object !== "contact" && object !== "deal") continue;
    const found = entity ? await recordsIn(ctx, crm, connectedAt, entity, object) : [];
    if (!found.length) missing.push(object);
    targets.push(...found.filter((f) => !targets.some((t) => t.object === object && t.id === f.id)));
  }
  if (roleKeeping(await roleRulesOf(ctx, orgId), kind, [...objects])) return { stop: "role" };
  if (!targets.length) return { stop: "no_match" };
  const by = await ctx.db.get(row.by);
  const ownerId = typeof values.ownerId === "string" ? ctx.db.normalizeId("users", values.ownerId) : null;
  const owner = ownerId && await ctx.db.get(ownerId);
  return {
    grant, values, createdAt: row.createdAt, targets, missing, by: by?.name ?? "a colleague",
    owner: owner?.email && (owner.crmOwnerId || crm === "salesforce") ? { id: owner.crmOwnerId ?? null, email: owner.email.trim().toLowerCase() } : null,
  };
}

/** What to read in the CRM before an entry is claimed. Null when it isn't waiting; the claim says why nothing is written. */
export const toRead = internalQuery({
  args: { id: v.id("crmEntryWrites"), streams: streamsArg },
  returns: v.union(v.null(), v.object({ orgId: v.id("organizations"), provider: crmProvider, kind: entryKind, portal: v.string(), targets: v.array(target), owner: v.union(v.null(), ownerArg) })),
  handler: async (ctx, { id, streams }) => {
    const row = await ctx.db.get(id);
    if (row?.state !== "waiting" || !isEntry(row)) return null;
    const plan = await planOf(ctx, row, streams);
    return "grant" in plan ? { orgId: row.orgId, provider: crmOf(row), kind: row.kind, portal: plan.grant.portal, targets: plan.targets, owner: plan.owner } : null;
  },
});

/**
 * Take a waiting entry, just before its one request: everything is judged again, the request is bound to the approval,
 * and the row says it is being sent. Of two workers only one gets the request. `found` are the records the CRM has.
 */
export const claim = internalMutation({
  args: {
    id: v.id("crmEntryWrites"), portal: v.string(), ownerId: v.union(v.string(), v.null()), streams: streamsArg,
    /** The entry's owner when the CRM was read. */
    owner: v.optional(ownerArg),
    found: v.array(v.object({ object: entryTarget, id: v.string(), now: v.string(), accountId: v.optional(v.string()) })),
    /** How this Salesforce organization takes a task or event. */
    takes: v.optional(salesforceTakes),
    /** Why the CRM would not take it, as reading it showed. */
    stop: v.optional(entryReason),
  },
  returns: v.union(v.null(), v.object({
    sentAt: v.number(), object: v.string(),
    properties: v.record(v.string(), v.union(v.string(), v.number(), v.boolean())), on: v.array(v.object({ id: v.string(), typeId: v.number() })),
  })),
  handler: async (ctx, a) => {
    const row = await ctx.db.get(a.id);
    if (row?.state !== "waiting" || !isEntry(row)) return null;
    const plan = await planOf(ctx, row, a.streams);
    const now = Date.now();
    if ("later" in plan) { await step(ctx, row, { dueAt: plan.later, tries: 0 }, plan.later); return null; }
    if ("stop" in plan) { await settle(ctx, row, plan.stop); return null; }
    // Nothing was read, as something stood in the way until a moment ago: `advance` comes back.
    if (!a.portal) return null;
    if (a.portal !== plan.grant.portal) { await settle(ctx, row, "portal"); return null; }
    const on = plan.targets.flatMap((t) => a.found.filter((f) => f.object === t.object && f.id === t.id).map((f) => ({ object: t.object, id: f.now, ...(f.accountId ? { accountId: f.accountId } : {}) }))).filter((t, i, all) => all.findIndex((x) => x.object === t.object && x.id === t.id) === i);
    if (!on.length) { await settle(ctx, row, "no_match"); return null; }
    const crm = crmOf(row);
    // Given to somebody else since Salesforce was read: `advance` comes back and reads again.
    if (crm === "salesforce" && (a.owner?.email !== plan.owner?.email || a.owner?.id !== plan.owner?.id)) return null;
    if (a.stop) { await settle(ctx, row, a.stop); return null; }
    const entry = { kind: row.kind, values: plan.values, createdAt: plan.createdAt, by: plan.by, ref: row.ref, on };
    let request: EntryRequest | SalesforceRequest;
    if (crm === "hubspot") request = entryRequest({ ...entry, ...(a.ownerId && a.ownerId === plan.owner?.id ? { ownerId: a.ownerId } : {}) });
    else if (a.takes) request = salesforceRequest({ ...entry, takes: a.takes, ...(a.ownerId && plan.owner ? { ownerId: a.ownerId } : {}) });
    else return null;
    if (String(request.properties[crm === "hubspot" ? HUBSPOT_BODY[row.kind] : "Description"]).length > (crm === "hubspot" ? BODY_MAX : DESCRIPTION_MAX)) { await settle(ctx, row, "too_long"); return null; }
    const key = await entryGrantKey();
    if (!key) { await settle(ctx, row, "reapprove"); return null; }
    const there = new Set(plan.targets.filter((t) => a.found.some((f) => f.object === t.object && f.id === t.id)).map((t) => t.of));
    const off = plan.targets.filter((t) => !there.has(t.of)).map((t) => t.object);
    // Salesforce shows an entry on one person and one other record: what it has, and the entry is not on.
    const shown = crm === "salesforce" ? placeOf(on) : null;
    const onOf = (of: string) => plan.targets.filter((t) => t.of === of).flatMap((t) => a.found.filter((f) => f.object === t.object && f.id === t.id));
    const notOn = shown ? plan.targets.filter((t) => there.has(t.of) && !onOf(t.of).some((f) => shown.shows(f.now))).map((t) => t.object) : [];
    await step(ctx, row, {
      state: "sending", sentAt: now, portal: plan.grant.portal, grantId: plan.grant._id, reason: undefined, said: undefined,
      digest: await requestDigest(key, plan.grant.signature, plan.grant.portal, row.streamId, request),
      leftOff: [...new Set([...plan.missing, ...off])], notOn: [...new Set(notOn)],
    }, now + LEASE_MS);
    return { sentAt: now, ...request };
  },
});

/** The CRM's answer to the request claimed at `sentAt`. */
export const answered = internalMutation({
  args: {
    id: v.id("crmEntryWrites"), sentAt: v.number(),
    answer: v.union(v.literal("written"), v.literal("later"), v.literal("refused"), v.literal("not_allowed"), v.literal("unknown")),
    /** The CRM's id for it. */
    crmId: v.optional(v.string()),
    /** Why it was refused, and the CRM's own words. */
    reason: v.optional(entryReason), said: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, a) => {
    const row = await ctx.db.get(a.id);
    if (!row || row.sentAt !== a.sentAt || row.state === "written") return null;
    // An answer that says it is there counts whenever it comes. Any other only while the claim still stands.
    if (a.answer === "written" && a.crmId) {
      await arrived(ctx, convexObjectStore(ctx), row, a.crmId);
      return null;
    }
    if (row.state !== "sending") return null;
    if (a.answer === "later") await again(ctx, row);
    else if (a.answer === "refused" || a.answer === "not_allowed") await settle(ctx, row, a.reason ?? a.answer, a.said);
    else await step(ctx, row, { state: "checking", tries: 0 }, Date.now() + LOOK_AFTER[0]);
    return null;
  },
});

/** The next step of a row, unless a later one was scheduled since. */
export const advance = internalMutation({
  args: { id: v.id("crmEntryWrites"), tick: v.number() },
  returns: v.null(),
  handler: async (ctx, { id, tick }) => {
    const row = await ctx.db.get(id);
    if (!row || row.tick !== tick) return null;
    const now = Date.now();
    if (row.state === "waiting") {
      // Reading the CRM can fail, or the worker can die, before anything is claimed: then this comes back.
      const wait = AGAIN_AFTER[row.tries];
      if (wait === undefined) { await settle(ctx, row, "unreachable"); return null; }
      await step(ctx, row, { tries: row.tries + 1 }, now + LEASE_MS + wait);
      if (row.kind === "deal") await ctx.scheduler.runAfter(0, internal.crmDealActions.send, { id, tick: row.tick + 1 });
      else await ctx.scheduler.runAfter(0, internal.crmEntryActions.send, { id });
    } else if (row.state === "sending" && row.kind === "deal") {
      // Setting a value twice is harmless, so a deal is compared again and nothing has to be found.
      await again(ctx, row);
    } else if (row.state === "sending") {
      // The worker died, before or after the CRM got it.
      await step(ctx, row, { state: "checking", tries: 0 }, now);
    } else if (row.state === "checking") {
      const next = LOOK_AFTER[row.tries + 1];
      if (row.tries >= LOOK_AFTER.length) { await step(ctx, row, { state: "unsure" }, null); return null; }
      await step(ctx, row, { tries: row.tries + 1 }, now + (next ?? LOOK_MS));
      await ctx.scheduler.runAfter(0, internal.crmEntryActions.look, { id });
    }
    return null;
  },
});

/** What to look for in the CRM: an entry whose request got no clear answer. */
export const toFind = internalQuery({
  args: { id: v.id("crmEntryWrites") },
  returns: v.union(v.null(), v.object({ orgId: v.id("organizations"), provider: crmProvider, portal: v.string(), kind: entryKind, ref: v.string(), sentAt: v.number() })),
  handler: async (ctx, { id }) => {
    const row = await ctx.db.get(id);
    return row?.state === "checking" && isEntry(row) && row.sentAt !== undefined && row.portal ? { orgId: row.orgId, provider: crmOf(row), portal: row.portal, kind: row.kind, ref: row.ref, sentAt: row.sentAt } : null;
  },
});
