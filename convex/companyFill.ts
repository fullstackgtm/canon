/**
 * Fill the blank industry, country and employee count of a workspace's accounts from the free company data (the shared
 * People Data Labs index), so an account someone brought in can be ranked (docs/enrich-free-fill.md, "Accounts in Canon").
 *
 * One background run per workspace, asked for by every way a company comes in (lib/companyFillWake.ts). It makes no paid
 * call and touches no CRM. Each value goes through the record's ledger as `enrichment` (lib/canon/partyLedger.ts
 * fillBlanks): only a blank is filled, and any later value from a file, a CRM or a person wins over it.
 *
 * Role: a fill someone's import started keeps to what that person may edit. What it leaves for that reason is filled
 * once someone who may edit it opens Accounts.
 */
import { v } from "convex/values";
import { internalAction, internalMutation, internalQuery, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { getCurrentUser } from "./lib";
import { mayWriteField, canSeeRecord } from "./lib/access";
import { fillBlanks, resubmitUnprocessed, syncPartyBatch } from "./lib/canon/partyLedger";
import { mayWrite } from "./lib/canon/gate";
import { REQUESTS_MAX, requestCompanyFill } from "./lib/companyFillWake";
import { basicsFrom, lookupDomains, PDL_SOURCE } from "./lib/enrich/freeFill";
import { registerRead } from "./lib/objects/validators";
import { BASICS, type Basic } from "./lib/research/companyBasics";
import { atLeastVersion, type RecordClient } from "./lib/recordClient";
import type { AccountRow, SharedCompanyDetail } from "./lib/recordContract";
import { partyStores, partySyncHasBudget, registerStream, orgOwnership } from "./canon";
import { sharedProspectIndexConfigured } from "./marketSize";
import { principalAccess } from "./permissions";
import { clientFor, registerReadOf, waitForProjector } from "./records";

const MINUTE = 60_000;
/** Longer than an action may run, so a run that died frees the workspace. */
const LEASE_MS = 11 * MINUTE;
/** An action hands over to the next before Convex stops it at ten minutes. */
const HANDOVER_MS = 7 * MINUTE;
/** Runs of one workspace start at least this far apart. */
const SPACING_MS = MINUTE;
/** Waits between tries while the free data can't be reached; after the last, the next import or visit to Accounts tries again. */
const RETRY_MS = [10 * MINUTE, 30 * MINUTE, 60 * MINUTE];
const PAGE = 200;
/** Accounts one transaction writes. */
const WRITE_BATCH = 20;

const stateOf = (ctx: QueryCtx, orgId: Id<"organizations">) => ctx.db.query("companyFills").withIndex("by_orgId", (q) => q.eq("orgId", orgId)).unique();
const requestsOf = (ctx: QueryCtx, orgId: Id<"organizations">) => ctx.db.query("companyFillRequests").withIndex("by_orgId", (q) => q.eq("orgId", orgId)).take(REQUESTS_MAX);

/** Ask from an action. Without `userId`, the signed-in caller, or nobody in a background one. */
export const request = internalMutation({
  args: { orgId: v.id("organizations"), userId: v.optional(v.id("users")) },
  handler: async (ctx, { orgId, userId }) => {
    await requestCompanyFill(ctx, orgId, { userId: userId ?? (await getCurrentUser(ctx))?._id });
    return null;
  },
});

/**
 * Accounts someone who may edit them is looking at have blanks: fill what no run has looked at, such as accounts from
 * before this existed, a run that was lost or gave up, or what an earlier run left for the role of whoever started it.
 */
export const ensure = internalMutation({
  args: { orgId: v.id("organizations"), userId: v.id("users") },
  handler: async (ctx, { orgId, userId }) => {
    const state = await stateOf(ctx, orgId);
    const now = Date.now();
    if (state?.leaseUntil && state.leaseUntil > now) return null;
    const left = state?.leftFor !== undefined && !state.leftFor.includes(userId);
    const stopped = Boolean(state?.leaseUntil) || (state?.down === true && now - (state.finishedAt ?? 0) > 60 * MINUTE);
    if (state && !left && !stopped) return null;
    await requestCompanyFill(ctx, orgId, { userId, ...(left ? { full: true } : {}), delayMs: 0 });
    return null;
  },
});

/** A CSV import is writing this workspace: the fill waits, so the two never contend for the same ledger. */
async function importing(ctx: QueryCtx, orgId: Id<"organizations">) {
  const jobs = await ctx.db.query("backgroundJobs")
    .withIndex("by_orgId_and_kind_and_status_and_startedAt", (q) => q.eq("orgId", orgId).eq("kind", "contact_sweep").eq("status", "processing").gte("startedAt", Date.now() - 15 * MINUTE)).take(20);
  return jobs.some((job) => job.csvObject !== undefined);
}

/**
 * A Salesforce bulk import writes rows nobody has worked straight to the record service, where a fill has only the row
 * it read to tell a blank by. The two never run together: the fill waits, and one that is running stops.
 */
async function salesforceImporting(ctx: QueryCtx, orgId: Id<"organizations">) {
  const job = await ctx.db.query("sfImportJobs").withIndex("by_orgId_and_startedAt", (q) => q.eq("orgId", orgId)).order("desc").first();
  // A read of the history alone adds no company.
  return !job?.history && (job?.status === "queued" || job?.status === "running") && (job.heartbeatAt ?? job.startedAt) > Date.now() - 15 * MINUTE;
}

/** Take the workspace's waiting requests as one run, or wait for what is in its way. */
export const start = internalMutation({
  args: { orgId: v.id("organizations") },
  handler: async (ctx, { orgId }) => {
    const requests = await requestsOf(ctx, orgId);
    if (!requests.length) return null;
    const org = await ctx.db.get(orgId);
    if (!org || org.clerkDeletedAt || !sharedProspectIndexConfigured()) {
      for (const r of requests) await ctx.db.delete(r._id);
      return null;
    }
    const state = await stateOf(ctx, orgId);
    const now = Date.now();
    const transfer = await ctx.db.query("workspaceImports").withIndex("by_orgId", (q) => q.eq("orgId", orgId)).order("desc").first();
    const wait = state?.leaseUntil && state.leaseUntil > now ? SPACING_MS
      : transfer?.status === "running" ? 5 * MINUTE
      : await importing(ctx, orgId) ? MINUTE / 4
      : await salesforceImporting(ctx, orgId) ? MINUTE
      : Math.max(0, (state?.finishedAt ?? 0) + SPACING_MS - now);
    if (wait) {
      for (const r of requests) await ctx.db.patch(r._id, { runAt: now + wait });
      await ctx.scheduler.runAfter(wait, internal.companyFill.start, { orgId });
      return null;
    }
    for (const r of requests) await ctx.db.delete(r._id);
    const full = state?.through === undefined || requests.some((r) => r.full);
    const askers = [...new Set(requests.flatMap((r) => r.userId ?? []))];
    const run = { run: now, leaseUntil: now + LEASE_MS };
    if (state) await ctx.db.patch(state._id, run);
    else await ctx.db.insert("companyFills", { orgId, ...run });
    await ctx.scheduler.runAfter(0, internal.companyFill.run, { orgId, run: now, askers, full, after: full ? 0 : state!.through! });
    return null;
  },
});

/** The run's state while it still holds the workspace. */
async function held(ctx: MutationCtx, orgId: Id<"organizations">, run: number) {
  const state = await stateOf(ctx, orgId);
  const org = await ctx.db.get(orgId);
  if (state?.run !== run || !state.leaseUntil || !org || org.clerkDeletedAt) return null;
  if (!await salesforceImporting(ctx, orgId)) return state;
  // The import asks for a fill when it ends, which looks at everything this run was to.
  await ctx.db.patch(state._id, { leaseUntil: undefined });
  return null;
}

/** Still this run's turn; it keeps the workspace for another lease. */
export const keep = internalMutation({
  args: { orgId: v.id("organizations"), run: v.number() },
  handler: async (ctx, { orgId, run }) => {
    const state = await held(ctx, orgId, run);
    if (state) await ctx.db.patch(state._id, { leaseUntil: Date.now() + LEASE_MS });
    return state !== null;
  },
});

/** The basics this workspace lets a lookup fill (canonFieldOwnership). */
export const allowed = internalQuery({
  args: { orgId: v.id("organizations") },
  handler: async (ctx, { orgId }): Promise<Basic[]> => {
    const ownership = await orgOwnership(ctx, orgId);
    return BASICS.filter((field) => mayWrite("enrichment", field, ownership, "account"));
  },
});

export const finish = internalMutation({
  args: { orgId: v.id("organizations"), run: v.number(), askers: v.array(v.id("users")), full: v.boolean(), through: v.optional(v.number()), left: v.boolean() },
  handler: async (ctx, { orgId, run, askers, full, through, left }) => {
    const state = await held(ctx, orgId, run);
    if (!state) return null;
    const now = Date.now();
    if (through !== undefined) {
      // A run for several people keeps to what all of them may edit, so any one of them may still fill the rest.
      const leftFor = left ? [...new Set([...(state.leftFor ?? []), ...(askers.length === 1 ? askers : [])])] : full ? undefined : state.leftFor;
      await ctx.db.patch(state._id, { leaseUntil: undefined, finishedAt: now, through, down: undefined, tries: undefined, leftFor });
      return null;
    }
    // The free data or the record service could not be reached. Nothing is marked as looked at, so a later run does it all.
    const tries = (state.tries ?? 0) + 1;
    const again = RETRY_MS[tries - 1];
    await ctx.db.patch(state._id, { leaseUntil: undefined, finishedAt: now, down: true, tries: again === undefined ? undefined : tries });
    if (again !== undefined) for (const userId of askers.length ? askers : [undefined]) await requestCompanyFill(ctx, orgId, { ...(userId ? { userId } : {}), ...(full ? { full: true } : {}), delayMs: again });
    return null;
  },
});

const fillRow = v.object({
  id: v.string(), name: v.string(), domain: v.string(), row: registerRead, evidence: v.string(),
  values: v.object({ industry: v.optional(v.string()), country: v.optional(v.string()), employees: v.optional(v.number()) }),
});

type Fill = typeof fillRow.type;

/** Write one batch of looked-up values. `left`: a role kept something from being filled; `unprocessed`: past this transaction's budget. */
export const write = internalMutation({
  args: { orgId: v.id("organizations"), run: v.number(), askers: v.array(v.id("users")), rows: v.array(fillRow) },
  handler: async (ctx, { orgId, run, askers, rows }): Promise<{ left: boolean; unprocessed: string[] }> => {
    if (!await held(ctx, orgId, run)) return { left: false, unprocessed: [] };
    // Someone who has left the workspace may write nothing.
    const accesses = askers.length ? await principalAccess(ctx, orgId, askers) : [];
    if (!accesses) return { left: true, unprocessed: [] };
    const stores = partyStores(ctx);
    let left = false;
    const { unprocessed } = await syncPartyBatch(rows, {
      hasBudget: () => partySyncHasBudget(ctx),
      visit: async ({ id, name, domain, row, evidence, values }) => {
        const streamId = row.stream ? await registerStream(ctx, orgId, "account", row.stream) : undefined;
        if (row.stream && !streamId) return;
        const out = await fillBlanks(stores, {
          orgId, recordId: id, name, domain, values, evidence, now: Date.now(),
          dataset: PDL_SOURCE, ...(streamId ? { streamId } : {}), ...(row.snapshot && "domain" in row.snapshot ? { snapshot: row.snapshot } : {}),
          may: (field, owner) => accesses.every((a) => mayWriteField(a, "account", field) && canSeeRecord(a, "account", true, owner === undefined ? row.ownerId ?? null : owner)),
        });
        if (out.left) left = true;
      },
    });
    return { left, unprocessed: unprocessed.map((r) => r.id) };
  },
});

/**
 * Look up every account with a blank that changed since `after`, and fill what the free data knows, a page at a time
 * in id order: an account that is filled or changes meanwhile shifts no page, and the next action picks up at `afterId`.
 */
export const run = internalAction({
  args: {
    orgId: v.id("organizations"), run: v.number(), askers: v.array(v.id("users")), full: v.boolean(), after: v.number(),
    at: v.optional(v.object({ afterId: v.string(), through: v.number(), left: v.boolean() })),
  },
  handler: async (ctx, a) => {
    const { orgId, run, askers, full, after } = a;
    const began = Date.now();
    const client = clientFor(ctx);
    let left = a.at?.left ?? false;
    try {
      // An older service would hand the values to the Salesforce sync as edits to push (services/record-service register.ts).
      if (client.mode === "http" && !atLeastVersion(await client.contractVersion(), "1.72.0")) throw new Error("the record service is older than 1.72.0");
      // Accounts an import just wrote reach the lists read here through the record service's projector.
      if (!a.at) await waitForProjector(ctx, client, orgId);
      const through = a.at?.through ?? (await client.list(orgId, { sort: { field: "updatedAt", dir: "desc" }, limit: 1 })).rows[0]?.updatedAt ?? 0;
      const fields = await ctx.runQuery(internal.companyFill.allowed, { orgId });
      let afterId = a.at?.afterId ?? "";
      while (fields.length) {
        const { rows } = await client.list(orgId, { filter: { blank: { any: fields, since: after, afterId } }, sort: { field: "id", dir: "asc" }, limit: PAGE });
        if (!rows.length) break;
        if (!await ctx.runMutation(internal.companyFill.keep, { orgId, run })) return null;
        const wanted = [...new Set(rows.flatMap((r) => lookupDomains(r.domain)))];
        const index = new Map<string, SharedCompanyDetail>(wanted.length ? (await client.lookupShared(wanted)).map((r) => [r.domain, r]) : []);
        const fills = rows.flatMap((r) => fillOf(r, index, fields));
        for (let i = 0; i < fills.length; i += WRITE_BATCH) {
          await resubmitUnprocessed(await rereadUnworked(client, orgId, fills.slice(i, i + WRITE_BATCH)), async (batch) => {
            const out = await ctx.runMutation(internal.companyFill.write, { orgId, run, askers, rows: batch });
            if (out.left) left = true;
            return batch.filter((r) => out.unprocessed.includes(r.id));
          });
        }
        afterId = rows.at(-1)!.id;
        if (rows.length < PAGE) break;
        if (Date.now() - began > HANDOVER_MS) {
          await ctx.scheduler.runAfter(0, internal.companyFill.run, { orgId, run, askers, full, after, at: { afterId, through, left } });
          return null;
        }
      }
      // Accounts reads the list again when this finishes, so the values and the ranking are in it by then.
      await waitForProjector(ctx, client, orgId);
      await ctx.runMutation(internal.companyFill.finish, { orgId, run, askers, full, through, left });
    } catch (error) {
      console.warn(`company fill: ${error instanceof Error ? error.message.slice(0, 200) : String(error)}`);
      await ctx.runMutation(internal.companyFill.finish, { orgId, run, askers, full, left });
    }
    return null;
  },
});

/**
 * An unworked account has no ledger to check a fill against, only its register row, which may have changed since
 * the page was read: read it again just before the write, and leave out what has been filled since.
 */
async function rereadUnworked(client: Pick<RecordClient, "get">, orgId: string, fills: Fill[]): Promise<Fill[]> {
  const read = await Promise.all(fills.map(async (fill): Promise<Fill[]> => {
    if (fill.row.stream) return [fill];
    const account = (await client.get(orgId, fill.id))?.account;
    if (!account) return [];
    const values = Object.fromEntries(Object.entries(fill.values).filter(([field]) => (account[field as Basic] ?? "") === ""));
    return Object.keys(values).length ? [{ ...fill, row: registerReadOf("account", account), values }] : [];
  }));
  return read.flat();
}

/** The write for one account: its blanks the free data has a value for, or nothing. */
function fillOf(row: AccountRow, index: ReadonlyMap<string, SharedCompanyDetail>, fields: readonly Basic[]): Fill[] {
  const found = basicsFrom(row, index);
  if (!found) return [];
  const values = Object.fromEntries(fields.filter((f) => (row[f] ?? "") === "" && found.values[f] !== undefined).map((f) => [f, found.values[f]]));
  return Object.keys(values).length ? [{ id: row.id, name: row.name, domain: row.domain, row: registerReadOf("account", row), evidence: found.evidence, values }] : [];
}

/** What Accounts says about the lookup; null where this install has no free data. */
export const status = query({
  args: {},
  handler: async (ctx): Promise<{ running: boolean; down: boolean; finishedAt: number | null } | null> => {
    const user = await getCurrentUser(ctx);
    if (!user || !sharedProspectIndexConfigured()) return null;
    const state = await stateOf(ctx, user.orgId);
    // While the data can't be reached a retry is waiting, which is not the same as looking.
    const running = (state?.leaseUntil ?? 0) > Date.now() || (!state?.down && (await requestsOf(ctx, user.orgId)).length > 0);
    return { running, down: !running && state?.down === true, finishedAt: state?.finishedAt ?? null };
  },
});
