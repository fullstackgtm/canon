/**
 * Moving to Canon from another CRM with its exported files (docs/crm-move.md): what a workspace has brought in and the
 * answers it gave along the way, so the next file doesn't ask again, and the old CRM's ids its records already have.
 * The files themselves are imported by convex/csvImports.ts, with `source` naming the move.
 */
import { v } from "convex/values";
import { internalQuery, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import type { ImportRecorder } from "./lib/importReceipts";
import { matched } from "./lib/importUndo";
import type { Doc, Id } from "./_generated/dataModel";
import { getCurrentUser } from "./lib";
import { survivorOf } from "./canon";
import { importPermissions, importReader } from "./lib/csvImportAccess";
import { abandonedOutcome, importSaved } from "./lib/csvImportJob";
import { ID } from "./lib/canon/identity";
import { moveKey } from "./lib/objects/csvMove";
import type { ValueMap } from "./lib/objects/csvImport";

/** Claims, addresses or streams one query reads: each may read a claim and follow a merge. */
export const CLAIMS_PAGE = 500;
/** Files a move remembers, newest first, and answers it keeps. */
const FILES_MAX = 60;
const CHOICES_MAX = 500;

const moveOf = (ctx: QueryCtx, orgId: Id<"organizations">, source: string) =>
  ctx.db.query("crmMoves").withIndex("by_orgId_source", (q) => q.eq("orgId", orgId).eq("source", source)).unique();

/** How a running import ended when the action behind it is gone (it hit its time limit, or the server stopped), or null while it runs. */
async function endedEarly(ctx: QueryCtx, job: Doc<"backgroundJobs">, scheduledId: Id<"_scheduled_functions"> | undefined): Promise<"completed" | "failed" | null> {
  if (!scheduledId) return null;
  const scheduled = await ctx.db.system.get(scheduledId);
  const gone = !scheduled || scheduled.state.kind === "failed" || scheduled.state.kind === "canceled";
  return !gone ? null : importSaved(job) ? "completed" : "failed";
}

/** The workspace's moves, newest first, each file with what its import did. Null for a member who can't import. */
export const list = query({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user || !await importPermissions(ctx, user)) return null;
    const moves = await ctx.db.query("crmMoves").withIndex("by_orgId_source", (q) => q.eq("orgId", user.orgId)).take(20);
    const mayRead = await importReader(ctx, user);
    const deals = await importPermissions(ctx, user, "deal") !== null;
    return Promise.all(moves.sort((a, b) => b.updatedAt - a.updatedAt).map(async (m) => ({
      source: m.source, label: m.label, choices: m.choices.filter((c) => deals || !c.deal).map(({ field, from, to }) => ({ field, from, to })),
      files: await Promise.all(m.files.filter((f) => deals || f.object !== "deal").map(async (f) => {
        const job = await ctx.db.get(f.jobId);
        const { jobId, object, kind, name, at } = f;
        const run = await ctx.db.query("csvImportRuns").withIndex("by_jobId", (q) => q.eq("jobId", jobId)).unique();
        const ended = job?.status === "processing" ? await endedEarly(ctx, job, run?.scheduledId) : null;
        return { jobId, object, kind, name, at, undone: run?.undoneAt !== undefined, status: ended ?? job?.status ?? null, detail: job && mayRead(job) ? (ended === "completed" ? abandonedOutcome(job).detail : job.detail ?? null) : null };
      })),
    })));
  },
});

/** Remember an import a move started, in the transaction that starts it. */
export async function rememberFile(ctx: MutationCtx, a: {
  orgId: Id<"organizations">; source: string; label?: string; choices: ValueMap; file: Doc<"crmMoves">["files"][number];
}) {
  const move = await moveOf(ctx, a.orgId, a.source);
  const keyOf = (c: { field: string; from: string }) => `${c.field}\u0000${c.from.toLowerCase()}`;
  const saved = new Map((move?.choices ?? []).map((c) => [keyOf(c), c]));
  for (const c of a.choices) {
    const was = saved.get(keyOf(c)), deal = was ? was.deal : a.file.object === "deal";
    saved.set(keyOf(c), { field: c.field, from: c.from, to: c.to, ...(deal ? { deal } : {}) });
  }
  const choices = [...saved.values()].slice(-CHOICES_MAX);
  const files = [a.file, ...(move?.files ?? [])].slice(0, FILES_MAX);
  if (move) await ctx.db.patch(move._id, { choices, files, updatedAt: a.file.at });
  else await ctx.db.insert("crmMoves", { orgId: a.orgId, source: a.source, label: a.label?.trim().slice(0, 80) || a.source, choices, files, updatedAt: a.file.at });
}

/** A page of the records that have an id under `provider`: the ledger stream each leads to, and what that is. One an import's undo archived has no id any more. */
export const claims = internalQuery({
  args: { orgId: v.id("organizations"), provider: v.string(), after: v.string() },
  handler: async (ctx, { orgId, provider, after }) => {
    const page = await ctx.db.query("canonExternalIds").withIndex("by_orgId_provider_externalId", (q) =>
      q.eq("orgId", orgId).eq("provider", provider).gt("externalId", after)).take(CLAIMS_PAGE);
    const rows = await Promise.all(page.map(async (claim) => {
      const stream = await survivorOf(ctx, claim.entityId);
      const entity = await ctx.db.get(stream);
      const dealId = entity?.projectionTable === "deals" ? ctx.db.normalizeId("deals", entity.projectionId) : null;
      const deal = dealId ? await ctx.db.get(dealId) : null;
      const state = await matched(ctx, orgId, stream);
      if (state.kind === "free") return null;
      const archived = state.kind === "archived" || deal?.archivedAt !== undefined;
      return {
        id: claim.externalId, stream: stream as string, type: entity?.entityType ?? null, archived,
        ...(deal ? { deal: { dealId: deal._id as string, companyId: deal.companyId ?? null, currency: deal.currency } } : {}),
      };
    }));
    return { rows: rows.filter((r) => r !== null), next: page.length === CLAIMS_PAGE ? page[page.length - 1].externalId : null };
  },
});

/** The record each website or email leads to in the ledger. The register can be a moment behind it. */
export const addressHolders = internalQuery({
  args: { orgId: v.id("organizations"), object: v.union(v.literal("account"), v.literal("contact")), keys: v.array(v.string()) },
  handler: async (ctx, { orgId, object, keys }) => {
    const found = await Promise.all(keys.map(async (key) => {
      const row = await ctx.db.query("canonExternalIds").withIndex("by_orgId_provider_externalId", (q) =>
        q.eq("orgId", orgId).eq("provider", object === "account" ? ID.domain : ID.email).eq("externalId", key)).first();
      if (!row) return null;
      const stream = await survivorOf(ctx, row.entityId);
      if ((await matched(ctx, orgId, stream)).kind === "free") return null;
      return { key, stream: stream as string, name: (await ctx.db.get(stream))?.label ?? "" };
    }));
    return found.filter((f) => f !== null);
  },
});

type SourceId = { provider: string; externalId: string };

/** The company or person an old CRM's id leads to, or null when it leads nowhere or an undo archived what it led to. */
export async function claimedParty(ctx: QueryCtx, orgId: Id<"organizations">, source: SourceId): Promise<string | null> {
  const claim = await ctx.db.query("canonExternalIds").withIndex("by_orgId_provider_externalId", (q) =>
    q.eq("orgId", orgId).eq("provider", source.provider).eq("externalId", source.externalId)).first();
  const held = claim && await survivorOf(ctx, claim.entityId);
  return held && (await matched(ctx, orgId, held)).kind !== "free" ? held : null;
}

/**
 * The one place that decides whether a row may write to a record under its old id, for one batch of writes, whatever
 * the row was matched by: an id, an address or a name. An id leads to one record. A record takes one id of a CRM, unless
 * two that had one each were merged in Canon. Answers why not, or null.
 * `leads`: where the id leads now. `record`: what the row writes to (null: a new one). `stream`: its ledger stream, when it has one.
 */
export function idGate(ctx: QueryCtx) {
  /** The id each record of this batch takes: its claims are only written when the batch is. */
  const takes = new Map<string, string>();
  return async (source: SourceId, leads: string | null, record: string | null, stream?: string | null): Promise<string | null> => {
    if (record === null || leads === record) return null;
    const entity = stream ? ctx.db.normalizeId("canonEntities", stream) : null;
    const ids = entity ? await ctx.db.query("canonExternalIds").withIndex("by_entityId", (q) => q.eq("entityId", entity)).take(CLAIMS_PAGE) : [];
    const other = (takes.get(record) ?? source.externalId) !== source.externalId || ids.some((x) => x.provider === source.provider && x.externalId !== source.externalId);
    if (leads !== null || other) return "This record changed while the file was imported. Import the file again.";
    takes.set(record, source.externalId);
    return null;
  };
}

/** Claim a deal's old id. One whose deal is gone from Canon is free again. `rec`: an undo of the import gives it up. */
export async function claimDeal(ctx: MutationCtx, orgId: Id<"organizations">, source: { provider: string; externalId: string }, streamId: string, rec: ImportRecorder | null) {
  const entityId = streamId as Id<"canonEntities">;
  const claim = await ctx.db.query("canonExternalIds").withIndex("by_orgId_provider_externalId", (q) =>
    q.eq("orgId", orgId).eq("provider", source.provider).eq("externalId", source.externalId)).first();
  if (!claim) await ctx.db.insert("canonExternalIds", { orgId, entityId, ...source });
  else if (claim.entityId !== entityId) await ctx.db.patch(claim._id, { entityId });
  else return;
  await rec?.claim(streamId, "deal", { stream: streamId, ...source });
}

/** A move's name as its files' ids are kept under. */
export const isMoveKey = (source: string) => source.length > 0 && moveKey(source) === source;
