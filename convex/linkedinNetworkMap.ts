import { ConvexError, v } from "convex/values";
import { internalMutation, mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { requireUser, userBelongsToOrg } from "./lib";
import { holdCredits, chargeHeldCredits, settleHold } from "./credits";
import { MICRO } from "./lib/creditPacks";
import { paidCallsAllowed } from "./lib/treg";
import { canReserveNetwork, needsNetworkHistory, networkEstimate, NETWORK_STALE_MS } from "./lib/linkedin/networkMap";
import { publicIdentifier } from "./lib/linkedin/warmPaths";

const paidAllowed = () => process.env.CANONCRM_LOCAL_STACK !== "true" && process.env.CI !== "true" && paidCallsAllowed();
const active = (j: Doc<"linkedinNetworkMaps">) => j.phase === "relations" || j.phase === "cleanup" || j.phase === "enrich";
async function mine(ctx: QueryCtx) {
  const user = await requireUser(ctx);
  const accounts = await ctx.db.query("linkedinAccounts").withIndex("by_userId", q => q.eq("userId", user._id)).collect();
  const account = accounts.find(a => a.orgId === user.orgId && a.status !== "disconnected");
  const job = await ctx.db.query("linkedinNetworkMaps").withIndex("by_orgId_userId", q => q.eq("orgId", user.orgId).eq("userId", user._id)).unique();
  return { user, account, job };
}
// Profiles carry full job histories; 100 per page keeps a page far under the 16 MiB read limit.
const COUNT_PAGE = 100;
const COUNT_FRESH_MS = 5 * 60_000;
const SCAN_LEASE_MS = 2 * 60_000;
async function countRow(ctx: QueryCtx, orgId: Id<"organizations">, userId: Id<"users">) {
  return ctx.db.query("linkedinNetworkCounts").withIndex("by_orgId_userId", q => q.eq("orgId", orgId).eq("userId", userId)).unique();
}
// Reads only the stored summary and the member's own profile, so status stays bounded for any network size.
async function counts(ctx: QueryCtx, orgId: Id<"organizations">, userId: Id<"users">, connectionCount: number, memberIdentifier?: string) {
  const row = await countRow(ctx, orgId, userId);
  const stored = row?.stored ?? 0, missing = row?.missing ?? 0, stale = row?.stale ?? 0;
  const own = memberIdentifier ? await ctx.db.query("linkedinNetworkProfiles").withIndex("by_orgId_publicIdentifier", q => q.eq("orgId", orgId).eq("publicIdentifier", publicIdentifier(memberIdentifier) ?? "")).unique() : null;
  const ownMissing = memberIdentifier && needsNetworkHistory(own, undefined, false, Date.now()) ? 1 : 0;
  return { stored, missing, estimate: networkEstimate(stored, stale, connectionCount) + ownMissing, counting: !row || !!row.scan, countedAt: row?.countedAt ?? null };
}
// changedAt: when a mapping run last changed edges or histories. A scan that started before it may have
// missed rows behind its cursor, so it is restarted rather than published.
async function beginRecount(ctx: MutationCtx, orgId: Id<"organizations">, userId: Id<"users">, changedAt: number) {
  const row = await countRow(ctx, orgId, userId), now = Date.now();
  if (row?.scan && row.scan.startedAt > now - SCAN_LEASE_MS && row.scan.startedAt >= changedAt) return;
  const force = changedAt > (row?.countedAt ?? 0);
  if (!force && row && !row.scan && row.countedAt > now - COUNT_FRESH_MS) return;
  const scan = { after: "", stored: 0, missing: 0, stale: 0, startedAt: now };
  if (row) await ctx.db.patch(row._id, { scan }); else await ctx.db.insert("linkedinNetworkCounts", { orgId, userId, stored: 0, missing: 0, stale: 0, countedAt: 0, scan });
  await ctx.scheduler.runAfter(0, internal.linkedinNetworkMap.recountPage, { orgId, userId, startedAt: now });
}
/** Refreshes the caller's network counts in the background when they are missing or older than a few minutes. */
export const recount = mutation({ args: {}, handler: async ctx => {
  const { user, job } = await mine(ctx);
  await beginRecount(ctx, user.orgId, user._id, job && !active(job) ? job.updatedAt : 0);
} });
export const recountPage = internalMutation({ args: { orgId: v.id("organizations"), userId: v.id("users"), startedAt: v.number() }, handler: async (ctx, a) => {
  const row = await countRow(ctx, a.orgId, a.userId);
  if (!row?.scan || row.scan.startedAt !== a.startedAt) return;
  const scan = { ...row.scan }, now = Date.now();
  const edges = await ctx.db.query("linkedinNetworkEdges").withIndex("by_orgId_userId_publicIdentifier", q => q.eq("orgId", a.orgId).eq("userId", a.userId).gt("publicIdentifier", scan.after)).take(COUNT_PAGE);
  for (const e of edges) {
    const p = await ctx.db.query("linkedinNetworkProfiles").withIndex("by_orgId_publicIdentifier", q => q.eq("orgId", a.orgId).eq("publicIdentifier", e.publicIdentifier)).unique();
    scan.stored++;
    if (!p?.jobs.length) scan.missing++;
    if (needsNetworkHistory(p, e.headline, false, now)) scan.stale++;
  }
  if (edges.length < COUNT_PAGE) {
    await ctx.db.patch(row._id, { stored: scan.stored, missing: scan.missing, stale: scan.stale, countedAt: now, scan: undefined });
    return;
  }
  await ctx.db.patch(row._id, { scan: { ...scan, after: edges.at(-1)!.publicIdentifier } });
  await ctx.scheduler.runAfter(0, internal.linkedinNetworkMap.recountPage, a);
} });
export const status = query({ args: {}, handler: async ctx => {
  const { user, account, job } = await mine(ctx);
  const c = await counts(ctx, user.orgId, user._id, account?.connectionCount ?? 0, account?.publicIdentifier);
  return { ...c, connected: account?.status === "ok", paidAllowed: paidAllowed(), job: job ? { phase: job.phase, total: job.total, done: job.done, spent: job.spent, failed: job.failed, cap: job.cap, message: job.message ?? null, cancelling: job.cancel } : null };
} });
async function schedule(ctx: MutationCtx, id: Id<"linkedinNetworkMaps">) {
  await ctx.scheduler.runAfter(0, internal.linkedinNetworkMapWorker.step, { id });
}
export const start = mutation({ args: { confirmedCap: v.number() }, handler: async (ctx, { confirmedCap }) => {
  const { user, account, job } = await mine(ctx);
  if (!account || account.status !== "ok" || !publicIdentifier(account.publicIdentifier ?? "")) throw new ConvexError("Connect your LinkedIn account first");
  if (job && active(job)) return job._id;
  const c = await counts(ctx, user.orgId, user._id, account.connectionCount ?? 0, account.publicIdentifier);
  if (c.counting) throw new ConvexError("Canon is still counting your network. Try again in a moment.");
  if (confirmedCap !== c.estimate || !Number.isSafeInteger(confirmedCap)) throw new ConvexError("The estimate changed. Review it and confirm again.");
  const row = { orgId: user.orgId, userId: user._id, accountId: account._id, phase: "relations" as const, run: crypto.randomUUID(), refresh: false, cap: confirmedCap, reserved: 0, spent: 0, total: 0, done: 0, failed: 0, after: "", startedAt: Date.now(), updatedAt: Date.now(), nextRefreshAt: Date.now() + NETWORK_STALE_MS, cancel: false };
  let id;
  if (job) { id = job._id; await ctx.db.replace(id, row); } else id = await ctx.db.insert("linkedinNetworkMaps", row);
  await schedule(ctx, id);
  return id;
} });
export const cancel = mutation({ args: {}, handler: async ctx => {
  const { job } = await mine(ctx);
  if (job) {
    await ctx.db.patch(job._id, { ...(!active(job) ? { phase: "cancelled" as const } : {}), cancel: true, updatedAt: Date.now(), message: active(job) ? "Cancelling after the current request settles" : "Monthly refresh stopped." });
    await schedule(ctx, job._id);
  }
} });
export const claim = internalMutation({ args: { id: v.id("linkedinNetworkMaps") }, handler: async (ctx, { id }) => {
  const j = await ctx.db.get(id);
  if (!j || !active(j) || (j.leaseUntil ?? 0) > Date.now()) return null;
  const account = await ctx.db.get(j.accountId), user = await ctx.db.get(j.userId);
  if (j.cancel || !account || account.status !== "ok" || account.orgId !== j.orgId || account.userId !== j.userId || !user || !await userBelongsToOrg(ctx, user, j.orgId)) {
    await ctx.db.patch(id, { phase: "cancelled", lease: undefined, leaseUntil: undefined, message: "Mapping cancelled; monthly refresh stopped." }); return null;
  }
  const lease = crypto.randomUUID();
  await ctx.db.patch(id, { lease, leaseUntil: Date.now() + 5 * 60_000, updatedAt: Date.now() });
  // A durable watchdog resumes a step if its action dies. No paid request is replayed.
  await ctx.scheduler.runAfter(5 * 60_000, internal.linkedinNetworkMapWorker.step, { id });
  if (j.phase === "relations") return { kind: "relations" as const, job: j, account, lease };
  const edges = await ctx.db.query("linkedinNetworkEdges").withIndex("by_orgId_userId_publicIdentifier", q => q.eq("orgId", j.orgId).eq("userId", j.userId).gt("publicIdentifier", j.after)).take(50);
  if (j.phase === "cleanup") {
    for (const e of edges) if (e.seenRun !== j.run) await ctx.db.delete(e._id);
    await ctx.db.patch(id, { after: edges.length < 50 ? "" : edges.at(-1)!.publicIdentifier, phase: edges.length < 50 ? "enrich" : "cleanup", lease: undefined, leaseUntil: undefined });
    await schedule(ctx, id); return null;
  }
  if (!paidAllowed()) {
    await ctx.db.patch(id, { phase: "done", lease: undefined, leaseUntil: undefined, message: "Relations saved. Paid enrichment is off on this deployment; spent 0 credits." }); return null;
  }
  const memberIdentifier = publicIdentifier(account.publicIdentifier ?? "");
  const includeMember = !j.refresh && !j.ownDone && memberIdentifier !== null;
  if (includeMember) await ctx.db.patch(id, { ownDone: true });
  const candidates = includeMember ? [{ publicIdentifier: memberIdentifier!, headline: undefined }, ...edges] : edges;
  for (const e of candidates) {
    const isMember = e.publicIdentifier === memberIdentifier;
    const p = await ctx.db.query("linkedinNetworkProfiles").withIndex("by_orgId_publicIdentifier", q => q.eq("orgId", j.orgId).eq("publicIdentifier", e.publicIdentifier)).unique();
    if (!needsNetworkHistory(p, e.headline, j.refresh, Date.now())) continue;
    if (!canReserveNetwork(j.cap, j.reserved)) {
      await ctx.db.patch(id, { phase: "done", lease: undefined, leaseUntil: undefined, message: "Confirmed credit cap reached. Map again to enrich remaining profiles." }); return null;
    }
    const ref = `network-map:${j.run}:${e.publicIdentifier}`;
    const held = await holdCredits(ctx, { orgId: j.orgId, ref, amountMicro: MICRO, note: "Map LinkedIn network" });
    if (!held.ok) { await ctx.db.patch(id, { phase: "done", lease: undefined, leaseUntil: undefined, message: "Not enough workspace credits; relations saved." }); return null; }
    // Advance and reserve atomically BEFORE external work. A crashed request consumes its slot, never retries a paid call.
    await ctx.db.patch(id, { after: isMember ? j.after : e.publicIdentifier, reserved: j.reserved + 1, done: j.done + 1 });
    return { kind: "enrich" as const, job: j, account, lease, identifier: e.publicIdentifier, headline: e.headline, ref };
  }
  await ctx.db.patch(id, { after: edges.at(-1)?.publicIdentifier ?? j.after, lease: undefined, leaseUntil: undefined, ...(edges.length < 50 ? { phase: "done" as const } : {}) });
  if (edges.length === 50) await schedule(ctx, id);
  return null;
} });
export const page = internalMutation({ args: { id: v.id("linkedinNetworkMaps"), lease: v.string(), cursor: v.optional(v.string()), items: v.array(v.object({ publicIdentifier: v.string(), headline: v.optional(v.string()) })) }, handler: async (ctx, a) => {
  const j = await ctx.db.get(a.id);
  if (!j || j.lease !== a.lease || j.phase !== "relations") return;
  const account = await ctx.db.get(j.accountId);
  if (!account?.publicIdentifier) throw new Error("Missing member identifier");
  for (const item of a.items) {
    const identifier = publicIdentifier(item.publicIdentifier);
    if (!identifier || identifier === publicIdentifier(account.publicIdentifier)) continue;
    const old = await ctx.db.query("linkedinNetworkEdges").withIndex("by_orgId_userId_publicIdentifier", q => q.eq("orgId", j.orgId).eq("userId", j.userId).eq("publicIdentifier", identifier)).unique();
    const row = { orgId: j.orgId, userId: j.userId, memberIdentifier: publicIdentifier(account.publicIdentifier)!, publicIdentifier: identifier, reportedAt: j.startedAt, seenRun: j.run, ...(item.headline !== undefined ? { headline: item.headline } : {}) };
    if (old) await ctx.db.replace(old._id, row); else await ctx.db.insert("linkedinNetworkEdges", row);
  }
  await ctx.db.patch(a.id, { cursor: a.cursor, total: j.total + a.items.length, phase: a.cursor ? "relations" : "cleanup", lease: undefined, leaseUntil: undefined, updatedAt: Date.now() });
  await ctx.scheduler.runAfter(1000, internal.linkedinNetworkMapWorker.step, { id: a.id });
} });
export const finish = internalMutation({ args: { id: v.id("linkedinNetworkMaps"), lease: v.string(), ref: v.optional(v.string()), costMicro: v.number(), failed: v.boolean(), fatal: v.optional(v.boolean()) }, handler: async (ctx, a) => {
  const j = await ctx.db.get(a.id);
  if (!j || j.lease !== a.lease) return;
  const spent = a.costMicro > 0 ? 1 : 0;
  if (a.ref) {
    await chargeHeldCredits(ctx, { holdRef: a.ref, ref: `${a.ref}:charge`, amountMicro: spent * MICRO, note: "LinkedIn job history", releaseRemainder: true });
    await settleHold(ctx, { ref: a.ref, chargeMicro: 0 });
  }
  await ctx.db.patch(a.id, { spent: j.spent + spent, failed: j.failed + (a.failed ? 1 : 0), lease: undefined, leaseUntil: undefined, updatedAt: Date.now(), ...(a.fatal ? { phase: "failed" as const, message: "Relations pull failed. Map again to retry." } : {}) });
  if (!a.fatal) await schedule(ctx, a.id);
} });
export const refresh = internalMutation({ args: { cursor: v.optional(v.string()) }, handler: async (ctx, a) => {
  const page = await ctx.db.query("linkedinNetworkMaps").withIndex("by_nextRefreshAt", q => q.lte("nextRefreshAt", Date.now())).paginate({ cursor: a.cursor ?? null, numItems: 50 });
  for (const j of page.page) {
    if (active(j) || j.phase === "cancelled") continue;
    await ctx.db.replace(j._id, { orgId: j.orgId, userId: j.userId, accountId: j.accountId, phase: "relations", run: crypto.randomUUID(), refresh: true, cap: j.cap, reserved: 0, spent: 0, total: 0, done: 0, failed: 0, after: "", startedAt: Date.now(), updatedAt: Date.now(), nextRefreshAt: Date.now() + NETWORK_STALE_MS, cancel: false });
    await schedule(ctx, j._id);
  }
  if (!page.isDone) await ctx.scheduler.runAfter(0, internal.linkedinNetworkMap.refresh, { cursor: page.continueCursor });
} });
