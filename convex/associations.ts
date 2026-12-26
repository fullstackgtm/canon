/**
 * Associations on the record pages (CP3, lib/objects/associations.ts): a
 * contact's companies, a company's people, and a company's parent and child
 * companies. Changes are actions so they can check both ends against the
 * caller's register first; they return once their transaction commits, not
 * when the record service has projected them (a contact's `accountId` follows
 * its primary edge there). The related lists read edges, which are current at
 * commit, and the record pages show a change until their reads have it
 * (src/components/records/pending-edits.ts). Reads hide an edge whose other
 * end the register no longer lists, so deleting a record hides its edges and
 * restoring it brings them back, with no edge entries written.
 */
import { ConvexError, v, type Infer } from "convex/values";
import { paginationOptsValidator } from "convex/server";
import { action, internalMutation, internalQuery, type ActionCtx, type MutationCtx, type QueryCtx } from "./_generated/server";
import { api, internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { survivorOf } from "./canon";
import { tellDealJoined } from "./lib/buyerEvents";
import { ID } from "./lib/canon/identity";
import { asEntry, convexObjectStore, registerIdOf } from "./objects";
import { mergedAway, mergedAwayEntity, mergedAwayMessage } from "./lib/mergedAway";
import { callerClient, requireCaller, waitForProjector, type ActionCaller } from "./records";
import { may, mayWriteField, refuseLockedWrite, seesDealCompany } from "./lib/access";
import { chunk } from "./lib/collections";
import { applyEdgeCommand, EDGES_PER_RECORD_MAX, type DisagreementStore, type EdgeCommand, type EdgeResult, type EdgeRow, type EdgeStore, type StoredDisagreement } from "./lib/objects/associations";
import { allValuesOf, type AssociationName, type DealRole } from "./lib/objects/registry";
import type { RecordClient } from "./lib/recordClient";
import type { RegisterListRow } from "./lib/objects/listSpec";
import type { ContactDeal } from "./dealCommittee";

const asEdgeRow = (d: Doc<"associations">): EdgeRow => ({
  association: d.association as AssociationName, fromId: d.fromId, toId: d.toId, label: d.label, primary: d.primary, reason: d.reason ?? null, active: d.active,
  streamId: d.streamId, createdAt: d.createdAt,
});

/** Writes keep the original endpoint. Commands and reads compare the company shown today. */
async function liveCompany(ctx: QueryCtx, orgId: Id<"organizations">, id: string) {
  const own = await mergedAwayEntity(ctx, orgId, "account", id);
  if (!own) return id;
  const live = await ctx.db.get(await survivorOf(ctx, own._id));
  if (!live || live.mergedInto || live.orgId !== orgId) throw new ConvexError("Company merge unavailable. Try again.");
  return await registerIdOf(ctx, live, "account") ?? id;
}

export async function displayedCompanyEdge(ctx: QueryCtx, orgId: Id<"organizations">, edge: EdgeRow, resolve = (id: string) => liveCompany(ctx, orgId, id)) {
  if (edge.association !== "contact_account") return edge;
  const toId = await resolve(edge.toId);
  return toId === edge.toId ? edge : { ...edge, originalToId: edge.toId, toId };
}

/** Include secondary memberships too. Like edges, merged companies are bounded per page. */
async function companyIds(ctx: QueryCtx, orgId: Id<"organizations">, id: string) {
  const link = await ctx.db.query("canonExternalIds").withIndex("by_orgId_provider_externalId",
    q => q.eq("orgId", orgId).eq("provider", ID.recordAccount).eq("externalId", id)).first();
  const root = link ? await ctx.db.get(link.entityId) : await ctx.db.query("canonEntities")
    .withIndex("by_orgId_projectionId", q => q.eq("orgId", orgId).eq("projectionId", id)).first();
  if (root?.mergedInto) return [];
  const ids = [id];
  if (root) {
    for await (const child of mergedRecords(ctx, orgId, root._id)) {
      const name = await registerIdOf(ctx, child, "account");
      if (name) ids.push(name);
    }
  }
  return ids;
}

export async function* mergedRecords(ctx: QueryCtx, orgId: Id<"organizations">, root: Id<"canonEntities">) {
  const queue = [root];
  for (const into of queue) {
    const children = await ctx.db.query("canonEntities").withIndex("by_orgId_mergedInto",
      q => q.eq("orgId", orgId).eq("mergedInto", into)).take(EDGES_PER_RECORD_MAX - queue.length + 1);
    for (const child of children) {
      if (queue.length >= EDGES_PER_RECORD_MAX) throw new ConvexError("Too many merged records to list their links.");
      queue.push(child._id);
      yield child;
    }
  }
}

/**
 * The edge writer's store. The legacy rule: before HubSpot imports wrote links as HubSpot, they wrote them as the
 * person who started the import. Such a write is told apart by time: by that person, while a HubSpot run of theirs
 * without the association's marker (`parentLinksAs` for parents, `linksAs` for the rest) was running. A link that
 * person set by hand during their own run is misread as HubSpot's.
 */
export function edgeStore(ctx: MutationCtx, mergeOrgId?: Id<"organizations">): EdgeStore {
  const ids = new Map<string, Id<"associations">>();
  // A merge can visit the same survivor for every child or every company. Cache complete ranges only.
  const outgoing = new Map<string, Map<string, EdgeRow>>();
  const remember = (row: Doc<"associations">) => {
    ids.set(row.streamId, row._id);
    return asEdgeRow(row);
  };
  const org = (id: string) => id as Id<"organizations">;
  const companies = new Map<string, Promise<string>>();
  const companyOf = (orgId: string, id: string) => {
    if (orgId !== mergeOrgId) return liveCompany(ctx, org(orgId), id);
    const result = companies.get(id) ?? liveCompany(ctx, mergeOrgId, id);
    companies.set(id, result);
    return result;
  };
  const display = (orgId: string, edge: EdgeRow) =>
    displayedCompanyEdge(ctx, org(orgId), edge, (id) => companyOf(orgId, id));
  let runs: Doc<"crmImports">[] | undefined;
  return {
    ...convexObjectStore(ctx, undefined, { mergeOrgId }),
    companyOf,
    async findEdge(orgId, association, fromId, toId) {
      const cached = outgoing.get(association + ":" + fromId);
      if (cached) return [...cached.values()].find((row) => (row.originalToId ?? row.toId) === toId) ?? null;
      const d = await ctx.db.query("associations")
        .withIndex("by_orgId_association_fromId_toId", (q) => q.eq("orgId", org(orgId)).eq("association", association).eq("fromId", fromId).eq("toId", toId))
        .first();
      return d ? remember(d) : null;
    },
    async edgesFrom(orgId, association, fromId, limit) {
      const key = association + ":" + fromId;
      const cached = outgoing.get(key);
      if (cached) return [...cached.values()].sort((a, b) => a.createdAt - b.createdAt).slice(0, limit);
      const rows = await ctx.db.query("associations")
        .withIndex("by_orgId_association_fromId_toId", (q) => q.eq("orgId", org(orgId)).eq("association", association).eq("fromId", fromId))
        .take(limit);
      const edges = await Promise.all(rows.map(remember).sort((a, b) => a.createdAt - b.createdAt).map((e) => display(orgId, e)));
      if (orgId === mergeOrgId && rows.length < limit) outgoing.set(key, new Map(edges.map((e) => [e.streamId, e])));
      return edges;
    },
    async edgesTo(orgId, association, toId, limit) {
      const rows = await ctx.db.query("associations")
        .withIndex("by_orgId_association_toId", (q) => q.eq("orgId", org(orgId)).eq("association", association).eq("toId", toId))
        .take(limit);
      return rows.map(remember).sort((a, b) => a.createdAt - b.createdAt);
    },
    async putEdge(orgId, row) {
      outgoing.get(row.association + ":" + row.fromId)?.set(row.streamId, await display(orgId, row));
      const doc = {
        orgId: org(orgId), association: row.association, fromId: row.fromId, toId: row.toId, streamId: row.streamId as Id<"canonEntities">,
        label: row.label, primary: row.primary, reason: row.reason, active: row.active, createdAt: row.createdAt,
      };
      const existing = ids.get(doc.streamId) ?? (await ctx.db.query("associations").withIndex("by_streamId", (q) => q.eq("streamId", doc.streamId)).unique())?._id;
      const was = existing ? await ctx.db.get(existing) : null;
      if (existing) await ctx.db.replace(existing, doc);
      else ids.set(doc.streamId, await ctx.db.insert("associations", doc));
      if (doc.association === "deal_contact" && doc.active && !(was?.active && was.toId === doc.toId)) await tellDealJoined(ctx, doc.orgId, doc, was?.active === false && was.toId === doc.toId);
    },
    async lastLifecycle(streamId) {
      const id = streamId as Id<"canonEntities">;
      if (mergeOrgId) {
        const lifecycle = await ctx.db.query("ledgerEntries").withIndex("by_streamId_kind_version", (q) =>
          q.eq("streamId", id).eq("body.kind", "lifecycle")).order("desc").first();
        const row = lifecycle ?? await ctx.db.query("ledgerEntries").withIndex("by_streamId_version", (q) =>
          q.eq("streamId", id).eq("version", 1)).first();
        return row ? asEntry(row) : null;
      }
      // Syncs most often see just the opening entry. Keep that a single read.
      const newestFirst = ctx.db.query("ledgerEntries").withIndex("by_streamId_version", (q) => q.eq("streamId", id)).order("desc");
      for await (const row of newestFirst) if (row.body.kind === "lifecycle" || row.version === 1) return asEntry(row);
      return null;
    },
    disagreements: disagreementStore(ctx),
    legacyHubspotImport: async (orgId, association, userId, at) => {
      runs ??= await ctx.db.query("crmImports").withIndex("by_orgId_startedAt", (q) => q.eq("orgId", org(orgId))).order("desc").take(LEGACY_RUNS_MAX);
      const marked = (r: Doc<"crmImports">) => (association === "account_parent" ? r.parentLinksAs : r.linksAs) !== undefined;
      return runs.some((r) => r.provider === "hubspot" && r.startedBy === userId && !marked(r) && r.startedAt <= at && at <= (r.finishedAt ?? r.heartbeatAt) + IMPORT_STEP_MS);
    },
  };
}

/** HubSpot runs read for the legacy rule; a workspace runs a handful of imports. */
const LEGACY_RUNS_MAX = 200;
/** How long after a HubSpot run's last heartbeat its writes can land: one step of the import. */
const IMPORT_STEP_MS = 10 * 60_000;

/** A kept disagreement as the edge writer reads it. A row without `association` is a company's parent (#1189). */
export const asDisagreement = (d: Doc<"parentDisagreements">): StoredDisagreement | null => (d.association === "field" ? null : {
  id: d._id, association: d.association ?? "account_parent", fromId: d.accountId, toId: d.crmParentId,
  ...(d.primary ? { primary: true as const } : {}), ...(d.crmLabel ? { label: d.crmLabel as DealRole } : {}),
  provider: d.provider, ref: d.crmRef, seenAt: d.seenAt,
});

/** Every disagreement kept for links from one record. A field's (lib/fieldClaims.ts) shares the table and is left out. */
export const disagreementsOf = async (ctx: QueryCtx, orgId: Id<"organizations">, fromId: string) =>
  (await ctx.db.query("parentDisagreements").withIndex("by_orgId_and_accountId_and_crmRef", (q) => q.eq("orgId", orgId).eq("accountId", fromId)).take(EDGES_PER_RECORD_MAX))
    .flatMap((d) => asDisagreement(d) ?? []);

/** The edge writer's disagreements, each record's read once per transaction (an import writes several links from one record). */
function disagreementStore(ctx: MutationCtx): DisagreementStore {
  const read = new Map<string, StoredDisagreement[]>();
  const org = (id: string) => id as Id<"organizations">;
  const of = async (orgId: string, fromId: string) => {
    const hit = read.get(fromId) ?? (await disagreementsOf(ctx, org(orgId), fromId));
    read.set(fromId, hit);
    return hit;
  };
  return {
    of,
    async put(orgId, d, replaces) {
      const row = {
        orgId: org(orgId), accountId: d.fromId, provider: d.provider, crmRef: d.ref, crmParentId: d.toId, seenAt: d.seenAt,
        ...(d.association === "account_parent" ? {} : { association: d.association }), ...(d.primary ? { primary: true as const } : {}), ...(d.label ? { crmLabel: d.label } : {}),
      };
      const kept = await of(orgId, d.fromId);
      if (replaces) await ctx.db.replace(replaces as Id<"parentDisagreements">, row);
      const id = replaces ?? (await ctx.db.insert("parentDisagreements", row));
      read.set(d.fromId, [...kept.filter((k) => k.id !== replaces), { ...d, id }]);
    },
    async remove(_orgId, id) {
      await ctx.db.delete(id as Id<"parentDisagreements">);
      for (const [fromId, rows] of read) read.set(fromId, rows.filter((k) => k.id !== id));
    },
  };
}

/** The CRM parents that differ from a company's parent in Canon now, one per CRM record (EdgeWriter.crm). */
export async function crmParentsOf(ctx: QueryCtx, orgId: Id<"organizations">, accountId: string, current: string | null) {
  return (await disagreementsOf(ctx, orgId, accountId))
    .filter((d) => d.association === "account_parent" && d.toId !== current)
    .map((d) => ({ provider: d.provider, ref: d.ref, parentId: d.toId, seenAt: d.seenAt }));
}

const command = v.union(
  v.object({ op: v.literal("link"), fromId: v.string(), toId: v.string(), primary: v.optional(v.boolean()) }),
  v.object({ op: v.literal("unlink"), fromId: v.string(), toId: v.string() }),
  v.object({ op: v.literal("makePrimary"), fromId: v.string(), toId: v.string() }),
  v.object({ op: v.literal("setParent"), accountId: v.string(), parentId: v.union(v.string(), v.null()) }),
);
const edgeResult = v.union(
  v.object({ status: v.union(v.literal("applied"), v.literal("unchanged")) }),
  v.object({ status: v.literal("invalid"), message: v.string() }),
);

/** One person's change to edges, in one transaction. */
export const apply = internalMutation({
  args: { orgId: v.id("organizations"), userId: v.id("users"), command, seed: v.optional(v.string()) },
  returns: edgeResult,
  handler: (ctx, args): Promise<EdgeResult> => applyAsUser(ctx, args.orgId, args.userId, args.command as EdgeCommand, args.seed),
});

/** The one edge write a person makes: the ledger records them as source and actor. */
export async function applyAsUser(ctx: MutationCtx, orgId: Id<"organizations">, userId: Id<"users">, cmd: EdgeCommand, seed?: string): Promise<EdgeResult> {
  // A record merged away still lists in the register until the projector hides it: an edge to it would land on a dead
  // record, out of every read. Refused in the transaction that writes.
  const named = cmd.op === "setParent" ? [] : "fromId" in cmd ? [cmd.fromId] : [];
  const companies = cmd.op === "setParent" ? [cmd.accountId, ...(cmd.parentId ? [cmd.parentId] : [])] : "toId" in cmd ? [cmd.toId] : [];
  const merged = [...await mergedAway(ctx, orgId, "contact", named), ...await mergedAway(ctx, orgId, "account", companies)];
  if (merged.length) return { status: "invalid", message: mergedAwayMessage(merged[0]!) };
  const edgeCtx = { orgId, source: { kind: "user" as const, ref: `user:${userId}` }, actor: { kind: "user" as const, id: userId }, now: Date.now() };
  return applyEdgeCommand(edgeStore(ctx), edgeCtx, cmd, seed);
}


const associationName = v.union(v.literal("contact_account"), v.literal("account_parent"), v.literal("deal_contact"));

/** A record's active edges of one association, out of it (`from`) or into it (`to`), and whether it ever had one. */
export const edges = internalQuery({
  args: { orgId: v.id("organizations"), association: associationName, side: v.union(v.literal("from"), v.literal("to")), id: v.string(), tooMany: v.optional(v.string()) },
  handler: (ctx, args): Promise<{ active: EdgeRow[]; worked: boolean; accountIds?: string[] }> => edgesOf(ctx, args.orgId, args.association, args.side, args.id, args.tooMany),
});

const tooManyLinks = "Too many company links to check.";

/** A company's parent in Canon now: its oldest active parent link, the one the scan reads. */
export async function currentParent(ctx: QueryCtx, orgId: Id<"organizations">, accountId: string, requireComplete = false): Promise<string | null> {
  return (await edgesOf(ctx, orgId, "account_parent", "from", accountId, requireComplete ? tooManyLinks : undefined)).active[0]?.toId ?? null;
}

/** A record's edges of one association, oldest first: the `edges` query, and the same read inside a mutation. */
export async function edgesOf(ctx: QueryCtx, orgId: Id<"organizations">, association: Infer<typeof associationName>, side: "from" | "to", id: string, tooMany?: string) {
  const ends = association === "contact_account" && side === "to" ? await companyIds(ctx, orgId, id) : [id];
  const read = (end: string, limit: number) => (side === "from"
    ? ctx.db.query("associations").withIndex("by_orgId_association_fromId_toId", q => q.eq("orgId", orgId).eq("association", association).eq("fromId", end))
    : ctx.db.query("associations").withIndex("by_orgId_association_toId", q => q.eq("orgId", orgId).eq("association", association).eq("toId", end))).take(limit);
  if (!ends.length) return { active: [], worked: false, accountIds: [] };
  const limit = EDGES_PER_RECORD_MAX + (tooMany ? 1 : 0);
  const rows = (await read(ends[0], limit)).map(asEdgeRow);
  for (const end of ends.slice(1)) {
    if (rows.length >= limit) break;
    rows.push(...(await read(end, limit - rows.length)).map(asEdgeRow));
  }
  if (tooMany && rows.length > EDGES_PER_RECORD_MAX) throw new ConvexError(tooMany);
  const active = rows.filter(r => r.active).sort((a, b) => a.createdAt - b.createdAt);
  if (association !== "contact_account") return { active, worked: rows.length > 0 };
  const shown = side === "from" ? await Promise.all(active.map(e => displayedCompanyEdge(ctx, orgId, e)))
    : active.map(e => e.toId === id ? e : { ...e, originalToId: e.toId, toId: id });
  const aliases = side === "to" && ends.length > 1 ? { accountIds: ends } : {};
  if (!shown.some(e => e.originalToId)) return { active, worked: rows.length > 0, ...aliases };
  const links = new Map<string, EdgeRow>();
  for (const e of shown) {
    const key = side === "to" ? e.fromId : e.toId;
    if (e.primary || !links.has(key)) links.set(key, e);
  }
  return { active: [...links.values()], worked: rows.length > 0, ...aliases };
}

/**
 * A page of the workspace's active parent edges, for a whole-workspace read (the account hierarchy scan). Ends are
 * ids only: the reader keeps an edge only when its record client returned both companies.
 */
export const parentEdgesPage = internalQuery({
  args: { orgId: v.id("organizations"), paginationOpts: paginationOptsValidator },
  handler: async (ctx, args) => {
    const page = await ctx.db.query("associations")
      .withIndex("by_orgId_association_fromId_toId", (q) => q.eq("orgId", args.orgId).eq("association", "account_parent"))
      .paginate(args.paginationOpts);
    return {
      page: page.page.filter((d) => d.active).map((d) => ({ childId: d.fromId, parentId: d.toId, createdAt: d.createdAt })),
      isDone: page.isDone,
      continueCursor: page.continueCursor,
    };
  },
});

/** The live register rows among `ids`; a deleted or unknown id is left out. */
export async function rowsById(client: RecordClient, orgId: string, object: "account" | "contact", ids: readonly string[]): Promise<Map<string, RegisterListRow>> {
  const unique = [...new Set(ids)].filter(Boolean).slice(0, EDGES_PER_RECORD_MAX);
  if (!unique.length) return new Map();
  const page = await client.listRegister(orgId, object, { filter: [{ field: "id", op: "in", value: unique }], limit: unique.length });
  return new Map(page.rows.map((r) => [r.id, r]));
}

/** Who has each of these addresses, first or further ones of theirs, by the address in lower case, as the client sees them. */
export async function peopleByEmail(client: RecordClient, orgId: string, emails: readonly string[]): Promise<Map<string, RegisterListRow[]>> {
  const asked = new Set(emails.map((e) => e.trim().toLowerCase()).filter(Boolean).slice(0, EDGES_PER_RECORD_MAX));
  const out = new Map<string, RegisterListRow[]>();
  if (!asked.size) return out;
  const { rows } = await client.listRegister(orgId, "contact", { filter: [{ field: "email", op: "in", value: [...asked] }], limit: EDGES_PER_RECORD_MAX });
  for (const row of rows) for (const email of new Set(allValuesOf(row.values.email, row.values.additionalEmails).map((e) => e.trim().toLowerCase()))) {
    if (asked.has(email)) out.set(email, [...out.get(email) ?? [], row]);
  }
  return out;
}

/** Addresses or domains one read of `knownTo` asks about. */
const ASKED_AT_ONCE = 50;
/** Which of these addresses and company domains the client sees in Canon, in lower case: what is known is not suggested. */
export async function knownTo(client: RecordClient, orgId: string, emails: readonly string[], domains: readonly string[]): Promise<{ emails: Set<string>; domains: Set<string> }> {
  const known = { emails: new Set<string>(), domains: new Set<string>() };
  for (const asked of chunk([...new Set(emails)], ASKED_AT_ONCE)) for (const email of (await peopleByEmail(client, orgId, asked)).keys()) known.emails.add(email);
  for (const asked of chunk([...new Set(domains)], ASKED_AT_ONCE)) {
    const { rows } = await client.listRegister(orgId, "account", { filter: [{ field: "domain", op: "in", value: asked }], limit: asked.length * 2 });
    for (const { values: { domain } } of rows) if (typeof domain === "string") known.domains.add(domain.trim().toLowerCase());
  }
  return known;
}

/** A company and its family's live rows, in one list. The family is capped as rowsById caps it, apart from the company itself. */
async function companyAndFamily(client: RecordClient, orgId: string, id: string, family: readonly string[]): Promise<Map<string, RegisterListRow>> {
  const ids = [...new Set([id, ...[...new Set(family)].slice(0, EDGES_PER_RECORD_MAX)])];
  const pages = await Promise.all(chunk(ids, EDGES_PER_RECORD_MAX).map((part) => rowsById(client, orgId, "account", part)));
  return new Map(pages.flatMap((rows) => [...rows]));
}

const text = (v: unknown) => (typeof v === "string" && v ? v : null);

/**
 * Wait until the record service has projected the caller's org's ledger, for a caller that reads the register right
 * after (a CRM claim taken, an approved hierarchy move). The change is committed by then: a failed wait is logged, never
 * reported as a failed change.
 */
export async function settleAfterCommit(ctx: ActionCtx, client: Pick<RecordClient, "mode" | "nudgeProjector">, orgId: string) {
  try {
    await waitForProjector(ctx, client, orgId);
  } catch (cause) {
    console.error(`Projector wait after a committed change failed (org ${orgId}): ${cause instanceof Error ? cause.message : String(cause)}`);
  }
}

export type EdgeChange = Infer<typeof command>;
export type EdgeWrite = (args: { orgId: Id<"organizations">; userId: Id<"users">; command: EdgeChange; seed?: string }) => Promise<EdgeResult>;

async function change(ctx: ActionCtx, cmd: EdgeChange): Promise<EdgeResult> {
  const result = await changeAs(ctx, await requireCaller(ctx), cmd);
  if (result.status === "invalid") throw new ConvexError(result.message);
  return result;
}

/**
 * A caller's change to edges, after reading both ends as they see them. `write` is the transaction that makes it:
 * `apply` by default, or a caller's own mutation that checks more in the same transaction (the account hierarchy's
 * compare-and-set). An invalid result is returned, not thrown, so that caller can keep it. It returns at commit;
 * `settle` also waits for the record service to project it (settleAfterCommit), for a caller that reads the register next.
 */
export async function changeAs(
  ctx: ActionCtx, caller: ActionCaller, cmd: EdgeChange, write: EdgeWrite = (args) => ctx.runMutation(internal.associations.apply, args), opts: { settle?: boolean } = {},
): Promise<EdgeResult> {
  // Both ends are read as the caller sees them (CP14): a record they cannot see is not found, and linking edits them.
  const client = callerClient(ctx, caller);
  const isParent = cmd.op === "setParent";
  if (!may(caller.access, isParent ? "account" : "contact", "edit")) throw new ConvexError(`Your role cannot edit ${isParent ? "companies" : "people"}`);
  // Where a person works is their accountId: a role that can't write the field can't change it through a link.
  if (!isParent) refuseLockedWrite(caller.access, "contact", ["accountId"]);
  const contactId = isParent ? null : cmd.fromId;
  // Both ends must be live records of the caller's workspace that they see, a company being removed included: a
  // company they cannot see answers as one that does not exist, never by whether the person is linked to it. A link to
  // a deleted company is hidden from every read, and comes back with the company when it is restored.
  const accountIds = isParent ? [cmd.accountId, ...(cmd.parentId ? [cmd.parentId] : [])] : [cmd.toId];
  const [contacts, accounts] = await Promise.all([
    contactId ? rowsById(client, caller.orgId, "contact", [contactId]) : Promise.resolve(new Map<string, RegisterListRow>()),
    rowsById(client, caller.orgId, "account", accountIds),
  ]);
  if (contactId && !contacts.has(contactId)) throw new ConvexError("Contact not found");
  if (accountIds.some((id) => !accounts.has(id))) throw new ConvexError("Company not found");
  // The company the register lists for the contact: its first edge, if this is the first change to its companies.
  const person = contactId ? contacts.get(contactId) : undefined;
  const seed = person?.viaAccountId ?? person?.accountId;
  const result = await write({ orgId: caller.orgId as Id<"organizations">, userId: caller.userId as Id<"users">, command: cmd, ...(seed ? { seed } : {}) });
  if (result.status === "applied" && opts.settle) await settleAfterCommit(ctx, client, caller.orgId);
  return result;
}

/** Link a contact to a company; the contact's first company is its primary. */
export const link = action({
  args: { contactId: v.string(), accountId: v.string(), primary: v.optional(v.boolean()) },
  returns: edgeResult,
  handler: (ctx, args): Promise<EdgeResult> => change(ctx, { op: "link", fromId: args.contactId, toId: args.accountId, ...(args.primary ? { primary: true } : {}) }),
});

/** Remove a contact's company. Removing the primary makes the oldest remaining company primary. */
export const unlink = action({
  args: { contactId: v.string(), accountId: v.string() },
  returns: edgeResult,
  handler: (ctx, args): Promise<EdgeResult> => change(ctx, { op: "unlink", fromId: args.contactId, toId: args.accountId }),
});

/** Make one of a contact's companies its primary, and the others not, in one transaction. */
export const makePrimary = action({
  args: { contactId: v.string(), accountId: v.string() },
  returns: edgeResult,
  handler: (ctx, args): Promise<EdgeResult> => change(ctx, { op: "makePrimary", fromId: args.contactId, toId: args.accountId }),
});

/** Set or (null) remove a company's parent company. */
export const setParent = action({
  args: { accountId: v.string(), parentId: v.union(v.string(), v.null()) },
  returns: edgeResult,
  handler: (ctx, args): Promise<EdgeResult> => change(ctx, { op: "setParent", accountId: args.accountId, parentId: args.parentId }),
});

/** A company's parent and child links, and the CRM parents that differ from its parent in Canon, in one snapshot. */
export const family = internalQuery({
  args: { orgId: v.id("organizations"), accountId: v.string() },
  handler: async (ctx, args) => {
    const [parents, children] = await Promise.all([
      edgesOf(ctx, args.orgId, "account_parent", "from", args.accountId), edgesOf(ctx, args.orgId, "account_parent", "to", args.accountId),
    ]);
    const parentIds = parents.active.map((e) => e.toId);
    return { parentIds, childIds: children.active.map((e) => e.fromId), crmParents: await crmParentsOf(ctx, args.orgId, args.accountId, parentIds[0] ?? null) };
  },
});

/** What CRMs say about links from one record, where a person's choice held against them (EdgeWriter.crm). */
export const claimsOf = internalQuery({
  args: { orgId: v.id("organizations"), fromId: v.string() },
  handler: (ctx, args): Promise<StoredDisagreement[]> => disagreementsOf(ctx, args.orgId, args.fromId),
});

/** One kept disagreement of the caller's workspace, or null. */
export const claim = internalQuery({
  args: { orgId: v.id("organizations"), id: v.string() },
  handler: async (ctx, args): Promise<StoredDisagreement | null> => {
    const id = ctx.db.normalizeId("parentDisagreements", args.id);
    const d = id && (await ctx.db.get(id));
    return d && d.orgId === args.orgId ? asDisagreement(d) : null;
  },
});

/**
 * Take what a CRM record says over what a person decided in Canon. The change is the record page's (both ends read
 * as the caller sees them), written with the CRM record as its source and the caller as its actor: the link is the
 * CRM's again, so later imports and syncs move it. `write` is the transaction, given the expected claim.
 */
async function takeCrm(ctx: ActionCtx, id: string, check: (d: StoredDisagreement) => EdgeChange | null, write: (d: StoredDisagreement, a: Parameters<EdgeWrite>[0]) => Promise<EdgeResult>): Promise<EdgeResult> {
  const caller = await requireCaller(ctx);
  const d: StoredDisagreement | null = await ctx.runQuery(internal.associations.claim, { orgId: caller.orgId as Id<"organizations">, id });
  const cmd = d && check(d);
  if (!d || !cmd) throw new ConvexError("Canon already follows the CRM here");
  // The CRM note reads the register next, as it did: this one waits for the projector.
  const result = await changeAs(ctx, caller, cmd, (a) => write(d, a), { settle: true });
  if (result.status === "invalid") throw new ConvexError(result.message);
  return result;
}

/** Use what a CRM record says a company's parent is, where a person's parent in Canon held against it. */
export const useCrmParent = action({
  args: { accountId: v.string(), crmRef: v.string() },
  returns: edgeResult,
  handler: async (ctx, args): Promise<EdgeResult> => {
    const caller = await requireCaller(ctx);
    const kept: StoredDisagreement[] = await ctx.runQuery(internal.associations.claimsOf, { orgId: caller.orgId as Id<"organizations">, fromId: args.accountId });
    const d = kept.find((k) => k.association === "account_parent" && k.ref === args.crmRef);
    if (!d) throw new ConvexError("Canon already follows the CRM's parent for this company");
    return takeCrm(ctx, d.id, (x) => ({ op: "setParent", accountId: x.fromId, parentId: x.toId }), (x, a) =>
      ctx.runMutation(internal.associations.applyCrm, { orgId: a.orgId, userId: a.userId, id: x.id, toId: x.toId }));
  },
});

/** Use what a CRM record says about a person's company: that they are at it, or that it is their primary company. */
export const useCrmCompany = action({
  args: { id: v.string() },
  returns: edgeResult,
  handler: (ctx, args): Promise<EdgeResult> =>
    takeCrm(ctx, args.id, (d) => (d.association === "contact_account" && d.toId ? { op: "link", fromId: d.fromId, toId: d.toId, ...(d.primary ? { primary: true } : {}) } : null), (d, a) =>
      ctx.runMutation(internal.associations.applyCrm, { orgId: a.orgId, userId: a.userId, id: d.id, toId: d.toId, ...(a.seed ? { seed: a.seed } : {}) })),
});

/**
 * A CRM's parent or company link written as its CRM record, by the person who chose it, while the CRM still says it.
 * Then what that CRM record said about it is no longer kept: for a parent, every CRM's parent of the company; for a
 * company, the claim taken, and that the person is at the company when the claim was that it is primary.
 */
export const applyCrm = internalMutation({
  args: { orgId: v.id("organizations"), userId: v.id("users"), id: v.string(), toId: v.union(v.string(), v.null()), seed: v.optional(v.string()) },
  returns: edgeResult,
  handler: async (ctx, a): Promise<EdgeResult> => {
    const rowId = ctx.db.normalizeId("parentDisagreements", a.id);
    const row = rowId && (await ctx.db.get(rowId));
    const d = row && row.orgId === a.orgId ? asDisagreement(row) : null;
    if (!d || d.toId !== a.toId || d.association === "deal_contact") return { status: "invalid", message: "What the CRM says changed. Reload the page." };
    // A company or person merged away since the claim was kept: its link would land on a dead record.
    const merged = [...await mergedAway(ctx, a.orgId, d.association === "account_parent" ? "account" : "contact", [d.fromId]), ...await mergedAway(ctx, a.orgId, "account", d.toId ? [d.toId] : [])];
    if (merged.length) return { status: "invalid", message: mergedAwayMessage(merged[0]!) };
    const edgeCtx = { orgId: a.orgId, source: { kind: d.provider, ref: d.ref }, actor: { kind: "user" as const, id: a.userId }, now: Date.now() };
    const cmd: EdgeCommand = d.association === "account_parent"
      ? { op: "setParent", accountId: d.fromId, parentId: d.toId }
      : { op: "link", fromId: d.fromId, toId: d.toId!, primary: d.primary === true };
    const result = await applyEdgeCommand(edgeStore(ctx), edgeCtx, cmd, a.seed);
    if (result.status === "invalid") return result;
    for (const k of await disagreementsOf(ctx, a.orgId, d.fromId)) {
      const settled = d.association === "account_parent" ? k.association === "account_parent" : k.association === d.association && k.toId === d.toId && (d.primary || !k.primary);
      if (settled) await ctx.db.delete(k.id as Id<"parentDisagreements">);
    }
    return result;
  },
});

export type RelatedCompany = { id: string; name: string; domain: string | null; primary: boolean };
/** What a CRM record says a company's parent is, where it differs from the parent a person chose in Canon. */
export type CrmParent = { provider: "salesforce" | "hubspot"; ref: string; parent: RelatedCompany | null; seenAt: number };
/** What a CRM record says about a person's company, where it differs from what a person chose in Canon: that they are at it, or (`primary`) that it is their primary company. */
export type CrmCompany = { id: string; provider: "salesforce" | "hubspot"; company: RelatedCompany; primary: boolean };
export type RelatedPerson = { id: string; name: string; title: string | null; email: string | null; /** `invalid`: it doesn't work. */ emailStatus?: string | null; phone: string | null; linkedinUrl: string | null; primary: boolean };
/**
 * `companyHidden`: the caller's role hides which company a person works at, so none is named on either side.
 * `companyLocked`: their role can't change it, hidden or not, so changeAs refuses every link between a person and a company.
 */
export type Related = { companyHidden?: true; companyLocked?: true } & (
  | { object: "contact"; companies: RelatedCompany[]; deals: ContactDeal[]; crmCompanies: CrmCompany[] }
  | { object: "account"; people: RelatedPerson[]; parent: RelatedCompany | null; children: RelatedCompany[]; crmParents: CrmParent[] });

const companyOf = (row: RegisterListRow, primary: boolean): RelatedCompany => ({ id: row.id, name: row.title || row.id, domain: text(row.values.domain), primary });

/**
 * For each of `contactIds`, whether anyone has worked the person's companies (they have an edge), and their edge to
 * `accountId` while it is active. Edges are the truth once worked; the register's `accountId` follows the primary edge
 * only once the record service has written it back.
 */
const LINKS_PAGE = 20; // Up to 4,000 link documents, leaving room to resolve the merged companies.
export const linksTo = internalQuery({
  args: { orgId: v.id("organizations"), accountId: v.string(), contactIds: v.array(v.string()) },
  handler: async (ctx, a): Promise<Array<{ id: string; worked: boolean; primary: boolean | null }>> => {
    if (a.contactIds.length > LINKS_PAGE) throw new ConvexError(`Read at most ${LINKS_PAGE} people at a time`);
    const ids = await companyIds(ctx, a.orgId, a.accountId);
    return Promise.all(a.contactIds.map(async (id) => {
      const rows = await ctx.db.query("associations").withIndex("by_orgId_association_fromId_toId",
        q => q.eq("orgId", a.orgId).eq("association", "contact_account").eq("fromId", id)).take(EDGES_PER_RECORD_MAX);
      const here = rows.filter(e => e.active && ids.includes(e.toId));
      return { id, worked: rows.length > 0, primary: here.length ? here.some(e => e.primary) : null };
    }));
  },
});

const hidesPersonCompany = async (client: RecordClient) => await client.hidesField?.("contact", "accountId") ?? false;

/**
 * The links between a person (`from`) or a company (`to`) and the other, for a caller. Edges know nothing of roles, so
 * every caller's read of these goes through here: none for one whose role hides where a person works, as listContacts answers.
 */
export async function linkedCompanyEdges(ctx: ActionCtx, client: RecordClient, orgId: Id<"organizations">, side: "from" | "to", id: string, tooMany?: string): Promise<Awaited<ReturnType<typeof edgesOf>>> {
  if (await hidesPersonCompany(client)) return { active: [], worked: false };
  return ctx.runQuery(internal.associations.edges, { orgId, association: "contact_account", side, id, tooMany });
}

/** A company's people: those whose primary company it is first, then anyone else linked to it, by name. */
export async function peopleOfCompany(ctx: ActionCtx, client: RecordClient, orgId: Id<"organizations">, accountId: string, tooMany?: string): Promise<RelatedPerson[]> {
  const inbound = await linkedCompanyEdges(ctx, client, orgId, "to", accountId, tooMany);
  // Before the projector catches up, the register can still name an absorbed company.
  const filter = inbound.accountIds ? { accountIds: inbound.accountIds } : { accountId };
  const primaryPeople = await client.listContacts(orgId, { filter, limit: EDGES_PER_RECORD_MAX });
  if (tooMany && primaryPeople.nextCursor) throw new ConvexError(tooMany);
  // A worked person's edges stand over the register, which trails a change until the record service writes it back:
  // one who left this company or moved their primary elsewhere shows so from the change's commit on.
  const ids = primaryPeople.rows.map((c) => c.id);
  const listed = new Set(ids);
  const others = inbound.active.filter((e) => !listed.has(e.fromId));
  const [linkPages, otherRows] = await Promise.all([
    Promise.all(chunk(ids, LINKS_PAGE).map((contactIds) => ctx.runQuery(internal.associations.linksTo, { orgId, accountId, contactIds }))),
    rowsById(client, orgId, "contact", others.map((e) => e.fromId)),
  ]);
  const links = new Map(linkPages.flat().map((l) => [l.id, l]));
  const people = new Map<string, RelatedPerson>(primaryPeople.rows.flatMap((c) => {
    const link = links.get(c.id);
    if (link?.worked && link.primary === null) return [];
    return [[c.id, {
      id: c.id, name: c.fullName || c.id, title: c.title || null, email: c.email || null, emailStatus: c.emailStatus || null, phone: c.phone || null, linkedinUrl: c.linkedinUrl || null, primary: link?.worked ? link.primary === true : true,
    }] as const];
  }));
  for (const e of others) {
    const row = otherRows.get(e.fromId);
    if (!row) continue;
    people.set(row.id, {
      id: row.id, name: row.title || row.id, title: text(row.values.title), email: text(row.values.email), emailStatus: text(row.values.emailStatus), phone: text(row.values.phone), linkedinUrl: text(row.values.linkedinUrl), primary: e.primary,
    });
  }
  return [...people.values()].sort((a, b) => Number(b.primary) - Number(a.primary) || a.name.localeCompare(b.name));
}

/** Resolve the register's primary company when the person has no association stream yet. */
export function registerCompanyId(contact: Pick<RegisterListRow, "accountId" | "viaAccountId">) {
  return contact.accountId ? contact.viaAccountId ?? contact.accountId : undefined;
}

export async function displayedCompanies(ctx: QueryCtx, orgId: Id<"organizations">, contactId: string, linked?: string, requireComplete = false) {
  const out = await edgesOf(ctx, orgId, "contact_account", "from", contactId, requireComplete ? tooManyLinks : undefined);
  if (!out.worked && linked) return [{ id: await liveCompany(ctx, orgId, linked), primary: true }];
  return out.active.map(e => ({ id: e.toId, primary: e.primary })).sort((a, b) => Number(b.primary) - Number(a.primary));
}

export const contactCompanies = internalQuery({
  args: { orgId: v.id("organizations"), contactId: v.string(), linked: v.optional(v.string()), requireComplete: v.optional(v.boolean()) },
  handler: (ctx, a) => displayedCompanies(ctx, a.orgId, a.contactId, a.linked, a.requireComplete),
});

/**
 * A record's related lists. A contact whose companies nobody has worked yet
 * shows the one company the register lists for it, as its primary. Edges to
 * records the register no longer lists (deleted) are left out.
 */
export const related = action({
  args: { object: v.union(v.literal("account"), v.literal("contact")), id: v.string() },
  handler: async (ctx, args): Promise<Related | null> => {
    const caller = await requireCaller(ctx, { read: true });
    // The record and every related one as the caller sees them (CP14).
    const client = callerClient(ctx, caller);
    const orgId = caller.orgId as Id<"organizations">;
    const companyHidden = await hidesPersonCompany(client);
    const flags = {
      ...(companyHidden ? { companyHidden: true as const } : {}),
      ...(mayWriteField(caller.access, "contact", "accountId") ? {} : { companyLocked: true as const }),
    };

    if (args.object === "contact") {
      const [contacts, deals, kept] = await Promise.all([
        rowsById(client, caller.orgId, "contact", [args.id]),
        ctx.runQuery(internal.dealCommittee.dealsOfContact, { orgId, contactId: args.id, access: caller.access }),
        companyHidden ? [] : ctx.runQuery(internal.associations.claimsOf, { orgId, fromId: args.id }),
      ]);
      const contact = contacts.get(args.id);
      if (!contact) return null;
      if (companyHidden) return { object: "contact", ...flags, companies: [], deals, crmCompanies: [] };
      const links = await ctx.runQuery(internal.associations.contactCompanies, { orgId, contactId: args.id, linked: registerCompanyId(contact) });
      // A CRM's company shows while Canon still differs: the person is not at it, or (primary) it is not their primary.
      const claims = kept.filter((d) => d.association === "contact_account" && d.toId && !links.some((l) => l.id === d.toId && (l.primary || !d.primary)));
      const accounts = await rowsById(client, caller.orgId, "account", [...links.map((l) => l.id), ...claims.map((d) => d.toId!)]);
      return {
        object: "contact",
        ...flags,
        companies: links.flatMap((l) => (accounts.has(l.id) ? [companyOf(accounts.get(l.id)!, l.primary)] : [])),
        deals,
        crmCompanies: claims.flatMap((d) => (accounts.has(d.toId!) ? [{ id: d.id, provider: d.provider, company: companyOf(accounts.get(d.toId!)!, false), primary: d.primary === true }] : [])),
      };
    }

    // The company and its family are one list; its people are read beside them.
    const [people, { parentIds, childIds, crmParents, companies }] = await Promise.all([
      peopleOfCompany(ctx, client, orgId, args.id),
      ctx.runQuery(internal.associations.family, { orgId, accountId: args.id }).then(async (f) => ({ ...f, companies: await companyAndFamily(client, caller.orgId, args.id, [
        ...f.parentIds, ...f.childIds, ...f.crmParents.flatMap((d) => (d.parentId ? [d.parentId] : [])),
      ]) })),
    ]);
    if (!companies.has(args.id)) return null;
    const parent = parentIds.map((id) => companies.get(id)).find((r) => r !== undefined);
    return {
      object: "account",
      ...flags,
      people,
      parent: parent ? companyOf(parent, false) : null,
      children: childIds.flatMap((id) => (companies.has(id) ? [companyOf(companies.get(id)!, false)] : [])),
      // A CRM parent the caller cannot see is left out, as every related record is.
      crmParents: crmParents.flatMap((d) => {
        if (d.parentId && !companies.has(d.parentId)) return [];
        return [{ provider: d.provider, ref: d.ref, parent: d.parentId ? companyOf(companies.get(d.parentId)!, false) : null, seenAt: d.seenAt }];
      }),
    };
  },
});

/** A page's requested link types; register identities are checked in shared IN reads. */
export const relatedBatch = action({
  args: { object: v.union(v.literal("account"), v.literal("contact"), v.literal("deal")), ids: v.array(v.string()), targets: v.array(v.union(v.literal("account"), v.literal("contact"), v.literal("deal"))) },
  handler: async (ctx, args): Promise<Array<{ id: string; links: Array<{ object: string; id: string }> }>> => {
    if (args.ids.length > 200) throw new ConvexError("At most 200 records per association batch");
    const caller = await requireCaller(ctx, { read: true });
    const client = callerClient(ctx, caller), orgId = caller.orgId as Id<"organizations">;
    const wanted = new Set(args.targets);
    const source = args.object === "deal" ? null : await rowsById(client, caller.orgId, args.object, args.ids);
    const candidates = await Promise.all(args.ids.map(async (id) => {
      const links: Array<{ object: string; id: string }> = [];
      if (args.object === "deal") {
        const data = await ctx.runQuery(internal.dealCommittee.dealPeople, { orgId, userId: caller.userId as Id<"users">, streamId: id, access: caller.access });
        if (data && wanted.has("account") && data.companyId) links.push({ object: "account", id: data.companyId });
        if (data && wanted.has("contact")) links.push(...data.members.map(m => ({ object: "contact", id: m.contactId })));
      } else if (source?.has(id)) {
        if (args.object === "contact" && wanted.has("account")) {
          const edges = await linkedCompanyEdges(ctx, client, orgId, "from", id);
          const row = source.get(id)!;
          links.push(...(edges.worked ? edges.active.map(e => e.toId) : row.accountId ? [row.accountId] : []).map(id => ({ object: "account", id })));
        }
        if (args.object === "contact" && wanted.has("deal")) {
          const deals = await ctx.runQuery(internal.dealCommittee.dealsOfContact, { orgId, contactId: id, access: caller.access });
          links.push(...deals.map(d => ({ object: "deal", id: d.streamId })));
        }
        if (args.object === "account" && wanted.has("contact")) {
          const edges = await linkedCompanyEdges(ctx, client, orgId, "to", id);
          links.push(...edges.active.map(e => ({ object: "contact", id: e.fromId })));
        }
      }
      return { id, links };
    }));
    if (args.object === "account" && wanted.has("contact") && source?.size) {
      let cursor: string | undefined;
      do {
        const page = await client.listContacts(caller.orgId, { filter: { accountIds: [...source.keys()] }, limit: 200, ...(cursor ? { cursor } : {}) });
        for (const p of page.rows) candidates.find(c => c.id === p.accountId)?.links.push({ object: "contact", id: p.id });
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
    }
    // Refused as a filter where the role hides a deal's Account: no deal is named, rather than the whole batch failing.
    if (args.object === "account" && wanted.has("deal") && source?.size && seesDealCompany(caller.access)) {
      let cursor: string | undefined;
      do {
        const page = await ctx.runAction(api.objects.list, { object: "deal", filter: [{ field: "companyId", op: "in", value: [...source.keys()] }], limit: 200, ...(cursor ? { cursor } : {}) });
        for (const d of page.rows) candidates.find(c => c.id === d.values.companyId)?.links.push({ object: "deal", id: d.id });
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
    }
    const visible = new Map<string, Set<string>>();
    for (const object of ["account", "contact"] as const) {
      const ids = [...new Set(candidates.flatMap(c => c.links.filter(l => l.object === object).map(l => l.id)))];
      const kept = new Set<string>();
      for (let i = 0; i < ids.length; i += 200) for (const id of (await rowsById(client, caller.orgId, object, ids.slice(i, i + 200))).keys()) kept.add(id);
      visible.set(object, kept);
    }
    return candidates.map(c => ({ id: c.id, links: [...new Map(c.links.filter(l => l.object === "deal" || visible.get(l.object)?.has(l.id)).map(l => [`${l.object}:${l.id}`, l])).values()] }));
  },
});
