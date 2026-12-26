/**
 * The duplicates view (CP15b, lib/objects/duplicates.ts): candidate groups of companies or people that
 * look like the same record, strongest first, each with why. Candidates are computed in the record service,
 * where the register lives (a TAM is tens of thousands of rows); this action only hides what someone
 * dismissed and adds the names a card shows. Merging a group is recordMerges.merge; dismissing it stores
 * its pairs here. Anyone can view; only admins and managers dismiss (as only they merge).
 *
 * One company across several websites (us.acme.com, acme.de) is no duplicate: `group` puts those under one parent
 * company, adding it where Canon has none. A group that parent links already settle, whoever made them (a person
 * here, a CRM's sync), is not listed.
 */
import { can, refusal } from "./lib/capabilities";
import { ConvexError, v, type Infer } from "convex/values";
import { type ActionCtx, action, internalMutation, internalQuery } from "./_generated/server";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { type ActionCaller, callerClient, clientFor, requireCaller, upsertAs } from "./records";
import { visibleIds } from "./lib/scopedRecordClient";
import { accountNamesByList } from "./lib/recordClient";
import { BUCKET_MAX, pairKeys, type DuplicateGroup, type MatchReason } from "./lib/objects/duplicates";
import { apartPairs, familyParent, isFamily, settledFamily, type FamilyParent } from "./lib/objects/companyFamily";
import { applyAsUser, currentParent } from "./associations";
import { may, permissionOf } from "./lib/access";
import { normalizeDomain } from "./lib/publicDomain";

const object = v.union(v.literal("account"), v.literal("contact"));
/** Most groups one view reads from the service, before the dismissed ones are dropped. */
const GROUPS_MAX = 2000;
const GROUPS_PAGE = 200;
/** Most dismissed pairs one view honours; beyond it a dismissed group may reappear. */
const DISMISSED_MAX = 20000;

export type DuplicateCard = {
  /** The group's record ids, sorted: the merge dialog's `ids` and what a dismissal names. */
  ids: string[];
  /** Records in the group; more than `members` when it was cut to what a merge takes. */
  size: number;
  members: Array<{ id: string; title: string; subtitle: string }>;
  matches: Array<{ reason: MatchReason; value: string }>;
  /** One company's related websites: they go under a parent. `parent` is the one Canon suggests, null when nothing says which. */
  family?: { parent: FamilyParent | null };
};
/** `count` is every group worth reviewing (a floor when `exact` is false); `canAct`: the caller may merge and dismiss. */
export type DuplicatesView = { cards: DuplicateCard[]; count: number; exact: boolean; canAct: boolean; automaticMerges?: boolean };

/** Pairs one query answers: a Convex array holds 8,192 values, and a family of 50 dismissed is 1,225 pairs. */
const DISMISSED_READ = 4000;
export const dismissedPairs = internalQuery({
  args: { orgId: v.id("organizations"), object, cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, a) => {
    const { page, isDone, continueCursor } = await ctx.db.query("duplicateDismissals").withIndex("by_orgId_object_pair", (q) => q.eq("orgId", a.orgId).eq("object", a.object)).paginate({ numItems: DISMISSED_READ, cursor: a.cursor });
    return { pairs: page.map((r) => `${r.a}|${r.b}`), next: isDone ? null : continueCursor };
  },
});

async function dismissedOf(ctx: ActionCtx, orgId: Id<"organizations">, object: "account" | "contact") {
  const dismissed = new Set<string>();
  let cursor: string | null = null;
  do {
    const read: { pairs: string[]; next: string | null } = await ctx.runQuery(internal.duplicates.dismissedPairs, { orgId, object, cursor });
    for (const pair of read.pairs) dismissed.add(pair);
    cursor = read.next;
  } while (cursor && dismissed.size < DISMISSED_MAX);
  return dismissed;
}

/** Companies whose parent one query reads: each is an index range of up to 200 links. */
const PARENTS_READ = 500;

/** The parent each of these companies has in Canon, and theirs in turn up to four levels: a group is held together through a company outside it too. */
export const parentsOf = internalQuery({
  args: { orgId: v.id("organizations"), ids: v.array(v.string()) },
  returns: v.array(v.object({ id: v.string(), parentId: v.string() })),
  handler: async (ctx, a) => {
    const parents: Record<string, string> = {};
    let ids = a.ids;
    for (let level = 0; level < 4 && ids.length; level++) {
      const found = await Promise.all(ids.map((id) => currentParent(ctx, a.orgId, id)));
      ids.forEach((id, i) => { if (found[i]) parents[id] = found[i]; });
      ids = [...new Set(found.flatMap((id) => (id && !(id in parents) ? [id] : [])))];
    }
    return Object.entries(parents).map(([id, parentId]) => ({ id, parentId }));
  },
});

/** The parent each company has among those not archived, and the archived ones a link still names: a company's page shows neither. */
async function parentsNow(ctx: ActionCtx, orgId: Id<"organizations">, ids: readonly string[]) {
  const pages = await Promise.all(Array.from({ length: Math.ceil(ids.length / PARENTS_READ) }, (_, i): Promise<Array<{ id: string; parentId: string }>> =>
    ctx.runQuery(internal.duplicates.parentsOf, { orgId, ids: ids.slice(i * PARENTS_READ, (i + 1) * PARENTS_READ) })));
  const links = pages.flat();
  // Not the caller's client: a parent they can't see is a parent, which nobody's press replaces.
  const live = await visibleIds(clientFor(ctx), orgId, "account", links.map((l) => l.parentId));
  return {
    parents: Object.fromEntries(links.filter((l) => live.has(l.parentId)).map((l) => [l.id, l.parentId])) as Record<string, string>,
    archived: [...new Set(links.map((l) => l.parentId).filter((id) => !live.has(id)))],
  };
}

/** The groups left to settle: every one but the families that parent links settle already. */
async function ungrouped(ctx: ActionCtx, orgId: Id<"organizations">, groups: DuplicateGroup[]) {
  const ids = [...new Set(groups.filter((g) => isFamily(g.matches)).flatMap((g) => g.members.map((m) => m.id)))];
  const { parents } = await parentsNow(ctx, orgId, ids);
  return groups.filter((g) => !(isFamily(g.matches) && settledFamily(g.members, parents)));
}

export async function reviewGroups(ctx: ActionCtx, caller: ActionCaller, object: "account" | "contact") {
  // Groups among the records the caller sees only (CP14), so a card never names a hidden one.
  const client = callerClient(ctx, caller);
  const dismissed = await dismissedOf(ctx, caller.orgId as Id<"organizations">, object);
  const read = async (limit: number) => {
    const { groups, total } = await client.listDuplicates(caller.orgId, object, limit);
    const open = object === "account" ? await ungrouped(ctx, caller.orgId as Id<"organizations">, groups) : groups;
    return { live: open.filter((g) => (isFamily(g.matches) ? apartPairs(g.members) : pairKeys(g.members.map((m) => m.id))).some((k) => !dismissed.has(k))), read: groups.length, held: groups.length - open.length, total };
  };
  const limit = Math.min(GROUPS_MAX, GROUPS_PAGE + dismissed.size);
  let page = await read(limit);
  // Groups with a parent are only known once read: a workspace with many must not see an empty page above the rest.
  if (page.held && page.read < page.total && limit < GROUPS_MAX) page = await read(GROUPS_MAX);
  const { live } = page;
  const exact = page.read === page.total;
  // A dismissed pair can remove at most one group, including a group beyond this page.
  const count = exact ? live.length : Math.max(live.length, page.total - page.held - dismissed.size);
  return { live, count, exact };
}

/** The groups worth reviewing: those with at least one pair nobody dismissed. */
export const list = action({
  args: { object },
  handler: async (ctx, a): Promise<DuplicatesView> => {
    const caller = await requireCaller(ctx, { read: true });
    const client = callerClient(ctx, caller);
    const { live, count, exact } = await reviewGroups(ctx, caller, a.object);
    const companies = a.object === "contact"
      ? await accountNamesByList(client, caller.orgId, live.flatMap((g) => g.members.flatMap((m) => (m.accountId ? [m.accountId] : []))))
      : {};
    const adds = mayAdd(caller);
    const suggested = (members: DuplicateGroup["members"]) => { const parent = familyParent(members); return parent && "add" in parent && !adds ? null : parent; };
    const cards = live.map((g): DuplicateCard => ({
      ids: g.members.map((m) => m.id),
      size: g.size,
      members: g.members.map((m) => ({
        id: m.id,
        title: m.name || m.id,
        subtitle: (a.object === "account"
          ? [m.domain, m.detail]
          : [m.email, m.detail, m.accountId ? companies[m.accountId] : null]
        ).filter(Boolean).join(" · "),
      })),
      matches: g.matches,
      ...(isFamily(g.matches) ? { family: { parent: suggested(g.members) } } : {}),
    }));
    const showSetting = a.object === "contact" && can(caller, "automations.manage") && mayAct(caller) && !caller.access.preview;
    const state = showSetting ? await ctx.runQuery(api.nightlyMerges.status, {}) : null;
    return { ...(state ? { automaticMerges: state.enabled } : {}), cards, count, exact, canAct: mayAct(caller) };
  },
});

/** Whether a member (with the capabilities of a workspace role, lib.ts withRole) holds cleanup.run. */
const mayAct = (who: { role: string; capabilities?: readonly string[] }) => can(who, "cleanup.run");

/** Store the pairs of a dismissed group: `pairs`, or every one among `ids`. */
export const record = internalMutation({
  args: { orgId: v.id("organizations"), userId: v.id("users"), object: v.union(object, v.literal("deal")), ids: v.array(v.string()), pairs: v.optional(v.array(v.string())) },
  returns: v.null(),
  handler: async (ctx, a) => {
    for (const key of a.pairs ?? pairKeys(a.ids)) {
      const [x, y] = key.split("|");
      const seen = await ctx.db.query("duplicateDismissals").withIndex("by_orgId_object_pair", (q) => q.eq("orgId", a.orgId).eq("object", a.object).eq("a", x).eq("b", y)).unique();
      if (!seen) await ctx.db.insert("duplicateDismissals", { orgId: a.orgId, object: a.object, a: x, b: y, dismissedBy: a.userId, dismissedAt: Date.now() });
    }
    return null;
  },
});

/**
 * Mark a group "not duplicates": every pair in it, so none of them is offered again, even in a bigger group.
 * An action like recordMerges.merge, which it sits beside in the view; API, CLI and MCP parity for both is CP16's.
 */
export const dismiss = action({
  args: { object, ids: v.array(v.string()) },
  handler: async (ctx, a): Promise<null> => {
    const caller = await requireCaller(ctx);
    if (!mayAct(caller)) throw new ConvexError("Only admins and managers can dismiss duplicates");
    if (a.ids.length < 2 || a.ids.length > BUCKET_MAX || new Set(a.ids).size !== a.ids.length) throw new ConvexError(`Name 2 to ${BUCKET_MAX} different records`);
    // Only records the caller sees: a hidden one reads as missing (CP14).
    const seen = await visibleIds(callerClient(ctx, caller), caller.orgId, a.object, a.ids);
    if (a.ids.some((id) => !seen.has(id))) throw new ConvexError("Record not found");
    // Read past the caller's hidden fields: which pairs are kept says nothing back.
    const companies = a.object === "account" ? (await clientFor(ctx).listRegister(caller.orgId, "account", { fields: ["domain"], skipCount: true, filter: [{ field: "id", op: "in", value: a.ids }], limit: a.ids.length })).rows : [];
    const pairs = companies.length ? apartPairs(companies.map((r) => ({ id: r.id, name: r.title, domain: typeof r.values.domain === "string" ? r.values.domain : null }))) : undefined;
    await ctx.runMutation(internal.duplicates.record, { orgId: caller.orgId as Id<"organizations">, userId: caller.userId as Id<"users">, object: a.object, ids: a.ids, ...(pairs ? { pairs } : {}) });
    return null;
  },
});

/** A company put under a parent, and the archived one its link named before, for Undo. */
const placement = v.object({ id: v.string(), was: v.union(v.string(), v.null()) });

/** Put companies under one parent, all or none. One that has a parent keeps it, unless it is one of the `archived`. */
export const putUnder = internalMutation({
  args: { orgId: v.id("organizations"), userId: v.id("users"), parentId: v.string(), ids: v.array(v.string()), archived: v.array(v.string()) },
  returns: v.array(placement),
  handler: async (ctx, a) => {
    const placed: Array<Infer<typeof placement>> = [];
    for (const id of a.ids) {
      if (id === a.parentId) continue;
      const has = await currentParent(ctx, a.orgId, id);
      if (has && !a.archived.includes(has)) continue;
      // Its parent is back out of the archive, with the link still there.
      if (has === a.parentId) { placed.push({ id, was: has }); continue; }
      const result = await applyAsUser(ctx, a.orgId, a.userId, { op: "setParent", accountId: id, parentId: a.parentId });
      if (result.status === "invalid") throw new ConvexError(result.message);
      placed.push({ id, was: has });
    }
    return placed;
  },
});

const familyCaller = async (ctx: ActionCtx) => {
  const caller = await requireCaller(ctx);
  if (!mayAct(caller)) throw new ConvexError("Only admins and managers can group companies");
  if (!may(caller.access, "account", "edit")) throw new ConvexError("Your role cannot edit companies");
  return caller;
};

const ALL_PLACED = "Each of these companies has a parent already. Change it on the company's page.";

/** Whether the caller may add a parent company: only who may also archive it, as undoing does, and sees one nobody owns. */
const mayAdd = (caller: ActionCaller) => permissionOf(caller.access, "account").visibility === "all" && can(caller, "deals.write") && may(caller.access, "account", "create") && may(caller.access, "account", "delete");

/** What `group` did, and what `ungroup` takes to put it back. `added`: the parent is new here, or out of the archive. */
const grouped = v.object({ parentId: v.string(), placed: v.array(placement), added: v.boolean() });

/**
 * Put one company's related websites under a parent: one of them, or a company added for it (`add`; where Canon has one
 * on that domain, that one, out of the archive if need be). Companies that have a parent keep it.
 */
export const group = action({
  args: { ids: v.array(v.string()), parent: v.union(v.object({ id: v.string() }), v.object({ add: v.object({ name: v.string(), domain: v.string() }) })), idempotencyKey: v.string() },
  returns: grouped,
  handler: async (ctx, a): Promise<Infer<typeof grouped>> => {
    const caller = await familyCaller(ctx);
    const ids = [...new Set(a.ids)];
    if (ids.length < 2 || ids.length > BUCKET_MAX) throw new ConvexError(`Name 2 to ${BUCKET_MAX} different companies`);
    const named = "id" in a.parent ? [...ids, a.parent.id] : ids;
    // Only companies the caller sees: a hidden one reads as missing (CP14).
    const seen = await visibleIds(callerClient(ctx, caller), caller.orgId, "account", named);
    if (named.some((id) => !seen.has(id))) throw new ConvexError("Company not found");
    const user = { orgId: caller.orgId as Id<"organizations">, userId: caller.userId as Id<"users"> };
    // Asked before a parent is added for them.
    const { parents, archived } = await parentsNow(ctx, user.orgId, ids);
    if (ids.every((id) => parents[id])) throw new ConvexError(ALL_PLACED);
    if ("id" in a.parent) {
      const placed: Array<Infer<typeof placement>> = await ctx.runMutation(internal.duplicates.putUnder, { ...user, parentId: a.parent.id, ids, archived });
      if (!placed.length) throw new ConvexError(ALL_PLACED);
      return { parentId: a.parent.id, placed, added: false };
    }
    if (!mayAdd(caller)) throw new ConvexError("Your role can't add and archive companies. Choose one of these as the parent.");
    const name = a.parent.add.name.trim().slice(0, 200);
    if (!name) throw new ConvexError("Name the parent company");
    const domain = normalizeDomain(a.parent.add.domain);
    const out = await upsertAs(ctx, caller, { object: "account", accounts: [{ name, domain }], idempotencyKey: a.idempotencyKey });
    const parentId = out.ids[0] ?? "";
    let added = (out.created ?? 0) > 0;
    const there = async () => Boolean(parentId) && (await visibleIds(callerClient(ctx, caller), caller.orgId, "account", [parentId])).has(parentId);
    const move = (op: "restore" | "delete") => ctx.runAction(api.records.bulkRegister, { object: "account", op, ids: [parentId], batchKey: `${a.idempotencyKey}:${op}` });
    if (parentId && !(await there())) {
      // Archived, by undoing this or by a person who may: it comes back, and undoing archives it again.
      const { results: [back] } = await move("restore");
      added = back?.result.status === "applied";
    }
    if (!(await there())) throw new ConvexError(`Canon has ${domain} already, where you can't see it. Choose another parent.`);
    let placed: Array<Infer<typeof placement>>;
    try {
      placed = await ctx.runMutation(internal.duplicates.putUnder, { ...user, parentId, ids, archived });
      if (!placed.length) throw new ConvexError(ALL_PLACED);
    } catch (cause) {
      // Nothing went under it, so there is nothing to undo later: the company added for this goes now.
      if (added) await move("delete");
      throw cause;
    }
    return { parentId, placed, added };
  },
});

/** Take companies `group` placed out from under their parent again, each back to the link it had; one moved since stays where it is. */
export const takeOut = internalMutation({
  args: { orgId: v.id("organizations"), userId: v.id("users"), parentId: v.string(), placed: v.array(placement) },
  returns: v.null(),
  handler: async (ctx, a) => {
    for (const { id, was } of a.placed) {
      if (was === a.parentId || await currentParent(ctx, a.orgId, id) !== a.parentId) continue;
      // Only a parent it really had: this comes from the page.
      const had = was && await ctx.db.query("associations").withIndex("by_orgId_association_fromId_toId", (q) => q.eq("orgId", a.orgId).eq("association", "account_parent").eq("fromId", id).eq("toId", was)).first();
      const result = await applyAsUser(ctx, a.orgId, a.userId, { op: "setParent", accountId: id, parentId: had ? was : null });
      if (result.status === "invalid") throw new ConvexError(result.message);
    }
    return null;
  },
});

/** Undo `group`. The parent it added stays a company of its own; the page archives it. */
export const ungroup = action({
  args: { parentId: v.string(), placed: v.array(placement) },
  returns: v.null(),
  handler: async (ctx, a): Promise<null> => {
    const caller = await familyCaller(ctx);
    if (a.placed.length > BUCKET_MAX) throw new ConvexError(`Name at most ${BUCKET_MAX} companies`);
    const named = [...new Set([a.parentId, ...a.placed.map((p) => p.id)])];
    const seen = await visibleIds(callerClient(ctx, caller), caller.orgId, "account", named);
    if (named.some((id) => !seen.has(id))) throw new ConvexError("Company not found");
    await ctx.runMutation(internal.duplicates.takeOut, { orgId: caller.orgId as Id<"organizations">, userId: caller.userId as Id<"users">, parentId: a.parentId, placed: a.placed });
    return null;
  },
});
