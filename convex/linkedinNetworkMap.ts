import { ConvexError, v } from "convex/values";
import { paginationOptsValidator } from "convex/server";
import { internalMutation, internalQuery, mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { requireUser, userBelongsToOrg } from "./lib";
import { can, refusal } from "./lib/capabilities";
import { holdCredits, chargeHeldCredits, settleHold } from "./credits";
import { MICRO } from "./lib/creditPacks";
import { paidCallsAllowed } from "./lib/treg";
import { canReserveNetwork, needsNetworkCompany, needsNetworkHistory, networkEstimate, NETWORK_STALE_MS } from "./lib/linkedin/networkMap";
import { networkCompanyResult } from "./lib/linkedin/networkValidators";
import { publicIdentifier } from "./lib/linkedin/warmPaths";
import { queueColleagueRefresh } from "./linkedinNetworkColleagues";

const paidAllowed = () => process.env.CANONCRM_LOCAL_STACK !== "true" && process.env.CI !== "true" && paidCallsAllowed();
const active = (j: Doc<"linkedinNetworkMaps">) => j.phase === "relations" || j.phase === "cleanup" || j.phase === "enrich" || j.phase === "companies";
async function mine(ctx: QueryCtx) {
  const user = await requireUser(ctx);
  const account = await ctx.db.query("linkedinAccounts").withIndex("by_userId_and_orgId", q => q.eq("userId", user._id).eq("orgId", user.orgId)).first();
  const job = await ctx.db.query("linkedinNetworkMaps").withIndex("by_orgId_userId", q => q.eq("orgId", user.orgId).eq("userId", user._id)).unique();
  return { user, account: account?.status === "disconnected" ? null : account, job };
}
// Eight profiles plus the member, at 200 jobs each and up to two indexed reads per company ID.
const PROFILE_PAGE = 8;
const COMPANY_PAGE = 100;
const COUNT_FRESH_MS = 5 * 60_000;
const SCAN_LEASE_MS = 2 * 60_000;
type Scope = Pick<Doc<"linkedinNetworkCompanyCandidates">, "orgId" | "userId" | "purpose">;

const edgesAfter = (ctx: QueryCtx, { orgId, userId }: Omit<Scope, "purpose">, after: string, limit: number) =>
  ctx.db.query("linkedinNetworkEdges").withIndex("by_orgId_userId_publicIdentifier", q => q.eq("orgId", orgId).eq("userId", userId).gt("publicIdentifier", after)).take(limit);
const profile = (ctx: QueryCtx, orgId: Scope["orgId"], identifier: string) =>
  ctx.db.query("linkedinNetworkProfiles").withIndex("by_orgId_publicIdentifier", q => q.eq("orgId", orgId).eq("publicIdentifier", identifier)).unique();
const company = (ctx: QueryCtx, orgId: Scope["orgId"], companyId: string) =>
  ctx.db.query("linkedinNetworkCompanies").withIndex("by_orgId_companyId", q => q.eq("orgId", orgId).eq("companyId", companyId)).unique();
const candidates = (ctx: QueryCtx, scope: Scope) =>
  ctx.db.query("linkedinNetworkCompanyCandidates").withIndex("by_orgId_userId_purpose_companyId", q => q.eq("orgId", scope.orgId).eq("userId", scope.userId).eq("purpose", scope.purpose));
async function clearCandidates(ctx: MutationCtx, scope: Scope) {
  const rows = await candidates(ctx, scope).take(COMPANY_PAGE);
  for (const row of rows) await ctx.db.delete(row._id);
  return rows.length < COMPANY_PAGE;
}
async function discoverCompanies(ctx: MutationCtx, scope: Scope, profiles: (Doc<"linkedinNetworkProfiles"> | null)[], now: number) {
  const ids = new Set(profiles.flatMap(p => p?.jobs.map(j => j.cid) ?? []));
  let added = 0;
  for (const companyId of ids) {
    if (!/^[a-z\d_-]{1,200}$/i.test(companyId)) continue;
    if (!needsNetworkCompany(await company(ctx, scope.orgId, companyId), now)) continue;
    const existing = await ctx.db.query("linkedinNetworkCompanyCandidates").withIndex("by_orgId_userId_purpose_companyId", q =>
      q.eq("orgId", scope.orgId).eq("userId", scope.userId).eq("purpose", scope.purpose).eq("companyId", companyId)).unique();
    if (existing) continue;
    await ctx.db.insert("linkedinNetworkCompanyCandidates", { ...scope, companyId });
    added++;
  }
  return added;
}

export const companiesPage = internalQuery({
  args: { orgId: v.id("organizations"), paginationOpts: paginationOptsValidator },
  handler: (ctx, a) => ctx.db.query("linkedinNetworkCompanies").withIndex("by_orgId_companyId", q => q.eq("orgId", a.orgId)).paginate(a.paginationOpts),
});
async function countRow(ctx: QueryCtx, orgId: Id<"organizations">, userId: Id<"users">) {
  return ctx.db.query("linkedinNetworkCounts").withIndex("by_orgId_userId", q => q.eq("orgId", orgId).eq("userId", userId)).unique();
}
// Reads only the stored summary and the member's own profile, so status stays bounded for any network size.
async function counts(ctx: QueryCtx, orgId: Id<"organizations">, userId: Id<"users">, connectionCount: number, memberIdentifier?: string) {
  const row = await countRow(ctx, orgId, userId);
  const stored = row?.stored ?? 0, missing = row?.missing ?? 0, stale = row?.stale ?? 0;
  const own = memberIdentifier ? await profile(ctx, orgId, publicIdentifier(memberIdentifier) ?? "") : null;
  const ownMissing = memberIdentifier && needsNetworkHistory(own, undefined, false, Date.now()) ? 1 : 0;
  const missingCompanies = row?.missingCompanies ?? 0;
  return { stored, missing, missingCompanies, estimate: networkEstimate(stored, stale, connectionCount) + ownMissing + missingCompanies, counting: row?.missingCompanies === undefined || !!row.scan, countedAt: row?.countedAt ?? null };
}
// changedAt: when a mapping run last changed edges or histories. A scan that started before it may have
// missed rows behind its cursor, so it is restarted rather than published.
async function beginRecount(ctx: MutationCtx, orgId: Id<"organizations">, userId: Id<"users">, changedAt: number, memberIdentifier: string | null) {
  const row = await countRow(ctx, orgId, userId), now = Date.now();
  if (row?.scan?.updatedAt !== undefined && row.scan.updatedAt > now - SCAN_LEASE_MS && row.scan.startedAt >= changedAt) return;
  const force = changedAt > (row?.countedAt ?? 0);
  if (!force && row?.missingCompanies !== undefined && !row.scan && row.countedAt > now - COUNT_FRESH_MS) return;
  const scan = { after: "", stored: 0, missing: 0, stale: 0, startedAt: now, updatedAt: now, missingCompanies: 0, clearedCompanies: false };
  if (row) await ctx.db.patch(row._id, { scan }); else await ctx.db.insert("linkedinNetworkCounts", { orgId, userId, stored: 0, missing: 0, stale: 0, countedAt: 0, scan });
  await ctx.scheduler.runAfter(0, internal.linkedinNetworkMap.recountPage, { orgId, userId, startedAt: now, ...(memberIdentifier ? { memberIdentifier } : {}) });
}
/** Refreshes the caller's network counts in the background when they are missing or older than a few minutes. */
export const recount = mutation({ args: {}, handler: async ctx => {
  const { user, account, job } = await mine(ctx);
  await beginRecount(ctx, user.orgId, user._id, job && !active(job) ? job.updatedAt : 0, publicIdentifier(account?.publicIdentifier ?? ""));
} });
export const recountPage = internalMutation({ args: { orgId: v.id("organizations"), userId: v.id("users"), startedAt: v.number(), memberIdentifier: v.optional(v.string()) }, handler: async (ctx, a) => {
  const row = await countRow(ctx, a.orgId, a.userId);
  if (row?.scan?.updatedAt === undefined || row.scan.startedAt !== a.startedAt) return;
  const scan = { ...row.scan, updatedAt: Date.now() }, scope = { orgId: a.orgId, userId: a.userId, purpose: "estimate" as const };
  if (!scan.clearedCompanies) {
    scan.clearedCompanies = await clearCandidates(ctx, scope);
    await ctx.db.patch(row._id, { scan });
    await ctx.scheduler.runAfter(0, internal.linkedinNetworkMap.recountPage, a);
    return;
  }
  const now = scan.startedAt, edges = await edgesAfter(ctx, a, scan.after, PROFILE_PAGE);
  const profiles: (Doc<"linkedinNetworkProfiles"> | null)[] = [];
  if (!scan.after && a.memberIdentifier) profiles.push(await profile(ctx, a.orgId, a.memberIdentifier));
  for (const e of edges) {
    const p = await profile(ctx, a.orgId, e.publicIdentifier);
    profiles.push(p);
    scan.stored++;
    if (!p?.jobs.length) scan.missing++;
    if (needsNetworkHistory(p, e.headline, false, now)) scan.stale++;
  }
  scan.missingCompanies = (scan.missingCompanies ?? 0) + await discoverCompanies(ctx, scope, profiles, now);
  if (edges.length < PROFILE_PAGE) {
    await ctx.db.patch(row._id, { stored: scan.stored, missing: scan.missing, stale: scan.stale, missingCompanies: scan.missingCompanies, countedAt: Date.now(), scan: undefined });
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
const LOOKUP_LEASE_MS = 5 * 60_000;

async function watchLease(ctx: MutationCtx, id: Id<"linkedinNetworkMaps">) {
  await ctx.scheduler.runAfter(LOOKUP_LEASE_MS, internal.linkedinNetworkMapWorker.step, { id });
}

async function completeMap(ctx: MutationCtx, job: Doc<"linkedinNetworkMaps">, message?: string) {
  await ctx.db.patch(job._id, { phase: "done", lease: undefined, leaseUntil: undefined, message });
  await queueColleagueRefresh(ctx, job.orgId);
}

async function reserveLookup(ctx: MutationCtx, job: Doc<"linkedinNetworkMaps">, ref: string, after: string) {
  const stop = async (message: string) => {
    await completeMap(ctx, job, message);
    return false;
  };
  if (!canReserveNetwork(job.cap, job.reserved)) return stop("Confirmed credit cap reached. Map again to finish enrichment.");
  const held = await holdCredits(ctx, { orgId: job.orgId, ref, amountMicro: MICRO, note: "Map LinkedIn network" });
  if (!held.ok) return stop(held.reason === "workspace_cap" ? "Monthly workspace credit cap reached. Ask an admin to raise it or wait until next month." : "Not enough workspace credits; relations saved.");
  // Advance and reserve before the external call so an interrupted lookup does not replay.
  await ctx.db.patch(job._id, { after, reserved: job.reserved + 1, done: job.done + 1 });
  await watchLease(ctx, job._id);
  return true;
}

async function claimCompany(ctx: MutationCtx, job: Doc<"linkedinNetworkMaps">, memberIdentifier: string | null, lease: string) {
  const { _id: id, orgId, userId } = job;
  const scope = { orgId, userId, purpose: "map" as const };
  const release = { lease: undefined, leaseUntil: undefined };
  if (job.companyScan === "clear") {
    if (await clearCandidates(ctx, scope)) await ctx.db.patch(id, { companyScan: "discover" });
  } else if (job.companyScan === "discover") {
    const edges = await edgesAfter(ctx, job, job.after, PROFILE_PAGE);
    const identifiers = edges.map(e => e.publicIdentifier);
    if (!job.after && memberIdentifier) identifiers.unshift(memberIdentifier);
    const profiles = await Promise.all(identifiers.map(identifier => profile(ctx, orgId, identifier)));
    await discoverCompanies(ctx, scope, profiles, Date.now());
    const done = edges.length < PROFILE_PAGE;
    await ctx.db.patch(id, { after: done ? "" : edges.at(-1)!.publicIdentifier, companyScan: done ? undefined : "discover" });
  } else {
    const rows = await ctx.db.query("linkedinNetworkCompanyCandidates").withIndex("by_orgId_userId_purpose_companyId", q =>
      q.eq("orgId", orgId).eq("userId", userId).eq("purpose", "map").gt("companyId", job.after)).take(COMPANY_PAGE);
    for (const { companyId } of rows) {
      if (!needsNetworkCompany(await company(ctx, orgId, companyId), Date.now())) continue;
      const ref = `network-company:${job.run}:${companyId}`;
      if (!await reserveLookup(ctx, job, ref, companyId)) return null;
      return { kind: "company" as const, job, lease, companyId, ref };
    }
    if (rows.length < COMPANY_PAGE) {
      await completeMap(ctx, job);
      return null;
    }
    await ctx.db.patch(id, { after: rows.at(-1)!.companyId });
  }
  await ctx.db.patch(id, release);
  await schedule(ctx, id);
  return null;
}
export const start = mutation({ args: { confirmedCap: v.number() }, handler: async (ctx, { confirmedCap }) => {
  const { user, account, job } = await mine(ctx);
  if (!can(user, "imports.run")) throw new ConvexError(refusal("imports.run"));
  if (!account || account.status !== "ok" || !publicIdentifier(account.publicIdentifier ?? "")) throw new ConvexError("Connect your LinkedIn account first");
  if (job && active(job)) return job._id;
  const c = await counts(ctx, user.orgId, user._id, account.connectionCount ?? 0, account.publicIdentifier);
  if (c.counting) throw new ConvexError("Canon is still counting your network. Try again in a moment.");
  if (confirmedCap !== c.estimate || !Number.isSafeInteger(confirmedCap)) throw new ConvexError("The estimate changed. Review it and confirm again.");
  const row = { orgId: user.orgId, userId: user._id, accountId: account._id, phase: "relations" as const, mappedAt: job?.mappedAt ?? (job?.phase === "done" ? job.updatedAt : undefined), run: crypto.randomUUID(), refresh: false, cap: confirmedCap, reserved: 0, spent: 0, total: 0, done: 0, failed: 0, after: "", startedAt: Date.now(), updatedAt: Date.now(), nextRefreshAt: Date.now() + NETWORK_STALE_MS, cancel: false };
  let id;
  if (job) { id = job._id; await ctx.db.replace(id, row); } else id = await ctx.db.insert("linkedinNetworkMaps", row);
  await schedule(ctx, id);
  return id;
} });
export const cancel = mutation({ args: {}, handler: async ctx => {
  const { job } = await mine(ctx);
  if (job) {
    await ctx.db.patch(job._id, { ...(!active(job) ? { phase: "cancelled" as const } : {}), cancel: true, updatedAt: Date.now(), mappedAt: job.mappedAt ?? (job.phase === "done" ? job.updatedAt : undefined), message: active(job) ? "Cancelling after the current request settles" : "Monthly refresh stopped." });
    await schedule(ctx, job._id);
  }
} });
export const claim = internalMutation({ args: { id: v.id("linkedinNetworkMaps") }, handler: async (ctx, { id }) => {
  const j = await ctx.db.get(id);
  if (!j || !active(j) || (j.leaseUntil ?? 0) > Date.now()) return null;
  const account = await ctx.db.get(j.accountId), user = await ctx.db.get(j.userId);
  if (j.cancel || !account || account.status !== "ok" || account.orgId !== j.orgId || account.userId !== j.userId || !user || !await userBelongsToOrg(ctx, user, j.orgId)) {
    await ctx.db.patch(id, { phase: "cancelled", lease: undefined, leaseUntil: undefined, message: "Mapping cancelled; monthly refresh stopped." });
    await queueColleagueRefresh(ctx, j.orgId);
    return null;
  }
  const lease = crypto.randomUUID();
  await ctx.db.patch(id, { lease, leaseUntil: Date.now() + LOOKUP_LEASE_MS, updatedAt: Date.now() });
  if (j.phase === "relations") {
    await watchLease(ctx, id);
    return { kind: "relations" as const, job: j, account, lease };
  }
  if (j.phase === "cleanup") {
    const edges = await edgesAfter(ctx, j, j.after, 50);
    for (const e of edges) if (e.seenRun !== j.run) await ctx.db.delete(e._id);
    await ctx.db.patch(id, {
      after: edges.length < 50 ? "" : edges.at(-1)!.publicIdentifier,
      phase: edges.length < 50 ? "enrich" : "cleanup",
      mappedAt: edges.length < 50 ? Date.now() : j.mappedAt,
      lease: undefined, leaseUntil: undefined,
    });
    await schedule(ctx, id); return null;
  }
  if (!paidAllowed()) {
    await completeMap(ctx, j, "Relations saved. Paid enrichment is off on this deployment; spent 0 credits."); return null;
  }
  const memberIdentifier = publicIdentifier(account.publicIdentifier ?? "");
  if (j.phase === "companies") return claimCompany(ctx, j, memberIdentifier, lease);
  const edges = await edgesAfter(ctx, j, j.after, PROFILE_PAGE);
  const includeMember = !j.refresh && !j.ownDone && memberIdentifier !== null;
  if (includeMember) await ctx.db.patch(id, { ownDone: true });
  const candidates = includeMember ? [{ publicIdentifier: memberIdentifier!, headline: undefined }, ...edges] : edges;
  for (const e of candidates) {
    const isMember = e.publicIdentifier === memberIdentifier;
    const p = await profile(ctx, j.orgId, e.publicIdentifier);
    if (!needsNetworkHistory(p, e.headline, j.refresh, Date.now())) continue;
    const ref = `network-map:${j.run}:${e.publicIdentifier}`;
    if (!await reserveLookup(ctx, j, ref, isMember ? j.after : e.publicIdentifier)) return null;
    return { kind: "enrich" as const, job: j, account, lease, identifier: e.publicIdentifier, headline: e.headline, ref };
  }
  await ctx.db.patch(id, {
    lease: undefined, leaseUntil: undefined,
    ...(edges.length < PROFILE_PAGE
      ? { phase: "companies", companyScan: "clear", after: "" }
      : { after: edges.at(-1)!.publicIdentifier }),
  });
  await schedule(ctx, id);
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
export const finish = internalMutation({ args: {
  id: v.id("linkedinNetworkMaps"), lease: v.string(), ref: v.optional(v.string()), costMicro: v.number(),
  failed: v.boolean(), fatal: v.optional(v.boolean()), company: v.optional(networkCompanyResult),
}, handler: async (ctx, a) => {
  const j = await ctx.db.get(a.id);
  if (!j || j.lease !== a.lease) return;
  const spent = a.costMicro > 0 ? 1 : 0;
  if (j.phase === "companies" && a.company) {
    const old = await company(ctx, j.orgId, j.after), now = Date.now();
    if (needsNetworkCompany(old, now) || (old?.headcount === null && a.company.headcount !== null)) {
      const value = a.company.headcount === null && old?.headcount != null
        ? { headcount: old.headcount, source: old.source }
        : a.company;
      const row = { ...value, orgId: j.orgId, companyId: j.after, fetchedAt: now };
      if (old) await ctx.db.replace(old._id, row); else await ctx.db.insert("linkedinNetworkCompanies", row);
    }
  }
  if (a.ref) {
    await chargeHeldCredits(ctx, { holdRef: a.ref, ref: `${a.ref}:charge`, amountMicro: spent * MICRO, note: j.phase === "companies" ? "LinkedIn company headcount" : "LinkedIn job history", releaseRemainder: true });
    await settleHold(ctx, { ref: a.ref, chargeMicro: 0 });
  }
  await ctx.db.patch(a.id, { spent: j.spent + spent, failed: j.failed + (a.failed ? 1 : 0), lease: undefined, leaseUntil: undefined, updatedAt: Date.now(), ...(a.fatal ? { phase: "failed" as const, message: "Relations pull failed. Map again to retry." } : {}) });
  if (a.fatal) await queueColleagueRefresh(ctx, j.orgId);
  else await schedule(ctx, a.id);
} });
export const refresh = internalMutation({ args: { cursor: v.optional(v.string()) }, handler: async (ctx, a) => {
  const page = await ctx.db.query("linkedinNetworkMaps").withIndex("by_nextRefreshAt", q => q.lte("nextRefreshAt", Date.now())).paginate({ cursor: a.cursor ?? null, numItems: 50 });
  for (const j of page.page) {
    if (active(j) || j.phase === "cancelled") continue;
    await ctx.db.replace(j._id, { orgId: j.orgId, userId: j.userId, accountId: j.accountId, phase: "relations", mappedAt: j.mappedAt ?? (j.phase === "done" ? j.updatedAt : undefined), run: crypto.randomUUID(), refresh: true, cap: j.cap, reserved: 0, spent: 0, total: 0, done: 0, failed: 0, after: "", startedAt: Date.now(), updatedAt: Date.now(), nextRefreshAt: Date.now() + NETWORK_STALE_MS, cancel: false });
    await schedule(ctx, j._id);
  }
  if (!page.isDone) await ctx.scheduler.runAfter(0, internal.linkedinNetworkMap.refresh, { cursor: page.continueCursor });
} });
