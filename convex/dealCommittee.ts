import { memberInOrg } from "./lib";
/**
 * A deal's people and their roles (CP3b, docs/account-plays.md): each is a
 * `deal_contact` edge from the deal's stream to a contact's register id,
 * labelled with the role (lib/objects/associations.ts).
 *
 * Before edges, #225 kept the committee in `dealContacts`. Until a deal has
 * its first edge, reads show those rows, and the first change to the deal's
 * people turns them into edges in the same transaction; `migrateDealContacts`
 * converts the rest. Nothing writes `dealContacts` any more. It is dropped
 * once every deployment has migrated.
 */
import { can } from "./lib/capabilities";
import { ConvexError, v } from "convex/values";
import { action, internalMutation, internalQuery, type ActionCtx, type MutationCtx, type QueryCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { dealsOfCompany } from "./deals";
import { callerClient, requireCaller } from "./records";
import { hiddenFields, isRestricted, may, ownerScope, refuseHiddenUse, seesDealCompany, type Access } from "./lib/access";
import { accessFor, dealVisible, requireWriteAccess } from "./permissions";
import { edgeStore, mergedRecords, peopleOfCompany, rowsById } from "./associations";
import { survivorOf } from "./canon";
import { registerIdOf, registerStreamOf } from "./objects";
import { undoRemoved } from "./lib/importUndo";
import { mergedAway, mergedAwayEntity, mergedAwayMessage } from "./lib/mergedAway";
import { applyEdgeCommand, EDGES_PER_RECORD_MAX, seedDealRoles, type EdgeResult, type LegacyDealRole, type StoredDisagreement } from "./lib/objects/associations";
import { DEAL_ROLES, type DealRole } from "./lib/objects/registry";
import type { RecordClient } from "./lib/recordClient";
import { PEOPLE_FILTER_DEAL_BATCH } from "./lib/peopleFilterClient";

/** Rows one deal's legacy committee held (#225's cap). */
const LEGACY_MAX = 50;
/** Legacy rows one migration batch reads. */
const MIGRATE_BATCH = 100;

/**
 * When a deal was lost. Closed in Canon: when someone last said how it closed. Otherwise `closedAt` is when Canon heard
 * of it, which for an imported deal can be years after its close date; the two days cover any time zone.
 */
const lostWhen = (d: Doc<"deals">) => d.closing?.at ?? Math.min(d.closedAt ?? 0, (Date.parse(d.closeDate) || Infinity) + 2 * 86_400_000);

const roleValidator = v.union(...DEAL_ROLES.map((r) => v.literal(r)));
const outcomeOf = (d: Doc<"deals">) => (d.isClosed ? (d.isWon ? "won" : "lost") : "open") as "open" | "won" | "lost";

/** The deal a record page's stream projects, in the caller's org. */
export async function dealOfStream(ctx: QueryCtx, orgId: Id<"organizations">, streamId: string): Promise<Doc<"deals"> | null> {
  const id = ctx.db.normalizeId("canonEntities", streamId);
  const entity = id ? await ctx.db.get(id) : null;
  if (!entity || entity.orgId !== orgId || entity.projectionTable !== "deals") return null;
  const dealId = ctx.db.normalizeId("deals", entity.projectionId);
  const deal = dealId ? await ctx.db.get(dealId) : null;
  return deal && deal.orgId === orgId ? deal : null;
}

/** Admins and managers edit any deal (the Deals page's rule); a rep edits the people of a deal they own. */
export function mayEdit(user: Doc<"users">, deal: Doc<"deals">): boolean {
  return can(user, "deals.write") || deal.primaryRepId === user._id;
}

const legacyRows = (ctx: QueryCtx, dealId: Id<"deals">) =>
  ctx.db.query("dealContacts").withIndex("by_dealId", (q) => q.eq("dealId", dealId)).take(LEGACY_MAX);

const asLegacy = (r: Doc<"dealContacts">): LegacyDealRole => ({ contactId: r.contactId, role: r.slot, reason: r.reason ?? null, setBy: r.setBy, at: r.updatedAt });

/** A deal's roles from before edges (`dealContacts` rows), which seed its first edges (seedDealRoles). */
export const legacyRolesOf = async (ctx: QueryCtx, dealId: Id<"deals">) => (await legacyRows(ctx, dealId)).map(asLegacy);

/** One person on a deal. `snapshot` is the name and title a legacy row kept, for a contact the register no longer lists. */
type Member = { contactId: string; role: DealRole; reason: string | null; snapshot: { name: string; title: string | null } | null };

async function committeeRows(
  ctx: QueryCtx, orgId: Id<"organizations">, deal: Doc<"deals">, streamId: string, limit = EDGES_PER_RECORD_MAX,
): Promise<{ active: boolean; member: Member }[]> {
  const edges = await ctx.db.query("associations")
    .withIndex("by_orgId_association_fromId_toId", (q) => q.eq("orgId", orgId).eq("association", "deal_contact").eq("fromId", streamId))
    .take(limit);
  if (edges.length) {
    return edges.sort((a, b) => a.createdAt - b.createdAt)
      .map((e) => ({ active: e.active, member: { contactId: e.toId, role: e.label as DealRole, reason: e.reason ?? null, snapshot: null } }));
  }
  return (await legacyRows(ctx, deal._id)).map((r) => ({
    active: true, member: { contactId: r.contactId, role: r.slot, reason: r.reason ?? null, snapshot: { name: r.contactName, title: r.title ?? null } },
  }));
}

/** A deal's people: its active edges, or its legacy rows while it has no edge at all. */
export async function membersOf(ctx: QueryCtx, orgId: Id<"organizations">, deal: Doc<"deals">, streamId: string): Promise<Member[]> {
  const rows = await committeeRows(ctx, orgId, deal, streamId);
  return rows.filter((r) => r.active).map((r) => r.member);
}

/** Null when the merge chain or the survivor's register id is beyond the lookup limit. */
export async function currentRecord(ctx: QueryCtx, orgId: Id<"organizations">, object: "account" | "contact", id: string) {
  const merged = await mergedAwayEntity(ctx, orgId, object, id);
  if (!merged) return id;
  const survivor = await ctx.db.get(await survivorOf(ctx, merged._id));
  return survivor && !survivor.mergedInto && survivor.orgId === orgId && survivor.entityType === object
    ? await registerIdOf(ctx, survivor, object) : null;
}
export const currentContact = (ctx: QueryCtx, orgId: Id<"organizations">, contactId: string) => currentRecord(ctx, orgId, "contact", contactId);

/** The company or person each of these ids is now, for those merged into another. */
export const survivors = internalQuery({
  args: { orgId: v.id("organizations"), object: v.union(v.literal("account"), v.literal("contact")), ids: v.array(v.string()) },
  handler: async (ctx, { orgId, object, ids }): Promise<Array<[string, string]>> =>
    (await Promise.all(ids.map(async (id): Promise<[string, string]> => [id, await currentRecord(ctx, orgId, object, id) ?? id]))).filter(([id, now]) => id !== now),
});

/** Every register id that names this person: their own, and those of the people merged into them. */
export async function contactNames(ctx: QueryCtx, orgId: Id<"organizations">, contactId: string): Promise<string[]> {
  const names = [contactId], root = await registerStreamOf(ctx, orgId, "contact", contactId);
  if (root) for await (const child of mergedRecords(ctx, orgId, root)) names.push(...[await registerIdOf(ctx, child, "contact")].flatMap((id) => id ?? []));
  return names;
}

export async function archivedContact(ctx: QueryCtx, orgId: Id<"organizations">, contactId: string) {
  const stream = await registerStreamOf(ctx, orgId, "contact", contactId);
  if (!stream) return false;
  const entry = await ctx.db.query("ledgerEntries").withIndex("by_streamId_kind_version", (q) =>
    q.eq("streamId", stream).eq("body.kind", "lifecycle")).order("desc").first();
  return entry?.body.kind === "lifecycle" && (entry.body.op === "delete" || entry.body.op === "erase");
}

/** A deal's people with merged ones under their survivor. People no merge touched read exactly as `membersOf` lists them.
 * A merged person's place goes to the survivor, unless the survivor was removed or stands on the deal in another role.
 * An unresolved merge reserves its place so a later holder cannot take its message. */
export async function currentMembers(ctx: QueryCtx, orgId: Id<"organizations">, deal: Doc<"deals">, streamId: string): Promise<(Member & { unavailable?: boolean })[]> {
  const rows = await committeeRows(ctx, orgId, deal, streamId, EDGES_PER_RECORD_MAX + 1);
  // A partial list could miss the survivor's removal, so a merged person's place stays unresolved in it.
  const partial = rows.length > EDGES_PER_RECORD_MAX;
  const active = rows.filter((r) => r.active);
  const ids = await Promise.all(active.map(({ member }) => currentContact(ctx, orgId, member.contactId)));
  const seen = new Set<string>();
  const members = active.flatMap(({ member }, i) => {
    const contactId = ids[i];
    const moved = contactId !== member.contactId;
    if (!contactId || (partial && moved)) return [{ ...member, snapshot: null, unavailable: true }];
    const own = moved ? rows.filter((r) => r.member.contactId === contactId) : [];
    const same = own.find((r) => r.active && r.member.role === member.role);
    const key = `${contactId}:${member.role}`;
    if (seen.has(key) || (own.length && !same)) return [];
    seen.add(key);
    return [moved ? same?.member ?? { ...member, contactId, snapshot: null } : member];
  });
  const archived = await Promise.all(members.map((m) => archivedContact(ctx, orgId, m.contactId)));
  return members.filter((_, i) => !archived[i]);
}

const streamOfDeal = async (ctx: QueryCtx, orgId: Id<"organizations">, dealId: Id<"deals">) =>
  (await ctx.db.query("canonEntities").withIndex("by_orgId_projectionId", (q) => q.eq("orgId", orgId).eq("projectionId", dealId)).first())?._id ?? null;

/** The caller's access (records.callerContext), when the read is a person's: their deals only (CP14). */
const accessArg = v.optional(v.any());
const sees = (access: unknown, deal: Doc<"deals">) => !access || dealVisible(access as Access, deal);

export const dealPeople = internalQuery({
  args: { orgId: v.id("organizations"), userId: v.id("users"), streamId: v.string(), access: accessArg },
  handler: async (ctx, args) => {
    const user = await memberInOrg(ctx, args.userId, args.orgId);
    const deal = user ? await dealOfStream(ctx, args.orgId, args.streamId) : null;
    if (!user || !deal || !sees(args.access, deal)) return null;
    const access = await accessFor(ctx, user);
    if (!dealVisible(access, deal)) return null;
    // Every read of a deal's people passes here, so its Account stays hidden wherever the caller's role hides it.
    const companyHidden = !seesDealCompany(access) || Boolean(args.access && !seesDealCompany(args.access as Access));
    return { companyId: companyHidden ? null : deal.companyId ?? null, companyHidden, canEdit: mayEdit(user, deal) && may(access, "deal", "edit"), members: await currentMembers(ctx, args.orgId, deal, args.streamId) };
  },
});

/** The people on each of these deals, none where the caller doesn't see it: one read for a list, not one a deal. */
export const peopleOnEach = internalQuery({
  args: { orgId: v.id("organizations"), userId: v.id("users"), streams: v.array(v.string()), access: v.any() },
  handler: async (ctx, args) => {
    if (args.streams.length > PEOPLE_FILTER_DEAL_BATCH) throw new ConvexError("Too many deals to read at once");
    const user = await memberInOrg(ctx, args.userId, args.orgId);
    if (!user) return args.streams.map(() => []);
    const access = await accessFor(ctx, user);
    return Promise.all(args.streams.map(async (stream) => {
      const deal = await dealOfStream(ctx, args.orgId, stream);
      return deal && sees(args.access, deal) && dealVisible(access, deal) ? currentMembers(ctx, args.orgId, deal, stream) : [];
    }));
  },
});

/** Match People against current membership of the same scoped opportunities that matched the record-service query. */
export const filterMemberIds = internalQuery({
  args: { orgId: v.id("organizations"), streams: v.array(v.string()), accesses: v.array(v.any()) },
  returns: v.array(v.string()),
  handler: async (ctx, { orgId, streams, accesses }) => {
    if (streams.length > PEOPLE_FILTER_DEAL_BATCH || !accesses.length) throw new ConvexError("Invalid opportunity membership request");
    const members = await Promise.all(streams.map(async (stream) => {
      const deal = await dealOfStream(ctx, orgId, stream);
      if (!deal || deal.archivedAt !== undefined || !accesses.every((a) => dealVisible(a as Access, deal))) return [];
      return membersOf(ctx, orgId, deal, stream);
    }));
    return [...new Set(members.flat().map((member) => member.contactId))];
  },
});

export type ContactDeal = { streamId: string; name: string; stage: string | null; outcome: "open" | "won" | "lost"; role: DealRole };

/** The deals a contact is on, with their role on each. Legacy rows show once migrated. */
export const dealsOfContact = internalQuery({
  args: { orgId: v.id("organizations"), contactId: v.string(), access: accessArg },
  handler: async (ctx, args): Promise<ContactDeal[]> => {
    const edges = await ctx.db.query("associations")
      .withIndex("by_orgId_association_toId", (q) => q.eq("orgId", args.orgId).eq("association", "deal_contact").eq("toId", args.contactId))
      .take(EDGES_PER_RECORD_MAX);
    const rows = await Promise.all(edges.filter((e) => e.active).map(async (e) => {
      const deal = await dealOfStream(ctx, args.orgId, e.fromId);
      return deal && deal.archivedAt === undefined && sees(args.access, deal) ? [{ streamId: e.fromId, name: deal.name, stage: deal.stage ?? null, outcome: outcomeOf(deal), role: e.label as DealRole }] : [];
    }));
    return rows.flat();
  },
});

/**
 * When each of these people's last deal was lost, for whoever has no open deal, their own or their company's, and won
 * none since. Their deals are the ones they are on, and those of their company that name nobody: a colleague's deal is
 * not theirs, and a company that has bought is not given up on for one that names nobody.
 */
export const lostAtOf = internalQuery({
  args: {
    orgId: v.id("organizations"), access: v.any(),
    people: v.array(v.object({ contactId: v.string(), company: v.optional(v.object({ companyId: v.string(), domain: v.optional(v.string()), stream: v.optional(v.string()) })) })),
  },
  returns: v.array(v.union(v.number(), v.null())),
  handler: async (ctx, { orgId, access, people }): Promise<Array<number | null>> => {
    const hidden = hiddenFields(access as Access, "deal");
    if (!may(access as Access, "deal", "read") || hidden.includes("isClosed") || hidden.includes("isWon")) return people.map(() => null);
    /** A company's lost deals that name nobody; "open" while one of its deals is. */
    const lostBy = async (company: { companyId: string; domain?: string; stream?: string }): Promise<Doc<"deals">[] | "open"> => {
      const deals = (await dealsOfCompany(ctx, orgId, company, access as Access)).filter((d) => sees(access, d));
      if (deals.some((d) => !d.isClosed)) return "open";
      if (deals.some((d) => d.isWon)) return [];
      return (await Promise.all(deals.map(async (d) => {
        const stream = await streamOfDeal(ctx, orgId, d._id);
        return stream && (await membersOf(ctx, orgId, d, stream)).length ? [] : [d];
      }))).flat();
    };
    const companies = new Map<string, ReturnType<typeof lostBy>>();
    return Promise.all(people.map(async ({ contactId, company }) => {
      if (company && !hidden.includes("companyId") && !companies.has(company.companyId)) companies.set(company.companyId, lostBy(company));
      const [edges, theirs = []] = await Promise.all([
        ctx.db.query("associations").withIndex("by_orgId_association_toId", (q) => q.eq("orgId", orgId).eq("association", "deal_contact").eq("toId", contactId)).take(EDGES_PER_RECORD_MAX),
        company && companies.get(company.companyId),
      ]);
      if (theirs === "open") return null;
      const own = (await Promise.all(edges.filter((e) => e.active).map((e) => dealOfStream(ctx, orgId, e.fromId)))).flatMap((d) => (d && d.archivedAt === undefined && sees(access, d) ? [d] : []));
      if (own.some((d) => !d.isClosed)) return null;
      const last = [...own, ...theirs].sort((a, b) => lostWhen(b) - lostWhen(a))[0];
      return last && !last.isWon ? lostWhen(last) : null;
    }));
  },
});

export const companyRoles = internalQuery({
  args: { orgId: v.id("organizations"), companyId: v.string(), domain: v.optional(v.string()), stream: v.optional(v.string()), access: accessArg },
  handler: async (ctx, args) => {
    const deals = (await dealsOfCompany(ctx, args.orgId, args, args.access as Access | undefined)).filter((d) => sees(args.access, d));
    const rows = await Promise.all(deals.map(async (d) => {
      const streamId = await streamOfDeal(ctx, args.orgId, d._id);
      const members = streamId ? await membersOf(ctx, args.orgId, d, streamId) : (await legacyRows(ctx, d._id)).map((r) => ({
        contactId: r.contactId, role: r.slot as DealRole, reason: null, snapshot: { name: r.contactName, title: r.title ?? null },
      }));
      return members.map((m) => ({ ...m, dealName: d.name, dealStreamId: streamId, outcome: outcomeOf(d), closeDate: d.closeDate }));
    }));
    return rows.flat();
  },
});

const command = v.union(
  v.object({ op: v.literal("setRole"), contactId: v.string(), role: roleValidator, reason: v.optional(v.string()) }),
  v.object({ op: v.literal("removeFromDeal"), contactId: v.string() }),
);
const edgeResult = v.union(
  v.object({ status: v.union(v.literal("applied"), v.literal("unchanged")) }),
  v.object({ status: v.literal("invalid"), message: v.string() }),
);

type DealPeopleCommand = { op: "setRole"; contactId: string; role: DealRole; reason?: string } | { op: "removeFromDeal"; contactId: string };

/**
 * One person's change to a deal's people, in one transaction; a deal still on legacy rows is converted first. With
 * `crm`, the change is a CRM's role the person takes (useCrmRole): written with that CRM record as its source while
 * the CRM still says it, so the role is the CRM's again, and the claim is no longer kept.
 */
export const apply = internalMutation({
  args: { orgId: v.id("organizations"), userId: v.id("users"), streamId: v.string(), command, crm: v.optional(v.string()) },
  returns: edgeResult,
  handler: (ctx, args): Promise<EdgeResult> => changeDealPeople(ctx, args.orgId, args.userId, args.streamId, args.command, args.crm),
});

/** `apply`, the one writer of a person's change to a deal's people: the deal page's actions and the deal's methods (objects.call). */
export async function changeDealPeople(
  ctx: MutationCtx, orgId: Id<"organizations">, userId: Id<"users">, streamId: string, cmd: DealPeopleCommand, crm?: string, scope?: Access,
): Promise<EdgeResult> {
  const user = await memberInOrg(ctx, userId, orgId);
  const deal = user ? await dealOfStream(ctx, orgId, streamId) : null;
  if (!user || !deal) throw new ConvexError("Deal not found");
  const access = scope ?? await requireWriteAccess(ctx, user);
  if (!dealVisible(access, deal) || !may(access, "deal", "edit") || !mayEdit(user, deal)) {
    throw new ConvexError("Only admins, managers and the deal's owner can change its people");
  }
  const store = edgeStore(ctx);
  await seedDealRoles(store, orgId, streamId, (await legacyRows(ctx, deal._id)).map(asLegacy));
  const { contactId } = cmd;
  const claimId = crm ? ctx.db.normalizeId("parentDisagreements", crm) : null;
  const claim = claimId ? await ctx.db.get(claimId) : null;
  if (crm && (!claim || claim.orgId !== orgId || claim.association !== "deal_contact" || claim.accountId !== streamId
    || claim.crmParentId !== contactId || cmd.op !== "setRole" || claim.crmLabel !== cmd.role)) {
    return { status: "invalid", message: "What the CRM says changed. Reload the page." };
  }
  // A person merged a moment ago still lists in the register: a role on them would hang off a record no read shows.
  if (cmd.op === "setRole" && (await mergedAway(ctx, orgId, "contact", [contactId])).length) return { status: "invalid", message: mergedAwayMessage(contactId) };
  const source = claim ? { kind: claim.provider, ref: claim.crmRef } : { kind: "user" as const, ref: `user:${userId}` };
  const edgeCtx = { orgId, source, actor: { kind: "user" as const, id: userId }, now: Date.now() };
  // Seeding after a merge leaves only the original link. Give the survivor its own removal without changing undo's link.
  if (cmd.op === "removeFromDeal" && !await store.findEdge(orgId, "deal_contact", streamId, contactId)
    && (await currentMembers(ctx, orgId, deal, streamId)).some((m) => m.contactId === contactId)) {
    const added = await applyEdgeCommand(store, edgeCtx, { op: "setRole", dealId: streamId, contactId, role: "involved" });
    if (added.status === "invalid") return added;
  }
  const result = await applyEdgeCommand(store, edgeCtx, cmd.op === "setRole"
    ? { op: "setRole", dealId: streamId, contactId, role: cmd.role, ...(cmd.reason ? { reason: cmd.reason } : {}) }
    : { op: "removeFromDeal", dealId: streamId, contactId });
  if (claim && result.status !== "invalid") await ctx.db.delete(claim._id);
  return result;
}

/**
 * Put several people on a deal in their roles, as `apply` does one at a time (a CSV import's Contacts column). A deal
 * still on legacy rows is converted first. Returns the people it changed; a refusal comes back as `error`.
 */
export async function setDealRoles(
  ctx: MutationCtx, orgId: Id<"organizations">, userId: Id<"users">, streamId: string, members: ReadonlyArray<{ contactId: string; role: DealRole; keep?: true }>,
): Promise<{ changed: number; error: string | null }> {
  const user = await memberInOrg(ctx, userId, orgId);
  const deal = user ? await dealOfStream(ctx, orgId, streamId) : null;
  if (!user || !deal) return { changed: 0, error: "Deal not found" };
  const access = await accessFor(ctx, user);
  if (!dealVisible(access, deal) || !may(access, "deal", "edit") || !mayEdit(user, deal)) {
    return { changed: 0, error: "Only admins, managers and the deal's owner can change its people" };
  }
  const store = edgeStore(ctx);
  await seedDealRoles(store, orgId, streamId, (await legacyRows(ctx, deal._id)).map(asLegacy));
  const edgeCtx = { orgId, source: { kind: "user" as const, ref: `user:${userId}` }, actor: { kind: "user" as const, id: userId }, now: Date.now() };
  // A spreadsheet row that only names a person never undoes a role someone set, or a removal.
  const linked = new Set<string>();
  for (const e of members.some((m) => m.keep) ? await store.edgesFrom(orgId, "deal_contact", streamId, EDGES_PER_RECORD_MAX) : []) {
    // A removal an import's undo made is nobody's.
    if (e.active || !await undoRemoved(store, e.streamId)) linked.add(e.toId);
  }
  let changed = 0;
  for (const m of members) {
    if (m.keep && linked.has(m.contactId)) continue;
    const result = await applyEdgeCommand(store, edgeCtx, { op: "setRole", dealId: streamId, contactId: m.contactId, role: m.role });
    if (result.status === "invalid") return { changed, error: result.message };
    if (result.status === "applied") changed++;
  }
  return { changed, error: null };
}

async function change(ctx: ActionCtx, streamId: string, cmd: DealPeopleCommand, crm?: string): Promise<EdgeResult> {
  const caller = await requireCaller(ctx);
  // A deal's people are the deal's: the caller edits deals and sees this one (CP14). A person added must be one they see.
  if (!may(caller.access, "deal", "edit")) throw new ConvexError("Your role cannot edit deal records");
  if (!(await ctx.runQuery(internal.dealCommittee.dealPeople, { orgId: caller.orgId as Id<"organizations">, userId: caller.userId as Id<"users">, streamId, access: caller.access }))) {
    throw new ConvexError("Deal not found");
  }
  if (cmd.op === "setRole" && !(await rowsById(callerClient(ctx, caller), caller.orgId, "contact", [cmd.contactId])).has(cmd.contactId)) {
    throw new ConvexError("Contact not found");
  }
  const result = await ctx.runMutation(internal.dealCommittee.apply, {
    orgId: caller.orgId as Id<"organizations">, userId: caller.userId as Id<"users">, streamId, command: cmd, ...(crm ? { crm } : {}),
  });
  if (result.status === "invalid") throw new ConvexError(result.message);
  return result;
}

/**
 * Put a person on a deal in a role, or change their role. Executive, N-1,
 * Champion and Signer hold one person: whoever held it stays on the deal as
 * Involved. `reason` is Canon's, when a person accepts its suggestion.
 */
export const setRole = action({
  args: { streamId: v.string(), contactId: v.string(), role: roleValidator, reason: v.optional(v.string()) },
  returns: edgeResult,
  handler: (ctx, args): Promise<EdgeResult> =>
    change(ctx, args.streamId, { op: "setRole", contactId: args.contactId, role: args.role, ...(args.reason ? { reason: args.reason } : {}) }),
});

export const removeFromDeal = action({
  args: { streamId: v.string(), contactId: v.string() },
  returns: edgeResult,
  handler: (ctx, args): Promise<EdgeResult> => change(ctx, args.streamId, { op: "removeFromDeal", contactId: args.contactId }),
});

/**
 * Use what a CRM record says a person's role on a deal is (or that they are on it), where a person's choice in Canon
 * held against it. The change is the deal page's, written as that CRM record, so the role follows the CRM again.
 */
export const useCrmRole = action({
  args: { id: v.string() },
  returns: edgeResult,
  handler: async (ctx, args): Promise<EdgeResult> => {
    const caller = await requireCaller(ctx);
    const d: StoredDisagreement | null = await ctx.runQuery(internal.associations.claim, { orgId: caller.orgId as Id<"organizations">, id: args.id });
    if (!d || d.association !== "deal_contact" || !d.toId || !d.label) throw new ConvexError("Canon already follows the CRM here");
    return change(ctx, d.fromId, { op: "setRole", contactId: d.toId, role: d.label }, d.id);
  },
});

/** A CRM's role for a person on a deal, where a person's choice held against it (EdgeWriter.crm): `onDeal` false when a person took them off. */
export type CrmRole = { id: string; provider: "salesforce" | "hubspot"; contactId: string; name: string; role: DealRole; onDeal: boolean };

/**
 * The CRM roles kept for a deal while Canon still differs (the person is off the deal, or holds another role), for
 * the people the caller sees. Read by the deal's people panel and its play's account map.
 */
export async function crmRolesOf(ctx: ActionCtx, client: RecordClient, orgId: Id<"organizations">, streamId: string, members: ReadonlyArray<{ contactId: string; role: DealRole }>): Promise<CrmRole[]> {
  const kept: StoredDisagreement[] = await ctx.runQuery(internal.associations.claimsOf, { orgId, fromId: streamId });
  const claims = kept.filter((d) => d.association === "deal_contact" && d.toId && d.label && !members.some((m) => m.contactId === d.toId && m.role === d.label));
  if (!claims.length) return [];
  const contacts = await rowsById(client, orgId, "contact", claims.map((d) => d.toId!));
  return claims.flatMap((d) => {
    const row = contacts.get(d.toId!);
    return row ? [{ id: d.id, provider: d.provider, contactId: d.toId!, name: row.title || d.toId!, role: d.label!, onDeal: members.some((m) => m.contactId === d.toId) }] : [];
  });
}

export type DealPerson = { contactId: string; name: string; title: string | null; email: string | null; role: DealRole; reason: string | null; atCompany: boolean };
export type DealPeople = { companyId: string | null; /** The caller's role hides a deal's Account: `companyId` is null whether or not it has one. */ companyHidden?: true; canEdit: boolean; members: DealPerson[]; companyPeople: Array<{ id: string; fullName: string; title?: string; email?: string }>; crmRoles: CrmRole[] };

/**
 * A deal's people for its record page, named from the register, and the
 * people of its company, whom Canon picks from. A contact the register no
 * longer lists is left out, unless a legacy row kept its name.
 */
export const forDeal = action({
  args: { streamId: v.string() },
  handler: async (ctx, args): Promise<DealPeople | null> => {
    const caller = await requireCaller(ctx, { read: true });
    const orgId = caller.orgId as Id<"organizations">;
    const client = callerClient(ctx, caller);
    const data = await ctx.runQuery(internal.dealCommittee.dealPeople, { orgId, userId: caller.userId as Id<"users">, streamId: args.streamId, access: caller.access });
    // A person the caller does not see is left out, not shown by the name a legacy row kept (CP14).
    const restricted = isRestricted(caller.access);
    if (!data) return null;
    const [contacts, people, crmRoles] = await Promise.all([
      rowsById(client, orgId, "contact", data.members.map((m) => m.contactId)),
      data.companyId ? peopleOfCompany(ctx, client, orgId, data.companyId) : Promise.resolve([]),
      crmRolesOf(ctx, client, orgId, args.streamId, data.members),
    ]);
    const atCompany = new Set(people.map((p) => p.id));
    const members = data.members.flatMap((m): DealPerson[] => {
      if (m.unavailable) return [];
      const row = contacts.get(m.contactId);
      const name = row?.title || (restricted ? null : m.snapshot?.name);
      if (!name) return [];
      const title = row ? (typeof row.values.title === "string" && row.values.title ? row.values.title : null) : m.snapshot?.title ?? null;
      return [{ contactId: m.contactId, name, title, email: typeof row?.values.email === "string" && row.values.email ? row.values.email : null, role: m.role, reason: m.reason, atCompany: atCompany.has(m.contactId) }];
    });
    return {
      companyId: data.companyId, ...(data.companyHidden ? { companyHidden: true as const } : {}), canEdit: data.canEdit, members,
      companyPeople: people.map((p) => ({ id: p.id, fullName: p.name, ...(p.title ? { title: p.title } : {}), ...(p.email ? { email: p.email } : {}) })),
      crmRoles,
    };
  },
});

export type CompanyRole = { id: string; contactId: string; contactName: string; title: string | null; role: DealRole; dealName: string; dealStreamId: string | null; outcome: "open" | "won" | "lost"; closeDate: string };

/**
 * Everyone who has held a role on a company's deals, for its account page:
 * the person, the role, the deal and how it ended. Whether they still work
 * there is read by the page from the company's current contacts.
 */
export const forCompany = action({
  args: { companyId: v.string(), domain: v.optional(v.string()), stream: v.optional(v.string()) },
  handler: async (ctx, args): Promise<CompanyRole[]> => {
    const caller = await requireCaller(ctx, { read: true });
    refuseHiddenUse(caller.access, "deal", ["companyId"]);
    const orgId = caller.orgId as Id<"organizations">;
    const client = callerClient(ctx, caller);
    let company = args;
    if (ownerScope(caller.access, "account", true)) {
      const detail = await client.get(caller.orgId, args.companyId);
      if (!detail) return [];
      company = {
        companyId: args.companyId,
        ...(detail.account.domain ? { domain: detail.account.domain } : {}),
        ...(detail.account.stream ? { stream: detail.account.stream } : {}),
      };
    } else if (args.domain) {
      refuseHiddenUse(caller.access, "account", ["domain"]);
    }
    const rows = await ctx.runQuery(internal.dealCommittee.companyRoles, { orgId, ...company, access: caller.access });
    const contacts = await rowsById(client, orgId, "contact", rows.map((r) => r.contactId));
    const restricted = isRestricted(caller.access);
    return rows.flatMap((r): CompanyRole[] => {
      const row = contacts.get(r.contactId);
      const contactName = row?.title || (restricted ? null : r.snapshot?.name);
      if (!contactName) return [];
      const title = row ? (typeof row.values.title === "string" && row.values.title ? row.values.title : null) : r.snapshot?.title ?? null;
      return [{
        id: `${r.dealStreamId ?? r.dealName}:${r.contactId}`, contactId: r.contactId, contactName, title, role: r.role,
        dealName: r.dealName, dealStreamId: r.dealStreamId, outcome: r.outcome, closeDate: r.closeDate,
      }];
    });
  },
});

/**
 * Convert `dealContacts` rows into `deal_contact` edges, a batch at a time,
 * scheduling the next batch until done. Each deal is converted whole, the
 * first time one of its rows is read, and only while it has no edge, so the
 * run resumes from any cursor and runs again harmlessly. A deal with no
 * stream yet is skipped and logged. Run on a deployment with
 * `dealCommittee:migrateDealContacts '{}'`.
 */
export const migrateDealContacts = internalMutation({
  args: { cursor: v.optional(v.union(v.string(), v.null())) },
  returns: v.object({ deals: v.number(), converted: v.number(), noStream: v.number(), isDone: v.boolean() }),
  handler: async (ctx, args) => {
    const page = await ctx.db.query("dealContacts").paginate({ numItems: MIGRATE_BATCH, cursor: args.cursor ?? null });
    const store = edgeStore(ctx);
    const dealIds = [...new Set(page.page.map((r) => r.dealId))];
    let converted = 0;
    let noStream = 0;
    for (const dealId of dealIds) {
      const deal = await ctx.db.get(dealId);
      const streamId = deal ? await streamOfDeal(ctx, deal.orgId, deal._id) : null;
      if (!deal || !streamId) { noStream++; continue; }
      if (await seedDealRoles(store, deal.orgId, streamId, (await legacyRows(ctx, deal._id)).map(asLegacy))) converted++;
    }
    if (!page.isDone) await ctx.scheduler.runAfter(0, internal.dealCommittee.migrateDealContacts, { cursor: page.continueCursor });
    console.log(`migrateDealContacts: ${dealIds.length} deals, ${converted} converted, ${noStream} without a stream, done=${page.isDone}`);
    return { deals: dealIds.length, converted, noStream, isDone: page.isDone };
  },
});
